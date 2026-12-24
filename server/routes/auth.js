const crypto = require('node:crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../db');
const config = require('../config');
const { requireAuth } = require('../middleware/auth');
const { logActivity } = require('../utils/activity');

const router = express.Router();

const loginAttempts = new Map();
const RATE_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILED_ATTEMPTS = Number(process.env.AUTH_MAX_ATTEMPTS || 20);

function checkRateLimit(ip) {
  const now = Date.now();
  const list = (loginAttempts.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  loginAttempts.set(ip, list);
  return list.length < MAX_FAILED_ATTEMPTS;
}

function recordFailedAttempt(ip) {
  const now = Date.now();
  const list = (loginAttempts.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  list.push(now);
  loginAttempts.set(ip, list);
}

function clearAttempts(ip) {
  loginAttempts.delete(ip);
}

// Wrong current passwords on change-password are counted per account, so a borrowed or stolen
// session cannot be used to guess the password behind it.
const changePwFailures = new Map();
const MAX_CHANGE_PW_FAILURES = 10;
function changePwFailuresFor(userId) {
  const now = Date.now();
  const list = (changePwFailures.get(userId) || []).filter((t) => now - t < RATE_WINDOW_MS);
  changePwFailures.set(userId, list);
  return list;
}

async function getUserExhibitions(user) {
  if (user.role === 'admin') {
    return db.query('SELECT * FROM exhibitions WHERE archived_at IS NULL ORDER BY start_date DESC, id DESC');
  }
  // Strictly enforce exhibition-level assignment for salespeople (no unassigned fallback)
  return db.query(
    `SELECT e.* FROM exhibitions e
     WHERE (e.id = ? OR EXISTS (SELECT 1 FROM exhibition_salespeople es WHERE es.exhibition_id = e.id AND es.user_id = ?))
       AND e.archived_at IS NULL
       AND e.status IN ('active', 'upcoming')
     ORDER BY CASE WHEN e.status = 'active' THEN 0 ELSE 1 END, e.start_date DESC, e.id DESC`,
    [user.assigned_exhibition_id || 0, user.id]
  );
}

async function isSalespersonAssignedToExhibition(userId, assignedExId, exhibitionId) {
  if (Number(assignedExId) === Number(exhibitionId)) return true;
  const row = await db.get(
    'SELECT 1 AS ok FROM exhibition_salespeople WHERE exhibition_id = ? AND user_id = ? LIMIT 1',
    [exhibitionId, userId]
  );
  return Boolean(row);
}

router.post('/login', async (req, res) => {
  try {
    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    if (!checkRateLimit(clientIp)) {
      return res.status(429).json({ error: 'Too many failed login attempts. Please try again later.' });
    }

    const { identifier, username, email, password } = req.body || {};
    const rawKey = identifier || username || email || '';
    if (typeof rawKey !== 'string' || (password !== undefined && typeof password !== 'string')) {
      return res.status(400).json({ error: 'Username/email and password must be text' });
    }
    if (rawKey.length > 254 || (password && password.length > 200)) {
      return res.status(400).json({ error: 'Username/email or password is too long' });
    }
    const loginKey = rawKey.trim();
    if (!loginKey || !password) {
      return res.status(400).json({ error: 'Username/email and password are required' });
    }

    const user = await db.get(
      'SELECT * FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?) LIMIT 1',
      [loginKey, loginKey]
    );

    if (!user) {
      recordFailedAttempt(clientIp);
      return res.status(401).json({ error: 'Invalid login credentials' });
    }
    if (!user.is_active) {
      recordFailedAttempt(clientIp);
      return res.status(403).json({ error: 'Your account has been deactivated by the Admin' });
    }

    const match = await bcrypt.compare(password, user.password_hash);
    if (!match) {
      recordFailedAttempt(clientIp);
      return res.status(401).json({ error: 'Invalid login credentials' });
    }
    clearAttempts(clientIp);

    const jti = crypto.randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
    const nowStr = now.toISOString().slice(0, 19).replace('T', ' ');

    await db.run(
      `INSERT INTO authentication_sessions (jti, user_id, ip_address, user_agent, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [jti, user.id, clientIp, String(req.headers['user-agent'] || '').slice(0, 250), expiresAt, nowStr]
    );
    await db.run('UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?', [nowStr, nowStr, user.id]);
    await logActivity({
      actorUserId: user.id,
      entityType: 'user',
      entityId: user.id,
      action: 'auth.login',
      ipAddress: clientIp,
    });

    const token = jwt.sign(
      { id: user.id, role: user.role, username: user.username, jti },
      config.jwtSecret,
      { expiresIn: '24h' }
    );

    const exhibitions = await getUserExhibitions(user);
    const companyRow = await db.get("SELECT setting_value FROM app_settings WHERE setting_key = 'company_name'");

    res.json({
      token,
      companyName: companyRow ? companyRow.setting_value : config.companyName,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        username: user.username,
        phone: user.phone,
        role: user.role,
        assigned_exhibition_id: user.assigned_exhibition_id,
        last_login_at: nowStr,
        must_change_password: Number(user.must_change_password || 0) === 1,
      },
      exhibitions,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/change-password', requireAuth, async (req, res) => {
  try {
    const current = typeof req.body?.current_password === 'string' ? req.body.current_password : '';
    const next = typeof req.body?.new_password === 'string' ? req.body.new_password : '';
    if (!current || !next) {
      return res.status(400).json({ error: 'Current and new password are required' });
    }
    if (next.length < 10) {
      return res.status(400).json({ error: 'The new password needs at least 10 characters' });
    }
    if (next.length > 200) {
      return res.status(400).json({ error: 'The new password is too long (max 200 characters)' });
    }
    if (!/[A-Za-z]/.test(next) || !/[0-9]/.test(next)) {
      return res.status(400).json({ error: 'The new password needs at least one letter and one number' });
    }
    if (next === current) {
      return res.status(400).json({ error: 'The new password must be different from the current one' });
    }

    if (changePwFailuresFor(req.user.id).length >= MAX_CHANGE_PW_FAILURES) {
      return res.status(429).json({ error: 'Too many incorrect attempts. Please try again later.' });
    }
    const row = await db.get('SELECT id, password_hash FROM users WHERE id = ?', [req.user.id]);
    if (!row) return res.status(404).json({ error: 'Account not found' });
    const match = await bcrypt.compare(current, row.password_hash);
    if (!match) {
      changePwFailuresFor(req.user.id).push(Date.now());
      return res.status(401).json({ error: 'The current password is incorrect' });
    }
    changePwFailures.delete(req.user.id);

    const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const hash = await bcrypt.hash(next, 10);
    await db.run(
      'UPDATE users SET password_hash = ?, must_change_password = 0, password_changed_at = ?, updated_at = ? WHERE id = ?',
      [hash, nowStr, nowStr, req.user.id]
    );
    await logActivity({
      actorUserId: req.user.id,
      entityType: 'user',
      entityId: req.user.id,
      action: 'auth.password_change',
      ipAddress: req.ip || '',
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/logout', requireAuth, async (req, res) => {
  try {
    const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await db.run('UPDATE authentication_sessions SET revoked_at = ? WHERE jti = ?', [nowStr, req.authJti]);
    await logActivity({
      actorUserId: req.user.id,
      entityType: 'user',
      entityId: req.user.id,
      action: 'auth.logout',
      ipAddress: req.ip || '',
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/me', requireAuth, async (req, res) => {
  try {
    const exhibitions = await getUserExhibitions(req.user);
    const companyRow = await db.get("SELECT setting_value FROM app_settings WHERE setting_key = 'company_name'");
    const extra = await db.get('SELECT created_at, password_changed_at FROM users WHERE id = ?', [req.user.id]);
    res.json({
      companyName: companyRow ? companyRow.setting_value : config.companyName,
      user: { ...req.user, created_at: extra?.created_at || null, password_changed_at: extra?.password_changed_at || null },
      exhibitions,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Your own name, email and phone (the profile page). Username and role are not changed here.
const PROFILE_EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
router.put('/me', requireAuth, async (req, res) => {
  try {
    const name = String(req.body?.name ?? '').replace(/\s+/g, ' ').trim();
    const email = String(req.body?.email ?? '').trim().toLowerCase();
    const phone = String(req.body?.phone ?? '').replace(/[^\d+ -]/g, '').trim();
    if (name.length < 2 || name.length > 80) return res.status(400).json({ error: 'Enter your name (2 to 80 characters)' });
    if (!PROFILE_EMAIL_RE.test(email) || email.length > 160) return res.status(400).json({ error: 'Enter a valid email address' });
    if (phone.length > 20) return res.status(400).json({ error: 'The phone number is too long' });
    const taken = await db.get('SELECT id FROM users WHERE LOWER(email) = ? AND id <> ?', [email, req.user.id]);
    if (taken) return res.status(409).json({ error: 'Another user already has this email address' });
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await db.run('UPDATE users SET name = ?, email = ?, phone = ?, updated_at = ? WHERE id = ?', [name, email, phone, now, req.user.id]);
    await logActivity({ actorUserId: req.user.id, entityType: 'user', entityId: req.user.id, action: 'profile.update', ipAddress: req.ip || '' });
    const user = await db.get('SELECT id, name, email, username, phone, role FROM users WHERE id = ?', [req.user.id]);
    res.json({ ok: true, user });
  } catch (err) {
    res.status(500).json({ error: 'Could not save your profile' });
  }
});

module.exports = router;
module.exports.isSalespersonAssignedToExhibition = isSalespersonAssignedToExhibition;
