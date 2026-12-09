const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../db');
const config = require('../config');
const { requireAuth } = require('../middleware/auth');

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

async function getUserExhibitions(user) {
  if (user.role === 'admin') {
    return db.query('SELECT * FROM exhibitions ORDER BY start_date DESC');
  }
  const assigned = await db.query(
    `SELECT DISTINCT e.* FROM exhibitions e
     LEFT JOIN exhibition_salespeople es ON es.exhibition_id = e.id
     WHERE (es.user_id = ? OR e.id = ?) AND e.status IN ('active', 'upcoming')
     ORDER BY CASE WHEN e.status = 'active' THEN 0 ELSE 1 END, e.start_date DESC`,
    [user.id, user.assigned_exhibition_id || 0]
  );
  if (assigned.length > 0) return assigned;
  return db.query("SELECT * FROM exhibitions WHERE status = 'active' ORDER BY start_date DESC");
}

router.post('/login', async (req, res) => {
  try {
    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    if (!checkRateLimit(clientIp)) {
      return res.status(429).json({ error: 'Too many failed login attempts. Please try again later.' });
    }

    const { identifier, username, email, password } = req.body || {};
    const loginKey = (identifier || username || email || '').trim();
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

    const token = jwt.sign(
      { id: user.id, role: user.role, username: user.username },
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
      },
      exhibitions,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/me', requireAuth, async (req, res) => {
  try {
    const exhibitions = await getUserExhibitions(req.user);
    const companyRow = await db.get("SELECT setting_value FROM app_settings WHERE setting_key = 'company_name'");
    res.json({
      companyName: companyRow ? companyRow.setting_value : config.companyName,
      user: req.user,
      exhibitions,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
