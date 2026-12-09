const express = require('express');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');

const router = express.Router();

router.get('/', requireAuth, async (req, res) => {
  try {
    const exhibitions = await db.query(
      `SELECT e.*,
        (SELECT COUNT(*) FROM enquiries en WHERE en.exhibition_id = e.id) AS enquiry_count,
        (SELECT COUNT(*) FROM exhibition_salespeople es WHERE es.exhibition_id = e.id) AS salesperson_count
       FROM exhibitions e
       ORDER BY CASE WHEN e.status = 'active' THEN 0 WHEN e.status = 'upcoming' THEN 1 ELSE 2 END, e.start_date DESC`
    );

    for (const ex of exhibitions) {
      const assigned = await db.query(
        `SELECT u.id, u.name, u.username, u.is_active
         FROM exhibition_salespeople es
         JOIN users u ON u.id = es.user_id
         WHERE es.exhibition_id = ?`,
        [ex.id]
      );
      ex.salespeople = assigned;
    }

    res.json({ exhibitions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { name, code, venue, city, start_date, end_date, status, description, salesperson_ids } = req.body || {};
    if (!name || !venue || !start_date || !end_date) {
      return res.status(400).json({ error: 'Name, venue, start date, and end date are required' });
    }
    const exCode = (code || `EXH-${Date.now().toString(36).toUpperCase()}`).trim().toUpperCase();
    const result = await db.run(
      `INSERT INTO exhibitions (name, code, venue, city, start_date, end_date, status, description)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [name.trim(), exCode, venue.trim(), (city || '').trim(), start_date, end_date, status || 'active', (description || '').trim()]
    );

    if (Array.isArray(salesperson_ids)) {
      for (const uid of salesperson_ids) {
        await db.run(
          'INSERT OR IGNORE INTO exhibition_salespeople (exhibition_id, user_id) VALUES (?, ?)',
          [result.lastInsertRowid, Number(uid)]
        ).catch(async () => {
          // MySQL fallback if INSERT OR IGNORE syntax differs
          await db.run(
            'INSERT IGNORE INTO exhibition_salespeople (exhibition_id, user_id) VALUES (?, ?)',
            [result.lastInsertRowid, Number(uid)]
          ).catch(() => {});
        });
      }
    }

    const created = await db.get('SELECT * FROM exhibitions WHERE id = ?', [result.lastInsertRowid]);
    res.status(201).json({ exhibition: created });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.put('/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { name, code, venue, city, start_date, end_date, status, description, salesperson_ids } = req.body || {};
    const existing = await db.get('SELECT * FROM exhibitions WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'Exhibition not found' });

    await db.run(
      `UPDATE exhibitions
       SET name = ?, code = ?, venue = ?, city = ?, start_date = ?, end_date = ?, status = ?, description = ?
       WHERE id = ?`,
      [
        (name ?? existing.name).trim(),
        (code ?? existing.code).trim().toUpperCase(),
        (venue ?? existing.venue).trim(),
        (city ?? existing.city).trim(),
        start_date ?? existing.start_date,
        end_date ?? existing.end_date,
        status ?? existing.status,
        (description ?? existing.description).trim(),
        id,
      ]
    );

    if (Array.isArray(salesperson_ids)) {
      await db.run('DELETE FROM exhibition_salespeople WHERE exhibition_id = ?', [id]);
      for (const uid of salesperson_ids) {
        await db.run('INSERT INTO exhibition_salespeople (exhibition_id, user_id) VALUES (?, ?)', [id, Number(uid)]);
      }
    }

    const updated = await db.get('SELECT * FROM exhibitions WHERE id = ?', [id]);
    res.json({ exhibition: updated });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const countRow = await db.get('SELECT COUNT(*) AS cnt FROM enquiries WHERE exhibition_id = ?', [id]);
    if (countRow && countRow.cnt > 0) {
      return res.status(400).json({ error: 'Cannot delete exhibition that already has enquiries. Mark it completed instead.' });
    }
    await db.run('DELETE FROM exhibitions WHERE id = ?', [id]);
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
