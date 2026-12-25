// QA SALES (money and rules), through the API: the checks for the sales fixes that
// sales_flows.test.js does not cover. One quotation becomes one proforma or one tax invoice (H1),
// a revised proforma keeps its advance (H2), credit notes follow their invoice (H3, H4), what a
// customer owes and is owed back (M9, M10), where payments are taken (M8), numbers never given
// twice (M11), the lists say when they stop at 500 rows, the LUT line on export invoices, print
// design warnings and plain errors, the branch and bank on a document, catalog and settings checks,
// the revision note (M7), one customer per GSTIN (M15), rounding and the minus sign.
//
// Run alone:  NODE_ENV=test node --test tests/qa/sales_money.test.js
//
// Server modules are required only inside tests (after qa.start() has pointed the app at its
// throwaway SQLite database), never at the top of this file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const qa = require('./helpers');

const REPO = path.join(__dirname, '..', '..');
const PDFTOTEXT = ['/opt/homebrew/bin/pdftotext', '/usr/local/bin/pdftotext', '/usr/bin/pdftotext'].find((p) => fs.existsSync(p));
// Some checks change the test database directly (to make old data); not possible against a running server.
const NEEDS_TEST_DB = process.env.QA_BASE_URL ? 'needs the throwaway test database' : false;

let base;
let c;
let admin;
let rahul;
let priya;

test.before(async () => {
  base = await qa.start();
  c = qa.client(base);
  admin = await c.admin();
  rahul = await c.rep('rahul');
  priya = await c.rep('priya');
  // The company sells from Gujarat (makes the Head office branch and the default bank account).
  const r = await c.api('PUT', '/api/documents/settings', { token: admin, body: {
    seller_name: 'Apex Pumps Pvt Ltd', seller_state: 'Gujarat', seller_gstin: '24ABCDE1234F1Z5', seller_address: 'GIDC, Ahmedabad',
    bank_name: 'HDFC Bank', bank_account_name: 'Apex Pumps', bank_account_number: '50200012345678', bank_ifsc: 'HDFC0001234',
  } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
});
test.after(async () => {
  try { await require('../../server/utils/printTemplates').closeBrowser(); } catch { /* not started */ }
  await qa.stop();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const api = (method, url, token, body) => c.api(method, url, { token, body });
const todayIST = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
let seq = 0;
const tag = () => `${Date.now().toString(36)}${++seq}`;
const mobile = () => `9${String(Date.now()).slice(-6)}${String(++seq % 1000).padStart(3, '0')}`;
// A made-up GSTIN in this state, different on every call (the check digit is not checked).
const newGstin = (state) => `${state}AAAC${String.fromCharCode(65 + (seq % 26))}${String(Date.now() + ++seq).slice(-4)}K1Z7`;

async function enquiryFor(token, over = {}) {
  const ex = await qa.firstActiveExhibitionFor(c, token);
  const company = over.company_name || `QA Money ${tag()}`;
  const r = await api('POST', '/api/enquiries', token, {
    exhibition_id: ex, company_name: company, contact_name: 'Asha Menon', mobile: mobile(), state: 'Maharashtra',
    products: [{ product_id: 1, quantity: 2 }], ...over,
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { ...r.body.enquiry, company };
}

async function draftOf(token, params) {
  const r = await api('GET', `/api/documents/draft?${new URLSearchParams(params)}`, token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

async function newDoc(token, body) {
  const r = await api('POST', '/api/documents', token, body);
  assert.equal(r.status, 201, `${body.type}: ${JSON.stringify(r.body)}`);
  return r.body.document;
}

const item = (o = {}) => ({ name: 'Monoblock pump', quantity: 1, unit_price: 10000, discount_pct: 0, gst_rate: 18, hsn_code: '8413', unit_label: 'Nos', ...o });

// A document made straight from a new enquiry of rahul's (the seller is in Gujarat).
async function quickDoc(type, { token = admin, state = 'Maharashtra', items = [item()], customer = {}, enquiryOver = {}, ...extra } = {}) {
  const en = await enquiryFor(rahul, { state, ...enquiryOver });
  return newDoc(token, { type, enquiryId: en.id, customer: { company: en.company, name: 'Asha Menon', state, ...customer }, items, ...extra });
}

// What the screen sends to make the next document from `from`.
async function convert(from, type, extra = {}, token = admin) {
  const d = await draftOf(token, { fromId: from.id, type });
  return newDoc(token, {
    type, enquiryId: from.enquiryId, fromId: from.id, customer: d.customer, items: d.items, currency: d.currency,
    branchId: d.branchId, bankAccountId: d.bankAccountId, ...extra,
  });
}

async function revise(from, extra = {}) {
  const d = await draftOf(admin, { fromId: from.id, type: from.type, mode: 'revise' });
  return newDoc(admin, { type: from.type, mode: 'revise', fromId: from.id, enquiryId: from.enquiryId, customer: d.customer, items: d.items, ...extra });
}

async function detail(id, token = admin) {
  const r = await api('GET', `/api/documents/${id}`, token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

const stage = (id, action, reason) => api('POST', `/api/documents/${id}/stage`, admin, { action, reason });
const pay = (documentId, amount, extra = {}) => api('POST', '/api/payments', admin, { documentId, amount, mode: 'cash', paidOn: todayIST(), ...extra });
const refused = (r) => [r.status, r.body.error];

// What the PDF prints for `doc`, through a design rendered with the document's own data.
async function printed(doc, html) {
  const r = await api('POST', '/api/sales-setup/print-templates/preview', admin, { docType: doc.type, documentId: doc.id, html, css: '' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return String(r.body.html).replace(/^[\s\S]*<body>/, '').replace(/<\/body>[\s\S]*$/, '').trim();
}

// ===========================================================================
// H1: one quotation, one proforma or tax invoice
// ===========================================================================

test('MONEY01 a quotation becomes one proforma: another one, or a tax invoice straight from the quotation, is refused until it is cancelled', async () => {
  const q = await quickDoc('quotation');
  let d = await detail(q.id);
  assert.ok(d.actions.includes('makeProforma') && d.actions.includes('makeInvoice'));
  assert.deepEqual(d.derived, []);
  const pi = await convert(q, 'proforma');
  d = await detail(q.id);
  assert.equal(d.document.stage, 'accepted');
  for (const a of ['makeProforma', 'makeInvoice', 'revise', 'reject', 'reopen']) assert.ok(!d.actions.includes(a), `no ${a} while ${pi.number} stands`);
  assert.deepEqual(d.derived.map(({ id, number, type, stage: s }) => ({ id, number, type, stage: s })), [{ id: pi.id, number: pi.number, type: 'proforma', stage: 'open' }]);

  const made = `${pi.number} was already made from this quotation.`;
  const buyer = { company: q.customer.company, name: 'Asha Menon', state: 'Maharashtra' };
  const again = (type, token = admin) => api('POST', '/api/documents', token, { type, enquiryId: q.enquiryId, fromId: q.id, customer: buyer, items: [item()] });
  assert.deepEqual(refused(await api('GET', `/api/documents/draft?fromId=${q.id}&type=proforma`, admin)), [400, made]);
  assert.deepEqual(refused(await again('proforma')), [400, made]);
  assert.deepEqual(refused(await again('invoice')), [400, `${made} Make the tax invoice from ${pi.number}.`]);
  assert.deepEqual(refused(await api('GET', `/api/documents/draft?fromId=${q.id}&type=invoice`, rahul)), [400, `${made} Make the tax invoice from ${pi.number}.`], 'the salesperson is told the same');
  assert.deepEqual(refused(await api('GET', `/api/documents/draft?fromId=${q.id}&type=quotation&mode=revise`, admin)),
    [400, `${pi.number} was already made from this quotation, so it can't be revised. Revise ${pi.number} instead.`]);
  assert.deepEqual(refused(await stage(q.id, 'reopen')), [400, `${pi.number} was already made from this quotation, so it can't be reopened. Cancel ${pi.number} first.`]);
  assert.equal((await detail(pi.id)).source.id, q.id);

  // Cancelling the proforma frees the quotation; a tax invoice made from it then blocks a proforma.
  assert.equal((await stage(pi.id, 'cancel', 'Wrong items')).status, 200);
  d = await detail(q.id);
  assert.deepEqual(d.derived, []);
  assert.ok(d.actions.includes('makeProforma') && d.actions.includes('makeInvoice'));
  const inv = await convert(q, 'invoice');
  assert.deepEqual((await detail(q.id)).derived.map((x) => x.number), [inv.number]);
  assert.deepEqual(refused(await again('proforma')), [400, `${inv.number} was already made from this quotation.`]);
  assert.deepEqual(refused(await again('invoice')), [400, `${inv.number} was already made from this quotation.`]);
  // One deal, one amount due.
  const due = (await api('GET', `/api/payments/due?search=${encodeURIComponent(q.customer.company)}`, admin)).body.documents;
  assert.deepEqual(due.map((x) => x.number), [inv.number]);
});

test('MONEY02 a proforma made from a revision also counts for the earlier version of the quotation', async () => {
  const q = await quickDoc('quotation');
  const r1 = await revise(q);
  const pi = await convert(r1, 'proforma');
  const old = await detail(q.id);
  assert.deepEqual(old.derived.map((x) => x.number), [pi.number], 'the earlier version lists it too');
  assert.ok(!old.actions.includes('makeProforma'));
  const d1 = await detail(r1.id);
  assert.deepEqual(d1.derived.map((x) => x.number), [pi.number]);
  assert.ok(!d1.actions.includes('makeInvoice') && !d1.actions.includes('makeProforma'));
  const r = await api('POST', '/api/documents', admin, { type: 'proforma', enquiryId: r1.enquiryId, fromId: r1.id, customer: { company: r1.customer.company, name: 'Asha Menon', state: 'Maharashtra' }, items: [item()] });
  assert.deepEqual(refused(r), [400, `${pi.number} was already made from this quotation.`]);
});

test('MONEY03 cancelling a tax invoice made from a proforma opens the proforma again, so the corrected invoice is made from it', async () => {
  const pi = await quickDoc('proforma');
  const inv = await convert(pi, 'invoice');
  let p = await detail(pi.id);
  assert.equal(p.document.stage, 'invoiced');
  assert.ok(!p.actions.includes('makeInvoice'));
  assert.deepEqual(p.derived.map((x) => x.number), [inv.number]);
  assert.equal((await stage(inv.id, 'cancel', 'Wrong GSTIN')).status, 200);
  p = await detail(pi.id);
  assert.equal(p.document.stage, 'open');
  assert.deepEqual(p.derived, []);
  assert.ok(p.actions.includes('makeInvoice') && p.actions.includes('recordPayment'));
  const last = p.history[p.history.length - 1];
  assert.deepEqual([last.label, last.details.reason], ['Reopened', `${inv.number} was cancelled`]);
  const inv2 = await convert(pi, 'invoice');
  assert.equal((await detail(pi.id)).document.stage, 'invoiced');
  assert.deepEqual((await detail(pi.id)).derived.map((x) => x.number), [inv2.number]);
});

// ===========================================================================
// H2: the advance on a revised proforma
// ===========================================================================

test('MONEY04 a revised proforma takes its payments along (R1, then R2) and must stay in the currency they were received in', async () => {
  const pi = await quickDoc('proforma'); // ₹11,800
  const p = (await pay(pi.id, 3000)).body.payment;
  const d = await draftOf(admin, { fromId: pi.id, type: 'proforma', mode: 'revise' });
  const body = { type: 'proforma', mode: 'revise', fromId: pi.id, enquiryId: pi.enquiryId, customer: d.customer, items: d.items };
  assert.deepEqual(refused(await api('POST', '/api/documents', admin, { ...body, currency: 'USD' })),
    [400, `Payments against ${pi.number} were received in INR, so the revision must stay in INR.`]);
  assert.equal((await detail(pi.id)).document.stage, 'open', 'nothing changed');
  const r1 = await newDoc(admin, { ...body, revisionNote: 'Price agreed' });
  const r2 = await revise(r1);
  const x = await detail(r2.id);
  assert.deepEqual(x.payments.map((y) => y.receiptNumber), [p.receiptNumber], 'the same receipt moves along');
  assert.deepEqual([x.balance.paid, x.balance.balance, x.balance.status], [3000, 8800, 'partial']);
  for (const old of [pi, r1]) {
    const o = await detail(old.id);
    assert.deepEqual([o.document.stage, o.balance.paid, o.document.paymentStatus, o.payments.length], ['revised', 0, 'unpaid', 0], old.number);
  }
  const logged = (await detail(r1.id)).history.find((h) => h.action === 'document_revised');
  assert.deepEqual([logged.details.revisionNote, logged.details.paymentsMoved], ['Price agreed', 3000]);
  const inv = await convert(r2, 'invoice');
  assert.deepEqual([(await detail(inv.id)).balance.paid, (await detail(inv.id)).balance.balance], [3000, 8800]);
});

// ===========================================================================
// H3, H4: credit notes follow their invoice
// ===========================================================================

test('MONEY05 a credit note takes its branch, tax type, buyer, currency and GST rates from its invoice, whatever the request says', async () => {
  const inv = await quickDoc('invoice', { items: [item({ name: 'Pump', unit_price: 10000, gst_rate: 18 }), item({ name: 'Spares kit', unit_price: 2000, gst_rate: 12 })] });
  assert.deepEqual([inv.supplyType, inv.totals.igst, inv.totals.grand], ['inter', 2040, 14040]);
  const d = await draftOf(admin, { fromId: inv.id, type: 'credit_note' });
  assert.deepEqual([d.supplyType, d.currency, d.customer.state, d.creditable], ['inter', 'INR', 'Maharashtra', 14040]);
  assert.deepEqual(d.items.map((i) => i.gst_rate), [18, 12]);
  const invBranch = (await detail(inv.id)).branch;
  assert.equal(d.branchId, invBranch.id);
  const other = await api('POST', '/api/sales-setup/branches', admin, { name: `QA Bengaluru ${tag()}`, legalName: 'Apex Pumps Pvt Ltd', gstin: newGstin('29'), address: 'MG Road' });
  assert.equal(other.status, 201, JSON.stringify(other.body));
  const cnBody = (extra) => ({ type: 'credit_note', enquiryId: inv.enquiryId, fromId: inv.id, reason: 'Spares returned', customer: d.customer, ...extra });
  const cn = await newDoc(admin, cnBody({
    branchId: other.body.branch.id, supplyType: 'intra', currency: 'USD',
    customer: { ...d.customer, company: 'Someone Else Ltd', gstin: '24AAACQ1234F1Z5', state: 'Gujarat' },
    items: [{ ...d.items[1], gst_rate: 5, tax_template_id: null }],
  }));
  assert.deepEqual([cn.supplyType, cn.currency, cn.customer.company, cn.customer.gstin, cn.customer.state], ['inter', 'INR', inv.customer.company, inv.customer.gstin, 'Maharashtra']);
  assert.deepEqual([cn.totals.taxable, cn.totals.igst, cn.totals.grand], [2000, 240, 2240], 'credited at the invoice\'s 12%');
  const cd = await detail(cn.id);
  assert.deepEqual([cd.branch.id, cd.branch.gstin, cd.bank], [invBranch.id, '24ABCDE1234F1Z5', null]);
  // A line that is not on the invoice (which has two GST rates) is refused.
  const stray = await api('POST', '/api/documents', admin, cnBody({ items: [item({ name: 'Something else', unit_price: 100 })] }));
  assert.deepEqual(refused(stray), [400, `Item 1: "Something else" is not on ${inv.number}. A credit note credits the items of its invoice.`]);
  // The rest is credited: nothing more can be credited or paid.
  await newDoc(admin, cnBody({ reason: 'Pump returned', items: [d.items[0]] }));
  const b = await detail(inv.id);
  assert.deepEqual([b.balance.credited, b.balance.balance, b.balance.refundDue, b.balance.status], [14040, 0, 0, 'credited']);
  assert.ok(!b.actions.includes('creditNote') && !b.actions.includes('recordPayment') && !b.actions.includes('cancel'));
  assert.deepEqual(refused(await api('GET', `/api/documents/draft?fromId=${inv.id}&type=credit_note`, admin)),
    [400, `${inv.number} is already fully credited, so no more credit notes can be made against it.`]);
  assert.deepEqual(refused(await pay(inv.id, 100)), [400, `Nothing is due on ${inv.number}`]);
  assert.equal(await printed(inv, '{{payment.statusLabel}}'), 'Credited');
});

// ===========================================================================
// M9, M10: balances, refunds and what a customer owes
// ===========================================================================

test('MONEY06 a credit note on a paid invoice shows the refund due; the customer owes the sum of each document\'s own balance', async () => {
  const en = await enquiryFor(rahul);
  const first = await newDoc(admin, { type: 'invoice', enquiryId: en.id, customer: { company: en.company, name: 'Asha Menon', state: 'Maharashtra' }, items: [item()] }); // ₹11,800
  const d2 = await draftOf(admin, { enquiryId: en.id, type: 'invoice' });
  assert.equal(d2.customerId, first.customerId);
  const second = await newDoc(admin, { type: 'invoice', enquiryId: en.id, customerId: d2.customerId, customer: d2.customer, items: [item()] });
  assert.equal(second.customerId, first.customerId);
  assert.equal((await pay(first.id, 11800)).status, 201);
  const cd = await draftOf(admin, { fromId: first.id, type: 'credit_note' });
  await newDoc(admin, { type: 'credit_note', enquiryId: en.id, fromId: first.id, reason: 'Discount after delivery', customer: cd.customer, items: [{ ...cd.items[0], unit_price: 5000 }] }); // ₹5,900
  assert.deepEqual((await detail(first.id)).balance, { total: 11800, paid: 11800, credited: 5900, balance: 0, refundDue: 5900, status: 'paid' });
  assert.deepEqual((await detail(second.id)).balance, { total: 11800, paid: 0, credited: 0, balance: 11800, refundDue: 0, status: 'unpaid' });
  const cust = (await api('GET', `/api/customers/${first.customerId}`, admin)).body.customer;
  assert.deepEqual([cust.stats.due, cust.stats.refundDue], [11800, 5900], 'the credit on the paid invoice does not lower what is owed on the other one');
  const listed = (await api('GET', `/api/customers?search=${encodeURIComponent(en.company)}`, admin)).body.customers.find((x) => x.id === first.customerId);
  assert.deepEqual([listed.stats.due, listed.stats.refundDue], [11800, 5900]);
  // The invoice PDF shows the credit note and the refund due.
  assert.equal(await printed(first, '{{payment.paid}}|{{#if payment.hasCredit}}{{payment.credited}}{{/if}}|{{payment.balance}}|{{#if payment.hasRefund}}{{payment.refundDue}}{{/if}}'),
    '₹11,800.00|₹5,900.00|₹0.00|₹5,900.00');
  const std = fs.readFileSync(path.join(REPO, 'server/print-templates/standard.html'), 'utf8');
  const page = await printed(first, std);
  assert.match(page, /<td>Credit notes<\/td><td>₹5,900\.00<\/td>/);
  assert.match(page, /<td>Refund due<\/td><td>₹5,900\.00<\/td>/);
});

// ===========================================================================
// M8: where payments are taken; one transaction per payment
// ===========================================================================

test('MONEY07 payments are taken only on an open proforma or an issued tax invoice that has money due', async () => {
  const q = await quickDoc('quotation');
  assert.deepEqual(refused(await pay(q.id, 100)), [400, 'Payments are recorded against a proforma or tax invoice']);
  const inv = await quickDoc('invoice', { items: [item({ unit_price: 1000 })] }); // ₹1,180
  const r = await pay(inv.id, 1180);
  assert.deepEqual([r.status, r.body.balance.status], [201, 'paid']);
  assert.deepEqual(refused(await pay(inv.id, 1)), [400, `Nothing is due on ${inv.number}`]);
  assert.ok(!(await detail(inv.id)).actions.includes('recordPayment'));
  const gone = await quickDoc('invoice');
  assert.equal((await stage(gone.id, 'cancel', 'Duplicate')).status, 200);
  assert.deepEqual(refused(await pay(gone.id, 100)), [400, 'This document is cancelled']);
  const pi = await quickDoc('proforma');
  await revise(pi);
  assert.deepEqual(refused(await pay(pi.id, 100)), [400, 'This document is revised']);
  assert.ok(!(await detail(pi.id)).actions.includes('recordPayment'));
});

test('MONEY08 two payments entered at the same moment cannot together pay more than is due, and never share a receipt number', async () => {
  const pi = await quickDoc('proforma'); // ₹11,800
  const both = await Promise.all([pay(pi.id, 11800), pay(pi.id, 11800)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 400]);
  assert.equal(both.find((r) => r.status === 400).body.error, `Nothing is due on ${pi.number}`);
  assert.equal((await detail(pi.id)).balance.paid, 11800);
  const a = await quickDoc('proforma');
  const b = await quickDoc('proforma');
  const four = await Promise.all([pay(a.id, 100), pay(b.id, 100), pay(a.id, 100), pay(b.id, 100)]);
  assert.ok(four.every((r) => r.status === 201), JSON.stringify(four.map((r) => r.body.error)));
  assert.equal(new Set(four.map((r) => r.body.payment.receiptNumber)).size, 4);
});

// ===========================================================================
// M11: numbers
// ===========================================================================

test('MONEY09 a document number is never given out twice, even when the newest document is removed', { skip: NEEDS_TEST_DB }, async () => {
  const db = require('../../server/db');
  const a = await quickDoc('invoice');
  await db.run('DELETE FROM sales_documents WHERE id = ?', [a.id]);
  const b = await quickDoc('invoice');
  assert.equal(b.number.slice(0, -4), a.number.slice(0, -4));
  assert.equal(Number(b.number.slice(-4)), Number(a.number.slice(-4)) + 1, `${b.number} after ${a.number} was removed`);
  // The last number given out is kept per series and financial year.
  const row = await db.get('SELECT setting_value FROM app_settings WHERE setting_key = ?', [`number_series:${b.number.slice(0, -5)}`]);
  assert.equal(Number(row.setting_value), Number(b.number.slice(-4)));
});

// ===========================================================================
// Export invoices: the LUT line
// ===========================================================================

test('MONEY10 an export tax invoice prints "Supply meant for export under LUT/bond without payment of IGST" and the LUT number from Settings', async () => {
  const long = await api('PUT', '/api/documents/settings', admin, { doc_lut_number: 'X'.repeat(51) });
  assert.equal(long.status, 400);
  assert.equal(long.body.error, 'LUT / bond number is too long (max 50 characters)');
  assert.equal((await api('PUT', '/api/documents/settings', admin, { doc_lut_number: 'AD240424001234X' })).status, 200);
  assert.equal((await api('GET', '/api/documents/settings', admin)).body.settings.doc_lut_number, 'AD240424001234X');
  const abroad = { state: '', enquiryOver: { country: 'United Arab Emirates', state: '' } };
  const exp = await quickDoc('invoice', { ...abroad, currency: 'USD', items: [item({ unit_price: 1000 })] });
  assert.equal(exp.supplyType, 'export');
  const line = '{{#if doc.isExportInvoice}}{{doc.exportNote}}|{{doc.lutNumber}}{{/if}}';
  const note = 'Supply meant for export under LUT/bond without payment of IGST';
  assert.equal(await printed(exp, line), `${note}|AD240424001234X`);
  const page = await printed(exp, fs.readFileSync(path.join(REPO, 'server/print-templates/standard.html'), 'utf8'));
  assert.ok(page.includes(note) && page.includes('LUT No. AD240424001234X'), 'the standard design prints both');
  // The invoice keeps the number it was issued with.
  assert.equal((await api('PUT', '/api/documents/settings', admin, { doc_lut_number: 'AD999' })).status, 200);
  assert.equal(await printed(exp, line), `${note}|AD240424001234X`);
  // Not on an export quotation, nor on an invoice within India.
  assert.equal(await printed(await quickDoc('quotation', abroad), line), '');
  assert.equal(await printed(await quickDoc('invoice'), line), '');
  if (PDFTOTEXT) {
    const pdf = await fetch(`${base}/api/documents/${exp.id}/pdf`, { headers: { Authorization: `Bearer ${admin}` } });
    assert.equal(pdf.status, 200);
    const file = path.join(os.tmpdir(), `lisco-qa-lut-${process.pid}.pdf`);
    fs.writeFileSync(file, Buffer.from(await pdf.arrayBuffer()));
    try {
      const textOut = execFileSync(PDFTOTEXT, ['-layout', file, '-']).toString().replace(/\s+/g, ' ');
      assert.ok(textOut.includes(note), 'the PDF has the LUT line');
      assert.ok(textOut.includes('AD240424001234X'), 'the PDF has the LUT number');
    } finally {
      fs.rmSync(file, { force: true });
    }
  }
  assert.equal((await api('PUT', '/api/documents/settings', admin, { doc_lut_number: '' })).status, 200);
});

// ===========================================================================
// Print designs: warnings and plain errors
// ===========================================================================

test('MONEY11 print designs: a field LISCO does not fill in gives a warning, not an error; errors give the line in plain words', async () => {
  const list = (await api('GET', '/api/sales-setup/print-templates', admin)).body.templates;
  for (const t of list.filter((x) => x.isSystem)) {
    const one = (await api('GET', `/api/sales-setup/print-templates/${t.id}`, admin)).body;
    assert.deepEqual(one.warnings, [], `the standard ${t.docType} design has no warnings`);
  }
  const html = [
    '<h1>{{doc.number}}</h1>',
    '{{#each items}}',
    '<p>{{n}}. {{nme}} {{../doc.number}} {{@index}}</p>',
    '{{/each}}',
    '<p>{{customer.gstn}} {{totals.grand}}</p>',
  ].join('\n');
  const expected = [
    'Line 3: {{nme}} is not a field LISCO fills in, so it prints nothing. Did you mean {{name}}?',
    'Line 5: {{customer.gstn}} is not a field LISCO fills in, so it prints nothing. Did you mean {{customer.gstin}}?',
  ];
  const made = await api('POST', '/api/sales-setup/print-templates', admin, { docType: 'invoice', name: `QA warnings ${tag()}`, html, css: '' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(made.body.warnings, expected);
  const put = await api('PUT', `/api/sales-setup/print-templates/${made.body.template.id}`, admin, { html });
  assert.deepEqual([put.status, put.body.warnings], [200, expected]);
  const preview = await api('POST', '/api/sales-setup/print-templates/preview', admin, { docType: 'invoice', html, css: '' });
  assert.deepEqual([preview.status, preview.body.warnings], [200, expected]);
  // Errors say what is wrong and on which line.
  const unclosed = ['<h1>{{doc.number}}</h1>', '<table>', '{{#each items}}', '<tr><td>{{name}}</td></tr>', '</table>'].join('\n');
  let r = await api('POST', '/api/sales-setup/print-templates/preview', admin, { docType: 'invoice', html: unclosed, css: '' });
  assert.deepEqual(refused(r), [400, 'The template has an error on line 3: {{#each items}} is never closed. Add {{/each}} where it should end.']);
  r = await api('POST', '/api/sales-setup/print-templates/preview', admin, { docType: 'invoice', html: '<p>Total</p>\n{{/if}}', css: '' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /^The template has an error on line 2: \{\{\/if\}\} closes a block that was never opened/);
  assert.equal((await api('DELETE', `/api/sales-setup/print-templates/${made.body.template.id}`, admin)).status, 200);
});

// ===========================================================================
// The document detail: branch and bank
// ===========================================================================

test('MONEY12 the document detail names the branch and bank account it was made with (the full account number for admins only)', async () => {
  const en = await enquiryFor(rahul);
  const d = await draftOf(rahul, { enquiryId: en.id, type: 'proforma' });
  const pi = await newDoc(rahul, { type: 'proforma', enquiryId: en.id, customer: d.customer, items: d.items, branchId: d.branchId, bankAccountId: d.bankAccountId });
  const a = await detail(pi.id);
  assert.deepEqual([a.branch.id, a.branch.legalName, a.branch.gstin, a.branch.state], [d.branchId, 'Apex Pumps Pvt Ltd', '24ABCDE1234F1Z5', 'Gujarat']);
  assert.deepEqual([a.bank.id, a.bank.bankName, a.bank.last4, a.bank.ifsc, a.bank.accountNumber], [d.bankAccountId, 'HDFC Bank', '5678', 'HDFC0001234', '50200012345678']);
  const s = await detail(pi.id, rahul);
  assert.equal(s.bank.last4, '5678');
  assert.equal(s.bank.accountNumber, undefined, 'a salesperson sees the last 4 digits only');
  const q = await detail((await quickDoc('quotation')).id);
  assert.equal(q.bank, null, 'a quotation has no bank account');
  assert.equal(q.branch.gstin, '24ABCDE1234F1Z5');
});

// ===========================================================================
// Catalog and settings
// ===========================================================================

test('MONEY13 products and categories: prices in paise, HSN with spaces is tidied, category names unique whatever the case', async () => {
  assert.deepEqual(refused(await api('POST', '/api/products', admin, { name: `QA gasket ${tag()}`, unit_price: 99.999 })), [400, 'Unit price can have at most 2 decimal places']);
  let r = await api('POST', '/api/products', admin, { name: `QA gasket ${tag()}`, unit_price: 99.99, hsn_code: '8481 80' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual([r.body.product.hsn_code, Number(r.body.product.unit_price)], ['848180', 99.99]);
  const id = r.body.product.id;
  assert.deepEqual(refused(await api('PUT', `/api/products/${id}`, admin, { unit_price: 10.005 })), [400, 'Unit price can have at most 2 decimal places']);
  r = await api('PUT', `/api/products/${id}`, admin, { hsn_code: '8481.80.30' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await api('GET', `/api/products/${id}`, admin)).body.product.hsn_code, '84818030');
  const name = `QA Valves ${tag()}`;
  assert.equal((await api('POST', '/api/categories', admin, { name })).status, 201);
  assert.deepEqual(refused(await api('POST', '/api/categories', admin, { name: name.toLowerCase() })), [409, 'A category with this name already exists']);
  const other = (await api('POST', '/api/categories', admin, { name: `QA Seals ${tag()}` })).body.category;
  assert.deepEqual(refused(await api('PUT', `/api/categories/${other.id}`, admin, { name: name.toUpperCase() })), [409, 'A category with this name already exists']);
  assert.equal((await api('PUT', `/api/categories/${other.id}`, admin, { name: other.name.toUpperCase() })).status, 200, 'its own name in capitals is fine');
});

test('MONEY14 settings: a currency that customers use cannot be deleted; a branch\'s email, phone, website, state and GSTIN are checked', async () => {
  const cur = await api('POST', '/api/sales-setup/currencies', admin, { code: 'SGD', name: 'Singapore dollar', symbol: 'S$', rate: 62.5 });
  assert.equal(cur.status, 201, JSON.stringify(cur.body));
  const cust = await api('POST', '/api/customers', admin, { company_name: `QA Singapore buyer ${tag()}`, country: 'Singapore', currency_code: 'SGD' });
  assert.equal(cust.status, 201, JSON.stringify(cust.body));
  assert.deepEqual(refused(await api('DELETE', `/api/sales-setup/currencies/${cur.body.currency.id}`, admin)),
    [409, '1 customer uses this currency, so it can\'t be deleted. Change their currency first.']);
  assert.equal((await api('PUT', `/api/customers/${cust.body.customer.id}`, admin, { currency_code: 'INR' })).status, 200);
  assert.equal((await api('DELETE', `/api/sales-setup/currencies/${cur.body.currency.id}`, admin)).status, 200);
  const branch = (extra) => api('POST', '/api/sales-setup/branches', admin, { name: `QA Pune ${tag()}`, legalName: 'Apex Pumps Pvt Ltd', state: 'Maharashtra', ...extra });
  assert.deepEqual(refused(await branch({ email: 'blr@apex' })), [400, 'Email is not valid (e.g. accounts@example.com)']);
  assert.deepEqual(refused(await branch({ phone: 'call the office' })), [400, 'Phone is not valid: use digits with spaces, +, -, brackets, / or "ext" (e.g. +91 79 2658 1234, ext 21)']);
  assert.deepEqual(refused(await branch({ website: 'apex pumps' })), [400, 'Website is not valid (e.g. www.example.com)']);
  assert.deepEqual(refused(await branch({ state: 'Atlantis' })), [400, '"Atlantis" is not an Indian state or union territory. Choose one from the list, e.g. Gujarat.']);
  assert.deepEqual(refused(await branch({ gstin: '99AAACQ1234F1Z5', state: '' })), [400, 'GSTIN starts with 99, which is not a GST state code (e.g. 27 for Maharashtra)']);
  const ok = await branch({ email: 'pune@apexpumps.in', phone: '+91 20 2553 1234', website: 'www.apexpumps.in', gstin: newGstin('27') });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  // The company GSTIN in Settings is checked the same way when it changes.
  assert.deepEqual(refused(await api('PUT', '/api/documents/settings', admin, { seller_gstin: '99ABCDE1234F1Z5' })),
    [400, 'Company GSTIN starts with 99, which is not a GST state code (e.g. 27 for Maharashtra)']);
});

// ===========================================================================
// M7: the revision note; M15: one customer per GSTIN
// ===========================================================================

test('MONEY15 the revision note goes to the history (also when an older screen sends it as "reason"); only a credit note keeps and prints a reason', async () => {
  const q = await quickDoc('quotation');
  const r1 = await revise(q, { reason: 'Freight added' });
  assert.equal(r1.reason, '');
  assert.equal((await detail(r1.id)).history.find((h) => h.action === 'document_revised').details.revisionNote, 'Freight added');
  assert.equal(await printed(r1, '[{{doc.reason}}]'), '[]');
  const pi = await quickDoc('proforma', { reason: 'not for the customer' });
  assert.equal(pi.reason, '');
  const inv = await quickDoc('invoice');
  const cd = await draftOf(admin, { fromId: inv.id, type: 'credit_note' });
  const cn = await newDoc(admin, { type: 'credit_note', enquiryId: inv.enquiryId, fromId: inv.id, reason: 'Damaged in transit', customer: cd.customer, items: [{ ...cd.items[0], unit_price: 100 }] });
  assert.equal(cn.reason, 'Damaged in transit');
  assert.equal(await printed(cn, '{{doc.reason}}'), 'Damaged in transit');
});

test('MONEY16 one customer per GSTIN: a salesperson cannot move a customer or a document onto another salesperson\'s GSTIN', async () => {
  const g = newGstin('27');
  const mine = await api('POST', '/api/customers', rahul, { company_name: `QA Rahul Co ${tag()}`, gstin: g });
  assert.equal(mine.status, 201, JSON.stringify(mine.body));
  const hers = await api('POST', '/api/customers', priya, { company_name: `QA Priya Co ${tag()}` });
  assert.equal(hers.status, 201, JSON.stringify(hers.body));
  const hidden = [409, 'Another salesperson already has a customer with this GSTIN. Ask your admin for help.'];
  assert.deepEqual(refused(await api('PUT', `/api/customers/${hers.body.customer.id}`, priya, { gstin: g })), hidden);
  const en = await enquiryFor(priya, { company_name: hers.body.customer.companyName });
  const d = await draftOf(priya, { enquiryId: en.id, type: 'quotation' });
  const r = await api('POST', '/api/documents', priya, { type: 'quotation', enquiryId: en.id, customerId: hers.body.customer.id, customer: { ...d.customer, gstin: g }, items: d.items });
  assert.deepEqual(refused(r), hidden);
  assert.equal(r.body.existingCustomerId, undefined);
  const a = await api('PUT', `/api/customers/${hers.body.customer.id}`, admin, { gstin: g });
  assert.deepEqual([a.status, a.body.existingCustomerId], [409, mine.body.customer.id], 'an admin is told which customer');
  // Saving a customer with its own GSTIN unchanged is fine; a State that contradicts the GSTIN is not.
  assert.equal((await api('PUT', `/api/customers/${mine.body.customer.id}`, rahul, { gstin: g, notes: 'called back' })).status, 200);
  assert.deepEqual(refused(await api('PUT', `/api/customers/${mine.body.customer.id}`, rahul, { billing_state: 'Odisha' })), [400, 'This GSTIN is registered in Maharashtra, not Odisha']);
});

// ===========================================================================
// Rounding, the GST split and the minus sign (contracts 9, 10, 11)
// ===========================================================================

test('MONEY17 rounding is half away from zero (negatives too); CGST and SGST are the same per-line halves; a negative amount prints as −₹0.49', () => {
  const docs = require('../../server/utils/documents');
  assert.deepEqual([1.005, 4.225, 2.675, 0.125, -0.125, -1.005, -4.225, 1e-9, -0.001, -0].map(docs.round2), [1.01, 4.23, 2.68, 0.13, -0.13, -1.01, -4.23, 0, 0, 0]);
  const lines = Array.from({ length: 10 }, () => ({ quantity: 1, unit_price: 100.05, discount_pct: 0, gst_rate: 18 }));
  const intra = docs.calculate(lines, 'intra');
  assert.deepEqual([intra.totals.cgst_total, intra.totals.sgst_total], [90, 90]);
  assert.ok(intra.lines.every((l) => l.tax_amount === 18 && l.half_tax === 9));
  const inter = docs.calculate(lines, 'inter');
  assert.equal(inter.totals.igst_total, 180.1);
  assert.equal(docs.formatMoney(-0.49), '\u2212\u20b90.49');
  assert.equal(docs.formatMoney(-1234.5, { code: 'USD', symbol: '$' }), '\u2212$1,234.50');
  assert.equal(docs.formatMoney(-0.001), '\u20b90.00');
  assert.equal(docs.formatSigned(-0.49), '\u22120.49');
});

// ===========================================================================
// Imports follow the same rules
// ===========================================================================

test('MONEY18 imports follow the same rules: prices in paise, HSN with spaces tidied, the GSTIN state code and the State are checked', async () => {
  const upload = (url, name, content) => {
    const form = new FormData();
    form.append('file', new Blob([content], { type: 'text/csv' }), name);
    return api('POST', url, admin, form);
  };
  const t = tag();
  const csv = ['Name,SKU,Price,HSN code', `QA import valve ${t},QA-IV-${t},99.999,8481`, `QA import seal ${t},QA-IS-${t},450.50,8484 90`].join('\n');
  const prev = await upload('/api/import/products/preview', 'p.csv', csv);
  assert.equal(prev.status, 200, JSON.stringify(prev.body));
  assert.deepEqual(prev.body.rows.map((r) => r.errors), [['Price can have at most 2 decimal places'], []]);
  assert.equal((await upload('/api/import/products/commit', 'p.csv', csv)).body.imported, 1);
  const seal = (await api('GET', `/api/products?search=${encodeURIComponent(`QA import seal ${t}`)}`, admin)).body.products[0];
  assert.deepEqual([seal.hsn_code, Number(seal.unit_price)], ['848490', 450.5]);
  const cust = ['Company,GSTIN,State', `QA Import One ${t},99AAACK1234K1Z5,`, `QA Import Two ${t},${newGstin('29')},Odisha`, `QA Import Three ${t},${newGstin('29')},Karnataka`].join('\n');
  const cp = await upload('/api/import/customers/preview', 'c.csv', cust);
  assert.equal(cp.status, 200, JSON.stringify(cp.body));
  assert.deepEqual(cp.body.rows.map((r) => r.errors), [
    ['GSTIN starts with 99, which is not a GST state code (e.g. 27 for Maharashtra)'],
    ['This GSTIN is registered in Karnataka, not Odisha'],
    [],
  ]);
});

// ===========================================================================
// Big lists (last: it adds hundreds of rows)
// ===========================================================================

test('MONEY19 the documents and payments lists say when they stop at 500 rows', { skip: NEEDS_TEST_DB }, async () => {
  const db = require('../../server/db');
  assert.equal((await api('GET', '/api/documents', admin)).body.truncated, false);
  assert.equal((await api('GET', '/api/payments', admin)).body.truncated, false);
  const pi = await quickDoc('proforma');
  const onPostgres = require('../../server/config').dbClient === 'postgres';
  const cols = (await db.query(onPostgres
    ? "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'sales_documents' ORDER BY ordinal_position"
    : "SELECT name FROM pragma_table_info('sales_documents')")).map((x) => x.name).filter((n) => n !== 'id');
  const fresh = ['doc_number', 'public_token'];
  const t = tag();
  await db.transaction(async () => {
    for (let i = 0; i < 501; i += 1) {
      const params = cols.filter((n) => fresh.includes(n)).map((n) => (n === 'doc_number' ? `QA-CAP-${t}-${i}` : `qa-cap-${t}-${i}`));
      await db.run(`INSERT INTO sales_documents (${cols.join(', ')}) SELECT ${cols.map((n) => (fresh.includes(n) ? '?' : n)).join(', ')} FROM sales_documents WHERE id = ?`, [...params, pi.id]);
    }
    for (let i = 0; i < 501; i += 1) {
      await db.run(
        `INSERT INTO payments (receipt_number, document_id, enquiry_id, customer_id, amount, currency_code, exchange_rate, amount_inr, mode, reference, paid_on, notes, recorded_by, created_at)
         VALUES (?, ?, ?, ?, 10, 'INR', 1, 10, 'cash', '', ?, '', NULL, ?)`,
        [`QA-CAP-${t}-R${i}`, pi.id, pi.enquiryId, pi.customerId, todayIST(), `${todayIST()} 10:00:00`]
      );
    }
  });
  const documents = (await api('GET', `/api/documents?search=QA-CAP-${t}`, admin)).body;
  assert.deepEqual([documents.documents.length, documents.truncated], [500, true]);
  const payments = (await api('GET', `/api/payments?search=QA-CAP-${t}`, admin)).body;
  assert.deepEqual([payments.payments.length, payments.truncated, payments.totalInr], [500, true, 5010], 'the total covers all 501');
  assert.equal((await api('GET', `/api/documents?search=QA-CAP-${t}-500`, admin)).body.truncated, false);
});
