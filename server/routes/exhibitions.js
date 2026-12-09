const express = require('express');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { logActivity } = require('../utils/activity');

const router = express.Router();
const VALID_STATUSES = new Set(['active', 'upcoming', 'completed', 'cancelled']);

function isValidDateStr(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
}

router.get('/', requireAuth, async (req, res) => {
  try {
    const includeArchived = req.query.includeArchived === 'true' && req.user.role === 'admin';
    let sql = `
      SELECT e.*,
        (SELECT COUNT(*) FROM enquiries en WHERE en.exhibition_id = e.id) AS enquiry_count,
        (SELECT COUNT(*) FROM exhibition_salespeople es WHERE es.exhibition_id = e.id) AS salesperson_count
      FROM exhibitions e
      WHERE 1=1
    `;
    const params = [];

    if (!includeArchived) {
      sql += ' AND e.archived_at IS NULL';
    }
    if (req.user.role !== 'admin') {
      sql += ` AND (
        e.id = ? OR EXISTS (SELECT 1 FROM exhibition_salespeople es WHERE es.exhibition_id = e.id AND es.user_id = ?)
      )`;
      params.push(req.user.assigned_exhibition_id || 0, req.user.id);
    }

    sql += " ORDER BY CASE WHEN e.status = 'active' THEN 0 WHEN e.status = 'upcoming' THEN 1 ELSE 2 END, e.start_date DESC";
    const exhibitions = await db.query(sql, params);

    if (req.user.role === 'admin') {
      for (const ex of exhibitions) {
        ex.salespeople = await db.query(
          `SELECT u.id, u.name, u.username, u.is_active
           FROM exhibition_salespeople es
           JOIN users u ON u.id = es.user_id
           WHERE es.exhibition_id = ?`,
          [ex.id]
        );
      }
    }

    res.json({ exhibitions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/', requireAuth, requireAdmin, async (req, res) => {
  try {
    const {
      name, code, venue, city, country, hall_stall,
      start_date, end_date, status, description, salesperson_ids,
    } = req.body || {};

    if (!name || !name.trim() || !venue || !venue.trim() || !start_date || !end_date) {
      return res.status(400).json({ error: 'Name, venue, start date, and end date are required' });
    }
    if (!isValidDateStr(start_date) || !isValidDateStr(end_date) || start_date > end_date) {
      return res.status(400).json({ error: 'Invalid exhibition date range: start date must be on or before end date' });
    }
    const finalStatus = status || 'active';
    if (!VALID_STATUSES.has(finalStatus)) {
      return res.status(400).json({ error: 'Status must be active, upcoming, completed, or cancelled' });
    }

    const exCode = (code || `EXH-${Date.now().toString(36).toUpperCase()}`).trim().toUpperCase();
    const result = await db.run(
      `INSERT INTO exhibitions (name, code, venue, city, country, hall_stall, start_date, end_date, status, description)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        name.trim(),
        exCode,
        venue.trim(),
        (city || '').trim(),
        (country || '').trim(),
        (hall_stall || '').trim(),
        start_date,
        end_date,
        finalStatus,
        (description || '').trim(),
      ]
    );

    if (Array.isArray(salesperson_ids)) {
      for (const uid of [...new Set(salesperson_ids.map(Number))]) {
        const sp = await db.get("SELECT id FROM users WHERE id = ? AND role = 'salesperson'", [uid]);
        if (sp) {
          await db.run('INSERT INTO exhibition_salespeople (exhibition_id, user_id) VALUES (?, ?)', [result.lastInsertRowid, uid]);
        }
      }
    }

    await logActivity({
      actorUserId: req.user.id,
      entityType: 'exhibition',
      entityId: result.lastInsertRowid,
      action: 'exhibition.create',
      details: { code: exCode, name: name.trim() },
      ipAddress: req.ip || '',
    });

    const created = await db.get('SELECT * FROM exhibitions WHERE id = ?', [result.lastInsertRowid]);
    res.status(201).json({ exhibition: created });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.put('/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid exhibition ID' });
    }
    const existing = await db.get('SELECT * FROM exhibitions WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'Exhibition not found' });

    const {
      name, code, venue, city, country, hall_stall,
      start_date, end_date, status, description, salesperson_ids,
    } = req.body || {};

    const nextStart = start_date ?? existing.start_date;
    const nextEnd = end_date ?? existing.end_date;
    if (!isValidDateStr(nextStart) || !isValidDateStr(nextEnd) || nextStart > nextEnd) {
      return res.status(400).json({ error: 'Invalid exhibition date range: start date must be on or before end date' });
    }
    const nextStatus = status ?? existing.status;
    if (!VALID_STATUSES.has(nextStatus)) {
      return res.status(400).json({ error: 'Status must be active, upcoming, completed, or cancelled' });
    }

    await db.run(
      `UPDATE exhibitions
       SET name = ?, code = ?, venue = ?, city = ?, country = ?, hall_stall = ?,
           start_date = ?, end_date = ?, status = ?, description = ?
       WHERE id = ?`,
      [
        (name ?? existing.name).trim(),
        (code ?? existing.code).trim().toUpperCase(),
        (venue ?? existing.venue).trim(),
        (city ?? existing.city).trim(),
        (country ?? existing.country ?? '').trim(),
        (hall_stall ?? existing.hall_stall ?? '').trim(),
        nextStart,
        nextEnd,
        nextStatus,
        (description ?? existing.description).trim(),
        id,
      ]
    );

    if (Array.isArray(salesperson_ids)) {
      await db.run('DELETE FROM exhibition_salespeople WHERE exhibition_id = ?', [id]);
      for (const uid of [...new Set(salesperson_ids.map(Number))]) {
        const sp = await db.get("SELECT id FROM users WHERE id = ? AND role = 'salesperson'", [uid]);
        if (sp) {
          await db.run('INSERT INTO exhibition_salespeople (exhibition_id, user_id) VALUES (?, ?)', [id, uid]);
        }
      }
    }

    await logActivity({
      actorUserId: req.user.id,
      entityType: 'exhibition',
      entityId: id,
      action: 'exhibition.update',
      details: { status: nextStatus },
      ipAddress: req.ip || '',
    });

    const updated = await db.get('SELECT * FROM exhibitions WHERE id = ?', [id]);
    res.json({ exhibition: updated });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.patch('/:id/archive', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = await db.get('SELECT * FROM exhibitions WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'Exhibition not found' });

    const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await db.run("UPDATE exhibitions SET archived_at = ?, status = 'completed' WHERE id = ?", [nowStr, id]);
    await logActivity({
      actorUserId: req.user.id,
      entityType: 'exhibition',
      entityId: id,
      action: 'exhibition.archive',
      ipAddress: req.ip || '',
    });
    res.json({ id, archived_at: nowStr });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const countRow = await db.get('SELECT COUNT(*) AS cnt FROM enquiries WHERE exhibition_id = ?', [id]);
    if (countRow && countRow.cnt > 0) {
      return res.status(400).json({ error: 'Cannot delete exhibition that already has enquiries. Archive or mark it completed instead.' });
    }
    await db.run('DELETE FROM exhibitions WHERE id = ?', [id]);
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
