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

async function tableExists(ctx, table) {
  if (ctx.dbClient === 'mysql') {
    const row = await ctx.get(
      'SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
      [table]
    );
    return Boolean(row);
  }
  return Boolean(await ctx.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [table]));
}

async function addColumnIfMissing(ctx, table, col, definition) {
  const exists = await columnExists(ctx, table, col);
  if (!exists) {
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
  const exists = await indexExists(ctx, table, indexName);
  if (!exists) {
    await ctx.run(sql);
  }
}

module.exports = {
  version: '001',
  name: 'p0_enterprise_integrity',
  async up(ctx) {
    const isMysql = ctx.dbClient === 'mysql';
    const idCol = isMysql ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
    const dtNow = isMysql ? 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP' : "TEXT NOT NULL DEFAULT (datetime('now'))";
    const dtNull = isMysql ? 'DATETIME NULL' : 'TEXT NULL';

    // 1. New enterprise relational tables (additive)
    await ctx.execRaw(`
      CREATE TABLE IF NOT EXISTS roles (
        id ${idCol},
        name VARCHAR(60) NOT NULL UNIQUE,
        description VARCHAR(255) DEFAULT '',
        created_at ${dtNow}
      );

      CREATE TABLE IF NOT EXISTS authentication_sessions (
        id ${idCol},
        jti VARCHAR(80) NOT NULL UNIQUE,
        user_id ${isMysql ? 'INT' : 'INTEGER'} NOT NULL,
        ip_address VARCHAR(80) DEFAULT '',
        user_agent VARCHAR(255) DEFAULT '',
        expires_at ${isMysql ? 'DATETIME NOT NULL' : 'TEXT NOT NULL'},
        revoked_at ${dtNull},
        created_at ${dtNow},
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS customer_consents (
        id ${idCol},
        enquiry_id ${isMysql ? 'INT' : 'INTEGER'} NOT NULL,
        phone VARCHAR(40) NOT NULL,
        consent_granted ${isMysql ? 'TINYINT(1)' : 'INTEGER'} NOT NULL DEFAULT 1,
        consent_source VARCHAR(60) NOT NULL DEFAULT 'stall_form',
        captured_by ${isMysql ? 'INT' : 'INTEGER'} NULL,
        captured_at ${dtNow},
        FOREIGN KEY (enquiry_id) REFERENCES enquiries(id) ON DELETE CASCADE,
        FOREIGN KEY (captured_by) REFERENCES users(id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS activity_logs (
        id ${idCol},
        actor_user_id ${isMysql ? 'INT' : 'INTEGER'} NULL,
        entity_type VARCHAR(60) NOT NULL,
        entity_id ${isMysql ? 'INT' : 'INTEGER'} NULL,
        action VARCHAR(80) NOT NULL,
        details_json TEXT,
        ip_address VARCHAR(80) DEFAULT '',
        created_at ${dtNow},
        FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL
      );
    `);

    // Seed standard roles
    for (const [roleName, desc] of [
      ['admin', 'Full company administrator access'],
      ['salesperson', 'Exhibition stall salesperson access scoped to assigned exhibitions'],
    ]) {
      const existingRole = await ctx.get('SELECT id FROM roles WHERE name = ?', [roleName]);
      if (!existingRole) {
        await ctx.run('INSERT INTO roles (name, description) VALUES (?, ?)', [roleName, desc]);
      }
    }

    // 2. Additive columns on existing tables
    await addColumnIfMissing(ctx, 'exhibitions', 'country', isMysql ? "VARCHAR(120) DEFAULT ''" : "TEXT DEFAULT ''");
    await addColumnIfMissing(ctx, 'exhibitions', 'hall_stall', isMysql ? "VARCHAR(160) DEFAULT ''" : "TEXT DEFAULT ''");
    await addColumnIfMissing(ctx, 'exhibitions', 'archived_at', dtNull);
    if (isMysql) {
      await ctx.run("ALTER TABLE exhibitions MODIFY COLUMN status ENUM('active', 'upcoming', 'completed', 'cancelled') NOT NULL DEFAULT 'active'");
    }

    await addColumnIfMissing(ctx, 'users', 'last_login_at', dtNull);
    await addColumnIfMissing(ctx, 'users', 'updated_at', dtNull);

    await addColumnIfMissing(ctx, 'enquiries', 'whatsapp_number', isMysql ? "VARCHAR(40) DEFAULT ''" : "TEXT DEFAULT ''");
    await addColumnIfMissing(ctx, 'enquiries', 'city', isMysql ? "VARCHAR(120) DEFAULT ''" : "TEXT DEFAULT ''");
    await addColumnIfMissing(ctx, 'enquiries', 'state', isMysql ? "VARCHAR(120) DEFAULT ''" : "TEXT DEFAULT ''");
    await addColumnIfMissing(ctx, 'enquiries', 'country', isMysql ? "VARCHAR(120) DEFAULT ''" : "TEXT DEFAULT ''");
    await addColumnIfMissing(ctx, 'enquiries', 'pincode', isMysql ? "VARCHAR(30) DEFAULT ''" : "TEXT DEFAULT ''");
    await addColumnIfMissing(ctx, 'enquiries', 'field_sources', isMysql ? 'TEXT' : "TEXT DEFAULT ''");
    await addColumnIfMissing(ctx, 'enquiries', 'idempotency_key', isMysql ? 'VARCHAR(120) NULL' : 'TEXT NULL');
    await addColumnIfMissing(ctx, 'enquiries', 'updated_at', dtNull);

    await addColumnIfMissing(ctx, 'enquiry_products', 'product_name', isMysql ? "VARCHAR(180) DEFAULT ''" : "TEXT DEFAULT ''");
    await addColumnIfMissing(ctx, 'enquiry_products', 'sku', isMysql ? "VARCHAR(80) DEFAULT ''" : "TEXT DEFAULT ''");
    await addColumnIfMissing(ctx, 'enquiry_products', 'unit_price', isMysql ? 'DECIMAL(12,2) NOT NULL DEFAULT 0.00' : 'REAL NOT NULL DEFAULT 0');
    await addColumnIfMissing(ctx, 'enquiry_products', 'unit_label', isMysql ? "VARCHAR(50) DEFAULT 'Unit'" : "TEXT DEFAULT 'Unit'");
    await addColumnIfMissing(ctx, 'enquiry_products', 'category_name', isMysql ? "VARCHAR(120) DEFAULT ''" : "TEXT DEFAULT ''");

    // whatsapp_logs is only there on databases made before migration 013 removed it.
    if (await tableExists(ctx, 'whatsapp_logs')) {
      await addColumnIfMissing(ctx, 'whatsapp_logs', 'retry_count', isMysql ? 'INT NOT NULL DEFAULT 0' : 'INTEGER NOT NULL DEFAULT 0');
      await addColumnIfMissing(ctx, 'whatsapp_logs', 'last_retry_at', dtNull);
      await addColumnIfMissing(ctx, 'whatsapp_logs', 'updated_at', dtNull);
    }

    // 3. Indexes
    await createIndexIfMissing(ctx, 'enquiries', 'idx_enquiries_idempotency', 'CREATE UNIQUE INDEX idx_enquiries_idempotency ON enquiries(idempotency_key)');
    await createIndexIfMissing(ctx, 'enquiries', 'idx_enquiries_mobile_exh', 'CREATE INDEX idx_enquiries_mobile_exh ON enquiries(exhibition_id, mobile)');
    await createIndexIfMissing(ctx, 'authentication_sessions', 'idx_sessions_user', 'CREATE INDEX idx_sessions_user ON authentication_sessions(user_id)');
    await createIndexIfMissing(ctx, 'activity_logs', 'idx_activity_entity', 'CREATE INDEX idx_activity_entity ON activity_logs(entity_type, entity_id)');

    // 4. Non-destructive backfill for historical enquiry_products & enquiries.whatsapp_number
    const rowsToBackfill = await ctx.query(
      `SELECT ep.id, p.name, p.sku, p.unit_price, p.unit_label, COALESCE(c.name, '') AS category_name
       FROM enquiry_products ep
       JOIN products p ON p.id = ep.product_id
       LEFT JOIN categories c ON c.id = p.category_id
       WHERE ep.product_name IS NULL OR ep.product_name = ''`
    );
    for (const r of rowsToBackfill) {
      await ctx.run(
        `UPDATE enquiry_products
         SET product_name = ?, sku = ?, unit_price = ?, unit_label = ?, category_name = ?
         WHERE id = ?`,
        [r.name, r.sku, Number(r.unit_price || 0), r.unit_label || 'Unit', r.category_name || '', r.id]
      );
    }

    await ctx.run(
      "UPDATE enquiries SET whatsapp_number = mobile WHERE whatsapp_number IS NULL OR whatsapp_number = ''"
    );
  },
};
