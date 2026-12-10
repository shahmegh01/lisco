const jwt = require('jsonwebtoken');
const config = require('../config');
const db = require('../db');

async function requireAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (!token) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const decoded = jwt.verify(token, config.jwtSecret);
    if (!decoded || !decoded.id || !decoded.jti) {
      return res.status(401).json({ error: 'Invalid or legacy session token' });
    }

    const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const session = await db.get(
      'SELECT id, revoked_at, expires_at FROM authentication_sessions WHERE jti = ? AND user_id = ? LIMIT 1',
      [decoded.jti, decoded.id]
    );
    if (!session || session.revoked_at || String(session.expires_at) <= nowStr) {
      return res.status(401).json({ error: 'Session has expired or been logged out' });
    }

    const user = await db.get(
      'SELECT id, name, email, username, phone, role, is_active, assigned_exhibition_id, last_login_at, must_change_password FROM users WHERE id = ?',
      [decoded.id]
    );

    if (!user || !user.is_active) {
      return res.status(401).json({ error: 'Account is inactive or not found' });
    }

    // An account still holding its generated password can only change it, read itself or sign out.
    const url = String(req.originalUrl || '');
    const allowedWhileChanging = /\/api\/auth\/(change-password|me|logout)(\?|$)/.test(url);
    if (Number(user.must_change_password || 0) === 1 && !allowedWhileChanging) {
      return res.status(403).json({
        error: 'Set a new password before using the app',
        code: 'password_change_required',
      });
    }

    req.user = user;
    req.authJti = decoded.jti;
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired session token' });
  }
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Admin access required' });
  }
  next();
}

module.exports = {
  requireAuth,
  requireAdmin,
};
