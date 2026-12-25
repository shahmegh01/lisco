// Import products and customers from a CSV or Excel file. Two steps: `preview` checks every row
// and says what would happen (add, update, error) without saving; `commit` saves the rows that
// have no errors, in one transaction. Admin only.
const express = require('express');
const multer = require('multer');
const ExcelJS = require('exceljs');
const db = require('../db');
const docs = require('../utils/documents');
const sales = require('../utils/sales');
const { logActivity } = require('../utils/activity');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { InputError } = require('../utils/validate');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
const MAX_ROWS = 2000;

function fail(res, err) {
  if (err instanceof InputError) return res.status(err.status).json({ error: err.message });
  console.error('[imports]', err);
  return res.status(500).json({ error: 'The file could not be imported. Please check it and try again.' });
}

// ---------------------------------------------------------------------------
// Reading the file
// ---------------------------------------------------------------------------

// RFC 4180 CSV: quoted fields, "" inside quotes, commas and line breaks inside quotes.
function parseCsv(textIn) {
  const textStr = String(textIn).replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < textStr.length; i += 1) {
    const ch = textStr[i];
    if (quoted) {
      if (ch === '"') {
        if (textStr[i + 1] === '"') { field += '"'; i += 1; } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && textStr[i + 1] === '\n') i += 1;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}

async function parseXlsx(buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const ws = wb.worksheets[0];
  if (!ws) return [];
  const rows = [];
  ws.eachRow({ includeEmpty: false }, (r) => {
    const cells = [];
    for (let c = 1; c <= ws.columnCount; c += 1) {
      const v = r.getCell(c).value;
      let out = v;
      if (v && typeof v === 'object') out = v.text ?? v.result ?? (v.richText ? v.richText.map((t) => t.text).join('') : (v instanceof Date ? v.toISOString().slice(0, 10) : ''));
      cells.push(out === null || out === undefined ? '' : String(out));
    }
    rows.push(cells);
  });
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}

const norm = (h) => String(h || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

async function readRows(file, columns) {
  if (!file) throw new InputError('Choose a CSV or Excel (.xlsx) file');
  const name = String(file.originalname || '').toLowerCase();
  let rows;
  if (name.endsWith('.xlsx')) rows = await parseXlsx(file.buffer);
  else if (name.endsWith('.csv') || file.mimetype === 'text/csv') rows = parseCsv(file.buffer.toString('utf8'));
  else throw new InputError('Use a .csv or .xlsx file');
  if (rows.length < 2) throw new InputError('The file has no rows under the header');
  if (rows.length - 1 > MAX_ROWS) throw new InputError(`Import at most ${MAX_ROWS} rows at a time`);
  // Header names are matched loosely: "GST %", "gst_rate" and "GST rate" are the same column.
  const header = rows[0].map(norm);
  const index = {};
  for (const col of columns) {
    const names = [col.key, ...(col.aliases || [])].map(norm);
    const i = header.findIndex((h) => names.includes(h));
    if (i >= 0) index[col.key] = i;
  }
  const missing = columns.filter((c) => c.required && index[c.key] === undefined).map((c) => c.label);
  if (missing.length) throw new InputError(`The file has no column for: ${missing.join(', ')}. Download the sample file to see the headings.`);
  const unknown = rows[0].filter((h, i) => String(h).trim() && !Object.values(index).includes(i));
  return {
    rows: rows.slice(1).map((r, n) => {
      const data = {};
      for (const [k, i] of Object.entries(index)) data[k] = String(r[i] ?? '').trim();
      return { line: n + 2, data };
    }),
    matched: Object.keys(index),
    ignored: unknown,
  };
}

// ---------------------------------------------------------------------------
// Products
// ---------------------------------------------------------------------------

const PRODUCT_COLUMNS = [
  { key: 'name', label: 'Name', required: true, aliases: ['product', 'product_name'] },
  { key: 'sku', label: 'SKU', aliases: ['code', 'item_code'] },
  { key: 'category', label: 'Category' },
  { key: 'price', label: 'Price', required: true, aliases: ['unit_price', 'rate', 'price_inr'] },
  { key: 'unit', label: 'Unit', aliases: ['unit_label', 'uom'] },
  { key: 'hsn_code', label: 'HSN code', aliases: ['hsn', 'hsn_sac'] },
  { key: 'gst_rate', label: 'GST %', aliases: ['gst', 'gst_percent', 'tax_rate', 'tax'] },
  { key: 'description', label: 'Description' },
  { key: 'active', label: 'Active', aliases: ['is_active', 'status'] },
];

async function checkProducts(rows) {
  const taxes = await db.query('SELECT id, name, gst_rate FROM tax_templates WHERE is_active = 1');
  const categories = await db.query('SELECT id, name FROM categories');
  const catByName = new Map(categories.map((c) => [c.name.trim().toLowerCase(), c]));
  const skus = new Map((await db.query('SELECT id, sku FROM products')).map((p) => [String(p.sku).toUpperCase(), p.id]));
  const seen = new Set();
  const newCategories = new Set();
  return {
    rows: rows.map(({ line, data }) => {
      const errors = [];
      const name = data.name;
      if (!name) errors.push('Name is empty');
      if (name.length > 160) errors.push('Name is longer than 160 characters');
      const price = Number(String(data.price).replace(/[,₹\s]/g, ''));
      if (data.price === '' || !Number.isFinite(price) || price < 0) errors.push('Price must be a number, 0 or more');
      else if (!sales.hasPaiseOnly(price)) errors.push('Price can have at most 2 decimal places');
      const sku = String(data.sku || '').toUpperCase();
      if (sku.length > 60) errors.push('SKU is longer than 60 characters');
      if (sku && seen.has(sku)) errors.push('This SKU appears twice in the file');
      if (sku) seen.add(sku);
      const hsn = String(data.hsn_code || '').replace(/[\s.]/g, ''); // "8481 80" and "8481.80" are 848180
      if (hsn && !/^\d{4,8}$/.test(hsn)) errors.push('HSN code must be 4 to 8 digits');
      let tax = null;
      if (data.gst_rate) {
        const raw = data.gst_rate.trim();
        tax = taxes.find((t) => t.name.toLowerCase() === raw.toLowerCase());
        if (!tax) {
          const rate = Number(raw.replace('%', ''));
          tax = taxes.find((t) => Number(t.gst_rate) === rate);
          if (!tax) errors.push(`No tax rate "${raw}" in Settings > Taxes`);
        }
      }
      let categoryId = null;
      if (data.category) {
        const c = catByName.get(data.category.toLowerCase());
        if (c) categoryId = c.id; else newCategories.add(data.category);
      }
      const activeRaw = String(data.active || '').toLowerCase();
      const active = !['0', 'no', 'false', 'inactive', 'n'].includes(activeRaw);
      const existingId = sku ? skus.get(sku) : null;
      return {
        line,
        action: errors.length ? 'error' : (existingId ? 'update' : 'add'),
        errors,
        label: `${name}${sku ? ` (${sku})` : ''}`,
        value: { name, sku, price, unit: data.unit || 'Unit', hsn, taxId: tax ? Number(tax.id) : null, gst: tax ? Number(tax.gst_rate) : null, categoryName: data.category || '', categoryId, description: data.description || '', active, existingId },
      };
    }),
    notes: newCategories.size ? [`New categories will be made: ${[...newCategories].join(', ')}`] : [],
  };
}

async function saveProducts(rows, user) {
  const def = await db.get('SELECT id, gst_rate FROM tax_templates WHERE is_active = 1 ORDER BY is_default DESC, id LIMIT 1');
  const catIds = new Map();
  const now = sales.nowStr();
  for (const { value: v } of rows) {
    let categoryId = v.categoryId;
    if (!categoryId && v.categoryName) {
      const key = v.categoryName.toLowerCase();
      if (!catIds.has(key)) {
        const existing = await db.get('SELECT id FROM categories WHERE LOWER(name) = ?', [key]);
        if (existing) catIds.set(key, existing.id);
        else {
          const r = await db.run('INSERT INTO categories (name) VALUES (?)', [v.categoryName]);
          catIds.set(key, Number(r.insertId ?? r.lastInsertRowid ?? r.lastID));
        }
      }
      categoryId = catIds.get(key);
    }
    if (v.existingId) {
      const cur = await db.get('SELECT * FROM products WHERE id = ?', [v.existingId]);
      await db.run(
        `UPDATE products SET name = ?, unit_price = ?, unit_label = ?, hsn_code = ?, gst_rate = ?, tax_template_id = ?, category_id = ?, description = ?, is_active = ?, updated_at = ? WHERE id = ?`,
        [v.name, v.price, v.unit, v.hsn || cur.hsn_code || '', v.gst ?? cur.gst_rate, v.taxId ?? cur.tax_template_id, categoryId ?? cur.category_id, v.description || cur.description || '', v.active ? 1 : 0, now, v.existingId]
      );
    } else {
      await db.run(
        `INSERT INTO products (category_id, sku, name, description, unit_price, unit_label, image_url, is_active, hsn_code, gst_rate, tax_template_id)
         VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?)`,
        [categoryId, v.sku || `PRD-${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 5).toUpperCase()}`, v.name, v.description, v.price, v.unit,
          v.active ? 1 : 0, v.hsn, v.gst ?? (def ? Number(def.gst_rate) : 18), v.taxId ?? (def ? def.id : null)]
      );
    }
  }
  await logActivity({ actorUserId: user.id, entityType: 'product', action: 'products_imported', details: { rows: rows.length } });
}

// ---------------------------------------------------------------------------
// Customers
// ---------------------------------------------------------------------------

const CUSTOMER_COLUMNS = [
  { key: 'company_name', label: 'Company', aliases: ['company', 'firm', 'customer'] },
  { key: 'contact_name', label: 'Contact name', aliases: ['contact', 'name', 'contact_person'] },
  { key: 'gstin', label: 'GSTIN', aliases: ['gst_number', 'gst_no'] },
  { key: 'phone', label: 'Phone', aliases: ['mobile', 'whatsapp'] },
  { key: 'email', label: 'Email' },
  { key: 'billing_address', label: 'Billing address', aliases: ['address'] },
  { key: 'billing_state', label: 'State', aliases: ['state'] },
  { key: 'shipping_address', label: 'Delivery address', aliases: ['ship_to', 'delivery_address'] },
  { key: 'shipping_state', label: 'Delivery state' },
  { key: 'country', label: 'Country' },
  { key: 'currency_code', label: 'Currency', aliases: ['currency'] },
  { key: 'notes', label: 'Notes' },
];

async function checkCustomers(rows) {
  const byGstin = new Map((await db.query("SELECT * FROM customers WHERE gstin <> ''")).map((c) => [String(c.gstin).toUpperCase(), c]));
  const currencies = new Set((await docs.getCurrencies()).map((c) => c.code));
  const seen = new Set();
  return {
    rows: rows.map(({ line, data }) => {
      const errors = [];
      let value = null;
      // A row for a customer already saved (same GSTIN) is checked as an edit of it: its GSTIN is
      // not checked again.
      const saved = byGstin.get(String(data.gstin || '').trim().toUpperCase()) || null;
      try {
        value = sales.parseCustomerRecord(data, { existing: saved });
      } catch (err) {
        errors.push(err.message);
      }
      if (value && value.currency_code && !currencies.has(value.currency_code)) errors.push(`Currency ${value.currency_code} is not set up in Settings > Currencies`);
      if (value && value.gstin) {
        if (seen.has(value.gstin)) errors.push('This GSTIN appears twice in the file');
        seen.add(value.gstin);
      }
      const existingId = value && value.gstin && byGstin.get(value.gstin) ? Number(byGstin.get(value.gstin).id) : null;
      return {
        line,
        action: errors.length ? 'error' : (existingId ? 'update' : 'add'),
        errors,
        label: data.company_name || data.contact_name || '(no name)',
        value: value ? { ...value, existingId } : null,
      };
    }),
    notes: ['Customers are matched by GSTIN: a row with a GSTIN already saved updates that customer.'],
  };
}

async function saveCustomers(rows, user) {
  const now = sales.nowStr();
  for (const { value } of rows) {
    const { existingId, ...c } = value;
    const cols = Object.keys(c);
    if (existingId) {
      await db.run(`UPDATE customers SET ${cols.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, [...cols.map((k) => c[k]), now, existingId]);
    } else {
      await db.run(`INSERT INTO customers (${cols.join(', ')}, owner_id, created_by, created_at) VALUES (${cols.map(() => '?').join(', ')}, ?, ?, ?)`,
        [...cols.map((k) => c[k]), user.id, user.id, now]);
    }
  }
  await logActivity({ actorUserId: user.id, entityType: 'customer', action: 'customers_imported', details: { rows: rows.length } });
}

const ENTITIES = {
  products: { columns: PRODUCT_COLUMNS, check: checkProducts, save: saveProducts, sample: [
    ['Name', 'SKU', 'Category', 'Price', 'Unit', 'HSN code', 'GST %', 'Description', 'Active'],
    ['Centrifugal pump 5 HP', 'PUMP-5HP', 'Pumps', '42000', 'Nos', '8413', '18', 'Cast iron body, 2900 rpm', 'Yes'],
    ['Spare impeller kit', 'IMP-KIT', 'Spares', '1850', 'Set', '8413', '12', '', 'Yes'],
  ] },
  customers: { columns: CUSTOMER_COLUMNS, check: checkCustomers, save: saveCustomers, sample: [
    ['Company', 'Contact name', 'GSTIN', 'Phone', 'Email', 'Billing address', 'State', 'Delivery address', 'Delivery state', 'Country', 'Currency', 'Notes'],
    ['Sabarmati Textile Mills', 'Hardik Shah', '24AAACS1234K1ZN', '+91 98250 11223', 'purchase@sabarmatitex.example', '14 GIDC Estate, Naroda, Ahmedabad 382330', 'Gujarat', '', '', 'India', 'INR', ''],
    ['Gulf Agro Trading LLC', 'Omar Haddad', '', '+971 50 123 4567', 'omar@gulfagro.example', 'Office 1204, Business Bay, Dubai', '', '', '', 'United Arab Emirates', 'AED', 'Export customer'],
  ] },
};

function entityOf(req) {
  const e = ENTITIES[req.params.entity];
  if (!e) throw new InputError('Unknown import', 404);
  return e;
}

const csvCell = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));

router.get('/:entity/sample.csv', requireAuth, requireAdmin, (req, res) => {
  try {
    const e = entityOf(req);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="lisco-${req.params.entity}-sample.csv"`);
    res.send(`\uFEFF${e.sample.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`);
  } catch (err) {
    fail(res, err);
  }
});

function single(req, res, next) {
  upload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'The file must be 5 MB or smaller' : 'Could not read the file' });
    return next();
  });
}

function summary(checked) {
  const count = (a) => checked.rows.filter((r) => r.action === a).length;
  return { add: count('add'), update: count('update'), error: count('error'), total: checked.rows.length };
}

router.post('/:entity/preview', requireAuth, requireAdmin, single, async (req, res) => {
  try {
    const e = entityOf(req);
    const { rows, matched, ignored } = await readRows(req.file, e.columns);
    const checked = await e.check(rows);
    res.json({
      summary: summary(checked),
      columns: e.columns.filter((c) => matched.includes(c.key)).map((c) => c.label),
      ignored,
      notes: checked.notes,
      rows: checked.rows.map(({ line, action, errors, label }) => ({ line, action, errors, label })),
    });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/:entity/commit', requireAuth, requireAdmin, single, async (req, res) => {
  try {
    const e = entityOf(req);
    const { rows } = await readRows(req.file, e.columns);
    const checked = await e.check(rows);
    const good = checked.rows.filter((r) => r.action !== 'error');
    if (!good.length) throw new InputError('No rows can be imported. Fix the errors in the file and try again.');
    await db.transaction(() => e.save(good, req.user));
    res.json({ summary: summary(checked), imported: good.length, skipped: checked.rows.length - good.length });
  } catch (err) {
    fail(res, err);
  }
});

router.parseCsv = parseCsv;
module.exports = router;
