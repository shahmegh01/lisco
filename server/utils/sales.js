// Shared sales rules: customer records and who may see them, payment totals, quotation expiry,
// and the next steps a document allows for a given user.
const db = require('../db');
const docs = require('./documents');
const { InputError, text, EMAIL_FORMAT_RE } = require('./validate');

const today = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10); // India date
const nowStr = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const digits = (s) => String(s || '').replace(/\D/g, '').slice(-10);

// ---------------------------------------------------------------------------
// Customers
// ---------------------------------------------------------------------------

// SQL condition (and params) for the customers a user may see: an admin all of them, a
// salesperson those they own or that belong to one of their enquiries.
function customerScope(user, alias = 'c') {
  if (user.role === 'admin') return { sql: '1=1', params: [] };
  return {
    sql: `(${alias}.owner_id = ? OR EXISTS (SELECT 1 FROM enquiries ce WHERE ce.customer_id = ${alias}.id AND ce.salesperson_id = ?))`,
    params: [user.id, user.id],
  };
}

async function customerFor(id, user) {
  const cid = Number(id);
  if (!Number.isInteger(cid) || cid <= 0) throw new InputError('Customer not found', 404);
  const scope = customerScope(user);
  const row = await db.get(`SELECT c.* FROM customers c WHERE c.id = ? AND ${scope.sql}`, [cid, ...scope.params]);
  if (!row) {
    const exists = await db.get('SELECT id FROM customers WHERE id = ?', [cid]);
    throw new InputError(exists ? 'Access denied' : 'Customer not found', exists ? 403 : 404);
  }
  return row;
}

function parseCustomerRecord(raw = {}, { partial = false } = {}) {
  const pick = (k, label, max) => (partial && raw[k] === undefined ? undefined : text(raw[k], label, { max }));
  const c = {
    company_name: pick('company_name', 'Company', 200),
    contact_name: pick('contact_name', 'Contact name', 160),
    gstin: pick('gstin', 'GSTIN', 15),
    phone: pick('phone', 'Phone', 40),
    email: pick('email', 'Email', 160),
    billing_address: pick('billing_address', 'Billing address', 400),
    billing_state: pick('billing_state', 'State', 60),
    shipping_address: pick('shipping_address', 'Delivery address', 400),
    shipping_state: pick('shipping_state', 'Delivery state', 60),
    country: pick('country', 'Country', 80),
    currency_code: pick('currency_code', 'Currency', 3),
    notes: pick('notes', 'Notes', 2000),
  };
  for (const k of Object.keys(c)) if (c[k] === undefined) delete c[k];
  if (c.gstin !== undefined) {
    c.gstin = c.gstin.toUpperCase();
    if (c.gstin && !docs.GSTIN_RE.test(c.gstin)) throw new InputError('GSTIN is not valid (15 characters, e.g. 27ABCDE1234F1Z5)');
  }
  if (c.email && !EMAIL_FORMAT_RE.test(c.email)) throw new InputError('Email is not valid');
  if (c.billing_state !== undefined) c.billing_state = docs.normaliseState(c.billing_state) || (c.gstin ? docs.stateFromGstin(c.gstin) : '');
  if (c.shipping_state !== undefined) c.shipping_state = docs.normaliseState(c.shipping_state);
  if (c.currency_code !== undefined) c.currency_code = (c.currency_code || 'INR').toUpperCase();
  if (c.country !== undefined && !c.country) c.country = 'India';
  if (!partial && !c.company_name && !c.contact_name) throw new InputError('Enter the company or contact name');
  return c;
}

// A saved customer that looks like the same company: same GSTIN, else same phone or email.
async function findMatchingCustomer({ gstin, phone, email }, user) {
  const scope = customerScope(user);
  if (gstin) {
    const row = await db.get(`SELECT c.* FROM customers c WHERE c.gstin = ? AND ${scope.sql} ORDER BY c.id LIMIT 1`, [String(gstin).toUpperCase(), ...scope.params]);
    if (row) return row;
  }
  const ph = digits(phone);
  if (ph.length === 10) {
    const rows = await db.query(`SELECT c.* FROM customers c WHERE c.phone LIKE ? AND ${scope.sql} ORDER BY c.id LIMIT 5`, [`%${ph}`, ...scope.params]);
    const hit = rows.find((r) => digits(r.phone) === ph);
    if (hit) return hit;
  }
  if (email) {
    const row = await db.get(`SELECT c.* FROM customers c WHERE LOWER(c.email) = ? AND ${scope.sql} ORDER BY c.id LIMIT 1`, [String(email).toLowerCase(), ...scope.params]);
    if (row) return row;
  }
  return null;
}

// Document customer fields -> customer record fields.
function recordFromDocument(c) {
  return {
    company_name: c.company || '', contact_name: c.name || '', gstin: c.gstin || '', phone: c.phone || '', email: c.email || '',
    billing_address: c.address || '', billing_state: c.state || '', shipping_address: c.shippingAddress || '', shipping_state: c.shippingState || '',
  };
}

// Saves the customer typed on a document: updates the chosen record (when `save` is on) or makes
// a new one, and links the enquiry to it. Returns the customer id.
async function saveDocumentCustomer({ customerId, customer, enquiry, user, save = true, country, currency }) {
  const fields = recordFromDocument(customer);
  let id = null;
  if (customerId) {
    const existing = await customerFor(customerId, user);
    id = Number(existing.id);
    if (save) {
      const sets = Object.keys(fields).map((k) => `${k} = ?`).join(', ');
      await db.run(`UPDATE customers SET ${sets}, updated_at = ? WHERE id = ?`, [...Object.values(fields), nowStr(), id]);
    }
  } else {
    const match = await findMatchingCustomer({ gstin: fields.gstin, phone: fields.phone, email: fields.email }, user);
    if (match && String(match.company_name || '').trim().toLowerCase() === String(fields.company_name || '').trim().toLowerCase()) {
      id = Number(match.id);
    } else {
      const r = await db.run(
        `INSERT INTO customers (company_name, contact_name, gstin, phone, email, billing_address, billing_state, shipping_address, shipping_state,
           country, currency_code, owner_id, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [fields.company_name, fields.contact_name, fields.gstin, fields.phone, fields.email, fields.billing_address, fields.billing_state,
          fields.shipping_address, fields.shipping_state, country || 'India', currency || 'INR', enquiry ? enquiry.salesperson_id : user.id, user.id, nowStr()]
      );
      id = Number(r.insertId ?? r.lastInsertRowid ?? r.lastID);
    }
  }
  if (enquiry && !enquiry.customer_id) await db.run('UPDATE enquiries SET customer_id = ? WHERE id = ? AND customer_id IS NULL', [id, enquiry.id]);
  return id;
}

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

// Money owed on a document: the total, less credit notes against it, less payments. Payments
// made against a proforma count towards the tax invoice made from it.
async function balanceOf(docRow) {
  const ids = [docRow.id];
  if (docRow.doc_type === 'invoice' && docRow.source_document_id) {
    const src = await db.get('SELECT id, doc_type FROM sales_documents WHERE id = ?', [docRow.source_document_id]);
    if (src && src.doc_type === 'proforma') ids.push(src.id);
  }
  const paidRow = await db.get(`SELECT COALESCE(SUM(amount), 0) AS paid FROM payments WHERE document_id IN (${ids.map(() => '?').join(',')})`, ids);
  let credited = 0;
  if (docRow.doc_type === 'invoice') {
    const cn = await db.get("SELECT COALESCE(SUM(grand_total), 0) AS total FROM sales_documents WHERE doc_type = 'credit_note' AND source_document_id = ? AND stage <> 'cancelled'", [docRow.id]);
    credited = Number(cn.total);
  }
  const paid = docs.round2(paidRow.paid);
  const total = Number(docRow.grand_total);
  const balance = docs.round2(total - credited - paid);
  let status = 'unpaid';
  if (balance <= 0.004 && total > 0) status = 'paid';
  else if (paid > 0 || credited > 0) status = 'partial';
  return { total, paid, credited, balance: Math.max(balance, 0), status };
}

// Stores the paid amount and status on the document (and on the invoice made from a proforma).
async function refreshPaymentStatus(docId) {
  const docRow = await db.get('SELECT * FROM sales_documents WHERE id = ?', [docId]);
  if (!docRow || !['proforma', 'invoice'].includes(docRow.doc_type)) return null;
  const b = await balanceOf(docRow);
  await db.run('UPDATE sales_documents SET amount_paid = ?, payment_status = ?, updated_at = ? WHERE id = ?', [b.paid, b.status, nowStr(), docRow.id]);
  if (docRow.doc_type === 'proforma') {
    const invoices = await db.query("SELECT id FROM sales_documents WHERE doc_type = 'invoice' AND source_document_id = ?", [docRow.id]);
    for (const inv of invoices) await refreshPaymentStatus(inv.id);
  }
  return b;
}

// ---------------------------------------------------------------------------
// Quotation expiry and allowed actions
// ---------------------------------------------------------------------------

async function expireQuotations() {
  await db.run(
    "UPDATE sales_documents SET stage = 'expired', stage_at = ? WHERE doc_type = 'quotation' AND stage = 'open' AND valid_until <> '' AND valid_until IS NOT NULL AND valid_until < ?",
    [nowStr(), today()]
  );
}

// What this user can do next with the document. The screen shows exactly these buttons.
function allowedActions(docRow, user, balance) {
  const admin = user.role === 'admin';
  const t = docRow.doc_type;
  const s = docRow.stage;
  const a = { pdf: true, send: s !== 'cancelled' && s !== 'revised' };
  if (t === 'quotation') {
    a.accept = s === 'open' || s === 'expired';
    a.reject = s === 'open' || s === 'expired';
    a.reopen = s === 'accepted' || s === 'rejected';
    a.revise = s !== 'revised';
    a.makeProforma = s === 'open' || s === 'accepted' || s === 'expired';
    a.makeInvoice = a.makeProforma;
  } else if (t === 'proforma') {
    a.revise = s === 'open';
    a.makeInvoice = s === 'open';
    a.cancel = s === 'open' && !(balance && balance.paid > 0);
    a.recordPayment = admin && s !== 'cancelled' && s !== 'revised' && balance && balance.balance > 0;
  } else if (t === 'invoice') {
    a.recordPayment = admin && s === 'issued' && balance && balance.balance > 0;
    a.creditNote = admin && s === 'issued';
    a.cancel = admin && s === 'issued' && !(balance && (balance.paid > 0 || balance.credited > 0));
  } else if (t === 'credit_note') {
    a.cancel = admin && s === 'issued';
  }
  for (const k of Object.keys(a)) if (!a[k]) delete a[k];
  return Object.keys(a);
}

module.exports = {
  today,
  nowStr,
  customerScope,
  customerFor,
  parseCustomerRecord,
  findMatchingCustomer,
  recordFromDocument,
  saveDocumentCustomer,
  balanceOf,
  refreshPaymentStatus,
  expireQuotations,
  allowedActions,
};
