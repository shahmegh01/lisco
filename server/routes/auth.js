const crypto = require('node:crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../db');
const config = require('../config');
const { requireAuth } = require('../middleware/auth');
const { logActivity } = require('../utils/activity');

const router = express.Router();

const RATE_WINDOW_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const nowText = (d = new Date()) => d.toISOString().slice(0, 19).replace('T', ' ');

function limitFromEnv(name, fallback) {
  const n = Math.floor(Number(process.env[name]));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// ---- Wrong-password limits ------------------------------------------------------------------------
// Wrong passwords are counted for 15 minutes under the name typed (the username or the email), three
// ways:
//  - per address and name (AUTH_MAX_ATTEMPTS, default 20): one person's typos lock only that name,
//    and only where they are typing;
//  - per name from any address (AUTH_MAX_ATTEMPTS_ACCOUNT, default 3 times that), so guessing one
//    password from many addresses is still capped. This cap does not apply at an address where the
//    account has signed in during the last 30 days (the stall's own Wi-Fi), so outsiders cannot lock
//    a team out of its own stall; the other two caps still apply there;
//  - per address over all names (AUTH_MAX_ATTEMPTS_ADDRESS, default 5 times that): looser, so a
//    stall team sharing one venue Wi-Fi address is not locked out by one person's typos, while one
//    address still cannot work through every account.
// A name is counted as the database itself compares it when it looks the account up: its own LOWER()
// of the name without the spaces around it, read in that same query. So every way of typing a name
// that reaches an account is one count (PostgreSQL's LOWER() turns 'İ' into 'i' and 'Σ' into 'σ' where
// JavaScript's toLowerCase() does not; SQLite's changes only A to Z). A name without an account is
// counted the same way, so how a count behaves says nothing about which names exist.
// A username and an email are counted apart even when they belong to one account, so a lock on one
// says nothing about which email or username goes with it. A successful sign-in clears that name's
// count at that address and nothing else. The counts live in memory, so a restart starts them again.
// Each attempt is counted before its password is checked, right after the limits are checked with
// nothing in between that waits, and taken back when the password turns out right or cannot be
// checked: wrong passwords sent all at once meet the same limits as ones sent one after another.
const MAX_FAILED_ATTEMPTS = limitFromEnv('AUTH_MAX_ATTEMPTS', 20);
const MAX_ACCOUNT_FAILURES = limitFromEnv('AUTH_MAX_ATTEMPTS_ACCOUNT', MAX_FAILED_ATTEMPTS * 3);
const MAX_ADDRESS_FAILURES = limitFromEnv('AUTH_MAX_ATTEMPTS_ADDRESS', MAX_FAILED_ATTEMPTS * 5);
const KNOWN_ADDRESS_DAYS = 30;

// Each attempt is one { at, address, name, checking } object, kept in both lists; checking: its
// password is still being checked.
const failuresByAddress = new Map(); // address -> [attempt], oldest first
const failuresByName = new Map(); // name -> [attempt], oldest first
let lastSweep = Date.now();

function liveEntries(map, key, now) {
  const list = (map.get(key) || []).filter((e) => now - e.at < RATE_WINDOW_MS);
  if (list.length) map.set(key, list);
  else map.delete(key);
  return list;
}

// How long until fewer than `cap` of these entries are inside the window (0: not blocked).
function waitMs(entries, cap, now) {
  if (entries.length < cap) return 0;
  return entries[entries.length - cap].at + RATE_WINDOW_MS - now;
}

// anyAddress: false leaves out the per-name cap over all addresses (at one of the account's own
// addresses). nameCap in the answer: that cap is one of the reasons for the wait.
function loginBlock(address, name, { anyAddress = true } = {}, now = Date.now()) {
  const atAddress = liveEntries(failuresByAddress, address, now);
  const here = waitMs(atAddress.filter((e) => e.name === name), MAX_FAILED_ATTEMPTS, now);
  const everywhere = anyAddress ? waitMs(liveEntries(failuresByName, name, now), MAX_ACCOUNT_FAILURES, now) : 0;
  const own = Math.max(here, everywhere);
  const network = waitMs(atAddress, MAX_ADDRESS_FAILURES, now);
  if (own <= 0 && network <= 0) return null;
  return { waitMs: Math.max(own, network), network: own <= 0, nameCap: everywhere > 0 };
}

// Counts an attempt whose password is about to be checked. The caller has just found it within the
// limits (loginBlock) and nothing that waits runs in between, so requests that arrive together are
// counted one after another and cannot all get past the limits.
function reserveLoginAttempt(address, name, now = Date.now()) {
  sweepLoginFailures(now);
  const attempt = { at: now, address, name, checking: true };
  failuresByAddress.set(address, [...liveEntries(failuresByAddress, address, now), attempt]);
  failuresByName.set(name, [...liveEntries(failuresByName, name, now), attempt]);
  return attempt;
}

function keepOnly(map, key, keep) {
  const rest = (map.get(key) || []).filter(keep);
  if (rest.length) map.set(key, rest);
  else map.delete(key);
}

// The password was right, or could not be checked: the attempt no longer counts.
function withdrawLoginAttempt(attempt) {
  keepOnly(failuresByAddress, attempt.address, (e) => e !== attempt);
  keepOnly(failuresByName, attempt.name, (e) => e !== attempt);
}

// After a successful sign-in, that name's wrong passwords from this address no longer count. Guesses
// at the same name from other addresses still do, and so do those at the account's other name. So do
// attempts still being checked: each one counts if its password turns out wrong.
function clearLoginFailures(address, name) {
  keepOnly(failuresByAddress, address, (e) => e.name !== name || e.checking);
  keepOnly(failuresByName, name, (e) => e.address !== address || e.checking);
}

// Counts for addresses and names that never come back are dropped, at most once a minute.
function sweepLoginFailures(now) {
  if (now - lastSweep < 60 * 1000) return;
  lastSweep = now;
  for (const map of [failuresByAddress, failuresByName]) {
    for (const key of [...map.keys()]) liveEntries(map, key, now);
  }
}

// Whether the account has signed in from this address in the last 30 days. The address is the one
// the sign-in reads and stores with each session (req.ip, under the app's trust-proxy setting), so a
// made-up X-Forwarded-For gets no further here than it already does there. A name without an account
// runs the same query (it finds nothing), so the answer takes as long either way.
async function signedInHereRecently(user, address) {
  if (!address || address === 'unknown') return false;
  const since = nowText(new Date(Date.now() - KNOWN_ADDRESS_DAYS * DAY_MS));
  const row = await db.get(
    'SELECT 1 AS ok FROM authentication_sessions WHERE user_id = ? AND ip_address = ? AND created_at >= ? LIMIT 1',
    [user ? user.id : 0, address, since]
  );
  return Boolean(row);
}

function tooManyAttempts(res, block) {
  const seconds = Math.max(1, Math.ceil(block.waitMs / 1000));
  const minutes = Math.ceil(seconds / 60);
  const wait = `${minutes} minute${minutes === 1 ? '' : 's'}`;
  res.set('Retry-After', String(seconds));
  return res.status(429).json({
    error: block.network
      ? `Too many wrong passwords from this network. Try again in ${wait}.`
      : `Too many wrong passwords. Try again in ${wait}.`,
    retry_after_seconds: seconds,
  });
}

// A name that matches no account is still checked against a password hash (made once, on first use),
// so the answer takes as long as for a real account.
let standInHash = null;
async function unknownAccountHash() {
  if (!standInHash) standInHash = await bcrypt.hash(crypto.randomBytes(18).toString('base64'), 10);
  return standInHash;
}

const DEACTIVATED = 'Your account has been deactivated by the Admin';
const ADMIN_PORTAL_ONLY = 'This portal requires an Admin account. Salespeople sign in to the stall app.';

// Wrong current passwords on change-password are counted per account, so a borrowed or stolen
// session cannot be used to guess the password behind it. As on sign-in, each try is counted before
// its password is checked and taken back unless the password is wrong.
const changePwFailures = new Map(); // user id -> [{ at, checking }], oldest first
const MAX_CHANGE_PW_FAILURES = 10;
function changePwFailuresFor(userId) {
  const now = Date.now();
  keepOnly(changePwFailures, userId, (e) => now - e.at < RATE_WINDOW_MS);
  return changePwFailures.get(userId) || [];
}
function reserveChangePwTry(userId) {
  const attempt = { at: Date.now(), checking: true };
  changePwFailures.set(userId, [...changePwFailuresFor(userId), attempt]);
  return attempt;
}

// ---- Phone numbers ("Your account" and the salesperson form) ------------------------------------
// As people type them: digits, a + at the start, spaces, dashes and brackets. Without a + it is an
// Indian number: 10 digits (a leading 0 or 91 is fine). With a + (or 00) it is an international
// number of 7 to 15 digits, and +91 is followed by 10 digits.
// Invisible format characters are dropped before the number is checked or saved: a number copied
// from WhatsApp or a contact card often carries direction marks or zero-width spaces.
const PHONE_MAX_LENGTH = 32;
function tidyPhone(value) {
  return String(value ?? '').replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ').trim();
}
// Returns what is wrong with the number, or '' when it is fine (an empty number is fine).
function phoneProblem(value) {
  const s = tidyPhone(value);
  if (!s) return '';
  if (s.length > PHONE_MAX_LENGTH) return 'The phone number is too long.';
  if (/\p{L}/u.test(s)) return 'A phone number cannot contain letters. Use digits, with +, spaces, dashes or brackets if needed.';
  if (/[^0-9+()\- ]/.test(s)) return 'A phone number can only have digits, +, spaces, dashes and brackets.';
  if (s.lastIndexOf('+') > 0) return 'Put the + only at the start of the phone number.';
  const digits = s.replace(/\D/g, '');
  const prefix = s.startsWith('+') ? '+' : (digits.startsWith('00') ? '00' : '');
  if (prefix) {
    const intl = prefix === '+' ? digits : digits.slice(2);
    if (intl.length < 7 || intl.length > 15) {
      return `This number has ${intl.length} digits after ${prefix}. A number with a country code has 7 to 15 digits.`;
    }
    if (intl.startsWith('91') && intl.length !== 12) return 'After +91, an Indian number has 10 digits.';
    return '';
  }
  if (digits.length === 10 || (digits.length === 11 && digits.startsWith('0')) || (digits.length === 12 && digits.startsWith('91'))) {
    return '';
  }
  return `This number has ${digits.length} digits. Enter a 10-digit mobile number, or + and the country code for a number outside India.`;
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
    // portal: 'admin' is sent by the admin sign-in: an account that is not an admin then gets no session.
    const { identifier, username, email, password, portal } = req.body || {};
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

    // The account, and the name its wrong passwords are counted under (the database's LOWER() of what
    // was typed, see above), in one query that is the same for a name with or without an account.
    const found = await db.get(
      `SELECT LOWER(?) AS login_name, u.*
       FROM (SELECT 1 AS one) AS one
       LEFT JOIN users u ON LOWER(u.username) = LOWER(?) OR LOWER(u.email) = LOWER(?)
       LIMIT 1`,
      [loginKey, loginKey, loginKey]
    );
    const { login_name: countedName, ...row } = found;
    const user = row.id === null || row.id === undefined ? null : row;
    let block = loginBlock(clientIp, countedName);
    // Where this account has signed in before, guesses from elsewhere do not lock it out.
    if (block && block.nameCap && await signedInHereRecently(user, clientIp)) {
      block = loginBlock(clientIp, countedName, { anyAddress: false });
    }
    if (block) return tooManyAttempts(res, block);

    // Counted now, before the password is checked, and taken back below unless it is wrong.
    const attempt = reserveLoginAttempt(clientIp, countedName);
    let wrong;
    try {
      // The password is checked before anything about the account is said, so a wrong password gets
      // the same answer whether the account exists, is deactivated or is a salesperson's.
      const match = await bcrypt.compare(password, user ? user.password_hash : await unknownAccountHash());
      wrong = !user || !match;
    } finally {
      if (wrong) attempt.checking = false;
      else withdrawLoginAttempt(attempt);
    }
    if (wrong) return res.status(401).json({ error: 'Invalid login credentials' });
    if (!user.is_active) {
      return res.status(403).json({ error: DEACTIVATED });
    }
    if (portal === 'admin' && user.role !== 'admin') {
      return res.status(403).json({ error: ADMIN_PORTAL_ONLY });
    }

    const jti = crypto.randomUUID();
    const now = new Date();
    const expiresAt = nowText(new Date(now.getTime() + 24 * 60 * 60 * 1000));
    const nowStr = nowText(now);

    await db.run(
      `INSERT INTO authentication_sessions (jti, user_id, ip_address, user_agent, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [jti, user.id, clientIp, String(req.headers['user-agent'] || '').slice(0, 250), expiresAt, nowStr]
    );
    // An admin may have deactivated the account, or a password change may have signed its other
    // devices out, while the password above was being checked: this new session must not outlive that.
    const fresh = await db.get('SELECT is_active, password_hash FROM users WHERE id = ?', [user.id]);
    if (!fresh || !fresh.is_active || fresh.password_hash !== user.password_hash) {
      await db.run('UPDATE authentication_sessions SET revoked_at = ? WHERE jti = ?', [nowStr, jti]);
      if (fresh && !fresh.is_active) return res.status(403).json({ error: DEACTIVATED });
      return res.status(401).json({ error: 'Invalid login credentials' });
    }
    clearLoginFailures(clientIp, countedName);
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
    console.error('[auth] sign-in failed:', err.message);
    res.status(500).json({ error: 'Could not sign in right now. Please try again.' });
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

    const row = await db.get('SELECT id, password_hash FROM users WHERE id = ?', [req.user.id]);
    if (!row) return res.status(404).json({ error: 'Account not found' });
    const tries = changePwFailuresFor(req.user.id);
    if (tries.length >= MAX_CHANGE_PW_FAILURES) {
      const oldest = tries[tries.length - MAX_CHANGE_PW_FAILURES];
      return tooManyAttempts(res, { waitMs: oldest.at + RATE_WINDOW_MS - Date.now(), network: false });
    }
    // Counted now, with nothing that waits since the limit was checked, and taken back unless wrong.
    const attempt = reserveChangePwTry(req.user.id);
    let wrong;
    try {
      wrong = !(await bcrypt.compare(current, row.password_hash));
    } finally {
      if (wrong) attempt.checking = false;
      else keepOnly(changePwFailures, req.user.id, (e) => e !== attempt);
    }
    if (wrong) {
      // 400, not 401: the session is fine, and the apps take every 401 to mean "you have been signed out".
      return res.status(400).json({ error: 'The current password is incorrect.' });
    }
    // The right password: earlier wrong ones no longer count (tries still being checked still can).
    keepOnly(changePwFailures, req.user.id, (e) => e.checking);

    const nowStr = nowText();
    const hash = await bcrypt.hash(next, 10);
    await db.run(
      'UPDATE users SET password_hash = ?, must_change_password = 0, password_changed_at = ?, updated_at = ? WHERE id = ?',
      [hash, nowStr, nowStr, req.user.id]
    );
    // Every other device signed in to this account is signed out (a lost phone, a shared laptop);
    // this one stays signed in. Only live sessions are ended and counted: one that has already
    // expired signs nobody out.
    const ended = await db.run(
      'UPDATE authentication_sessions SET revoked_at = ? WHERE user_id = ? AND jti <> ? AND revoked_at IS NULL AND expires_at > ?',
      [nowStr, req.user.id, req.authJti, nowStr]
    );
    await logActivity({
      actorUserId: req.user.id,
      entityType: 'user',
      entityId: req.user.id,
      action: 'auth.password_change',
      details: ended.changes ? { other_sessions_ended: ended.changes } : null,
      ipAddress: req.ip || '',
    });
    res.json({ success: true, other_sessions_ended: ended.changes });
  } catch (err) {
    console.error('[auth] password change failed:', err.message);
    res.status(500).json({ error: 'Could not change the password right now. Please try again.' });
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
    const rawPhone = req.body?.phone;
    if (rawPhone !== undefined && rawPhone !== null && typeof rawPhone !== 'string' && typeof rawPhone !== 'number') {
      return res.status(400).json({ error: 'Enter the phone number as text' });
    }
    // Kept as typed (spaces tidied), never silently changed: a number that is not right is refused.
    // One saved before these checks may stay as it is while other details change.
    const phone = tidyPhone(rawPhone);
    if (name.length < 2 || name.length > 80) return res.status(400).json({ error: 'Enter your name (2 to 80 characters)' });
    if (!PROFILE_EMAIL_RE.test(email) || email.length > 160) return res.status(400).json({ error: 'Enter a valid email address' });
    const phoneIssue = phone === tidyPhone(req.user.phone) ? '' : phoneProblem(phone);
    if (phoneIssue) return res.status(400).json({ error: phoneIssue });
    const taken = await db.get('SELECT id FROM users WHERE LOWER(email) = ? AND id <> ?', [email, req.user.id]);
    if (taken) return res.status(409).json({ error: 'Another user already has this email address.' });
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
module.exports.phoneProblem = phoneProblem;
module.exports.tidyPhone = tidyPhone;
