// Shared sales rules: customer records and who may see them, payment totals, quotation expiry,
// and the next steps a document allows for a given user.
const db = require('../db');
const { phoneDigitsSql } = require('./phoneSearch');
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

// `existing`: the saved record when this is an edit. A GSTIN that did not change is not checked
// again (older records keep working); a new or changed one must have a real state code, and the
// state must be the one the GSTIN is registered in.
function parseCustomerRecord(raw = {}, { partial = false, existing = null } = {}) {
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
  const before = existing || {};
  if (c.gstin !== undefined) c.gstin = c.gstin.toUpperCase();
  const gstinChanged = c.gstin !== undefined && c.gstin !== String(before.gstin || '').toUpperCase();
  if (gstinChanged && c.gstin) {
    const problem = docs.gstinProblem(c.gstin);
    if (problem) throw new InputError(problem);
  }
  if (c.email && !EMAIL_FORMAT_RE.test(c.email)) throw new InputError('Email is not valid');
  if (c.billing_state !== undefined) c.billing_state = docs.normaliseState(c.billing_state) || (c.gstin ? docs.stateFromGstin(c.gstin) : '');
  if (c.shipping_state !== undefined) c.shipping_state = docs.normaliseState(c.shipping_state);
  if (c.currency_code !== undefined) c.currency_code = (c.currency_code || 'INR').toUpperCase();
  if (c.country !== undefined && !c.country) c.country = 'India';
  if (!partial && !c.company_name && !c.contact_name) throw new InputError('Enter the company or contact name');
  // The state must agree with the GSTIN (as for company branches), when either of them changes.
  const stateChanged = c.billing_state !== undefined && c.billing_state !== String(before.billing_state || '');
  if (gstinChanged || stateChanged) {
    const gstin = c.gstin !== undefined ? c.gstin : String(before.gstin || '').toUpperCase();
    const state = c.billing_state !== undefined ? c.billing_state : String(before.billing_state || '');
    const registered = docs.stateFromGstin(gstin);
    if (registered && state && registered !== state) throw new InputError(`This GSTIN is registered in ${registered}, not ${state}`);
  }
  return c;
}

// Whether this user may see the customer (an admin sees all of them).
async function canSeeCustomer(customerRow, user) {
  if (user.role === 'admin') return true;
  const scope = customerScope(user);
  return Boolean(await db.get(`SELECT c.id FROM customers c WHERE c.id = ? AND ${scope.sql}`, [customerRow.id, ...scope.params]));
}

// The refusal when a GSTIN is already on another customer. The other customer is named (and its id
// given, so the screen can open it) only to someone who may see it; a salesperson is never told
// another salesperson's customer.
async function gstinTakenError(other, user) {
  if (await canSeeCustomer(other, user)) {
    const err = new InputError(`Another customer already has this GSTIN: ${other.company_name || other.contact_name || `#${other.id}`}`, 409);
    err.extra = { existingCustomerId: Number(other.id) };
    return err;
  }
  return new InputError('Another salesperson already has a customer with this GSTIN. Ask your admin for help.', 409);
}

// A saved customer that looks like the same company: same GSTIN, else same phone or email.
// An active customer is preferred to one that was removed (made inactive).
async function findMatchingCustomer({ gstin, phone, email }, user) {
  const scope = customerScope(user);
  if (gstin) {
    const row = await db.get(`SELECT c.* FROM customers c WHERE c.gstin = ? AND ${scope.sql} ORDER BY c.is_active DESC, c.id LIMIT 1`, [String(gstin).toUpperCase(), ...scope.params]);
    if (row) return row;
  }
  const ph = digits(phone);
  if (ph.length === 10) {
    const rows = await db.query(`SELECT c.* FROM customers c WHERE ${phoneDigitsSql('c.phone')} LIKE ? AND ${scope.sql} ORDER BY c.is_active DESC, c.id LIMIT 5`, [`%${ph}`, ...scope.params]);
    const hit = rows.find((r) => digits(r.phone) === ph);
    if (hit) return hit;
  }
  if (email) {
    const row = await db.get(`SELECT c.* FROM customers c WHERE LOWER(c.email) = ? AND ${scope.sql} ORDER BY c.is_active DESC, c.id LIMIT 1`, [String(email).toLowerCase(), ...scope.params]);
    if (row) return row;
  }
  return null;
}

// Document customer fields -> customer record fields. The record's state is the one its GSTIN is
// registered in (a document may name another place of supply).
function recordFromDocument(c) {
  const gstin = String(c.gstin || '').toUpperCase();
  return {
    company_name: c.company || '', contact_name: c.name || '', gstin, phone: c.phone || '', email: c.email || '',
    billing_address: c.address || '', billing_state: docs.stateFromGstin(gstin) || c.state || '', shipping_address: c.shippingAddress || '', shipping_state: c.shippingState || '',
  };
}

// The customer that already has this GSTIN, other than `exceptId`: the oldest active one this user
// may see (else the oldest inactive one), else the oldest of all. Customers saved before a GSTIN had
// to be unique may share one, and the one this user may see is the one to link or name (an admin
// may see all of them). A removed (inactive) customer is only used when no active one has it.
async function gstinHolder(gstin, user, exceptId = null) {
  const scope = customerScope(user);
  const others = exceptId ? ' AND c.id <> ?' : '';
  const except = exceptId ? [exceptId] : [];
  const visible = await db.get(`SELECT c.* FROM customers c WHERE c.gstin = ?${others} AND ${scope.sql} ORDER BY c.is_active DESC, c.id LIMIT 1`, [gstin, ...except, ...scope.params]);
  if (visible || user.role === 'admin') return visible || null;
  return (await db.get(`SELECT c.* FROM customers c WHERE c.gstin = ?${others} ORDER BY c.is_active DESC, c.id LIMIT 1`, [gstin, ...except])) || null;
}

// Saves the customer typed on a document: updates the chosen record (when `save` is on) or makes
// a new one, and links the enquiry to it. Returns the customer id.
//
// One customer per GSTIN: a GSTIN already on file links the document to that customer, the oldest
// one the user may see when older records share it. When only another salesperson has it, a
// salesperson is refused (without being told whose it is) and asked to go through an admin; an
// admin's document is linked to it.
async function saveDocumentCustomer({ customerId, customer, enquiry, user, save = true, country, currency }) {
  const fields = recordFromDocument(customer);
  let id = null;
  if (customerId) {
    const existing = await customerFor(customerId, user);
    id = Number(existing.id);
    if (save) {
      if (fields.gstin && fields.gstin !== String(existing.gstin || '').toUpperCase()) {
        const other = await gstinHolder(fields.gstin, user, id);
        if (other) throw await gstinTakenError(other, user);
      }
      const sets = Object.keys(fields).map((k) => `${k} = ?`).join(', ');
      await db.run(`UPDATE customers SET ${sets}, updated_at = ? WHERE id = ?`, [...Object.values(fields), nowStr(), id]);
    }
  } else {
    let match = null;
    if (fields.gstin) {
      const holder = await gstinHolder(fields.gstin, user);
      if (holder && !(await canSeeCustomer(holder, user))) throw await gstinTakenError(holder, user);
      match = holder;
    }
    if (!match) {
      const similar = await findMatchingCustomer({ phone: fields.phone, email: fields.email }, user);
      const sameCompany = similar && String(similar.company_name || '').trim().toLowerCase() === String(fields.company_name || '').trim().toLowerCase();
      // A customer with another GSTIN is another business, even with the same name and phone.
      if (sameCompany && (!similar.gstin || !fields.gstin || String(similar.gstin).toUpperCase() === fields.gstin)) match = similar;
    }
    if (match) {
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
// Prices
// ---------------------------------------------------------------------------

// Whether a price in rupees has at most 2 decimals (paise): 555555555.55 has, 10.555 has not. The
// number must be the one its own 2-decimal form stands for, which holds at any size; a fixed
// allowance on price × 100 wrongly refused large prices, whose × 100 is not exactly whole in
// floating point. The tiny error a spreadsheet's arithmetic leaves (10.1 × 3 gives
// 30.299999999999997) still counts as whole paise, as before.
function hasPaiseOnly(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return false;
  return Number(n.toFixed(2)) === n || Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;
}

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

// The balance of one document from what was paid and credited against it:
//   balance   what is still owed, never below 0
//   refundDue what was received plus credited beyond the total (a credit note on a paid invoice)
//   status    unpaid, partial, paid, or credited (fully credited and nothing paid)
function balanceFrom(docRow, paidSum, creditedSum) {
  const total = Number(docRow.grand_total);
  const paid = docs.round2(paidSum);
  const credited = docs.round2(creditedSum);
  const left = docs.round2(total - credited - paid);
  let status = 'unpaid';
  if (left <= 0.004 && total > 0) status = paid > 0 ? 'paid' : 'credited';
  else if (paid > 0 || credited > 0) status = 'partial';
  return { total, paid, credited, balance: Math.max(left, 0), refundDue: Math.max(docs.round2(-left), 0), status };
}

// Runs a query whose `IN (:ids)` is filled with these ids, a few hundred at a time.
async function queryIn(sql, ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    out.push(...await db.query(sql.replace(':ids', chunk.map(() => '?').join(',')), chunk));
  }
  return out;
}

// Credit notes (not cancelled) against each of these tax invoices: Map(invoice id -> total).
async function creditedByInvoice(invoiceIds) {
  const ids = [...new Set(invoiceIds.map(Number))];
  const map = new Map();
  if (!ids.length) return map;
  const rows = await queryIn(
    "SELECT source_document_id AS id, SUM(grand_total) AS total FROM sales_documents WHERE source_document_id IN (:ids) AND doc_type = 'credit_note' AND stage <> 'cancelled' GROUP BY source_document_id",
    ids
  );
  for (const r of rows) map.set(Number(r.id), Number(r.total || 0));
  return map;
}

// Balances of many proforma and tax invoices at once: Map(id -> balance). Payments made against a
// proforma count towards the tax invoice made from it; credit notes reduce their invoice.
async function balancesOf(docRows) {
  const out = new Map();
  if (!docRows.length) return out;
  const sourceIds = [...new Set(docRows.filter((r) => r.doc_type === 'invoice' && r.source_document_id).map((r) => Number(r.source_document_id)))];
  const proformaSources = new Set();
  if (sourceIds.length) {
    for (const s of await queryIn("SELECT id FROM sales_documents WHERE id IN (:ids) AND doc_type = 'proforma'", sourceIds)) proformaSources.add(Number(s.id));
  }
  const payIds = [...new Set([...docRows.map((r) => Number(r.id)), ...proformaSources])];
  const paidBy = new Map();
  for (const p of await queryIn('SELECT document_id, SUM(amount) AS paid FROM payments WHERE document_id IN (:ids) GROUP BY document_id', payIds)) {
    paidBy.set(Number(p.document_id), Number(p.paid || 0));
  }
  const credited = await creditedByInvoice(docRows.filter((r) => r.doc_type === 'invoice').map((r) => r.id));
  for (const r of docRows) {
    let paid = paidBy.get(Number(r.id)) || 0;
    if (r.doc_type === 'invoice' && proformaSources.has(Number(r.source_document_id))) paid += paidBy.get(Number(r.source_document_id)) || 0;
    out.set(Number(r.id), balanceFrom(r, paid, r.doc_type === 'invoice' ? credited.get(Number(r.id)) || 0 : 0));
  }
  return out;
}

// Money owed on a document: the total, less credit notes against it, less payments.
async function balanceOf(docRow) {
  return (await balancesOf([docRow])).get(Number(docRow.id));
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

// Documents made from this quotation or sales order (or from another version of it) that still
// stand, i.e. are not cancelled or replaced by a revision. A quotation becomes one sales order,
// proforma or tax invoice; a sales order one proforma or tax invoice. Another can be made only
// after that one is cancelled.
const CONVERTS_TO = { quotation: ['sales_order', 'proforma', 'invoice'], sales_order: ['proforma', 'invoice'] };

async function liveConversions(docRow) {
  const types = docRow && CONVERTS_TO[docRow.doc_type];
  if (!types) return [];
  const rootId = docRow.revision_of_id || docRow.id;
  return db.query(
    `SELECT d.* FROM sales_documents d
     WHERE d.doc_type IN (${types.map(() => '?').join(', ')}) AND d.stage NOT IN ('cancelled', 'revised')
       AND d.source_document_id IN (SELECT q.id FROM sales_documents q WHERE q.id = ? OR q.revision_of_id = ?)
     ORDER BY d.id`,
    [...types, rootId, rootId]
  );
}

// The sales order a document belongs to: itself, the one it was made from, or the one its proforma
// was made from. null when there is none.
async function orderOf(docRow) {
  let row = docRow;
  for (let i = 0; row && i < 4; i += 1) {
    if (row.doc_type === 'sales_order') return row;
    if (!row.source_document_id) return null;
    row = await db.get('SELECT * FROM sales_documents WHERE id = ?', [row.source_document_id]);
  }
  return null;
}

// A sales order is Invoiced while a tax invoice made from it (or from the proforma made from it)
// stands, and Open again when that invoice is cancelled. Cancelled and revised orders stay so.
async function refreshOrderStage(order, userId = null) {
  const so = order && (await orderOf(order));
  if (!so) return null;
  const row = await db.get('SELECT * FROM sales_documents WHERE id = ?', [so.id]);
  if (!row || ['cancelled', 'revised'].includes(row.stage)) return row;
  const invoice = await db.get(
    `SELECT d.id FROM sales_documents d
     WHERE d.doc_type = 'invoice' AND d.stage <> 'cancelled'
       AND (d.source_document_id = ? OR d.source_document_id IN (
         SELECT p.id FROM sales_documents p WHERE p.doc_type = 'proforma' AND p.source_document_id = ? AND p.stage NOT IN ('cancelled', 'revised')))`,
    [row.id, row.id]
  );
  const next = invoice ? 'invoiced' : 'open';
  if (next !== row.stage) {
    await db.run('UPDATE sales_documents SET stage = ?, stage_reason = ?, stage_at = ?, stage_by = ?, updated_at = ? WHERE id = ?',
      [next, '', nowStr(), userId, nowStr(), row.id]);
  }
  return { ...row, stage: next };
}

// Why this cannot be done to a quotation or sales order that something was already made from, or
// '' when nothing was. `action`: make (a sales order, proforma or tax invoice), revise, reopen,
// reject, cancel. `type`: what was being made.
function conversionMessage(docRow, conversions, action = 'make', type = '') {
  const made = (conversions || [])[0];
  if (!made) return '';
  const n = made.doc_number;
  const what = (docs.DOC_TYPES[docRow.doc_type] || docs.DOC_TYPES.quotation).label.toLowerCase();
  const from = Number(made.source_document_id) === Number(docRow.id) ? `this ${what}` : `an earlier version of this ${what}`;
  const openProforma = made.doc_type === 'proforma' && made.stage === 'open';
  const openOrder = made.doc_type === 'sales_order' && made.stage === 'open';
  if (action === 'make') {
    let next = '';
    if (openProforma && type === 'invoice') next = ` Make the tax invoice from ${n}.`;
    else if (openOrder && ['proforma', 'invoice'].includes(type)) next = ` Make the ${docs.DOC_TYPES[type].label.toLowerCase()} from ${n}.`;
    return `${n} was already made from ${from}.${next}`;
  }
  if (action === 'revise') return `${n} was already made from ${from}, so it can't be revised.${openProforma || openOrder ? ` Revise ${n} instead.` : ''}`;
  const verb = { reopen: 'reopened', reject: 'rejected', cancel: 'cancelled' }[action] || 'changed';
  return `${n} was already made from ${from}, so it can't be ${verb}. Cancel ${n} first.`;
}

// What this user can do next with the document. The screen shows exactly these buttons.
// `conversions`: liveConversions() of a quotation.
function allowedActions(docRow, user, balance, { conversions = [] } = {}) {
  const admin = user.role === 'admin';
  const t = docRow.doc_type;
  const s = docRow.stage;
  const a = { pdf: true, send: s !== 'cancelled' && s !== 'revised' };
  if (t === 'quotation') {
    // Once a proforma or tax invoice stands on it, the quotation is done: changing or reopening it
    // would not change that document. Cancel the proforma or invoice first.
    const converted = conversions.length > 0;
    a.accept = s === 'open' || s === 'expired';
    a.reject = !converted && (s === 'open' || s === 'expired');
    a.reopen = !converted && (s === 'accepted' || s === 'rejected');
    a.revise = !converted && s !== 'revised';
    a.makeOrder = !converted && (s === 'open' || s === 'accepted' || s === 'expired');
    a.makeProforma = a.makeOrder;
    a.makeInvoice = a.makeOrder;
  } else if (t === 'sales_order') {
    // An open order becomes one proforma or one tax invoice. While one stands it is not changed or
    // cancelled: cancel that document first.
    const converted = conversions.length > 0;
    a.revise = s === 'open' && !converted;
    a.makeProforma = s === 'open' && !converted;
    a.makeInvoice = a.makeProforma;
    a.cancel = s === 'open' && !converted;
  } else if (t === 'proforma') {
    a.revise = s === 'open';
    a.makeInvoice = s === 'open';
    a.cancel = s === 'open' && !(balance && balance.paid > 0);
    // Once invoiced, the money is due on the tax invoice.
    a.recordPayment = admin && s === 'open' && balance && balance.balance > 0;
  } else if (t === 'invoice') {
    a.recordPayment = admin && s === 'issued' && balance && balance.balance > 0;
    a.creditNote = admin && s === 'issued' && !(balance && docs.round2(balance.total - balance.credited) <= 0);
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
  canSeeCustomer,
  gstinTakenError,
  gstinHolder,
  parseCustomerRecord,
  findMatchingCustomer,
  recordFromDocument,
  saveDocumentCustomer,
  hasPaiseOnly,
  balanceFrom,
  balanceOf,
  balancesOf,
  creditedByInvoice,
  refreshPaymentStatus,
  expireQuotations,
  liveConversions,
  orderOf,
  refreshOrderStage,
  conversionMessage,
  allowedActions,
};
