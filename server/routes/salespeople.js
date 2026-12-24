const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { logActivity } = require('../utils/activity');
const { syncMainExhibition } = require('../utils/assignments');
const { EMAIL_FORMAT_RE, InputError, text, textOr, passwordProblem, isUniqueViolation } = require('../utils/validate');


const router = express.Router();
const USERNAME_RE = /^[a-z0-9._-]{3,60}$/;

// Sign-in accepts a username or an email, so neither may match the other field of another account.
async function checkIdentityCollision({ username, email, excludeId = 0 }) {
  const clash = await db.get(
    'SELECT id FROM users WHERE id != ? AND (LOWER(email) = ? OR LOWER(username) = ?) LIMIT 1',
    [excludeId, username, email]
  );
  if (clash) throw new InputError('Username or email already exists', 409);
}

function validateIdentity({ email, username }) {
  if (!EMAIL_FORMAT_RE.test(email)) throw new InputError('Please provide a valid email address');
  if (!USERNAME_RE.test(username)) {
    throw new InputError('Username must be 3-60 characters: letters, numbers, dot, dash or underscore');
  }
}

async function validExhibitionIds(ids) {
  const out = [];
  for (const exId of [...new Set(ids.map(Number))]) {
    if (!Number.isInteger(exId) || exId <= 0) throw new InputError('Invalid exhibition ID');
    const ex = await db.get('SELECT id FROM exhibitions WHERE id = ?', [exId]);
    if (!ex) throw new InputError(`Exhibition ${exId} does not exist`);
    out.push(exId);
  }
  return out;
}

router.get('/', requireAuth, requireAdmin, async (req, res) => {
  try {
    const todayStr = new Date().toISOString().slice(0, 10);
    const users = await db.query(
      `SELECT u.id, u.name, u.email, u.username, u.phone, u.role, u.is_active,
              u.assigned_exhibition_id, u.last_login_at, u.created_at,
              e.name AS assigned_exhibition_name,
              (SELECT COUNT(*) FROM enquiries en WHERE en.salesperson_id = u.id) AS total_enquiries,
              (SELECT COUNT(*) FROM enquiries en WHERE en.salesperson_id = u.id AND substr(en.created_at, 1, 10) = ?) AS today_enquiries
       FROM users u
       LEFT JOIN exhibitions e ON e.id = u.assigned_exhibition_id
       WHERE u.role = 'salesperson'
       ORDER BY u.created_at DESC, u.id DESC`,
      [todayStr]
    );

    for (const sp of users) {
      sp.exhibitions = await db.query(
        `SELECT e.id, e.name, e.status FROM exhibition_salespeople es
         JOIN exhibitions e ON e.id = es.exhibition_id
         WHERE es.user_id = ? AND e.archived_at IS NULL
         ORDER BY e.id`,
        [sp.id]
      );
    }

    res.json({ salespeople: users });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid salesperson ID' });
    }
    const todayStr = new Date().toISOString().slice(0, 10);
    const sp = await db.get(
      `SELECT id, name, email, username, phone, role, is_active, assigned_exhibition_id, last_login_at, created_at
       FROM users WHERE id = ? AND role = 'salesperson'`,
      [id]
    );
    if (!sp) return res.status(404).json({ error: 'Salesperson not found' });

    const exhibitions = await db.query(
      `SELECT DISTINCT e.id, e.name, e.code, e.city, e.status
       FROM exhibitions e
       LEFT JOIN exhibition_salespeople es ON es.exhibition_id = e.id
       WHERE (es.user_id = ? OR e.id = ?) AND e.archived_at IS NULL
       ORDER BY e.id`,
      [id, sp.assigned_exhibition_id || 0]
    );

    const perf = await db.get(
      `SELECT COUNT(*) AS total_enquiries,
              SUM(CASE WHEN substr(created_at, 1, 10) = ? THEN 1 ELSE 0 END) AS today_enquiries,
              SUM(CASE WHEN scan_method = 'qr' THEN 1 ELSE 0 END) AS qr_count,
              SUM(CASE WHEN scan_method = 'ocr' THEN 1 ELSE 0 END) AS ocr_count,
              SUM(CASE WHEN scan_method = 'manual' THEN 1 ELSE 0 END) AS manual_count,
              SUM(CASE WHEN status IN ('qualified', 'closed') THEN 1 ELSE 0 END) AS qualified_count
       FROM enquiries WHERE salesperson_id = ?`,
      [todayStr, id]
    );

    const recentEnquiries = await db.query(
      `SELECT en.id, en.enquiry_code, en.company_name, en.contact_name, en.status, en.scan_method, en.created_at,
              ex.name AS exhibition_name
       FROM enquiries en
       JOIN exhibitions ex ON ex.id = en.exhibition_id
       WHERE en.salesperson_id = ?
       ORDER BY en.created_at DESC, en.id DESC LIMIT 10`,
      [id]
    );

    const activity = await db.query(
      `SELECT id, entity_type, entity_id, action, details_json, ip_address, created_at
       FROM activity_logs
       WHERE actor_user_id = ?
       ORDER BY created_at DESC, id DESC LIMIT 15`,
      [id]
    );

    res.json({
      salesperson: {
        ...sp,
        exhibitions,
        performance: {
          total_enquiries: Number(perf?.total_enquiries || 0),
          today_enquiries: Number(perf?.today_enquiries || 0),
          qr_count: Number(perf?.qr_count || 0),
          ocr_count: Number(perf?.ocr_count || 0),
          manual_count: Number(perf?.manual_count || 0),
          qualified_count: Number(perf?.qualified_count || 0),
        },
        recentEnquiries,
        activity,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { assigned_exhibition_id, exhibition_ids, is_active, password } = req.body || {};
    if (!req.body?.name || !req.body?.email || !req.body?.username || !password) {
      return res.status(400).json({ error: 'Name, email, username, and password are required' });
    }
    const name = text(req.body.name, 'Name', { max: 120, required: true });
    const email = text(req.body.email, 'Email', { max: 254, required: true }).toLowerCase();
    const username = text(req.body.username, 'Username', { max: 60, required: true }).toLowerCase();
    const phone = text(req.body.phone, 'Phone', { max: 32 });
    validateIdentity({ email, username });
    const pwIssue = passwordProblem(password);
    if (pwIssue) return res.status(400).json({ error: pwIssue });
    await checkIdentityCollision({ username, email });

    const hash = await bcrypt.hash(password, 10);
    const primaryExId = assigned_exhibition_id ? Number(assigned_exhibition_id) : (Array.isArray(exhibition_ids) && exhibition_ids[0] ? Number(exhibition_ids[0]) : null);
    const exList = await validExhibitionIds(
      Array.isArray(exhibition_ids) && exhibition_ids.length ? exhibition_ids : (primaryExId ? [primaryExId] : [])
    );
    if (primaryExId && !exList.includes(primaryExId)) await validExhibitionIds([primaryExId]);

    const result = await db.run(
      `INSERT INTO users (name, email, username, password_hash, phone, role, is_active, assigned_exhibition_id)
       VALUES (?, ?, ?, ?, ?, 'salesperson', ?, ?)`,
      [
        name,
        email,
        username,
        hash,
        phone,
        is_active === false ? 0 : 1,
        primaryExId,
      ]
    );

    const userId = result.lastInsertRowid;
    for (const exId of exList) {
      await db.run('INSERT INTO exhibition_salespeople (exhibition_id, user_id) VALUES (?, ?)', [exId, userId]);
    }
    await syncMainExhibition(userId, { keepMain: true });

    await logActivity({
      actorUserId: req.user.id,
      entityType: 'user',
      entityId: userId,
      action: 'salesperson.create',
      details: { username },
      ipAddress: req.ip || '',
    });

    const created = await db.get(
      'SELECT id, name, email, username, phone, role, is_active, assigned_exhibition_id, created_at FROM users WHERE id = ?',
      [userId]
    );
    res.status(201).json({ salesperson: created });
  } catch (err) {
    if (err instanceof InputError) return res.status(err.status).json({ error: err.message });
    if (isUniqueViolation(err)) {
      return res.status(409).json({ error: 'Username or email already exists' });
    }
    res.status(400).json({ error: err.message });
  }
});

router.put('/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = await db.get("SELECT * FROM users WHERE id = ? AND role = 'salesperson'", [id]);
    if (!existing) return res.status(404).json({ error: 'Salesperson not found' });

    const { password, assigned_exhibition_id, exhibition_ids, is_active } = req.body || {};
    const name = textOr(req.body?.name, existing.name, 'Name', { max: 120, required: true });
    const email = textOr(req.body?.email, existing.email, 'Email', { max: 254, required: true }).toLowerCase();
    const username = textOr(req.body?.username, existing.username, 'Username', { max: 60, required: true }).toLowerCase();
    const phone = textOr(req.body?.phone, existing.phone, 'Phone', { max: 32 });
    if (req.body?.email !== undefined || req.body?.username !== undefined) {
      validateIdentity({ email, username });
      await checkIdentityCollision({ username, email, excludeId: id });
    }
    const newPassword = typeof password === 'string' && password.trim() ? password.trim() : '';
    if (password !== undefined && password !== null && typeof password !== 'string') {
      return res.status(400).json({ error: 'Password must be text' });
    }
    if (newPassword) {
      const pwIssue = passwordProblem(newPassword);
      if (pwIssue) return res.status(400).json({ error: pwIssue });
    }
    const passwordHash = newPassword ? await bcrypt.hash(newPassword, 10) : existing.password_hash;
    const exList = Array.isArray(exhibition_ids) ? await validExhibitionIds(exhibition_ids) : null;

    const primaryExId = assigned_exhibition_id !== undefined
      ? (assigned_exhibition_id ? Number(assigned_exhibition_id) : null)
      : (Array.isArray(exhibition_ids) && exhibition_ids[0] ? Number(exhibition_ids[0]) : existing.assigned_exhibition_id);

    const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await db.run(
      `UPDATE users
       SET name = ?, email = ?, username = ?, password_hash = ?, phone = ?, is_active = ?, assigned_exhibition_id = ?, updated_at = ?
       WHERE id = ?`,
      [
        name,
        email,
        username,
        passwordHash,
        phone,
        is_active === undefined ? existing.is_active : (is_active ? 1 : 0),
        primaryExId,
        nowStr,
        id,
      ]
    );

    // A password reset by the admin signs the rep out everywhere, so an old or stolen session ends with it.
    if (newPassword) {
      await db.run('UPDATE authentication_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', [nowStr, id]);
    }

    if (exList) {
      await db.run('DELETE FROM exhibition_salespeople WHERE user_id = ?', [id]);
      for (const exId of exList) {
        await db.run('INSERT INTO exhibition_salespeople (exhibition_id, user_id) VALUES (?, ?)', [exId, id]);
      }
    }
    // A main exhibition sent with the salesperson joins their list; one left over from before does not.
    await syncMainExhibition(id, { keepMain: assigned_exhibition_id !== undefined && assigned_exhibition_id !== null && assigned_exhibition_id !== '' });

    await logActivity({
      actorUserId: req.user.id,
      entityType: 'user',
      entityId: id,
      action: 'salesperson.update',
      ipAddress: req.ip || '',
    });

    const updated = await db.get(
      'SELECT id, name, email, username, phone, role, is_active, assigned_exhibition_id, last_login_at, created_at FROM users WHERE id = ?',
      [id]
    );
    res.json({ salesperson: updated });
  } catch (err) {
    if (err instanceof InputError) return res.status(err.status).json({ error: err.message });
    if (isUniqueViolation(err)) return res.status(409).json({ error: 'Username or email already exists' });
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
    if (!nextState) {
      // Their conversations move to Unassigned, where admins see and hand them on.
      await db.run('UPDATE conversations SET assignee_id = NULL WHERE assignee_id = ?', [id]);
    }
    await logActivity({
      actorUserId: req.user.id,
      entityType: 'user',
      entityId: id,
      action: nextState ? 'salesperson.activate' : 'salesperson.deactivate',
      ipAddress: req.ip || '',
    });
    res.json({ id, is_active: nextState });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
