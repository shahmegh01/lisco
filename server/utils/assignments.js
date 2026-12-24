const db = require('../db');

// A salesperson's main exhibition (users.assigned_exhibition_id) is the one the stall app opens with.
// What they may see and capture for is decided by their exhibition list (exhibition_salespeople), and
// the sign-in checks accept the main exhibition too, so it must always be one of that list.
// Call this whenever either side changes.
//   keepMain: the main exhibition was chosen on purpose (sent with the salesperson), so it is added to
//   the list. Otherwise a main exhibition that is no longer on the list moves to another one, or none.
async function syncMainExhibition(userId, { keepMain = false } = {}) {
  const user = await db.get("SELECT assigned_exhibition_id AS main FROM users WHERE id = ? AND role = 'salesperson'", [userId]);
  if (!user || user.main === null || user.main === undefined) return;
  const main = Number(user.main);
  const rows = await db.query('SELECT exhibition_id FROM exhibition_salespeople WHERE user_id = ? ORDER BY exhibition_id', [userId]);
  const ids = rows.map((r) => Number(r.exhibition_id));
  if (ids.includes(main)) return;
  if (keepMain) {
    await db.run('INSERT INTO exhibition_salespeople (exhibition_id, user_id) VALUES (?, ?)', [main, userId]);
  } else {
    await db.run('UPDATE users SET assigned_exhibition_id = ? WHERE id = ?', [ids.length ? ids[0] : null, userId]);
  }
}

module.exports = { syncMainExhibition };
