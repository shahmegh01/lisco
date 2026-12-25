const express = require('express');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { logActivity } = require('../utils/activity');
const { syncMainExhibition } = require('../utils/assignments');
const { InputError, text, textOr, isRealDate, isUniqueViolation } = require('../utils/validate');

const router = express.Router();
const VALID_STATUSES = new Set(['active', 'upcoming', 'completed', 'cancelled']);

// A real calendar day: 2026-02-31 matches the pattern but is not a date.
function isValidDateStr(s) {
  return isRealDate(s);
}

// '' or null means "use the default welcome message".
async function welcomeTemplateId(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0 || !(await db.get('SELECT id FROM welcome_templates WHERE id = ?', [id]))) {
    throw new InputError('Choose a welcome message from the list');
  }
  return id;
}

async function emailTemplateId(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0 || !(await db.get('SELECT id FROM email_templates WHERE id = ?', [id]))) {
    throw new InputError('Choose a welcome email from the list');
  }
  return id;
}

// On/off switch: true/false, 1/0 or 'true'/'false'. undefined keeps the current value.
function switchValue(value, label) {
  if (value === undefined) return undefined;
  if ([true, 1, '1', 'true'].includes(value)) return 1;
  if ([false, 0, '0', 'false'].includes(value)) return 0;
  throw new InputError(`${label} must be on or off`);
}

// The code an exhibition gets when none is typed (on create, or when an edit finds none at all).
function newExhibitionCode() {
  return `EXH-${Date.now().toString(36).toUpperCase()}`;
}

const nowStr = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

// ?includeArchived=1 (or true) and similar switches in the address.
const isOn = (value) => typeof value === 'string' && ['1', 'true', 'yes'].includes(value.toLowerCase());

// Unexpected failures are logged; the person gets a plain message, never the database's words.
function serverError(res, err, message) {
  console.error('[exhibitions]', message, err);
  return res.status(500).json({ error: message });
}

function exhibitionError(res, err) {
  if (err instanceof InputError) return res.status(err.status).json({ error: err.message });
  if (isUniqueViolation(err)) return res.status(409).json({ error: 'An exhibition with this code already exists' });
  return serverError(res, err, 'Could not save the exhibition. Please try again.');
}

// Archived exhibitions are listed for the admin only, when asked: ?includeArchived=1 lists them
// after the others, ?archivedOnly=1 lists just them. Every row says whether it is archived.
router.get('/', requireAuth, async (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin';
    const archivedOnly = isAdmin && isOn(req.query.archivedOnly);
    const includeArchived = isAdmin && (archivedOnly || isOn(req.query.includeArchived));
    let sql = `
      SELECT e.*, wt.label AS welcome_template_label, et.label AS email_template_label,
        (SELECT COUNT(*) FROM enquiries en WHERE en.exhibition_id = e.id) AS enquiry_count,
        (SELECT COUNT(*) FROM exhibition_salespeople es WHERE es.exhibition_id = e.id) AS salesperson_count
      FROM exhibitions e
      LEFT JOIN welcome_templates wt ON wt.id = e.welcome_template_id
      LEFT JOIN email_templates et ON et.id = e.email_template_id
      WHERE 1=1
    `;
    const params = [];

    if (archivedOnly) {
      sql += ' AND e.archived_at IS NOT NULL';
    } else if (!includeArchived) {
      sql += ' AND e.archived_at IS NULL';
    }
    if (!isAdmin) {
      sql += ` AND (
        e.id = ? OR EXISTS (SELECT 1 FROM exhibition_salespeople es WHERE es.exhibition_id = e.id AND es.user_id = ?)
      )`;
      params.push(req.user.assigned_exhibition_id || 0, req.user.id);
    }

    sql += ` ORDER BY CASE WHEN e.archived_at IS NULL THEN 0 ELSE 1 END,
      CASE WHEN e.status = 'active' THEN 0 WHEN e.status = 'upcoming' THEN 1 ELSE 2 END, e.start_date DESC, e.id DESC`;
    const exhibitions = (await db.query(sql, params)).map((e) => ({ ...e, archived: Boolean(e.archived_at) }));

    if (req.user.role === 'admin') {
      for (const ex of exhibitions) {
        ex.salespeople = await db.query(
          `SELECT u.id, u.name, u.username, u.is_active
           FROM exhibition_salespeople es
           JOIN users u ON u.id = es.user_id
           WHERE es.exhibition_id = ?
           ORDER BY u.id`,
          [ex.id]
        );
      }
    }

    res.json({ exhibitions });
  } catch (err) {
    serverError(res, err, 'Could not load the exhibitions. Please try again.');
  }
});

router.post('/', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { start_date, end_date, status, salesperson_ids } = req.body || {};
    const b = req.body || {};
    if (!b.name || !b.venue || !start_date || !end_date) {
      return res.status(400).json({ error: 'Name, venue, start date, and end date are required' });
    }
    const name = text(b.name, 'Name', { max: 160, required: true });
    const venue = text(b.venue, 'Venue', { max: 200, required: true });
    const code = text(b.code, 'Code', { max: 40 });
    const city = text(b.city, 'City', { max: 80 });
    const country = text(b.country, 'Country', { max: 80 });
    const hall_stall = text(b.hall_stall, 'Hall / stall', { max: 80 });
    const description = text(b.description, 'Description', { max: 2000 });
    if (!isValidDateStr(start_date) || !isValidDateStr(end_date) || start_date > end_date) {
      return res.status(400).json({ error: 'Invalid exhibition date range: start date must be on or before end date' });
    }
    const finalStatus = status || 'active';
    if (!VALID_STATUSES.has(finalStatus)) {
      return res.status(400).json({ error: 'Status must be active, upcoming, completed, or cancelled' });
    }

    const welcomeId = (await welcomeTemplateId(b.welcome_template_id)) ?? null;
    const emailId = (await emailTemplateId(b.email_template_id)) ?? null;
    const waOn = switchValue(b.wa_welcome_enabled, 'WhatsApp welcome') ?? 1;
    const emailOn = switchValue(b.email_welcome_enabled, 'Welcome email') ?? 1;
    const exCode = (code || newExhibitionCode()).toUpperCase();
    const result = await db.run(
      `INSERT INTO exhibitions (name, code, venue, city, country, hall_stall, start_date, end_date, status, description, welcome_template_id, email_template_id, wa_welcome_enabled, email_welcome_enabled)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        name,
        exCode,
        venue,
        city,
        country,
        hall_stall,
        start_date,
        end_date,
        finalStatus,
        description,
        welcomeId,
        emailId,
        waOn,
        emailOn,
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
      details: { code: exCode, name },
      ipAddress: req.ip || '',
    });

    const created = await db.get('SELECT * FROM exhibitions WHERE id = ?', [result.lastInsertRowid]);
    res.status(201).json({ exhibition: created });
  } catch (err) {
    exhibitionError(res, err);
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

    const { start_date, end_date, status, salesperson_ids } = req.body || {};
    const b = req.body || {};
    const name = textOr(b.name, existing.name, 'Name', { max: 160, required: true });
    const venue = textOr(b.venue, existing.venue, 'Venue', { max: 200, required: true });
    // Code is optional on the form: an emptied box keeps the exhibition's code (and one that has
    // none gets one the way create makes it), instead of refusing the edit.
    const code = (textOr(b.code, existing.code, 'Code', { max: 40 }) || existing.code || newExhibitionCode()).toUpperCase();
    const city = textOr(b.city, existing.city, 'City', { max: 80 });
    const country = textOr(b.country, existing.country, 'Country', { max: 80 });
    const hall_stall = textOr(b.hall_stall, existing.hall_stall, 'Hall / stall', { max: 80 });
    const description = textOr(b.description, existing.description, 'Description', { max: 2000 });

    const nextStart = start_date ?? existing.start_date;
    const nextEnd = end_date ?? existing.end_date;
    if (!isValidDateStr(nextStart) || !isValidDateStr(nextEnd) || nextStart > nextEnd) {
      return res.status(400).json({ error: 'Invalid exhibition date range: start date must be on or before end date' });
    }
    const nextStatus = status ?? existing.status;
    if (!VALID_STATUSES.has(nextStatus)) {
      return res.status(400).json({ error: 'Status must be active, upcoming, completed, or cancelled' });
    }

    const nextWelcome = await welcomeTemplateId(b.welcome_template_id);
    const nextEmail = await emailTemplateId(b.email_template_id);
    const nextWaOn = switchValue(b.wa_welcome_enabled, 'WhatsApp welcome');
    const nextEmailOn = switchValue(b.email_welcome_enabled, 'Welcome email');
    await db.run(
      `UPDATE exhibitions
       SET name = ?, code = ?, venue = ?, city = ?, country = ?, hall_stall = ?,
           start_date = ?, end_date = ?, status = ?, description = ?, welcome_template_id = ?, email_template_id = ?,
           wa_welcome_enabled = ?, email_welcome_enabled = ?
       WHERE id = ?`,
      [
        name,
        code,
        venue,
        city,
        country,
        hall_stall,
        nextStart,
        nextEnd,
        nextStatus,
        description,
        nextWelcome === undefined ? existing.welcome_template_id : nextWelcome,
        nextEmail === undefined ? existing.email_template_id : nextEmail,
        nextWaOn === undefined ? Number(existing.wa_welcome_enabled ?? 1) : nextWaOn,
        nextEmailOn === undefined ? Number(existing.email_welcome_enabled ?? 1) : nextEmailOn,
        id,
      ]
    );

    if (Array.isArray(salesperson_ids)) {
      const before = await db.query('SELECT user_id FROM exhibition_salespeople WHERE exhibition_id = ?', [id]);
      await db.run('DELETE FROM exhibition_salespeople WHERE exhibition_id = ?', [id]);
      for (const uid of [...new Set(salesperson_ids.map(Number))]) {
        const sp = await db.get("SELECT id FROM users WHERE id = ? AND role = 'salesperson'", [uid]);
        if (sp) {
          await db.run('INSERT INTO exhibition_salespeople (exhibition_id, user_id) VALUES (?, ?)', [id, uid]);
        }
      }
      // Someone taken off this exhibition loses it as their main exhibition too, and with it access.
      for (const r of before) await syncMainExhibition(r.user_id);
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
    exhibitionError(res, err);
  }
});

async function findExhibition(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Invalid exhibition ID' });
    return null;
  }
  const existing = await db.get('SELECT * FROM exhibitions WHERE id = ?', [id]);
  if (!existing) res.status(404).json({ error: 'Exhibition not found' });
  return existing || null;
}

// Archiving takes an exhibition out of the lists and the stall app. Its own status is kept (a
// cancelled fair stays cancelled) and its enquiries stay in the reports. Archiving one that is
// already archived keeps the first date.
router.patch('/:id/archive', requireAuth, requireAdmin, async (req, res) => {
  try {
    const existing = await findExhibition(req, res);
    if (!existing) return undefined;
    const id = Number(existing.id);
    if (!existing.archived_at) {
      await db.run('UPDATE exhibitions SET archived_at = ? WHERE id = ? AND archived_at IS NULL', [nowStr(), id]);
      await logActivity({
        actorUserId: req.user.id,
        entityType: 'exhibition',
        entityId: id,
        action: 'exhibition.archive',
        details: { status: existing.status },
        ipAddress: req.ip || '',
      });
    }
    const exhibition = await db.get('SELECT * FROM exhibitions WHERE id = ?', [id]);
    return res.json({ id, archived_at: exhibition.archived_at, exhibition: { ...exhibition, archived: true } });
  } catch (err) {
    return serverError(res, err, 'Could not archive the exhibition. Please try again.');
  }
});

// Brings an archived exhibition back into the lists, with the status it had. Restoring one that is
// not archived changes nothing.
router.post('/:id/restore', requireAuth, requireAdmin, async (req, res) => {
  try {
    const existing = await findExhibition(req, res);
    if (!existing) return undefined;
    const id = Number(existing.id);
    if (existing.archived_at) {
      await db.run('UPDATE exhibitions SET archived_at = NULL WHERE id = ?', [id]);
      await logActivity({
        actorUserId: req.user.id,
        entityType: 'exhibition',
        entityId: id,
        action: 'exhibition.restore',
        details: { status: existing.status, archived_at: existing.archived_at },
        ipAddress: req.ip || '',
      });
    }
    const exhibition = await db.get('SELECT * FROM exhibitions WHERE id = ?', [id]);
    return res.json({ id, archived_at: null, exhibition: { ...exhibition, archived: false } });
  } catch (err) {
    return serverError(res, err, 'Could not restore the exhibition. Please try again.');
  }
});

router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const existing = await findExhibition(req, res);
    if (!existing) return undefined;
    const id = Number(existing.id);
    const countRow = await db.get('SELECT COUNT(*) AS cnt FROM enquiries WHERE exhibition_id = ?', [id]);
    if (countRow && countRow.cnt > 0) {
      return res.status(400).json({ error: 'Cannot delete exhibition that already has enquiries. Archive or mark it completed instead.' });
    }
    await db.run('DELETE FROM exhibitions WHERE id = ?', [id]);
    return res.json({ success: true });
  } catch (err) {
    return serverError(res, err, 'Could not delete the exhibition. Please try again.');
  }
});

module.exports = router;
