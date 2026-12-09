const db = require('../db');

async function logActivity({ actorUserId = null, entityType, entityId = null, action, details = null, ipAddress = '' }) {
  try {
    const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await db.run(
      `INSERT INTO activity_logs (actor_user_id, entity_type, entity_id, action, details_json, ip_address, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        actorUserId,
        entityType,
        entityId,
        action,
        details ? JSON.stringify(details) : null,
        ipAddress || '',
        nowStr,
      ]
    );
  } catch {
    // Non-blocking audit log write
  }
}

module.exports = {
  logActivity,
};
