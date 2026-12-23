// Sales suite: customers, GST tax rates, currencies, HTML print templates, payments, tax invoices
// and credit notes, quotation outcomes and revisions.
//
// Existing data is kept: every product gets the tax rate that matches its GST %, every document
// gets a customer record (grouped by GSTIN, else company and phone), and every document keeps
// its amounts in INR.
const fs = require('node:fs');
const path = require('node:path');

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

async function indexIfMissing(ctx, table, name, cols) {
  const exists = ctx.dbClient === 'mysql'
    ? await ctx.get(
      `SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?`, [table, name])
    : (await ctx.query(`PRAGMA index_list(${table})`)).some((i) => i.name === name);
  if (!exists) await ctx.run(`CREATE INDEX ${name} ON ${table}(${cols})`);
}

const TEMPLATE_DIR = path.join(__dirname, '..', 'print-templates');
const readTemplate = (file) => fs.readFileSync(path.join(TEMPLATE_DIR, file), 'utf8');

const TAX_RATES = [
  ['GST 0% (Nil rated)', 0, 'Nil-rated or zero-rated goods'],
  ['GST 0.25%', 0.25, 'Rough diamonds and precious stones'],
  ['GST 3%', 3, 'Gold, silver and jewellery'],
  ['GST 5%', 5, ''],
  ['GST 12%', 12, ''],
  ['GST 18%', 18, 'Standard rate for most machinery and services'],
  ['GST 28%', 28, ''],
  ['GST 40%', 40, 'Luxury and sin goods'],
];

const CURRENCIES = [
  ['INR', 'Indian Rupee', '\u20b9', 1, 'Rupees', 'Paise'],
  ['USD', 'US Dollar', '$', 84, 'US Dollars', 'Cents'],
  ['EUR', 'Euro', '\u20ac', 91, 'Euros', 'Cents'],
  ['GBP', 'British Pound', '\u00a3', 107, 'Pounds', 'Pence'],
  ['AED', 'UAE Dirham', 'AED', 22.9, 'Dirhams', 'Fils'],
];

const PRINT_TEMPLATES = [
  ['Standard quotation', 'quotation'],
  ['Standard proforma invoice', 'proforma'],
  ['Standard tax invoice', 'invoice'],
  ['Standard credit note', 'credit_note'],
  ['Standard payment receipt', 'receipt'],
];

module.exports = {
  version: '010',
  name: 'sales_suite',
  async up(ctx) {
    const isMysql = ctx.dbClient === 'mysql';
    const idCol = isMysql ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
    const intCol = isMysql ? 'INT' : 'INTEGER';
    const money = isMysql ? 'DECIMAL(14,2)' : 'REAL';
    const rate = isMysql ? 'DECIMAL(14,6)' : 'REAL';
    const dtNow = isMysql ? 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP' : "TEXT NOT NULL DEFAULT (datetime('now'))";
    const dtNull = isMysql ? 'DATETIME NULL' : 'TEXT NULL';
    const longText = isMysql ? 'MEDIUMTEXT' : 'TEXT';
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');

    await ctx.execRaw(`
      CREATE TABLE IF NOT EXISTS customers (
        id ${idCol},
        company_name VARCHAR(200) DEFAULT '',
        contact_name VARCHAR(160) DEFAULT '',
        gstin VARCHAR(20) DEFAULT '',
        phone VARCHAR(40) DEFAULT '',
        email VARCHAR(160) DEFAULT '',
        billing_address TEXT,
        billing_state VARCHAR(60) DEFAULT '',
        shipping_address TEXT,
        shipping_state VARCHAR(60) DEFAULT '',
        country VARCHAR(80) DEFAULT 'India',
        currency_code VARCHAR(3) DEFAULT 'INR',
        notes TEXT,
        owner_id ${intCol} NULL,
        created_by ${intCol} NULL,
        is_active ${intCol} NOT NULL DEFAULT 1,
        created_at ${dtNow},
        updated_at ${dtNull},
        FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE SET NULL,
        FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
      );
    `);
    await indexIfMissing(ctx, 'customers', 'idx_customers_gstin', 'gstin');
    await indexIfMissing(ctx, 'customers', 'idx_customers_phone', 'phone');

    await ctx.execRaw(`
      CREATE TABLE IF NOT EXISTS tax_templates (
        id ${idCol},
        name VARCHAR(80) NOT NULL UNIQUE,
        gst_rate ${money} NOT NULL DEFAULT 0,
        description VARCHAR(200) DEFAULT '',
        is_default ${intCol} NOT NULL DEFAULT 0,
        is_active ${intCol} NOT NULL DEFAULT 1,
        created_at ${dtNow},
        updated_at ${dtNull}
      );
    `);

    await ctx.execRaw(`
      CREATE TABLE IF NOT EXISTS currencies (
        id ${idCol},
        code VARCHAR(3) NOT NULL UNIQUE,
        name VARCHAR(60) NOT NULL,
        symbol VARCHAR(8) NOT NULL,
        rate_to_inr ${rate} NOT NULL DEFAULT 1,
        unit_name VARCHAR(40) DEFAULT '',
        fraction_name VARCHAR(40) DEFAULT '',
        is_active ${intCol} NOT NULL DEFAULT 1,
        updated_at ${dtNull}
      );
    `);

    await ctx.execRaw(`
      CREATE TABLE IF NOT EXISTS print_templates (
        id ${idCol},
        name VARCHAR(120) NOT NULL,
        doc_type VARCHAR(20) NOT NULL,
        html ${longText},
        css ${longText},
        is_default ${intCol} NOT NULL DEFAULT 0,
        is_active ${intCol} NOT NULL DEFAULT 1,
        is_system ${intCol} NOT NULL DEFAULT 0,
        created_by ${intCol} NULL,
        updated_by ${intCol} NULL,
        created_at ${dtNow},
        updated_at ${dtNull},
        FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL,
        FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
      );
    `);

    await ctx.execRaw(`
      CREATE TABLE IF NOT EXISTS payments (
        id ${idCol},
        receipt_number VARCHAR(40) NOT NULL UNIQUE,
        document_id ${intCol} NOT NULL,
        enquiry_id ${intCol} NULL,
        customer_id ${intCol} NULL,
        amount ${money} NOT NULL,
        currency_code VARCHAR(3) NOT NULL DEFAULT 'INR',
        exchange_rate ${rate} NOT NULL DEFAULT 1,
        amount_inr ${money} NOT NULL,
        mode VARCHAR(20) NOT NULL DEFAULT 'bank',
        reference VARCHAR(120) DEFAULT '',
        paid_on VARCHAR(10) NOT NULL,
        notes TEXT,
        recorded_by ${intCol} NULL,
        created_at ${dtNow},
        FOREIGN KEY (document_id) REFERENCES sales_documents(id) ON DELETE CASCADE,
        FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL,
        FOREIGN KEY (recorded_by) REFERENCES users(id) ON DELETE SET NULL
      );
    `);
    await indexIfMissing(ctx, 'payments', 'idx_payments_document', 'document_id');
    await indexIfMissing(ctx, 'payments', 'idx_payments_customer', 'customer_id');

    // Links and new document fields.
    await addColumnIfMissing(ctx, 'enquiries', 'customer_id', `${intCol} NULL`);
    await addColumnIfMissing(ctx, 'products', 'tax_template_id', `${intCol} NULL`);
    await addColumnIfMissing(ctx, 'sales_document_items', 'tax_template_id', `${intCol} NULL`);
    await addColumnIfMissing(ctx, 'sales_document_items', 'tax_name', "VARCHAR(80) DEFAULT ''");
    const docCols = [
      ['customer_id', `${intCol} NULL`],
      ['stage', "VARCHAR(20) NOT NULL DEFAULT 'open'"],
      ['stage_reason', 'TEXT'],
      ['stage_at', dtNull],
      ['stage_by', `${intCol} NULL`],
      ['revision_of_id', `${intCol} NULL`],
      ['revision_no', `${intCol} NOT NULL DEFAULT 0`],
      ['currency_code', "VARCHAR(3) NOT NULL DEFAULT 'INR'"],
      ['exchange_rate', `${rate} NOT NULL DEFAULT 1`],
      ['grand_total_inr', `${money} NOT NULL DEFAULT 0`],
      ['print_template_id', `${intCol} NULL`],
      ['shipping_address', 'TEXT'],
      ['shipping_state', "VARCHAR(60) DEFAULT ''"],
      ['amount_paid', `${money} NOT NULL DEFAULT 0`],
      ['payment_status', "VARCHAR(10) DEFAULT ''"],
      ['reason', 'TEXT'],
    ];
    for (const [col, def] of docCols) await addColumnIfMissing(ctx, 'sales_documents', col, def);
    await indexIfMissing(ctx, 'sales_documents', 'idx_sales_documents_customer', 'customer_id');
    await indexIfMissing(ctx, 'sales_documents', 'idx_sales_documents_source', 'source_document_id');
    await indexIfMissing(ctx, 'enquiries', 'idx_enquiries_customer', 'customer_id');

    await ctx.run('UPDATE sales_documents SET grand_total_inr = grand_total WHERE grand_total_inr = 0');
    await ctx.run("UPDATE sales_documents SET payment_status = 'unpaid' WHERE doc_type = 'proforma' AND (payment_status IS NULL OR payment_status = '')");

    // Seed the GST rates and link products to the matching one.
    const taxCount = await ctx.get('SELECT COUNT(*) AS n FROM tax_templates');
    if (!Number(taxCount.n)) {
      for (const [name, gst, description] of TAX_RATES) {
        await ctx.run('INSERT INTO tax_templates (name, gst_rate, description, is_default, created_at) VALUES (?, ?, ?, ?, ?)',
          [name, gst, description, gst === 18 ? 1 : 0, now]);
      }
    }
    const taxes = await ctx.query('SELECT id, gst_rate FROM tax_templates');
    const products = await ctx.query('SELECT id, gst_rate FROM products WHERE tax_template_id IS NULL');
    for (const p of products) {
      let t = taxes.find((x) => Number(x.gst_rate) === Number(p.gst_rate));
      if (!t) {
        const name = `GST ${Number(p.gst_rate)}%`;
        const r = await ctx.run('INSERT INTO tax_templates (name, gst_rate, created_at) VALUES (?, ?, ?)', [name, Number(p.gst_rate), now]);
        t = { id: r.insertId ?? r.lastInsertRowid ?? r.lastID, gst_rate: p.gst_rate };
        taxes.push(t);
      }
      await ctx.run('UPDATE products SET tax_template_id = ? WHERE id = ?', [t.id, p.id]);
    }

    const curCount = await ctx.get('SELECT COUNT(*) AS n FROM currencies');
    if (!Number(curCount.n)) {
      for (const [code, name, symbol, r, unit, fraction] of CURRENCIES) {
        await ctx.run('INSERT INTO currencies (code, name, symbol, rate_to_inr, unit_name, fraction_name, is_active, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)',
          [code, name, symbol, r, unit, fraction, now]);
      }
    }

    const tplCount = await ctx.get('SELECT COUNT(*) AS n FROM print_templates');
    if (!Number(tplCount.n)) {
      const css = readTemplate('standard.css');
      for (const [name, docType] of PRINT_TEMPLATES) {
        const html = readTemplate(docType === 'receipt' ? 'receipt.html' : 'standard.html');
        await ctx.run('INSERT INTO print_templates (name, doc_type, html, css, is_default, is_active, is_system, created_at) VALUES (?, ?, ?, ?, 1, 1, 1, ?)',
          [name, docType, html, css, now]);
      }
    }

    // One customer record per company already quoted; the enquiry and its documents point to it.
    const docs = await ctx.query(`
      SELECT d.id, d.enquiry_id, d.customer_name, d.customer_company, d.customer_gstin, d.customer_address,
             d.customer_state, d.customer_phone, d.customer_email, d.created_by, en.salesperson_id, en.country
      FROM sales_documents d JOIN enquiries en ON en.id = d.enquiry_id
      WHERE d.customer_id IS NULL ORDER BY d.id`);
    const keyOf = (d) => (d.customer_gstin
      ? `g:${String(d.customer_gstin).toUpperCase()}`
      : `c:${String(d.customer_company || d.customer_name || '').trim().toLowerCase()}|${String(d.customer_phone || '').replace(/\D/g, '').slice(-10)}`);
    const made = new Map();
    for (const d of docs) {
      const key = keyOf(d);
      let customerId = made.get(key);
      if (!customerId) {
        const r = await ctx.run(
          `INSERT INTO customers (company_name, contact_name, gstin, phone, email, billing_address, billing_state, country, owner_id, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [d.customer_company || '', d.customer_name || '', String(d.customer_gstin || '').toUpperCase(), d.customer_phone || '', d.customer_email || '',
            d.customer_address || '', d.customer_state || '', d.country || 'India', d.salesperson_id || null, d.created_by || null, now]
        );
        customerId = Number(r.insertId ?? r.lastInsertRowid ?? r.lastID);
        made.set(key, customerId);
      }
      await ctx.run('UPDATE sales_documents SET customer_id = ? WHERE id = ?', [customerId, d.id]);
      await ctx.run('UPDATE enquiries SET customer_id = ? WHERE id = ? AND customer_id IS NULL', [customerId, d.enquiry_id]);
    }
  },
  async down() {
    // Additive; rollback leaves the tables and columns in place.
  },
};
