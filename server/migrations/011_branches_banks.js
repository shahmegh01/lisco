// Company branches and bank accounts.
//
// A business can bill from more than one branch (each with its own GSTIN, address and state) and
// receive money into more than one bank account. Each document records which branch and which
// account it was made with. The company and bank already set up become the default branch and the
// default account, so nothing changes for existing data.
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
  if (!(await columnExists(ctx, table, col))) await ctx.run(`ALTER TABLE ${table} ADD COLUMN ${col} ${definition}`);
}

module.exports = {
  version: '011',
  name: 'branches_banks',
  async up(ctx) {
    const isMysql = ctx.dbClient === 'mysql';
    const idCol = isMysql ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
    const intCol = isMysql ? 'INT' : 'INTEGER';
    const dtNow = isMysql ? 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP' : "TEXT NOT NULL DEFAULT (datetime('now'))";
    const dtNull = isMysql ? 'DATETIME NULL' : 'TEXT NULL';
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');

    await ctx.execRaw(`
      CREATE TABLE IF NOT EXISTS company_branches (
        id ${idCol},
        name VARCHAR(80) NOT NULL,
        legal_name VARCHAR(160) NOT NULL DEFAULT '',
        gstin VARCHAR(15) DEFAULT '',
        address VARCHAR(400) DEFAULT '',
        state VARCHAR(60) DEFAULT '',
        phone VARCHAR(40) DEFAULT '',
        email VARCHAR(160) DEFAULT '',
        website VARCHAR(200) DEFAULT '',
        is_default ${intCol} NOT NULL DEFAULT 0,
        is_active ${intCol} NOT NULL DEFAULT 1,
        created_at ${dtNow},
        updated_at ${dtNull}
      );
    `);
    await ctx.execRaw(`
      CREATE TABLE IF NOT EXISTS bank_accounts (
        id ${idCol},
        label VARCHAR(80) NOT NULL,
        bank_name VARCHAR(120) DEFAULT '',
        account_name VARCHAR(160) DEFAULT '',
        account_number VARCHAR(34) NOT NULL,
        ifsc VARCHAR(11) DEFAULT '',
        bank_branch VARCHAR(120) DEFAULT '',
        upi_id VARCHAR(80) DEFAULT '',
        branch_id ${intCol} NULL,
        is_default ${intCol} NOT NULL DEFAULT 0,
        is_active ${intCol} NOT NULL DEFAULT 1,
        created_at ${dtNow},
        updated_at ${dtNull},
        FOREIGN KEY (branch_id) REFERENCES company_branches(id) ON DELETE SET NULL
      );
    `);
    await addColumnIfMissing(ctx, 'sales_documents', 'company_branch_id', `${intCol} NULL`);
    await addColumnIfMissing(ctx, 'sales_documents', 'bank_account_id', `${intCol} NULL`);

    const rows = await ctx.query('SELECT setting_key, setting_value FROM app_settings');
    const s = Object.fromEntries(rows.map((r) => [r.setting_key, r.setting_value || '']));
    const branches = await ctx.get('SELECT COUNT(*) AS n FROM company_branches');
    if (!Number(branches.n) && (s.seller_name || s.seller_gstin || s.seller_address)) {
      await ctx.run(
        `INSERT INTO company_branches (name, legal_name, gstin, address, state, phone, email, website, is_default, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        ['Head office', s.seller_name || '', s.seller_gstin || '', s.seller_address || '', s.seller_state || '', s.seller_phone || '', s.seller_email || '', s.seller_website || '', now]
      );
    }
    const banks = await ctx.get('SELECT COUNT(*) AS n FROM bank_accounts');
    if (!Number(banks.n) && s.bank_account_number) {
      const label = `${s.bank_name || 'Bank'} ${String(s.bank_account_number).slice(-4)}`.trim();
      await ctx.run(
        `INSERT INTO bank_accounts (label, bank_name, account_name, account_number, ifsc, bank_branch, upi_id, is_default, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        [label, s.bank_name || '', s.bank_account_name || '', s.bank_account_number, s.bank_ifsc || '', s.bank_branch || '', s.upi_id || '', now]
      );
    }
    const b = await ctx.get('SELECT id FROM company_branches WHERE is_default = 1');
    if (b) await ctx.run('UPDATE sales_documents SET company_branch_id = ? WHERE company_branch_id IS NULL', [b.id]);
    const k = await ctx.get('SELECT id FROM bank_accounts WHERE is_default = 1');
    if (k) await ctx.run("UPDATE sales_documents SET bank_account_id = ? WHERE bank_account_id IS NULL AND doc_type IN ('proforma', 'invoice')", [k.id]);
  },
  async down() {
    // Additive; rollback leaves the tables and columns in place.
  },
};
