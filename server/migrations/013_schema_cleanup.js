// Removes what LISCO no longer uses, and moves the consent log into the activity log.
//
// - roles: never read; a user's role is the users.role column.
// - whatsapp_templates, whatsapp_logs: the first WhatsApp integration. Replaced by welcome_templates,
//   whatsapp_message_templates and the inbox (conversations, messages). They are only dropped when
//   empty, so an install that still holds old message history keeps it.
// - customer_consents: written for every new enquiry but never read. Each record becomes a
//   'consent.recorded' entry in activity_logs (same who, when and what), and new consents go there.
// - chatwoot_* columns on enquiries, sales_documents and users: left over from Chatwoot, which the
//   built-in inbox replaced (migration 008 already copied what was still needed).
// - The index named idx_sales_documents_message was on chatwoot_message_id; the inbox looks
//   documents up by message_id and conversation_id, so those get the indexes instead.

async function tableExists(ctx, table) {
  if (ctx.dbClient === 'mysql') {
    const row = await ctx.get(
      `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
      [table]
    );
    return Boolean(row);
  }
  const row = await ctx.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [table]);
  return Boolean(row);
}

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

async function indexExists(ctx, table, indexName) {
  if (ctx.dbClient === 'mysql') {
    const row = await ctx.get(
      `SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?`,
      [table, indexName]
    );
    return Boolean(row);
  }
  const indexes = await ctx.query(`PRAGMA index_list(${table})`);
  return indexes.some((i) => i.name === indexName);
}

async function dropIndexIfExists(ctx, table, indexName) {
  if (!(await indexExists(ctx, table, indexName))) return;
  await ctx.run(ctx.dbClient === 'mysql' ? `DROP INDEX ${indexName} ON ${table}` : `DROP INDEX ${indexName}`);
}

async function dropColumnIfExists(ctx, table, col) {
  if (await columnExists(ctx, table, col)) await ctx.run(`ALTER TABLE ${table} DROP COLUMN ${col}`);
}

async function createIndexIfMissing(ctx, table, indexName, cols) {
  if (!(await indexExists(ctx, table, indexName))) await ctx.run(`CREATE INDEX ${indexName} ON ${table}(${cols})`);
}

async function isEmpty(ctx, table) {
  const row = await ctx.get(`SELECT COUNT(*) AS n FROM ${table}`);
  return Number(row.n) === 0;
}

module.exports = {
  version: '013',
  name: 'schema_cleanup',
  async up(ctx) {
    // 1. Consent records -> activity log, oldest first, keeping who recorded them and when.
    if (await tableExists(ctx, 'customer_consents')) {
      const rows = await ctx.query(
        'SELECT enquiry_id, phone, consent_granted, consent_source, captured_by, captured_at FROM customer_consents ORDER BY id'
      );
      // A run that stopped half way can be repeated: a record already copied is not copied twice.
      const copied = async (r) => Boolean(await ctx.get(
        "SELECT 1 AS ok FROM activity_logs WHERE action = 'consent.recorded' AND entity_id = ? AND created_at = ? LIMIT 1",
        [r.enquiry_id, r.captured_at]
      ));
      for (const r of rows) {
        if (await copied(r)) continue;
        const details = { phone: r.phone, granted: Number(r.consent_granted) === 1, source: r.consent_source || 'stall_form' };
        await ctx.run(
          `INSERT INTO activity_logs (actor_user_id, entity_type, entity_id, action, details_json, ip_address, created_at)
           VALUES (?, 'enquiry', ?, 'consent.recorded', ?, '', ?)`,
          [r.captured_by || null, r.enquiry_id, JSON.stringify(details), r.captured_at]
        );
      }
      for (const r of rows) {
        if (!(await copied(r))) throw new Error('Consent records were not all copied to the activity log');
      }
      await ctx.run('DROP TABLE customer_consents');
    }

    // 2. Tables nothing reads any more. The old WhatsApp ones only go when empty.
    if (await tableExists(ctx, 'roles')) await ctx.run('DROP TABLE roles');
    if (await tableExists(ctx, 'whatsapp_logs') && await isEmpty(ctx, 'whatsapp_logs')) await ctx.run('DROP TABLE whatsapp_logs');
    if (await tableExists(ctx, 'whatsapp_templates') && !(await tableExists(ctx, 'whatsapp_logs'))
      && await isEmpty(ctx, 'whatsapp_templates')) {
      await ctx.run('DROP TABLE whatsapp_templates');
    }

    // 3. Chatwoot leftovers. The index has to go before its column.
    await dropIndexIfExists(ctx, 'sales_documents', 'idx_sales_documents_message');
    for (const col of ['chatwoot_contact_id', 'chatwoot_conversation_id', 'chatwoot_status', 'chatwoot_error', 'chatwoot_synced_at']) {
      await dropColumnIfExists(ctx, 'enquiries', col);
    }
    for (const col of ['chatwoot_conversation_id', 'chatwoot_message_id']) {
      await dropColumnIfExists(ctx, 'sales_documents', col);
    }
    await dropColumnIfExists(ctx, 'users', 'chatwoot_user_id');

    // 4. Indexes for the lookups LISCO does make.
    await createIndexIfMissing(ctx, 'sales_documents', 'idx_sales_documents_message', 'message_id');
    await createIndexIfMissing(ctx, 'sales_documents', 'idx_sales_documents_conversation', 'conversation_id');
    await createIndexIfMissing(ctx, 'exhibition_salespeople', 'idx_exhibition_salespeople_user', 'user_id');
  },
};
