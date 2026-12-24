// Company branches and bank accounts, and the seller details a document is made with.
//
// The default branch and default bank account are mirrored into the older app_settings keys
// (seller_*, bank_*), so code and integrations that read those keep working.
const db = require('../db');
const docs = require('./documents');

const nowStr = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

const BRANCH_TO_SETTING = {
  legal_name: 'seller_name', gstin: 'seller_gstin', address: 'seller_address', state: 'seller_state',
  phone: 'seller_phone', email: 'seller_email', website: 'seller_website',
};
const BANK_TO_SETTING = {
  bank_name: 'bank_name', account_name: 'bank_account_name', account_number: 'bank_account_number',
  ifsc: 'bank_ifsc', bank_branch: 'bank_branch', upi_id: 'upi_id',
};

const branchView = (b) => ({
  id: Number(b.id), name: b.name, legalName: b.legal_name || '', gstin: b.gstin || '', address: b.address || '', state: b.state || '',
  phone: b.phone || '', email: b.email || '', website: b.website || '',
  isDefault: Boolean(Number(b.is_default)), isActive: Boolean(Number(b.is_active)),
});
const bankView = (k) => ({
  id: Number(k.id), label: k.label, bankName: k.bank_name || '', accountName: k.account_name || '', accountNumber: k.account_number || '',
  last4: String(k.account_number || '').slice(-4), ifsc: k.ifsc || '', bankBranch: k.bank_branch || '', upiId: k.upi_id || '',
  branchId: k.branch_id ? Number(k.branch_id) : null, isDefault: Boolean(Number(k.is_default)), isActive: Boolean(Number(k.is_active)),
});

async function listBranches({ activeOnly = false } = {}) {
  return (await db.query(`SELECT * FROM company_branches ${activeOnly ? 'WHERE is_active = 1' : ''} ORDER BY is_default DESC, name, id`)).map(branchView);
}
async function listBanks({ activeOnly = false } = {}) {
  return (await db.query(`SELECT * FROM bank_accounts ${activeOnly ? 'WHERE is_active = 1' : ''} ORDER BY is_default DESC, label, id`)).map(bankView);
}

async function saveSetting(key, value) {
  const existing = await db.get('SELECT setting_key FROM app_settings WHERE setting_key = ?', [key]);
  if (existing) await db.run('UPDATE app_settings SET setting_value = ?, updated_at = ? WHERE setting_key = ?', [value, nowStr(), key]);
  else await db.run('INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?)', [key, value, nowStr()]);
}

// After a branch or bank account changes: the default ones are copied into the settings keys.
async function syncSettingsFromDefaults() {
  const b = await db.get('SELECT * FROM company_branches WHERE is_default = 1');
  if (b) for (const [col, key] of Object.entries(BRANCH_TO_SETTING)) await saveSetting(key, b[col] || '');
  const k = await db.get('SELECT * FROM bank_accounts WHERE is_default = 1');
  for (const [col, key] of Object.entries(BANK_TO_SETTING)) await saveSetting(key, k ? (k[col] || '') : '');
}

// After the settings keys are saved directly (older API): the default branch / account follow them.
async function syncDefaultsFromSettings(updatedKeys) {
  const s = await docs.getSettings();
  const ts = nowStr();
  if (updatedKeys.some((k) => k.startsWith('seller_') && !k.endsWith('_file'))) {
    const b = await db.get('SELECT id FROM company_branches WHERE is_default = 1');
    const vals = Object.entries(BRANCH_TO_SETTING).map(([, key]) => s[key] || '');
    if (b) {
      await db.run(`UPDATE company_branches SET ${Object.keys(BRANCH_TO_SETTING).map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, [...vals, ts, b.id]);
    } else if (s.seller_name || s.seller_gstin) {
      await db.run(`INSERT INTO company_branches (name, ${Object.keys(BRANCH_TO_SETTING).join(', ')}, is_default, created_at) VALUES ('Head office', ${vals.map(() => '?').join(', ')}, 1, ?)`, [...vals, ts]);
    }
  }
  if (updatedKeys.some((k) => k.startsWith('bank_') || k === 'upi_id')) {
    const k = await db.get('SELECT id FROM bank_accounts WHERE is_default = 1');
    const vals = Object.entries(BANK_TO_SETTING).map(([, key]) => s[key] || '');
    if (k && s.bank_account_number) {
      await db.run(`UPDATE bank_accounts SET ${Object.keys(BANK_TO_SETTING).map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, [...vals, ts, k.id]);
    } else if (!k && s.bank_account_number) {
      await db.run(`INSERT INTO bank_accounts (label, ${Object.keys(BANK_TO_SETTING).join(', ')}, is_default, created_at) VALUES (?, ${vals.map(() => '?').join(', ')}, 1, ?)`,
        [`${s.bank_name || 'Bank'} ${String(s.bank_account_number).slice(-4)}`.trim(), ...vals, ts]);
    }
  }
}

// Which branch and bank account a document uses: the ones asked for (active), else the bank
// account belonging to the branch, else the defaults. Returns settings-shaped seller details.
async function sellerFor({ branchId, bankAccountId } = {}, settings) {
  const s = settings || await docs.getSettings();
  let branch = null;
  if (branchId) {
    branch = await db.get('SELECT * FROM company_branches WHERE id = ? AND is_active = 1', [Number(branchId)]);
    if (!branch) throw Object.assign(new Error('Choose a valid branch'), { status: 400 });
  } else {
    branch = await db.get('SELECT * FROM company_branches WHERE is_default = 1');
  }
  let bank = null;
  if (bankAccountId) {
    bank = await db.get('SELECT * FROM bank_accounts WHERE id = ? AND is_active = 1', [Number(bankAccountId)]);
    if (!bank) throw Object.assign(new Error('Choose a valid bank account'), { status: 400 });
  } else {
    if (branch) bank = await db.get('SELECT * FROM bank_accounts WHERE branch_id = ? AND is_active = 1 ORDER BY is_default DESC, id LIMIT 1', [branch.id]);
    if (!bank) bank = await db.get('SELECT * FROM bank_accounts WHERE is_default = 1 AND is_active = 1');
  }
  const seller = {};
  for (const k of Object.keys(docs.SETTING_DEFAULTS)) {
    if ((k.startsWith('seller_') && !k.endsWith('_file')) || k.startsWith('bank_') || k === 'upi_id') seller[k] = s[k] || '';
  }
  if (branch) for (const [col, key] of Object.entries(BRANCH_TO_SETTING)) seller[key] = branch[col] || '';
  if (branch && branch.name && !branch.is_default) seller.seller_branch = branch.name;
  if (bank) {
    for (const [col, key] of Object.entries(BANK_TO_SETTING)) seller[key] = bank[col] || '';
  } else if (Number((await db.get('SELECT COUNT(*) AS n FROM bank_accounts')).n)) {
    for (const key of Object.values(BANK_TO_SETTING)) seller[key] = ''; // accounts exist but none is active
  }
  return { seller, branch: branch ? branchView(branch) : null, bank: bank ? bankView(bank) : null };
}

module.exports = {
  branchView, bankView, listBranches, listBanks, sellerFor, syncSettingsFromDefaults, syncDefaultsFromSettings,
};
