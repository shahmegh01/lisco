// LISCO's own inbox replaces Chatwoot. WhatsApp (Meta Cloud API) and email (one shared mailbox)
// conversations live here, with messages, attachments, read markers, labels, canned replies,
// notifications, the WhatsApp templates fetched from Meta, and welcome email templates.
// The chatwoot_* columns stay in place (unused) so older migrations keep working; the Chatwoot
// settings, including its API token, are removed.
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

async function createIndex(ctx, table, name, cols, unique = false) {
  if (ctx.dbClient === 'mysql') {
    const row = await ctx.get(
      `SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
      [table, name]
    );
    if (row) return;
    await ctx.run(`CREATE ${unique ? 'UNIQUE ' : ''}INDEX ${name} ON ${table} (${cols})`);
    return;
  }
  await ctx.run(`CREATE ${unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${name} ON ${table} (${cols})`);
}

const DEFAULT_LABELS = [
  ['hot', '#B3261E'],
  ['warm', '#B7791F'],
  ['cold', '#2D4A66'],
  ['quotation-sent', '#6B46C1'],
  ['order-confirmed', '#2F5D3A'],
];

const DEFAULT_EMAIL_SUBJECT = 'Thank you for visiting {{company_name}} at {{exhibition_name}}';
const DEFAULT_EMAIL_BODY = [
  'Dear {{customer_name}},',
  '',
  'Thank you for visiting {{company_name}} at {{exhibition_name}}. It was a pleasure meeting you.',
  '',
  'You showed interest in: {{products}}. {{salesperson_name}} from our team will get in touch with you shortly. You can also reply to this email with any questions.',
  '',
  'Your enquiry reference is {{enquiry_code}}.',
  '',
  'Regards,',
  '{{salesperson_name}}',
  '{{company_name}}',
].join('\n');

module.exports = {
  version: '008',
  name: 'native_inbox',
  async up(ctx) {
    const isMysql = ctx.dbClient === 'mysql';
    const idCol = isMysql ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
    const intCol = isMysql ? 'INT' : 'INTEGER';
    const dtNow = isMysql ? 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP' : "TEXT NOT NULL DEFAULT (datetime('now'))";
    const dtNull = isMysql ? 'DATETIME NULL' : 'TEXT NULL';
    const longText = isMysql ? 'MEDIUMTEXT' : 'TEXT';

    await ctx.execRaw(`
      CREATE TABLE IF NOT EXISTS conversations (
        id ${idCol},
        channel VARCHAR(16) NOT NULL,
        enquiry_id ${intCol} NULL,
        contact_name VARCHAR(200) NOT NULL DEFAULT '',
        contact_phone VARCHAR(32) NOT NULL DEFAULT '',
        contact_email VARCHAR(255) NOT NULL DEFAULT '',
        assignee_id ${intCol} NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'open',
        snoozed_until ${dtNull},
        subject VARCHAR(300) NOT NULL DEFAULT '',
        last_message_at ${dtNull},
        last_message_preview VARCHAR(300) NOT NULL DEFAULT '',
        last_message_direction VARCHAR(8) NOT NULL DEFAULT '',
        last_inbound_at ${dtNull},
        created_at ${dtNow},
        updated_at ${dtNow}
      );
    `);
    await createIndex(ctx, 'conversations', 'idx_conversations_phone', 'channel, contact_phone');
    await createIndex(ctx, 'conversations', 'idx_conversations_email', 'channel, contact_email');
    await createIndex(ctx, 'conversations', 'idx_conversations_enquiry', 'enquiry_id');
    await createIndex(ctx, 'conversations', 'idx_conversations_assignee', 'assignee_id, status');
    await createIndex(ctx, 'conversations', 'idx_conversations_last', 'last_message_at');

    await ctx.execRaw(`
      CREATE TABLE IF NOT EXISTS messages (
        id ${idCol},
        conversation_id ${intCol} NOT NULL,
        direction VARCHAR(4) NOT NULL,
        is_private ${intCol} NOT NULL DEFAULT 0,
        kind VARCHAR(16) NOT NULL DEFAULT 'text',
        body ${longText} NULL,
        subject VARCHAR(300) NOT NULL DEFAULT '',
        template_name VARCHAR(512) NOT NULL DEFAULT '',
        external_id VARCHAR(255) NULL,
        in_reply_to VARCHAR(255) NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'pending',
        error TEXT NULL,
        sender_user_id ${intCol} NULL,
        created_at ${dtNow},
        updated_at ${dtNow}
      );
    `);
    await createIndex(ctx, 'messages', 'idx_messages_conversation', 'conversation_id, id');
    await createIndex(ctx, 'messages', 'idx_messages_external', 'external_id');

    await ctx.execRaw(`
      CREATE TABLE IF NOT EXISTS message_attachments (
        id ${idCol},
        message_id ${intCol} NOT NULL,
        file_name VARCHAR(255) NOT NULL,
        mime VARCHAR(120) NOT NULL DEFAULT 'application/octet-stream',
        size ${intCol} NOT NULL DEFAULT 0,
        storage_path VARCHAR(400) NOT NULL,
        created_at ${dtNow}
      );
    `);
    await createIndex(ctx, 'message_attachments', 'idx_message_attachments_message', 'message_id');

    await ctx.execRaw(`
      CREATE TABLE IF NOT EXISTS conversation_reads (
        user_id ${intCol} NOT NULL,
        conversation_id ${intCol} NOT NULL,
        last_read_message_id ${intCol} NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, conversation_id)
      );
    `);

    await ctx.execRaw(`
      CREATE TABLE IF NOT EXISTS inbox_labels (
        id ${idCol},
        name VARCHAR(40) NOT NULL,
        color VARCHAR(16) NOT NULL DEFAULT '#6B675F',
        created_at ${dtNow}
      );
    `);
    await createIndex(ctx, 'inbox_labels', 'idx_inbox_labels_name', 'name', true);

    await ctx.execRaw(`
      CREATE TABLE IF NOT EXISTS conversation_labels (
        conversation_id ${intCol} NOT NULL,
        label_id ${intCol} NOT NULL,
        PRIMARY KEY (conversation_id, label_id)
      );
    `);

    await ctx.execRaw(`
      CREATE TABLE IF NOT EXISTS canned_responses (
        id ${idCol},
        short_code VARCHAR(40) NOT NULL,
        content TEXT NOT NULL,
        created_by ${intCol} NULL,
        created_at ${dtNow},
        updated_at ${dtNow}
      );
    `);
    await createIndex(ctx, 'canned_responses', 'idx_canned_short_code', 'short_code', true);

    await ctx.execRaw(`
      CREATE TABLE IF NOT EXISTS whatsapp_message_templates (
        id ${idCol},
        name VARCHAR(512) NOT NULL,
        language VARCHAR(20) NOT NULL,
        status VARCHAR(32) NOT NULL DEFAULT '',
        category VARCHAR(32) NOT NULL DEFAULT '',
        body TEXT NULL,
        header_format VARCHAR(16) NOT NULL DEFAULT '',
        components ${longText} NULL,
        synced_at ${dtNow}
      );
    `);
    await createIndex(ctx, 'whatsapp_message_templates', 'idx_wa_templates_name', 'name(191), language', true).catch(async () => {
      await createIndex(ctx, 'whatsapp_message_templates', 'idx_wa_templates_name', 'name, language', true);
    });

    await ctx.execRaw(`
      CREATE TABLE IF NOT EXISTS email_templates (
        id ${idCol},
        label VARCHAR(120) NOT NULL,
        subject VARCHAR(300) NOT NULL,
        body TEXT NOT NULL,
        is_default ${intCol} NOT NULL DEFAULT 0,
        created_by ${intCol} NULL,
        created_at ${dtNow},
        updated_at ${dtNow}
      );
    `);

    await ctx.execRaw(`
      CREATE TABLE IF NOT EXISTS notifications (
        id ${idCol},
        user_id ${intCol} NOT NULL,
        type VARCHAR(24) NOT NULL,
        conversation_id ${intCol} NULL,
        message_id ${intCol} NULL,
        body VARCHAR(300) NOT NULL DEFAULT '',
        read_at ${dtNull},
        created_at ${dtNow}
      );
    `);
    await createIndex(ctx, 'notifications', 'idx_notifications_user', 'user_id, read_at');

    await addColumnIfMissing(ctx, 'exhibitions', 'email_template_id', `${intCol} NULL`);
    await addColumnIfMissing(ctx, 'enquiries', 'wa_status', "VARCHAR(24) NOT NULL DEFAULT 'not_sent'");
    await addColumnIfMissing(ctx, 'enquiries', 'wa_error', 'TEXT NULL');
    await addColumnIfMissing(ctx, 'enquiries', 'email_status', "VARCHAR(24) NOT NULL DEFAULT 'not_sent'");
    await addColumnIfMissing(ctx, 'enquiries', 'email_error', 'TEXT NULL');
    // The welcome messages themselves, so delivery updates can be shown on the enquiry.
    await addColumnIfMissing(ctx, 'enquiries', 'wa_message_id', `${intCol} NULL`);
    await addColumnIfMissing(ctx, 'enquiries', 'email_message_id', `${intCol} NULL`);
    await addColumnIfMissing(ctx, 'sales_documents', 'conversation_id', `${intCol} NULL`);
    await addColumnIfMissing(ctx, 'sales_documents', 'message_id', `${intCol} NULL`);
    await addColumnIfMissing(ctx, 'sales_documents', 'sent_via', 'VARCHAR(16) NULL');

    // Welcome outcomes recorded by the Chatwoot connector carry over.
    if (await columnExists(ctx, 'enquiries', 'chatwoot_status')) {
      await ctx.run("UPDATE enquiries SET wa_status = 'sent' WHERE chatwoot_status = 'welcome_sent'");
      await ctx.run("UPDATE enquiries SET wa_status = 'failed', wa_error = chatwoot_error WHERE chatwoot_status = 'welcome_failed'");
    }

    const setting = async (key) => (await ctx.get('SELECT setting_value FROM app_settings WHERE setting_key = ?', [key]))?.setting_value;
    const put = async (key, value) => {
      if ((await setting(key)) === undefined) {
        await ctx.run('INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)', [key, value]);
      }
    };
    await put('wa_auto_send', (await setting('chatwoot_auto_send')) === 'false' ? 'false' : 'true');
    await put('email_auto_send', 'true');
    await ctx.run("DELETE FROM app_settings WHERE setting_key LIKE 'chatwoot%'");

    for (const [name, color] of DEFAULT_LABELS) {
      const exists = await ctx.get('SELECT id FROM inbox_labels WHERE name = ?', [name]);
      if (!exists) await ctx.run('INSERT INTO inbox_labels (name, color) VALUES (?, ?)', [name, color]);
    }

    const emailCount = await ctx.get('SELECT COUNT(*) AS n FROM email_templates');
    if (!Number(emailCount?.n)) {
      await ctx.run(
        'INSERT INTO email_templates (label, subject, body, is_default) VALUES (?, ?, ?, 1)',
        ['Standard welcome email', DEFAULT_EMAIL_SUBJECT, DEFAULT_EMAIL_BODY]
      );
    }
  },
  async down() {
    // Additive; rollback leaves the tables in place.
  },
};
