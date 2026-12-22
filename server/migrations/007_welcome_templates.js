// A library of WhatsApp welcome messages. Each entry points at a template approved by Meta and says
// which visitor details fill its {{1}}, {{2}}... placeholders. One entry is the default; an
// exhibition can choose another, so each show can greet its visitors in its own words.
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
  version: '007',
  name: 'welcome_templates',
  async up(ctx) {
    const isMysql = ctx.dbClient === 'mysql';
    const idCol = isMysql ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
    const intCol = isMysql ? 'INT' : 'INTEGER';
    const dtNow = isMysql ? 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP' : "TEXT NOT NULL DEFAULT (datetime('now'))";

    await ctx.execRaw(`
      CREATE TABLE IF NOT EXISTS welcome_templates (
        id ${idCol},
        label VARCHAR(120) NOT NULL,
        template_name VARCHAR(512) NOT NULL,
        language VARCHAR(20) NOT NULL DEFAULT 'en',
        params VARCHAR(400) NOT NULL DEFAULT '',
        is_default ${intCol} NOT NULL DEFAULT 0,
        created_by ${intCol} NULL,
        created_at ${dtNow},
        updated_at ${dtNow}
      );
    `);

    if (!(await columnExists(ctx, 'exhibitions', 'welcome_template_id'))) {
      await ctx.run(`ALTER TABLE exhibitions ADD COLUMN welcome_template_id ${intCol} NULL`);
    }

    // The single welcome template chosen before this library existed becomes its default entry.
    const setting = async (key) => (await ctx.get('SELECT setting_value FROM app_settings WHERE setting_key = ?', [key]))?.setting_value || '';
    const name = await setting('chatwoot_welcome_template');
    const existing = await ctx.get('SELECT COUNT(*) AS n FROM welcome_templates');
    if (name && !Number(existing?.n)) {
      await ctx.run(
        'INSERT INTO welcome_templates (label, template_name, language, params, is_default) VALUES (?, ?, ?, ?, 1)',
        ['Standard welcome', name, (await setting('chatwoot_welcome_language')) || 'en', await setting('chatwoot_welcome_params')]
      );
    }
  },
};
