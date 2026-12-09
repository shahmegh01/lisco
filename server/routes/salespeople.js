const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');

const router = express.Router();

router.get('/', requireAuth, requireAdmin, async (req, res) => {
  try {
    const users = await db.query(
      `SELECT u.id, u.name, u.email, u.username, u.phone, u.role, u.is_active,
              u.assigned_exhibition_id, u.created_at,
              e.name AS assigned_exhibition_name,
              (SELECT COUNT(*) FROM enquiries en WHERE en.salesperson_id = u.id) AS total_enquiries
       FROM users u
       LEFT JOIN exhibitions e ON e.id = u.assigned_exhibition_id
       WHERE u.role = 'salesperson'
       ORDER BY u.created_at DESC`
    );

    for (const sp of users) {
      sp.exhibitions = await db.query(
        `SELECT e.id, e.name, e.status FROM exhibition_salespeople es
         JOIN exhibitions e ON e.id = es.exhibition_id
         WHERE es.user_id = ?`,
        [sp.id]
      );
    }

    res.json({ salespeople: users });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { name, email, username, password, phone, assigned_exhibition_id, exhibition_ids, is_active } = req.body || {};
    if (!name || !email || !username || !password) {
      return res.status(400).json({ error: 'Name, email, username, and password are required' });
    }

    const hash = await bcrypt.hash(password, 10);
    const primaryExId = assigned_exhibition_id ? Number(assigned_exhibition_id) : (Array.isArray(exhibition_ids) && exhibition_ids[0] ? Number(exhibition_ids[0]) : null);

    const result = await db.run(
      `INSERT INTO users (name, email, username, password_hash, phone, role, is_active, assigned_exhibition_id)
       VALUES (?, ?, ?, ?, ?, 'salesperson', ?, ?)`,
      [
        name.trim(),
        email.trim().toLowerCase(),
        username.trim().toLowerCase(),
        hash,
        (phone || '').trim(),
        is_active === false ? 0 : 1,
        primaryExId,
      ]
    );

    const userId = result.lastInsertRowid;
    const exList = Array.isArray(exhibition_ids) && exhibition_ids.length
      ? exhibition_ids.map(Number)
      : (primaryExId ? [primaryExId] : []);

    for (const exId of [...new Set(exList)]) {
      await db.run('INSERT INTO exhibition_salespeople (exhibition_id, user_id) VALUES (?, ?)', [exId, userId]);
    }

    const created = await db.get(
      'SELECT id, name, email, username, phone, role, is_active, assigned_exhibition_id, created_at FROM users WHERE id = ?',
      [userId]
    );
    res.status(201).json({ salesperson: created });
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) {
      return res.status(400).json({ error: 'Username or email already exists' });
    }
    res.status(400).json({ error: err.message });
  }
});

router.put('/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = await db.get("SELECT * FROM users WHERE id = ? AND role = 'salesperson'", [id]);
    if (!existing) return res.status(404).json({ error: 'Salesperson not found' });

    const { name, email, username, password, phone, assigned_exhibition_id, exhibition_ids, is_active } = req.body || {};
    const passwordHash = password && password.trim()
      ? await bcrypt.hash(password.trim(), 10)
      : existing.password_hash;

    const primaryExId = assigned_exhibition_id !== undefined
      ? (assigned_exhibition_id ? Number(assigned_exhibition_id) : null)
      : (Array.isArray(exhibition_ids) && exhibition_ids[0] ? Number(exhibition_ids[0]) : existing.assigned_exhibition_id);

    await db.run(
      `UPDATE users
       SET name = ?, email = ?, username = ?, password_hash = ?, phone = ?, is_active = ?, assigned_exhibition_id = ?
       WHERE id = ?`,
      [
        (name ?? existing.name).trim(),
        (email ?? existing.email).trim().toLowerCase(),
        (username ?? existing.username).trim().toLowerCase(),
        passwordHash,
        (phone ?? existing.phone).trim(),
        is_active === undefined ? existing.is_active : (is_active ? 1 : 0),
        primaryExId,
        id,
      ]
    );

    if (Array.isArray(exhibition_ids)) {
      await db.run('DELETE FROM exhibition_salespeople WHERE user_id = ?', [id]);
      for (const exId of [...new Set(exhibition_ids.map(Number))]) {
        await db.run('INSERT INTO exhibition_salespeople (exhibition_id, user_id) VALUES (?, ?)', [exId, id]);
      }
    }

    const updated = await db.get(
      'SELECT id, name, email, username, phone, role, is_active, assigned_exhibition_id, created_at FROM users WHERE id = ?',
      [id]
    );
    res.json({ salesperson: updated });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.patch('/:id/toggle', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = await db.get("SELECT id, is_active FROM users WHERE id = ? AND role = 'salesperson'", [id]);
    if (!existing) return res.status(404).json({ error: 'Salesperson not found' });

    const nextState = existing.is_active ? 0 : 1;
    await db.run('UPDATE users SET is_active = ? WHERE id = ?', [nextState, id]);
    res.json({ id, is_active: nextState });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
