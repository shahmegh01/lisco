// Quotations and proforma invoices. Each document keeps a copy of the seller, customer and line
// details it was made with, so later changes to products or company details never alter a
// document that was already sent.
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
  version: '006',
  name: 'sales_documents',
  async up(ctx) {
    const isMysql = ctx.dbClient === 'mysql';
    const idCol = isMysql ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
    const intCol = isMysql ? 'INT' : 'INTEGER';
    const money = isMysql ? 'DECIMAL(14,2)' : 'REAL';
    const dtNow = isMysql ? 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP' : "TEXT NOT NULL DEFAULT (datetime('now'))";
    const dtNull = isMysql ? 'DATETIME NULL' : 'TEXT NULL';
    const text = isMysql ? 'TEXT' : 'TEXT';

    await addColumnIfMissing(ctx, 'products', 'hsn_code', "VARCHAR(20) DEFAULT ''");
    await addColumnIfMissing(ctx, 'products', 'gst_rate', `${money} NOT NULL DEFAULT 18`);

    await ctx.execRaw(`
      CREATE TABLE IF NOT EXISTS sales_documents (
        id ${idCol},
        doc_type VARCHAR(20) NOT NULL,
        doc_number VARCHAR(40) NOT NULL UNIQUE,
        enquiry_id ${intCol} NOT NULL,
        source_document_id ${intCol} NULL,
        created_by ${intCol} NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'created',
        customer_name VARCHAR(160) DEFAULT '',
        customer_company VARCHAR(200) DEFAULT '',
        customer_gstin VARCHAR(20) DEFAULT '',
        customer_address ${text},
        customer_state VARCHAR(60) DEFAULT '',
        customer_phone VARCHAR(40) DEFAULT '',
        customer_email VARCHAR(160) DEFAULT '',
        supply_type VARCHAR(10) NOT NULL DEFAULT 'intra',
        subtotal ${money} NOT NULL DEFAULT 0,
        discount_total ${money} NOT NULL DEFAULT 0,
        taxable_total ${money} NOT NULL DEFAULT 0,
        cgst_total ${money} NOT NULL DEFAULT 0,
        sgst_total ${money} NOT NULL DEFAULT 0,
        igst_total ${money} NOT NULL DEFAULT 0,
        grand_total ${money} NOT NULL DEFAULT 0,
        valid_until VARCHAR(10) DEFAULT '',
        notes ${text},
        terms ${text},
        seller_json ${text},
        public_token VARCHAR(64) NOT NULL UNIQUE,
        chatwoot_conversation_id ${intCol} NULL,
        chatwoot_message_id ${intCol} NULL,
        send_error ${text},
        sent_by ${intCol} NULL,
        sent_at ${dtNull},
        created_at ${dtNow},
        updated_at ${dtNull},
        FOREIGN KEY (enquiry_id) REFERENCES enquiries(id) ON DELETE CASCADE,
        FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL,
        FOREIGN KEY (sent_by) REFERENCES users(id) ON DELETE SET NULL
      );
    `);

    await ctx.execRaw(`
      CREATE TABLE IF NOT EXISTS sales_document_items (
        id ${idCol},
        document_id ${intCol} NOT NULL,
        product_id ${intCol} NULL,
        name VARCHAR(200) NOT NULL,
        hsn_code VARCHAR(20) DEFAULT '',
        quantity ${money} NOT NULL DEFAULT 1,
        unit_label VARCHAR(40) DEFAULT 'Unit',
        unit_price ${money} NOT NULL DEFAULT 0,
        discount_pct ${money} NOT NULL DEFAULT 0,
        gst_rate ${money} NOT NULL DEFAULT 0,
        taxable_amount ${money} NOT NULL DEFAULT 0,
        tax_amount ${money} NOT NULL DEFAULT 0,
        line_total ${money} NOT NULL DEFAULT 0,
        FOREIGN KEY (document_id) REFERENCES sales_documents(id) ON DELETE CASCADE
      );
    `);

    const indexes = [
      ['sales_documents', 'idx_sales_documents_enquiry', 'enquiry_id'],
      ['sales_documents', 'idx_sales_documents_message', 'chatwoot_message_id'],
      ['sales_document_items', 'idx_sales_document_items_doc', 'document_id'],
    ];
    for (const [table, name, col] of indexes) {
      const exists = isMysql
        ? await ctx.get(
          `SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?`, [table, name])
        : (await ctx.query(`PRAGMA index_list(${table})`)).some((i) => i.name === name);
      if (!exists) await ctx.run(`CREATE INDEX ${name} ON ${table}(${col})`);
    }
  },
  async down() {
    // Additive; rollback leaves the tables in place.
  },
};
