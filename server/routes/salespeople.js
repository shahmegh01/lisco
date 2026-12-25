const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { logActivity } = require('../utils/activity');
const { syncMainExhibition } = require('../utils/assignments');
const { EMAIL_FORMAT_RE, InputError, text, textOr, passwordProblem, isUniqueViolation } = require('../utils/validate');
const { phoneProblem, tidyPhone } = require('./auth');


const router = express.Router();
const USERNAME_RE = /^[a-z0-9._-]{3,60}$/;
const USERNAME_TAKEN = 'Another user already has this username.';
const EMAIL_TAKEN = 'Another user already has this email address.';

const nowText = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

// Sign-in accepts a username or an email, so a username or email may not match either field of
// another account. Each clash gets its own message.
async function checkIdentityCollision({ username, email, excludeId = 0 }) {
  const nameTaken = await db.get(
    'SELECT id FROM users WHERE id != ? AND (LOWER(username) = ? OR LOWER(email) = ?) LIMIT 1',
    [excludeId, username, username]
  );
  if (nameTaken) throw new InputError(USERNAME_TAKEN, 409);
  const emailTaken = await db.get(
    'SELECT id FROM users WHERE id != ? AND (LOWER(email) = ? OR LOWER(username) = ?) LIMIT 1',
    [excludeId, email, email]
  );
  if (emailTaken) throw new InputError(EMAIL_TAKEN, 409);
}

// Two saves at the same moment can still meet the database's own unique check. Which one it was is
// read from the constraint, never from the rest of the error, which also holds the value typed (an
// email such as username.desk@example.com must not read as a username clash).
//  - PostgreSQL names the constraint (database/schema.postgres.sql: UNIQUE (email), UNIQUE (username));
//  - SQLite says "UNIQUE constraint failed: users.email" (or users.username).
const TAKEN_BY_CONSTRAINT = { users_username_key: USERNAME_TAKEN, users_email_key: EMAIL_TAKEN };
function duplicateMessage(err) {
  const pg = TAKEN_BY_CONSTRAINT[String(err?.constraint || '')];
  if (pg) return pg;
  const sqlite = /UNIQUE constraint failed: (.*)$/m.exec(String(err?.message || ''));
  const columns = sqlite ? sqlite[1].split(',').map((s) => s.trim()) : [];
  if (columns.includes('users.username')) return USERNAME_TAKEN;
  if (columns.includes('users.email')) return EMAIL_TAKEN;
  return 'Another user already has this username or email address.';
}

// A pasted number often carries invisible marks (direction marks, zero-width spaces) and extra spaces.
// They are tidied away before the length is checked, as on "Your account" (tidyPhone), so both forms
// take the same numbers. Anything that is not text is left for text() to refuse.
const pastedPhone = (value) => (typeof value === 'string' ? tidyPhone(value) : value);

// The phone as typed (spaces tidied); a number that is not right is refused, not changed.
function checkedPhone(value) {
  const phone = tidyPhone(value);
  const problem = phoneProblem(phone);
  if (problem) throw new InputError(problem);
  return phone;
}

// A deactivated salesperson is signed out everywhere, so reactivating them later does not bring an old
// session (a lost or handed-back phone) back to life. Their conversations move to Unassigned, where
// admins see them and hand them on.
async function endSessions(userId, nowStr) {
  await db.run('UPDATE authentication_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', [nowStr, userId]);
}
async function endAccess(userId, nowStr) {
  await endSessions(userId, nowStr);
  await db.run('UPDATE conversations SET assignee_id = NULL WHERE assignee_id = ?', [userId]);
}
// Once a deactivation is saved, the sessions are ended once more. On PostgreSQL a sign-in can save its
// session while the deactivation is not yet committed and still read the account as active; this
// catches that session too, so it cannot come back when the salesperson is activated again. The
// deactivation itself is saved by then, so a failure here is only logged (an error would make the
// admin press Deactivate again, which activates).
async function endSessionsAgain(userId, nowStr) {
  try {
    await endSessions(userId, nowStr);
  } catch (err) {
    console.error('[salespeople] could not end the sessions again after deactivating:', err.message);
  }
}

// "Today" on the Salespeople page is the India calendar day (IST, UTC+5:30 all year), as in the
// reports, while times are stored in UTC as 'YYYY-MM-DD HH:MM:SS'. These are the stored times at
// which today begins and tomorrow begins in India.
const IST_OFFSET_MS = 330 * 60000;
const DAY_MS = 86400000;
function indiaToday(ms = Date.now()) {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
}
function dayStartUtc(day) {
  return new Date(Date.parse(`${day}T00:00:00Z`) - IST_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
}
function indiaTodayUtcBounds(ms = Date.now()) {
  const today = indiaToday(ms);
  const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
  return [dayStartUtc(today), dayStartUtc(tomorrow)];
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
    const [todayStart, tomorrowStart] = indiaTodayUtcBounds();
    const users = await db.query(
      `SELECT u.id, u.name, u.email, u.username, u.phone, u.role, u.is_active,
              u.assigned_exhibition_id, u.last_login_at, u.created_at,
              e.name AS assigned_exhibition_name,
              (SELECT COUNT(*) FROM enquiries en WHERE en.salesperson_id = u.id) AS total_enquiries,
              (SELECT COUNT(*) FROM enquiries en WHERE en.salesperson_id = u.id AND en.created_at >= ? AND en.created_at < ?) AS today_enquiries
       FROM users u
       LEFT JOIN exhibitions e ON e.id = u.assigned_exhibition_id
       WHERE u.role = 'salesperson'
       ORDER BY u.created_at DESC, u.id DESC`,
      [todayStart, tomorrowStart]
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
    const [todayStart, tomorrowStart] = indiaTodayUtcBounds();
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
              SUM(CASE WHEN created_at >= ? AND created_at < ? THEN 1 ELSE 0 END) AS today_enquiries,
              SUM(CASE WHEN scan_method = 'qr' THEN 1 ELSE 0 END) AS qr_count,
              SUM(CASE WHEN scan_method = 'ocr' THEN 1 ELSE 0 END) AS ocr_count,
              SUM(CASE WHEN scan_method = 'manual' THEN 1 ELSE 0 END) AS manual_count,
              SUM(CASE WHEN status IN ('qualified', 'closed') THEN 1 ELSE 0 END) AS qualified_count
       FROM enquiries WHERE salesperson_id = ?`,
      [todayStart, tomorrowStart, id]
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
    validateIdentity({ email, username });
    const phone = checkedPhone(text(pastedPhone(req.body.phone), 'Phone', { max: 32 }));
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
      return res.status(409).json({ error: duplicateMessage(err) });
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
    const identitySent = req.body?.email !== undefined || req.body?.username !== undefined;
    if (identitySent) validateIdentity({ email, username });
    // A number saved before these checks may stay as it is while other details change.
    const typedPhone = textOr(pastedPhone(req.body?.phone), existing.phone, 'Phone', { max: 32 });
    const phone = tidyPhone(typedPhone) === tidyPhone(existing.phone) ? tidyPhone(typedPhone) : checkedPhone(typedPhone);
    if (identitySent) await checkIdentityCollision({ username, email, excludeId: id });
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

    const nowStr = nowText();
    const nextActive = is_active === undefined ? existing.is_active : (is_active ? 1 : 0);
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
        nextActive,
        primaryExId,
        nowStr,
        id,
      ]
    );

    if (existing.is_active && !nextActive) {
      // Deactivated here: the same as the Deactivate button.
      await endAccess(id, nowStr);
      await endSessionsAgain(id, nowStr);
    } else if (newPassword) {
      // A password reset by the admin signs the rep out everywhere, so an old or stolen session ends with it.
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
    if (isUniqueViolation(err)) return res.status(409).json({ error: duplicateMessage(err) });
    res.status(400).json({ error: err.message });
  }
});

router.patch('/:id/toggle', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = await db.get("SELECT id, is_active FROM users WHERE id = ? AND role = 'salesperson'", [id]);
    if (!existing) return res.status(404).json({ error: 'Salesperson not found' });

    const nextState = existing.is_active ? 0 : 1;
    const nowStr = nowText();
    await db.transaction(async () => {
      await db.run('UPDATE users SET is_active = ?, updated_at = ? WHERE id = ?', [nextState, nowStr, id]);
      if (!nextState) await endAccess(id, nowStr);
    });
    if (!nextState) await endSessionsAgain(id, nowStr);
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
