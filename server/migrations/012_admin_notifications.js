// Admin notifications beyond conversations.
//
// The bell at the top of the admin also tells admins about new enquiries, welcome messages that
// could not be sent and invoices past their due date. Those are not about a conversation, so a
// notification can now carry the admin address it opens (link). An overdue invoice is announced
// once: overdue_notified_at remembers that it was.
async function columnExists(ctx, table, col) {
  if (ctx.dbClient === 'mysql') {
    const row = await ctx.get(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
      [table, col]
    );
    return Boolean(row);
  }
  const cols = await ctx.query(`PRAGMA table_info(${table})`);
  return cols.some((c) => c.name === col);
}

async function addColumnIfMissing(ctx, table, col, definition) {
  if (!(await columnExists(ctx, table, col))) await ctx.run(`ALTER TABLE ${table} ADD COLUMN ${col} ${definition}`);
}

module.exports = {
  version: '012',
  name: 'admin_notifications',
  async up(ctx) {
    const dtNull = ctx.dbClient === 'mysql' ? 'DATETIME NULL' : 'TEXT NULL';
    await addColumnIfMissing(ctx, 'notifications', 'link', "VARCHAR(300) NOT NULL DEFAULT ''");
    await addColumnIfMissing(ctx, 'sales_documents', 'overdue_notified_at', dtNull);
  },
};
