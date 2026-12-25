// Payments received against proforma and tax invoices. Only an admin records or removes them;
// salespeople see the paid / part paid / due status on their own customers' documents.
const express = require('express');
const db = require('../db');
const docs = require('../utils/documents');
const sales = require('../utils/sales');
const { logActivity } = require('../utils/activity');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { InputError, text, isUniqueViolation, queryString, isRealDate, safeId } = require('../utils/validate');
const documentRoutes = require('./documents');

const router = express.Router();

function fail(res, err) {
  if (err instanceof InputError || err instanceof docs.DocumentError) return res.status(err.status).json({ error: err.message });
  console.error('[payments]', err);
  return res.status(500).json({ error: 'Something went wrong with this payment. Please try again.' });
}

function view(p) {
  return {
    id: p.id,
    receiptNumber: p.receipt_number,
    documentId: p.document_id,
    documentNumber: p.document_number,
    documentType: p.document_type,
    documentTypeLabel: docs.DOC_TYPES[p.document_type] ? docs.DOC_TYPES[p.document_type].label : '',
    customerId: p.customer_id,
    customer: p.customer_company || p.customer_name || '',
    amount: Number(p.amount),
    currency: p.currency_code,
    amountInr: Number(p.amount_inr),
    mode: p.mode,
    modeLabel: docs.PAYMENT_MODES[p.mode] || p.mode,
    reference: p.reference || '',
    paidOn: p.paid_on,
    notes: p.notes || '',
    recordedBy: p.recorded_by_name || '',
    salespersonName: p.salesperson_name || '',
    createdAt: p.created_at,
  };
}

const LIST_SQL = `
  SELECT p.*, d.doc_number AS document_number, d.doc_type AS document_type, d.customer_company, d.customer_name,
         u.name AS recorded_by_name, su.name AS salesperson_name
  FROM payments p
  JOIN sales_documents d ON d.id = p.document_id
  JOIN enquiries en ON en.id = d.enquiry_id
  JOIN users su ON su.id = en.salesperson_id
  LEFT JOIN users u ON u.id = p.recorded_by`;

// The list shows at most this many payments (newest first); "truncated" says there are more.
const LIST_CAP = 500;

router.get('/', requireAuth, requireAdmin, async (req, res) => {
  try {
    let where = ' WHERE 1=1';
    const params = [];
    const mode = queryString(req.query.mode);
    if (mode && docs.PAYMENT_MODES[mode]) { where += ' AND p.mode = ?'; params.push(mode); }
    // An id that can't be one (abc, 1.5, two of them) matches nothing, on both databases.
    for (const [k, col] of [['customerId', 'p.customer_id'], ['documentId', 'p.document_id'], ['salespersonId', 'en.salesperson_id'], ['exhibitionId', 'en.exhibition_id']]) {
      if (req.query[k]) { where += ` AND ${col} = ?`; params.push(safeId(req.query[k]) || 0); }
    }
    const from = queryString(req.query.from);
    if (/^\d{4}-\d{2}-\d{2}$/.test(from)) { where += ' AND p.paid_on >= ?'; params.push(from); }
    const to = queryString(req.query.to);
    if (/^\d{4}-\d{2}-\d{2}$/.test(to)) { where += ' AND p.paid_on <= ?'; params.push(to); }
    const search = queryString(req.query.search).trim();
    if (search) {
      where += ' AND (p.receipt_number LIKE ? OR d.doc_number LIKE ? OR d.customer_company LIKE ? OR d.customer_name LIKE ? OR p.reference LIKE ?)';
      const s = `%${search}%`;
      params.push(s, s, s, s, s);
    }
    const rows = await db.query(`${LIST_SQL} ${where} ORDER BY p.paid_on DESC, p.id DESC LIMIT ${LIST_CAP + 1}`, params);
    const truncated = rows.length > LIST_CAP;
    if (truncated) rows.length = LIST_CAP;
    // The total covers every payment that matches, also those past the first 500.
    const sum = await db.get(
      `SELECT COALESCE(SUM(p.amount_inr), 0) AS total FROM payments p
       JOIN sales_documents d ON d.id = p.document_id JOIN enquiries en ON en.id = d.enquiry_id ${where}`,
      params
    );
    res.json({ payments: rows.map(view), totalInr: docs.round2(Number(sum.total || 0)), truncated, modes: docs.PAYMENT_MODES });
  } catch (err) {
    fail(res, err);
  }
});

// Every proforma and tax invoice with money still due (the Due tab, the "Record payment" picker
// and the sidebar count). ?search= narrows it down; ?exhibitionId= keeps the documents whose
// enquiry is from that exhibition (as the Reports "Due" figure counts them).
router.get('/due', requireAuth, requireAdmin, async (req, res) => {
  try {
    const search = queryString(req.query.search).trim();
    const params = [];
    let where = " WHERE ((d.doc_type = 'proforma' AND d.stage = 'open') OR (d.doc_type = 'invoice' AND d.stage = 'issued')) AND d.payment_status IN ('unpaid', 'partial')";
    if (req.query.exhibitionId) {
      where += ' AND EXISTS (SELECT 1 FROM enquiries en WHERE en.id = d.enquiry_id AND en.exhibition_id = ?)';
      params.push(safeId(req.query.exhibitionId) || 0); // not an id: nothing matches
    }
    if (search) {
      where += ' AND (d.doc_number LIKE ? OR d.customer_company LIKE ? OR d.customer_name LIKE ?)';
      const s = `%${search}%`;
      params.push(s, s, s);
    }
    const rows = await db.query(`SELECT d.* FROM sales_documents d ${where} ORDER BY d.id DESC`, params);
    const balances = await sales.balancesOf(rows);
    const out = [];
    for (const r of rows) {
      const b = balances.get(Number(r.id));
      if (b.balance > 0) {
        // The document's own rate turns its amounts into rupees (for sorting and the ₹ line).
        const rate = Number(r.exchange_rate) || 1;
        out.push({
          id: r.id, number: r.doc_number, type: r.doc_type, typeLabel: docs.DOC_TYPES[r.doc_type].label,
          customer: r.customer_company || r.customer_name, currency: r.currency_code || 'INR', total: b.total, paid: b.paid, credited: b.credited, balance: b.balance,
          exchangeRate: rate, totalInr: docs.round2(b.total * rate), paidInr: docs.round2(b.paid * rate), balanceInr: docs.round2(b.balance * rate),
        });
      }
    }
    res.json({ documents: out });
  } catch (err) {
    fail(res, err);
  }
});

// Records a payment. The checks against the document's balance, the receipt number and the saved
// payment happen in one transaction (it holds the write lock), so two payments entered at the
// same moment cannot together pay more than is due or get the same receipt number.
router.post('/', requireAuth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    let saved;
    for (let attempt = 0; attempt < 5 && !saved; attempt += 1) {
      try {
        saved = await db.transaction(async () => {
          const docRow = await db.get('SELECT * FROM sales_documents WHERE id = ?', [Number(b.documentId) || 0]);
          if (!docRow) throw new InputError('Choose the proforma or tax invoice this payment is for');
          if (!['proforma', 'invoice'].includes(docRow.doc_type)) throw new InputError('Payments are recorded against a proforma or tax invoice');
          const payable = docRow.doc_type === 'proforma' ? docRow.stage === 'open' : docRow.stage === 'issued';
          if (!payable) {
            throw new InputError(docRow.stage === 'invoiced'
              ? 'A tax invoice was made from this proforma. Record the payment against the tax invoice.'
              : `This document is ${(docs.STAGE_LABELS[docRow.stage] || docRow.stage).toLowerCase()}`);
          }
          const balance = await sales.balanceOf(docRow);
          if (balance.balance <= 0) throw new InputError(`Nothing is due on ${docRow.doc_number}`);
          const amount = docs.round2(Number(b.amount));
          if (!Number.isFinite(amount) || amount <= 0) throw new InputError('Enter the amount received');
          if (amount > balance.balance + 0.004) {
            const currency = await docs.getCurrency(docRow.currency_code);
            throw new InputError(`The amount is more than the balance due (${docs.formatMoney(balance.balance, currency)})`);
          }
          const mode = String(b.mode || '');
          if (!docs.PAYMENT_MODES[mode]) throw new InputError('Choose how the payment was made');
          const paidOn = text(b.paidOn, 'Payment date', { max: 10, required: true });
          if (!isRealDate(paidOn)) throw new InputError('Payment date must be a real date');
          if (paidOn > sales.today()) throw new InputError('The payment date cannot be in the future');
          const reference = text(b.reference, 'Reference', { max: 120 });
          if (['bank', 'upi', 'cheque'].includes(mode) && !reference) {
            throw new InputError(mode === 'cheque' ? 'Enter the cheque number' : 'Enter the transaction reference (UTR)');
          }
          const notes = text(b.notes, 'Notes', { max: 1000 });
          const rate = Number(docRow.exchange_rate || 1);
          const number = await docs.nextNumber('receipt');
          const r = await db.run(
            `INSERT INTO payments (receipt_number, document_id, enquiry_id, customer_id, amount, currency_code, exchange_rate, amount_inr, mode, reference, paid_on, notes, recorded_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [number, docRow.id, docRow.enquiry_id, docRow.customer_id || null, amount, docRow.currency_code || 'INR', rate, docs.round2(amount * rate),
              mode, reference, paidOn, notes, req.user.id, sales.nowStr()]
          );
          const id = Number(r.insertId ?? r.lastInsertRowid ?? r.lastID);
          const after = await sales.refreshPaymentStatus(docRow.id);
          return { id, docRow, amount, mode, after };
        });
      } catch (err) {
        if (!isUniqueViolation(err) || attempt === 4) throw err;
      }
    }
    const { id, docRow, amount, mode, after } = saved;
    await logActivity({ actorUserId: req.user.id, entityType: 'document', entityId: docRow.id, action: 'payment_recorded', details: { number: docRow.doc_number, amount, mode, paymentId: id }, ipAddress: req.ip });
    const row = await db.get(`${LIST_SQL} WHERE p.id = ?`, [id]);
    res.status(201).json({ payment: view(row), balance: after });
  } catch (err) {
    fail(res, err);
  }
});

router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    // The receipt number is not given out again (documents.nextNumber keeps the last one issued).
    const { p, after } = await db.transaction(async () => {
      const row = await db.get('SELECT * FROM payments WHERE id = ?', [Number(req.params.id) || 0]);
      if (!row) throw new InputError('Payment not found', 404);
      await db.run('DELETE FROM payments WHERE id = ?', [row.id]);
      return { p: row, after: await sales.refreshPaymentStatus(row.document_id) };
    });
    await logActivity({ actorUserId: req.user.id, entityType: 'document', entityId: p.document_id, action: 'payment_deleted', details: { receipt: p.receipt_number, amount: Number(p.amount) }, ipAddress: req.ip });
    res.json({ ok: true, balance: after });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/:id/receipt', requireAuth, requireAdmin, async (req, res) => {
  try {
    const p = await db.get('SELECT * FROM payments WHERE id = ?', [Number(req.params.id) || 0]);
    if (!p) throw new InputError('Payment not found', 404);
    const docRow = await db.get('SELECT * FROM sales_documents WHERE id = ?', [p.document_id]);
    const pdf = await documentRoutes.pdfFor(docRow, { receipt: p });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${p.receipt_number}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(pdf);
  } catch (err) {
    fail(res, err);
  }
});

module.exports = router;
