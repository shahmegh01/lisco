// WhatsApp conversations moved to Chatwoot. Each enquiry remembers its Chatwoot contact and
// conversation, and each LISCO user remembers their Chatwoot login.
// The old whatsapp_templates and whatsapp_logs tables are left in place (unused) so past
// records are not destroyed.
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
  version: '005',
  name: 'chatwoot',
  async up(ctx) {
    await addColumnIfMissing(ctx, 'users', 'chatwoot_user_id', 'INTEGER NULL');
    await addColumnIfMissing(ctx, 'enquiries', 'chatwoot_contact_id', 'INTEGER NULL');
    await addColumnIfMissing(ctx, 'enquiries', 'chatwoot_conversation_id', 'INTEGER NULL');
    await addColumnIfMissing(ctx, 'enquiries', 'chatwoot_status', "VARCHAR(32) NOT NULL DEFAULT 'not_synced'");
    await addColumnIfMissing(ctx, 'enquiries', 'chatwoot_error', 'TEXT NULL');
    await addColumnIfMissing(ctx, 'enquiries', 'chatwoot_synced_at', 'TEXT NULL');
    // Settings that only drove LISCO's own WhatsApp sender.
    await ctx.run("DELETE FROM app_settings WHERE setting_key IN ('whatsapp_mode', 'whatsapp_phone_number_id', 'whatsapp_auto_send')");
  },
  async down() {
    // Columns are additive; rollback leaves them in place.
  },
};
