// Settings for sales documents: GST tax rates, currencies and HTML print templates. Admin only,
// except the read-only lists the document form needs.
const express = require('express');
const db = require('../db');
const docs = require('../utils/documents');
const print = require('../utils/printTemplates');
const sales = require('../utils/sales');
const branches = require('../utils/branches');
const { logActivity } = require('../utils/activity');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { InputError, text, isUniqueViolation, EMAIL_FORMAT_RE } = require('../utils/validate');

const router = express.Router();

// `field` names the field a message is about (a branch's email, state ...), so a form can show the
// message next to it.
function fail(res, err) {
  if (err instanceof InputError || err instanceof print.TemplateError) {
    return res.status(err.status).json(err.field ? { error: err.message, field: err.field } : { error: err.message });
  }
  if (isUniqueViolation(err)) return res.status(409).json({ error: 'That name is already used' });
  console.error('[sales-setup]', err);
  return res.status(500).json({ error: 'Something went wrong. Please try again.' });
}

const idOf = (v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new InputError('Not found', 404);
  return n;
};

// ---------------------------------------------------------------------------
// Tax rates (GST)
// ---------------------------------------------------------------------------

async function taxView(t) {
  const used = await db.get('SELECT COUNT(*) AS n FROM products WHERE tax_template_id = ?', [t.id]);
  return {
    id: Number(t.id), name: t.name, rate: Number(t.gst_rate), description: t.description || '',
    isDefault: Boolean(Number(t.is_default)), isActive: Boolean(Number(t.is_active)), products: Number(used.n),
  };
}

function parseTax(b, existing = {}) {
  const name = text(b.name ?? existing.name, 'Name', { max: 80, required: true });
  const rateRaw = b.rate ?? existing.gst_rate;
  const rate = Number(rateRaw);
  if (rateRaw === '' || rateRaw === undefined || !Number.isFinite(rate) || rate < 0 || rate > 40) throw new InputError('GST rate must be between 0 and 40%');
  return { name, gst_rate: docs.round2(rate), description: text(b.description ?? existing.description, 'Description', { max: 200 }) };
}

router.get('/taxes', requireAuth, async (req, res) => {
  try {
    const rows = await db.query('SELECT * FROM tax_templates ORDER BY gst_rate, name, id');
    const out = [];
    for (const r of rows) out.push(await taxView(r));
    res.json({ taxes: req.user.role === 'admin' ? out : out.filter((t) => t.isActive) });
  } catch (err) {
    fail(res, err);
  }
});

async function setDefaultTax(id) {
  await db.run('UPDATE tax_templates SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END', [id]);
}

router.post('/taxes', requireAuth, requireAdmin, async (req, res) => {
  try {
    const t = parseTax(req.body || {});
    const r = await db.run('INSERT INTO tax_templates (name, gst_rate, description, is_active, created_at) VALUES (?, ?, ?, 1, ?)', [t.name, t.gst_rate, t.description, sales.nowStr()]);
    const id = Number(r.insertId ?? r.lastInsertRowid ?? r.lastID);
    if (req.body.isDefault) await setDefaultTax(id);
    await logActivity({ actorUserId: req.user.id, entityType: 'tax_template', entityId: id, action: 'tax_created', details: t, ipAddress: req.ip });
    res.status(201).json({ tax: await taxView(await db.get('SELECT * FROM tax_templates WHERE id = ?', [id])) });
  } catch (err) {
    fail(res, err);
  }
});

// Changing a rate changes the products that use it, for documents made from now on. Documents
// already made keep the rate they were made with.
router.put('/taxes/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = idOf(req.params.id);
    const existing = await db.get('SELECT * FROM tax_templates WHERE id = ?', [id]);
    if (!existing) throw new InputError('Tax rate not found', 404);
    const b = req.body || {};
    const t = parseTax(b, existing);
    const active = b.isActive === undefined ? Number(existing.is_active) : (b.isActive ? 1 : 0);
    if (!active && (Number(existing.is_default) || b.isDefault)) throw new InputError('The default tax rate cannot be switched off. Make another one the default first.');
    if (!active) {
      const used = await db.get('SELECT COUNT(*) AS n FROM products WHERE tax_template_id = ? AND is_active = 1', [id]);
      if (Number(used.n)) throw new InputError(`${used.n} active product(s) use this rate. Move them to another rate first.`);
    }
    await db.run('UPDATE tax_templates SET name = ?, gst_rate = ?, description = ?, is_active = ?, updated_at = ? WHERE id = ?', [t.name, t.gst_rate, t.description, active, sales.nowStr(), id]);
    if (b.isDefault) await setDefaultTax(id);
    if (Number(existing.gst_rate) !== t.gst_rate) await db.run('UPDATE products SET gst_rate = ? WHERE tax_template_id = ?', [t.gst_rate, id]);
    await logActivity({ actorUserId: req.user.id, entityType: 'tax_template', entityId: id, action: 'tax_updated', details: { ...t, isActive: Boolean(active) }, ipAddress: req.ip });
    res.json({ tax: await taxView(await db.get('SELECT * FROM tax_templates WHERE id = ?', [id])) });
  } catch (err) {
    fail(res, err);
  }
});

router.delete('/taxes/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = idOf(req.params.id);
    const t = await db.get('SELECT * FROM tax_templates WHERE id = ?', [id]);
    if (!t) throw new InputError('Tax rate not found', 404);
    if (Number(t.is_default)) throw new InputError('The default tax rate cannot be deleted');
    const products = await db.get('SELECT COUNT(*) AS n FROM products WHERE tax_template_id = ?', [id]);
    const lines = await db.get('SELECT COUNT(*) AS n FROM sales_document_items WHERE tax_template_id = ?', [id]);
    if (Number(products.n) || Number(lines.n)) throw new InputError('This rate is used by products or documents, so it can\'t be deleted.', 409);
    await db.run('DELETE FROM tax_templates WHERE id = ?', [id]);
    await logActivity({ actorUserId: req.user.id, entityType: 'tax_template', entityId: id, action: 'tax_deleted', details: { name: t.name }, ipAddress: req.ip });
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// Company branches (each with its own GSTIN, address and state) and bank accounts
// ---------------------------------------------------------------------------

const GSTIN_RE = docs.GSTIN_RE;
const nowTs = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

const STATE_NAMES = new Set(Object.values(docs.GST_STATES));
// Office numbers as people write them: "+91 79 2658 1234", "079-26581234 / 26581235",
// "+91 79 2658 1234, +91 98250 12345", "079 2658 1234 extn 12". Letters other than ext / extn / x
// are refused.
const PHONE_RE = /^[0-9+\-\s().,/;]+$/;
const PHONE_EXT_RE = /(?<![a-z])(?:extn|ext|x)\.?(?![a-z])/gi;
const WEBSITE_RE = /^(https?:\/\/)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d{1,5})?(\/\S*)?$/i;
const GSTIN_EXAMPLE = '24ABCDE1234F1Z6'; // passes the check digit

// An error about one field of the form.
const fieldError = (field, message) => Object.assign(new InputError(message), { field });

// Edit distance, to suggest the state a misspelt one was meant to be.
function distance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= b.length; j += 1) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}
function closestState(value) {
  const v = String(value).toLowerCase().replace(/\s+/g, ' ');
  let best = null;
  for (const name of STATE_NAMES) {
    const d = distance(v, name.toLowerCase());
    if (!best || d < best.d) best = { name, d };
  }
  if (best && best.d <= Math.max(2, Math.floor(v.length / 4))) return best.name;
  // "Bengal" for West Bengal, "Delhi NCR" for Delhi.
  if (v.length < 4) return '';
  return [...STATE_NAMES].find((name) => name.toLowerCase().includes(v) || v.includes(name.toLowerCase())) || '';
}

// The company details printed on documents. A value is checked when it is new or changed, so a
// branch saved before these checks can still be edited.
function parseBranch(b, existing = {}) {
  const pick = (k, col) => (b[k] !== undefined ? b[k] : existing[col]);
  const read = (k, col, label, opts) => {
    try { return text(pick(k, col), label, opts); } catch (err) { err.field = k; throw err; }
  };
  const out = {
    name: read('name', 'name', 'Branch name', { max: 80, required: true }),
    legal_name: read('legalName', 'legal_name', 'Legal name', { max: 160, required: true }),
    gstin: read('gstin', 'gstin', 'GSTIN', { max: 15 }).toUpperCase(),
    address: read('address', 'address', 'Address', { max: 400 }),
    state: docs.normaliseState(read('state', 'state', 'State', { max: 60 })),
    phone: read('phone', 'phone', 'Phone', { max: 40 }),
    email: read('email', 'email', 'Email', { max: 160 }),
    website: read('website', 'website', 'Website', { max: 200 }),
  };
  const changed = (k, col) => out[k] && out[k] !== String(existing[col] || '');
  if (out.gstin && !GSTIN_RE.test(out.gstin)) {
    throw fieldError('gstin', out.gstin.length !== 15
      ? `GSTIN is not valid: a GSTIN has 15 characters (this one has ${out.gstin.length}), e.g. ${GSTIN_EXAMPLE}`
      : `GSTIN is not valid: a GSTIN is 2 digits, the 10-character PAN, then 3 more characters, e.g. ${GSTIN_EXAMPLE}`);
  }
  if (changed('gstin', 'gstin')) {
    const problem = docs.gstinProblem(out.gstin);
    if (problem) throw fieldError('gstin', problem);
  }
  if (changed('state', 'state') && !STATE_NAMES.has(out.state)) {
    const near = closestState(out.state);
    throw fieldError('state', near
      ? `"${out.state}" is not an Indian state or union territory. Did you mean ${near}?`
      : `"${out.state}" is not an Indian state or union territory. Choose one from the list, e.g. Gujarat.`);
  }
  if (changed('email', 'email') && !EMAIL_FORMAT_RE.test(out.email)) throw fieldError('email', 'Email is not valid (e.g. accounts@example.com)');
  if (changed('phone', 'phone')) {
    const digits = out.phone.replace(/\D/g, '').length;
    if (!PHONE_RE.test(out.phone.replace(PHONE_EXT_RE, ' '))) {
      throw fieldError('phone', 'Phone is not valid: use digits with spaces, +, -, brackets, / or "ext" (e.g. +91 79 2658 1234, ext 21)');
    }
    if (digits < 6 || digits > 30) {
      throw fieldError('phone', `Phone is not valid: it has too ${digits < 6 ? 'few' : 'many'} digits (e.g. +91 79 2658 1234)`);
    }
  }
  if (changed('website', 'website') && !WEBSITE_RE.test(out.website)) {
    throw fieldError('website', 'Website is not valid (e.g. www.example.com)');
  }
  if (out.gstin && !out.state) out.state = docs.stateFromGstin(out.gstin);
  if (out.gstin && out.state && docs.stateFromGstin(out.gstin) && docs.stateFromGstin(out.gstin) !== out.state) {
    throw fieldError('state', `This GSTIN is registered in ${docs.stateFromGstin(out.gstin)}, not ${out.state}`);
  }
  return out;
}

function parseBank(b, existing = {}) {
  const pick = (k, col) => (b[k] !== undefined ? b[k] : existing[col]);
  const out = {
    label: text(pick('label', 'label'), 'Name', { max: 80 }),
    bank_name: text(pick('bankName', 'bank_name'), 'Bank', { max: 120, required: true }),
    account_name: text(pick('accountName', 'account_name'), 'Account name', { max: 160 }),
    account_number: text(pick('accountNumber', 'account_number'), 'Account number', { max: 34, required: true }).replace(/\s+/g, ''),
    ifsc: text(pick('ifsc', 'ifsc'), 'IFSC', { max: 11 }).toUpperCase(),
    bank_branch: text(pick('bankBranch', 'bank_branch'), 'Bank branch', { max: 120 }),
    upi_id: text(pick('upiId', 'upi_id'), 'UPI ID', { max: 80 }),
  };
  if (!/^[0-9A-Za-z]{6,34}$/.test(out.account_number)) throw new InputError('Account number should be 6 to 34 letters or digits');
  if (out.ifsc && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(out.ifsc)) throw new InputError('IFSC must be 11 characters, e.g. HDFC0001234');
  if (!out.label) out.label = `${out.bank_name} ${out.account_number.slice(-4)}`;
  const branchId = b.branchId !== undefined ? b.branchId : existing.branch_id;
  out.branch_id = branchId ? Number(branchId) : null;
  return out;
}

async function makeDefault(table, id) {
  await db.run(`UPDATE ${table} SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END`, [id]);
}

router.get('/branches', requireAuth, async (req, res) => {
  try {
    res.json({ branches: await branches.listBranches({ activeOnly: req.user.role !== 'admin' }) });
  } catch (err) { fail(res, err); }
});

router.post('/branches', requireAuth, requireAdmin, async (req, res) => {
  try {
    const v = parseBranch(req.body || {});
    const first = !Number((await db.get('SELECT COUNT(*) AS n FROM company_branches')).n);
    const r = await db.run(
      `INSERT INTO company_branches (name, legal_name, gstin, address, state, phone, email, website, is_default, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [v.name, v.legal_name, v.gstin, v.address, v.state, v.phone, v.email, v.website, first ? 1 : 0, nowTs()]
    );
    const id = Number(r.insertId ?? r.lastInsertRowid ?? r.lastID);
    if (first) await branches.syncSettingsFromDefaults();
    await logActivity({ actorUserId: req.user.id, entityType: 'settings', action: 'branch_added', details: { name: v.name }, ipAddress: req.ip });
    res.status(201).json({ branch: branches.branchView(await db.get('SELECT * FROM company_branches WHERE id = ?', [id])) });
  } catch (err) { fail(res, err); }
});

router.put('/branches/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = idOf(req.params.id);
    const existing = await db.get('SELECT * FROM company_branches WHERE id = ?', [id]);
    if (!existing) throw new InputError('Branch not found', 404);
    const b = req.body || {};
    const v = parseBranch(b, existing);
    let isActive = Number(existing.is_active);
    if (b.isActive !== undefined) {
      if (!b.isActive && Number(existing.is_default)) throw new InputError('Make another branch the default before hiding this one');
      isActive = b.isActive ? 1 : 0;
    }
    if (b.isDefault && !isActive) throw new InputError('A hidden branch cannot be the default');
    await db.run(
      `UPDATE company_branches SET name = ?, legal_name = ?, gstin = ?, address = ?, state = ?, phone = ?, email = ?, website = ?, is_active = ?, updated_at = ? WHERE id = ?`,
      [v.name, v.legal_name, v.gstin, v.address, v.state, v.phone, v.email, v.website, isActive, nowTs(), id]
    );
    if (b.isDefault) await makeDefault('company_branches', id);
    await branches.syncSettingsFromDefaults();
    res.json({ branch: branches.branchView(await db.get('SELECT * FROM company_branches WHERE id = ?', [id])) });
  } catch (err) { fail(res, err); }
});

router.delete('/branches/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = idOf(req.params.id);
    const existing = await db.get('SELECT * FROM company_branches WHERE id = ?', [id]);
    if (!existing) throw new InputError('Branch not found', 404);
    if (Number(existing.is_default)) throw new InputError('The default branch cannot be deleted');
    const used = await db.get('SELECT COUNT(*) AS n FROM sales_documents WHERE company_branch_id = ?', [id]);
    if (Number(used.n)) throw new InputError(`${used.n} document${Number(used.n) === 1 ? ' was' : 's were'} made from this branch, so it can't be deleted.`, 409);
    await db.run('UPDATE bank_accounts SET branch_id = NULL WHERE branch_id = ?', [id]);
    await db.run('DELETE FROM company_branches WHERE id = ?', [id]);
    res.json({ ok: true });
  } catch (err) { fail(res, err); }
});

router.get('/banks', requireAuth, async (req, res) => {
  try {
    const list = await branches.listBanks({ activeOnly: req.user.role !== 'admin' });
    // Salespeople only need to choose an account, not see its full number.
    res.json({ banks: req.user.role === 'admin' ? list : list.map(({ accountNumber, ...rest }) => rest) });
  } catch (err) { fail(res, err); }
});

async function checkBranch(id) {
  if (id && !(await db.get('SELECT id FROM company_branches WHERE id = ?', [id]))) throw new InputError('Choose a valid branch');
}

router.post('/banks', requireAuth, requireAdmin, async (req, res) => {
  try {
    const v = parseBank(req.body || {});
    await checkBranch(v.branch_id);
    const first = !Number((await db.get('SELECT COUNT(*) AS n FROM bank_accounts')).n);
    const r = await db.run(
      `INSERT INTO bank_accounts (label, bank_name, account_name, account_number, ifsc, bank_branch, upi_id, branch_id, is_default, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [v.label, v.bank_name, v.account_name, v.account_number, v.ifsc, v.bank_branch, v.upi_id, v.branch_id, first ? 1 : 0, nowTs()]
    );
    const id = Number(r.insertId ?? r.lastInsertRowid ?? r.lastID);
    if (first) await branches.syncSettingsFromDefaults();
    await logActivity({ actorUserId: req.user.id, entityType: 'settings', action: 'bank_account_added', details: { label: v.label }, ipAddress: req.ip });
    res.status(201).json({ bank: branches.bankView(await db.get('SELECT * FROM bank_accounts WHERE id = ?', [id])) });
  } catch (err) { fail(res, err); }
});

router.put('/banks/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = idOf(req.params.id);
    const existing = await db.get('SELECT * FROM bank_accounts WHERE id = ?', [id]);
    if (!existing) throw new InputError('Bank account not found', 404);
    const b = req.body || {};
    const v = parseBank(b, existing);
    await checkBranch(v.branch_id);
    let isActive = Number(existing.is_active);
    if (b.isActive !== undefined) {
      if (!b.isActive && Number(existing.is_default)) throw new InputError('Make another account the default before hiding this one');
      isActive = b.isActive ? 1 : 0;
    }
    if (b.isDefault && !isActive) throw new InputError('A hidden account cannot be the default');
    await db.run(
      `UPDATE bank_accounts SET label = ?, bank_name = ?, account_name = ?, account_number = ?, ifsc = ?, bank_branch = ?, upi_id = ?, branch_id = ?, is_active = ?, updated_at = ? WHERE id = ?`,
      [v.label, v.bank_name, v.account_name, v.account_number, v.ifsc, v.bank_branch, v.upi_id, v.branch_id, isActive, nowTs(), id]
    );
    if (b.isDefault) await makeDefault('bank_accounts', id);
    await branches.syncSettingsFromDefaults();
    res.json({ bank: branches.bankView(await db.get('SELECT * FROM bank_accounts WHERE id = ?', [id])) });
  } catch (err) { fail(res, err); }
});

router.delete('/banks/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = idOf(req.params.id);
    const existing = await db.get('SELECT * FROM bank_accounts WHERE id = ?', [id]);
    if (!existing) throw new InputError('Bank account not found', 404);
    if (Number(existing.is_default)) throw new InputError('The default account cannot be deleted');
    const used = await db.get('SELECT COUNT(*) AS n FROM sales_documents WHERE bank_account_id = ?', [id]);
    if (Number(used.n)) throw new InputError(`${used.n} document${Number(used.n) === 1 ? ' shows' : 's show'} this account, so it can't be deleted.`, 409);
    await db.run('DELETE FROM bank_accounts WHERE id = ?', [id]);
    res.json({ ok: true });
  } catch (err) { fail(res, err); }
});

// ---------------------------------------------------------------------------
// Currencies (rupees are fixed at 1)
// ---------------------------------------------------------------------------

const currencyView = (c) => ({
  id: Number(c.id), code: c.code, name: c.name, symbol: c.symbol, rate: Number(c.rate_to_inr),
  unitName: c.unit_name || '', fractionName: c.fraction_name || '', isActive: Boolean(Number(c.is_active)), updatedAt: c.updated_at,
});

router.get('/currencies', requireAuth, async (req, res) => {
  try {
    const rows = await docs.getCurrencies({ activeOnly: req.user.role !== 'admin' });
    res.json({ currencies: rows.map(currencyView) });
  } catch (err) {
    fail(res, err);
  }
});

function parseCurrency(b, existing = {}) {
  const code = text(b.code ?? existing.code, 'Code', { max: 3, required: true }).toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) throw new InputError('The code is 3 letters, e.g. USD');
  const rate = Number(b.rate ?? existing.rate_to_inr);
  if (!Number.isFinite(rate) || rate <= 0 || rate > 100000) throw new InputError('Enter the rate: how many rupees one unit is worth');
  return {
    code,
    name: text(b.name ?? existing.name, 'Name', { max: 60, required: true }),
    symbol: text(b.symbol ?? existing.symbol, 'Symbol', { max: 8, required: true }),
    rate_to_inr: Math.round(rate * 1e6) / 1e6,
    unit_name: text(b.unitName ?? existing.unit_name, 'Name in words', { max: 40 }) || code,
    fraction_name: text(b.fractionName ?? existing.fraction_name, 'Cents name', { max: 40 }) || 'Cents',
  };
}

router.post('/currencies', requireAuth, requireAdmin, async (req, res) => {
  try {
    const c = parseCurrency(req.body || {});
    if (c.code === 'INR') throw new InputError('Rupees are already set up');
    const r = await db.run('INSERT INTO currencies (code, name, symbol, rate_to_inr, unit_name, fraction_name, is_active, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)',
      [c.code, c.name, c.symbol, c.rate_to_inr, c.unit_name, c.fraction_name, sales.nowStr()]);
    const id = Number(r.insertId ?? r.lastInsertRowid ?? r.lastID);
    await logActivity({ actorUserId: req.user.id, entityType: 'currency', entityId: id, action: 'currency_created', details: c, ipAddress: req.ip });
    res.status(201).json({ currency: currencyView(await db.get('SELECT * FROM currencies WHERE id = ?', [id])) });
  } catch (err) {
    fail(res, err);
  }
});

router.put('/currencies/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = idOf(req.params.id);
    const existing = await db.get('SELECT * FROM currencies WHERE id = ?', [id]);
    if (!existing) throw new InputError('Currency not found', 404);
    const b = req.body || {};
    if (existing.code === 'INR') throw new InputError('Rupees are the base currency and cannot be changed');
    const c = parseCurrency({ ...b, code: existing.code }, existing);
    const active = b.isActive === undefined ? Number(existing.is_active) : (b.isActive ? 1 : 0);
    await db.run('UPDATE currencies SET name = ?, symbol = ?, rate_to_inr = ?, unit_name = ?, fraction_name = ?, is_active = ?, updated_at = ? WHERE id = ?',
      [c.name, c.symbol, c.rate_to_inr, c.unit_name, c.fraction_name, active, sales.nowStr(), id]);
    await logActivity({ actorUserId: req.user.id, entityType: 'currency', entityId: id, action: 'currency_updated', details: { ...c, isActive: Boolean(active) }, ipAddress: req.ip });
    res.json({ currency: currencyView(await db.get('SELECT * FROM currencies WHERE id = ?', [id])) });
  } catch (err) {
    fail(res, err);
  }
});

router.delete('/currencies/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = idOf(req.params.id);
    const c = await db.get('SELECT * FROM currencies WHERE id = ?', [id]);
    if (!c) throw new InputError('Currency not found', 404);
    if (c.code === 'INR') throw new InputError('Rupees cannot be deleted');
    const used = await db.get('SELECT COUNT(*) AS n FROM sales_documents WHERE currency_code = ?', [c.code]);
    if (Number(used.n)) throw new InputError('Documents use this currency, so it can\'t be deleted.', 409);
    const customers = await db.get('SELECT COUNT(*) AS n FROM customers WHERE currency_code = ?', [c.code]);
    if (Number(customers.n)) throw new InputError(`${customers.n} customer${Number(customers.n) === 1 ? ' uses' : 's use'} this currency, so it can't be deleted. Change their currency first.`, 409);
    await db.run('DELETE FROM currencies WHERE id = ?', [id]);
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// Print templates
// ---------------------------------------------------------------------------

const templateView = (t, full = false) => ({
  id: Number(t.id), name: t.name, docType: t.doc_type, docTypeLabel: print.TEMPLATE_TYPES[t.doc_type] || t.doc_type,
  isDefault: Boolean(Number(t.is_default)), isActive: Boolean(Number(t.is_active)), isSystem: Boolean(Number(t.is_system)),
  updatedAt: t.updated_at || t.created_at,
  ...(full ? { html: t.html || '', css: t.css || '' } : {}),
});

router.get('/print-templates', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rows = await print.listTemplates({});
    res.json({ templates: rows.map((t) => templateView(t)), types: print.TEMPLATE_TYPES, engine: print.printAvailable() ? 'chrome' : 'builtin' });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/print-templates/guide', requireAuth, requireAdmin, (req, res) => {
  res.json({ guide: print.VARIABLE_GUIDE });
});

router.get('/print-templates/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    await print.upgradeSystemDesigns();
    const t = await db.get('SELECT * FROM print_templates WHERE id = ?', [idOf(req.params.id)]);
    if (!t) throw new InputError('Template not found', 404);
    res.json({ template: templateView(t, true), warnings: print.templateWarnings(t.html, t.doc_type) });
  } catch (err) {
    fail(res, err);
  }
});

function parseTemplate(b, existing = {}) {
  const docType = String(b.docType ?? existing.doc_type ?? '');
  if (!print.TEMPLATE_TYPES[docType]) throw new InputError('Choose what the template is for');
  const html = String(b.html ?? existing.html ?? '');
  const css = String(b.css ?? existing.css ?? '');
  if (!html.trim()) throw new InputError('The template HTML is empty');
  if (html.length > 200000 || css.length > 100000) throw new InputError('The template is too large');
  if (/<script\b/i.test(html)) throw new InputError('Templates cannot contain <script>: they are printed with JavaScript switched off');
  // Errors stop the save; fields LISCO does not fill in only give warnings (shown under the editor).
  const { warnings } = print.checkTemplate(html, docType);
  return { name: text(b.name ?? existing.name, 'Name', { max: 120, required: true }), doc_type: docType, html, css, warnings };
}

async function setDefaultTemplate(id, docType) {
  await db.run('UPDATE print_templates SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END WHERE doc_type = ?', [id, docType]);
}

router.post('/print-templates', requireAuth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    let base = {};
    if (b.copyFromId) {
      base = await db.get('SELECT * FROM print_templates WHERE id = ?', [idOf(b.copyFromId)]) || {};
      if (!base.id) throw new InputError('Template to copy not found', 404);
      base = { ...base, name: b.name || `${base.name} (copy)` };
    } else if (!b.html) {
      const type = String(b.docType || 'quotation');
      base = { doc_type: type, html: print.ORIGINAL.html(type), css: print.ORIGINAL.css() };
    }
    const t = parseTemplate(b, base);
    const r = await db.run('INSERT INTO print_templates (name, doc_type, html, css, is_default, is_active, is_system, created_by, created_at) VALUES (?, ?, ?, ?, 0, 1, 0, ?, ?)',
      [t.name, t.doc_type, t.html, t.css, req.user.id, sales.nowStr()]);
    const id = Number(r.insertId ?? r.lastInsertRowid ?? r.lastID);
    const others = await db.get('SELECT COUNT(*) AS n FROM print_templates WHERE doc_type = ? AND is_default = 1', [t.doc_type]);
    if (b.isDefault || !Number(others.n)) await setDefaultTemplate(id, t.doc_type);
    await logActivity({ actorUserId: req.user.id, entityType: 'print_template', entityId: id, action: 'print_template_created', details: { name: t.name, docType: t.doc_type }, ipAddress: req.ip });
    res.status(201).json({ template: templateView(await db.get('SELECT * FROM print_templates WHERE id = ?', [id]), true), warnings: t.warnings });
  } catch (err) {
    fail(res, err);
  }
});

router.put('/print-templates/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = idOf(req.params.id);
    const existing = await db.get('SELECT * FROM print_templates WHERE id = ?', [id]);
    if (!existing) throw new InputError('Template not found', 404);
    const b = req.body || {};
    if (b.restoreOriginal) {
      b.html = print.ORIGINAL.html(existing.doc_type);
      b.css = print.ORIGINAL.css();
    }
    if (b.docType && b.docType !== existing.doc_type && Number(existing.is_default)) throw new InputError('This is the default template for its type. Make another one the default before moving it.');
    const t = parseTemplate(b, existing);
    const active = b.isActive === undefined ? Number(existing.is_active) : (b.isActive ? 1 : 0);
    if (!active && Number(existing.is_default)) throw new InputError('The default template cannot be switched off. Make another one the default first.');
    await db.run('UPDATE print_templates SET name = ?, doc_type = ?, html = ?, css = ?, is_active = ?, updated_by = ?, updated_at = ? WHERE id = ?',
      [t.name, t.doc_type, t.html, t.css, active, req.user.id, sales.nowStr(), id]);
    if (b.isDefault) await setDefaultTemplate(id, t.doc_type);
    await logActivity({ actorUserId: req.user.id, entityType: 'print_template', entityId: id, action: b.restoreOriginal ? 'print_template_restored' : 'print_template_updated', details: { name: t.name }, ipAddress: req.ip });
    res.json({ template: templateView(await db.get('SELECT * FROM print_templates WHERE id = ?', [id]), true), warnings: t.warnings });
  } catch (err) {
    fail(res, err);
  }
});

router.delete('/print-templates/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = idOf(req.params.id);
    const t = await db.get('SELECT * FROM print_templates WHERE id = ?', [id]);
    if (!t) throw new InputError('Template not found', 404);
    if (Number(t.is_default)) throw new InputError('The default template cannot be deleted. Make another one the default first.');
    if (Number(t.is_system)) throw new InputError('The standard templates cannot be deleted. Switch it off instead.');
    await db.run('UPDATE sales_documents SET print_template_id = NULL WHERE print_template_id = ?', [id]);
    await db.run('DELETE FROM print_templates WHERE id = ?', [id]);
    await logActivity({ actorUserId: req.user.id, entityType: 'print_template', entityId: id, action: 'print_template_deleted', details: { name: t.name }, ipAddress: req.ip });
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

// Preview of unsaved HTML/CSS: with a real document when one is given (filled exactly as its PDF
// is), else a sample one.
async function previewContext(b, user, docType) {
  const settings = await docs.getSettings();
  if (b.documentId) {
    const documentRoutes = require('./documents');
    const { docRow } = await documentRoutes.documentFor(b.documentId, user);
    const items = await db.query('SELECT * FROM sales_document_items WHERE document_id = ? ORDER BY id', [docRow.id]);
    return print.buildContext(docRow, items, await documentRoutes.printExtras(docRow));
  }
  const currency = b.currency ? await docs.getCurrency(b.currency) : null;
  return print.sampleContext(docType, settings, currency);
}

router.post('/print-templates/preview', requireAuth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const docType = print.TEMPLATE_TYPES[b.docType] ? b.docType : 'quotation';
    if (/<script\b/i.test(String(b.html || ''))) throw new InputError('Templates cannot contain <script>');
    const ctx = await previewContext(b, req.user, docType);
    const html = print.documentHtml({ html: String(b.html || ''), css: String(b.css || '') }, ctx, { screen: 'frame' });
    res.json({ html, warnings: print.templateWarnings(String(b.html || ''), docType) });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/print-templates/preview.pdf', requireAuth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const docType = print.TEMPLATE_TYPES[b.docType] ? b.docType : 'quotation';
    if (/<script\b/i.test(String(b.html || ''))) throw new InputError('Templates cannot contain <script>');
    const ctx = await previewContext(b, req.user, docType);
    const pdf = await print.htmlToPdf(print.documentHtml({ html: String(b.html || ''), css: String(b.css || '') }, ctx), { footer: ctx.doc.number });
    if (!pdf) throw new InputError('This server has no Chrome to print HTML templates with, so documents use the built-in design. Install Google Chrome or Chromium (or set CHROME_PATH).', 503);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="preview.pdf"');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(pdf);
  } catch (err) {
    fail(res, err);
  }
});

module.exports = router;
