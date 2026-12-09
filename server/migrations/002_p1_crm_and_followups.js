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

async function createIndexIfMissing(ctx, table, indexName, sql) {
  if (!(await indexExists(ctx, table, indexName))) {
    await ctx.run(sql);
  }
}

module.exports = {
  version: '002',
  name: 'p1_crm_and_followups',
  async up(ctx) {
    const isMysql = ctx.dbClient === 'mysql';
    const idCol = isMysql ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
    const dtNow = isMysql ? 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP' : "TEXT NOT NULL DEFAULT (datetime('now'))";
    const dtNull = isMysql ? 'DATETIME NULL' : 'TEXT NULL';

    await ctx.execRaw(`
      CREATE TABLE IF NOT EXISTS enquiry_followups (
        id ${idCol},
        enquiry_id ${isMysql ? 'INT' : 'INTEGER'} NOT NULL,
        user_id ${isMysql ? 'INT' : 'INTEGER'} NULL,
        followup_type VARCHAR(40) NOT NULL DEFAULT 'call',
        scheduled_at ${dtNull},
        outcome VARCHAR(160) DEFAULT '',
        notes TEXT,
        status VARCHAR(30) NOT NULL DEFAULT 'pending',
        created_at ${dtNow},
        FOREIGN KEY (enquiry_id) REFERENCES enquiries(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS enquiry_notes (
        id ${idCol},
        enquiry_id ${isMysql ? 'INT' : 'INTEGER'} NOT NULL,
        user_id ${isMysql ? 'INT' : 'INTEGER'} NULL,
        note TEXT NOT NULL,
        created_at ${dtNow},
        FOREIGN KEY (enquiry_id) REFERENCES enquiries(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
      );
    `);

    await addColumnIfMissing(ctx, 'categories', 'is_active', isMysql ? 'TINYINT(1) NOT NULL DEFAULT 1' : 'INTEGER NOT NULL DEFAULT 1');
    await addColumnIfMissing(ctx, 'products', 'updated_at', dtNull);

    await createIndexIfMissing(ctx, 'enquiry_followups', 'idx_followups_enquiry', 'CREATE INDEX idx_followups_enquiry ON enquiry_followups(enquiry_id)');
    await createIndexIfMissing(ctx, 'enquiry_notes', 'idx_notes_enquiry', 'CREATE INDEX idx_notes_enquiry ON enquiry_notes(enquiry_id)');
  },
};
