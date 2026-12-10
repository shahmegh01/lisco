// Password hygiene: accounts created by the seeder with a generated password must set their own
// before they can use the app.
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
  version: '003',
  name: 'password_hygiene',
  async up(ctx) {
    await addColumnIfMissing(ctx, 'users', 'must_change_password', 'INTEGER NOT NULL DEFAULT 0');
    await addColumnIfMissing(ctx, 'users', 'password_changed_at', 'TEXT NULL');
  },
  async down() {
    // Columns are additive; rollback leaves them in place.
  },
};
