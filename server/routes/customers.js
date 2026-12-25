// Customer records: one per company, with its GSTIN, billing and delivery address. Quotations and
// invoices fill in from here, and the record shows every document, payment and enquiry.
// An admin sees every customer; a salesperson those of their own visitors.
const express = require('express');
const db = require('../db');
const docs = require('../utils/documents');
const sales = require('../utils/sales');
const { logActivity } = require('../utils/activity');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { InputError, queryString } = require('../utils/validate');
const { phoneDigitsSql, phoneSearchDigits } = require('../utils/phoneSearch');

const router = express.Router();

function fail(res, err) {
  // err.extra: e.g. { existingCustomerId } when the GSTIN is on a customer this user may open.
  if (err instanceof InputError) return res.status(err.status).json({ ...(err.extra || {}), error: err.message });
  console.error('[customers]', err);
  return res.status(500).json({ error: 'Something went wrong with this customer. Please try again.' });
}

function view(c, extra = {}) {
  return {
    id: c.id,
    companyName: c.company_name || '',
    contactName: c.contact_name || '',
    gstin: c.gstin || '',
    phone: c.phone || '',
    email: c.email || '',
    billingAddress: c.billing_address || '',
    billingState: c.billing_state || '',
    shippingAddress: c.shipping_address || '',
    shippingState: c.shipping_state || '',
    country: c.country || 'India',
    currency: c.currency_code || 'INR',
    notes: c.notes || '',
    ownerId: c.owner_id || null,
    ownerName: c.owner_name || '',
    isActive: Boolean(Number(c.is_active)),
    createdAt: c.created_at,
    ...extra,
  };
}

// Money figures per customer, in rupees: quoted (newest revision only), invoiced, received, due.
const STATS_SQL = `
  SELECT d.customer_id,
    SUM(CASE WHEN d.doc_type = 'quotation' AND d.stage <> 'revised' THEN 1 ELSE 0 END) AS quotations,
    SUM(CASE WHEN d.doc_type = 'quotation' AND d.stage <> 'revised' THEN d.grand_total_inr ELSE 0 END) AS quoted,
    SUM(CASE WHEN d.doc_type = 'invoice' AND d.stage = 'issued' THEN d.grand_total_inr ELSE 0 END) AS invoiced,
    SUM(CASE WHEN d.doc_type = 'credit_note' AND d.stage = 'issued' THEN d.grand_total_inr ELSE 0 END) AS credited
  FROM sales_documents d`;

// The documents money can be owed on (alias d).
const OWING_DOC = "(d.doc_type = 'proforma' AND d.stage = 'open') OR (d.doc_type = 'invoice' AND d.stage = 'issued')";

// What each customer owes: the sum of each open proforma's and issued tax invoice's own balance
// (total less its payments and its credit notes, never below 0), in rupees. A credit note on one
// invoice does not reduce what is owed on another; the money owed back is refundDue.
async function moneyOwed(ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 500) { // a few hundred customers per query
    const chunk = ids.slice(i, i + 500);
    const rows = await db.query(
      `SELECT d.* FROM sales_documents d WHERE d.customer_id IN (${chunk.map(() => '?').join(',')})
         AND (${OWING_DOC})`,
      chunk
    );
    const balances = await sales.balancesOf(rows);
    for (const r of rows) {
      const b = balances.get(Number(r.id));
      const rate = Number(r.exchange_rate || 1);
      const o = out.get(Number(r.customer_id)) || { due: 0, refundDue: 0 };
      o.due += b.balance * rate;
      o.refundDue += b.refundDue * rate;
      out.set(Number(r.customer_id), o);
    }
  }
  return out;
}

async function statsFor(ids) {
  if (!ids.length) return new Map();
  const rows = await db.query(`${STATS_SQL} WHERE d.customer_id IN (${ids.map(() => '?').join(',')}) GROUP BY d.customer_id`, ids);
  const pay = await db.query(`SELECT customer_id, SUM(amount_inr) AS received FROM payments WHERE customer_id IN (${ids.map(() => '?').join(',')}) GROUP BY customer_id`, ids);
  const received = new Map(pay.map((p) => [Number(p.customer_id), Number(p.received)]));
  const owed = await moneyOwed(ids);
  return new Map(rows.map((r) => {
    const o = owed.get(Number(r.customer_id)) || { due: 0, refundDue: 0 };
    return [Number(r.customer_id), {
      quotations: Number(r.quotations || 0),
      quoted: docs.round2(r.quoted || 0),
      invoiced: docs.round2(Number(r.invoiced || 0) - Number(r.credited || 0)),
      received: docs.round2(received.get(Number(r.customer_id)) || 0),
      due: docs.round2(o.due),
      refundDue: docs.round2(o.refundDue),
    }];
  }));
}

router.get('/', requireAuth, async (req, res) => {
  try {
    const scope = sales.customerScope(req.user);
    let where = ` WHERE ${scope.sql}`;
    const params = [...scope.params];
    const search = queryString(req.query.search).trim();
    if (search) {
      const phone = phoneSearchDigits(search);
      where += ` AND (c.company_name LIKE ? OR c.contact_name LIKE ? OR c.gstin LIKE ? OR c.phone LIKE ? OR c.email LIKE ?${phone ? ` OR ${phoneDigitsSql('c.phone')} LIKE ?` : ''})`;
      const s = `%${search}%`;
      params.push(s, s, s, s, s);
      if (phone) params.push(`%${phone}%`);
    }
    const state = queryString(req.query.state);
    if (state) { where += ' AND c.billing_state = ?'; params.push(state); }
    if (req.query.ownerId && req.user.role === 'admin') { where += ' AND c.owner_id = ?'; params.push(Number(req.query.ownerId)); }
    if (queryString(req.query.active) !== 'all') where += ' AND c.is_active = 1';
    // The list shows at most `limit` customers; "truncated" says there are more.
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 500));
    const select = 'SELECT c.*, u.name AS owner_name FROM customers c LEFT JOIN users u ON u.id = c.owner_id';
    const order = 'ORDER BY c.company_name, c.contact_name, c.id';
    let rows;
    if (queryString(req.query.due) === '1') {
      // Only customers who owe money: picked from all of them before the list is cut.
      where += ` AND EXISTS (SELECT 1 FROM sales_documents d WHERE d.customer_id = c.id AND (${OWING_DOC}))`;
      const candidates = await db.query(`${select} ${where} ${order}`, params);
      const owed = await moneyOwed(candidates.map((r) => Number(r.id)));
      rows = candidates.filter((r) => docs.round2((owed.get(Number(r.id)) || { due: 0 }).due) > 0);
    } else {
      rows = await db.query(`${select} ${where} ${order} LIMIT ${limit + 1}`, params);
    }
    const truncated = rows.length > limit;
    rows = rows.slice(0, limit);
    const stats = await statsFor(rows.map((r) => Number(r.id)));
    const empty = { quotations: 0, quoted: 0, invoiced: 0, received: 0, due: 0, refundDue: 0 };
    const list = rows.map((r) => view(r, { stats: stats.get(Number(r.id)) || empty }));
    res.json({ customers: list, truncated });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/:id', requireAuth, async (req, res) => {
  try {
    const c = await sales.customerFor(req.params.id, req.user);
    const owner = c.owner_id ? await db.get('SELECT name FROM users WHERE id = ?', [c.owner_id]) : null;
    const stats = (await statsFor([Number(c.id)])).get(Number(c.id)) || { quotations: 0, quoted: 0, invoiced: 0, received: 0, due: 0, refundDue: 0 };
    const own = req.user.role === 'admin' ? '' : ' AND en.salesperson_id = ?';
    const ownParams = req.user.role === 'admin' ? [] : [req.user.id];
    const documents = await db.query(
      `SELECT d.id, d.doc_type, d.doc_number, d.stage, d.status, d.grand_total, d.currency_code, d.payment_status, d.amount_paid, d.created_at
       FROM sales_documents d JOIN enquiries en ON en.id = d.enquiry_id WHERE d.customer_id = ?${own} ORDER BY d.id DESC LIMIT 200`,
      [c.id, ...ownParams]
    );
    const enquiries = await db.query(
      `SELECT en.id, en.enquiry_code, en.status, en.created_at, ex.name AS exhibition_name, u.name AS salesperson_name
       FROM enquiries en JOIN exhibitions ex ON ex.id = en.exhibition_id JOIN users u ON u.id = en.salesperson_id
       WHERE en.customer_id = ?${own} ORDER BY en.id DESC LIMIT 100`,
      [c.id, ...ownParams]
    );
    const payments = req.user.role === 'admin' ? await db.query(
      `SELECT p.id, p.receipt_number, p.amount, p.currency_code, p.mode, p.paid_on, d.doc_number
       FROM payments p JOIN sales_documents d ON d.id = p.document_id WHERE p.customer_id = ? ORDER BY p.paid_on DESC, p.id DESC LIMIT 200`,
      [c.id]
    ) : [];
    res.json({
      customer: view({ ...c, owner_name: owner ? owner.name : '' }, { stats }),
      documents: documents.map((d) => ({
        id: d.id, type: d.doc_type, typeLabel: docs.DOC_TYPES[d.doc_type].label, number: d.doc_number, stage: d.stage,
        stageLabel: docs.STAGE_LABELS[d.stage], status: d.status, grand: Number(d.grand_total), currency: d.currency_code || 'INR',
        paymentStatus: d.payment_status || '', amountPaid: Number(d.amount_paid || 0), createdAt: d.created_at,
      })),
      enquiries: enquiries.map((e) => ({ id: e.id, code: e.enquiry_code, status: e.status, exhibitionName: e.exhibition_name, salespersonName: e.salesperson_name, createdAt: e.created_at })),
      payments: payments.map((p) => ({ id: p.id, receiptNumber: p.receipt_number, amount: Number(p.amount), currency: p.currency_code, modeLabel: docs.PAYMENT_MODES[p.mode] || p.mode, paidOn: p.paid_on, against: p.doc_number })),
    });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/', requireAuth, async (req, res) => {
  try {
    const c = sales.parseCustomerRecord(req.body || {});
    if (c.gstin) {
      // One customer per GSTIN. The holder the user can see is named (an active one first); another
      // salesperson's customer is not.
      const dup = await sales.gstinHolder(c.gstin, req.user);
      if (dup) throw await sales.gstinTakenError(dup, req.user);
    }
    const ownerId = req.user.role === 'admin' && req.body.ownerId ? Number(req.body.ownerId) : req.user.id;
    const cols = Object.keys(c);
    const r = await db.run(
      `INSERT INTO customers (${cols.join(', ')}, owner_id, created_by, created_at) VALUES (${cols.map(() => '?').join(', ')}, ?, ?, ?)`,
      [...cols.map((k) => c[k]), ownerId, req.user.id, sales.nowStr()]
    );
    const id = Number(r.insertId ?? r.lastInsertRowid ?? r.lastID);
    await logActivity({ actorUserId: req.user.id, entityType: 'customer', entityId: id, action: 'customer_created', ipAddress: req.ip });
    res.status(201).json({ customer: view(await db.get('SELECT * FROM customers WHERE id = ?', [id])) });
  } catch (err) {
    fail(res, err);
  }
});

router.put('/:id', requireAuth, async (req, res) => {
  try {
    const existing = await sales.customerFor(req.params.id, req.user);
    const c = sales.parseCustomerRecord(req.body || {}, { partial: true, existing });
    const merged = { ...existing, ...c };
    if (!merged.company_name && !merged.contact_name) throw new InputError('Enter the company or contact name');
    // Only a changed GSTIN is checked: a record saved twice before this rule can still be edited.
    if (c.gstin && c.gstin !== String(existing.gstin || '').toUpperCase()) {
      const dup = await sales.gstinHolder(c.gstin, req.user, existing.id);
      if (dup) throw await sales.gstinTakenError(dup, req.user);
    }
    const sets = Object.keys(c).map((k) => `${k} = ?`);
    const params = Object.values(c);
    if (req.body.isActive !== undefined) { sets.push('is_active = ?'); params.push(req.body.isActive ? 1 : 0); }
    if (req.user.role === 'admin' && req.body.ownerId !== undefined) { sets.push('owner_id = ?'); params.push(Number(req.body.ownerId) || null); }
    if (sets.length) await db.run(`UPDATE customers SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`, [...params, sales.nowStr(), existing.id]);
    await logActivity({ actorUserId: req.user.id, entityType: 'customer', entityId: existing.id, action: 'customer_updated', details: { keys: Object.keys(c) }, ipAddress: req.ip });
    res.json({ customer: view(await db.get('SELECT * FROM customers WHERE id = ?', [existing.id])) });
  } catch (err) {
    fail(res, err);
  }
});

// Removes a customer that has no documents yet; one with documents can only be made inactive.
router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const c = await sales.customerFor(req.params.id, req.user);
    const used = await db.get('SELECT COUNT(*) AS n FROM sales_documents WHERE customer_id = ?', [c.id]);
    if (Number(used.n)) throw new InputError('This customer has quotations or invoices, so it cannot be deleted. Make it inactive instead.', 409);
    await db.run('UPDATE enquiries SET customer_id = NULL WHERE customer_id = ?', [c.id]);
    await db.run('DELETE FROM customers WHERE id = ?', [c.id]);
    await logActivity({ actorUserId: req.user.id, entityType: 'customer', entityId: c.id, action: 'customer_deleted', ipAddress: req.ip });
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

module.exports = router;
