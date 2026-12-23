// The automatic welcome (WhatsApp and email) is switched on or off per exhibition instead of
// once for the whole company. Existing exhibitions keep what the company-wide switch said,
// then that switch is removed.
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

module.exports = {
  version: '009',
  name: 'exhibition_welcome_switch',
  async up(ctx) {
    const setting = async (key) => {
      const row = await ctx.get('SELECT setting_value FROM app_settings WHERE setting_key = ?', [key]);
      return row ? row.setting_value : null;
    };
    const waOn = (await setting('wa_auto_send')) === 'false' ? 0 : 1;
    const emailOn = (await setting('email_auto_send')) === 'false' ? 0 : 1;

    for (const [col, value] of [['wa_welcome_enabled', waOn], ['email_welcome_enabled', emailOn]]) {
      if (!(await columnExists(ctx, 'exhibitions', col))) {
        await ctx.run(`ALTER TABLE exhibitions ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 1`);
        await ctx.run(`UPDATE exhibitions SET ${col} = ?`, [value]);
      }
    }
    await ctx.run("DELETE FROM app_settings WHERE setting_key IN ('wa_auto_send', 'email_auto_send')");
  },
  async down() {
    // Additive; rollback leaves the columns in place.
  },
};
