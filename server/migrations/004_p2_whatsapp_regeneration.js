// A message that is regenerated after an edit keeps the text that actually went out.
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
  if (!(await columnExists(ctx, table, col))) {
    await ctx.run(`ALTER TABLE ${table} ADD COLUMN ${col} ${definition}`);
  }
}

module.exports = {
  version: '004',
  name: 'whatsapp_regeneration',
  async up(ctx) {
    // whatsapp_logs is only there on databases made before migration 013 removed it.
    const table = ctx.dbClient === 'mysql'
      ? await ctx.get('SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', ['whatsapp_logs'])
      : await ctx.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'whatsapp_logs'");
    if (!table) return;
    await addColumnIfMissing(ctx, 'whatsapp_logs', 'body_superseded', 'TEXT NULL');
    await addColumnIfMissing(ctx, 'whatsapp_logs', 'regenerated_at', 'TEXT NULL');
  },
  async down() {
    // Columns are additive; rollback leaves them in place.
  },
};
