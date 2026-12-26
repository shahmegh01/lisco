// QA SALES ORDERS, through the API: the customer's confirmed order between the quotation and the
// invoices. A quotation becomes one sales order (or proforma, or tax invoice); a sales order becomes
// one proforma or one tax invoice; the order is Invoiced while a tax invoice made from it (directly
// or through its proforma) stands, and Open again when that invoice is cancelled. The customer's PO
// number and date go from the order to its proforma and tax invoice and print on all three.
//
// Run alone:  NODE_ENV=test node --test tests/qa/sales_orders.test.js
//
// Server modules are required only inside tests (after qa.start() has pointed the app at its
// throwaway database), never at the top of this file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const qa = require('./helpers');

const PDFTOTEXT = ['/opt/homebrew/bin/pdftotext', '/usr/local/bin/pdftotext', '/usr/bin/pdftotext'].find((p) => fs.existsSync(p));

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
const dayIST = (plus) => new Date(Date.now() + 5.5 * 3600e3 + plus * 86400e3).toISOString().slice(0, 10);
let seq = 0;
const tag = () => `${Date.now().toString(36)}${++seq}`;
const mobile = () => `9${String(Date.now()).slice(-6)}${String(++seq % 1000).padStart(3, '0')}`;

async function enquiryFor(token, over = {}) {
  const ex = await qa.firstActiveExhibitionFor(c, token);
  const company = over.company_name || `QA Order ${tag()}`;
  const r = await api('POST', '/api/enquiries', token, {
    exhibition_id: ex, company_name: company, contact_name: 'Asha Menon', mobile: mobile(), state: 'Maharashtra',
    email: `buyer${seq}@example.com`, products: [{ product_id: 1, quantity: 2 }], ...over,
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

const item = (o = {}) => ({ name: 'Monoblock pump', quantity: 2, unit_price: 10000, discount_pct: 0, gst_rate: 18, hsn_code: '8413', unit_label: 'Nos', ...o });

async function quickDoc(type, { token = admin, owner = rahul, items = [item()], ...extra } = {}) {
  const en = await enquiryFor(owner);
  return newDoc(token, { type, enquiryId: en.id, customer: { company: en.company, name: 'Asha Menon', state: 'Maharashtra' }, items, ...extra });
}

// What the screen sends to make the next document from `from` (the draft's PO comes along).
async function convert(from, type, extra = {}, token = admin) {
  const d = await draftOf(token, { fromId: from.id, type });
  return newDoc(token, {
    type, enquiryId: from.enquiryId, fromId: from.id, customer: d.customer, items: d.items, currency: d.currency,
    branchId: d.branchId, bankAccountId: d.bankAccountId, poNumber: d.poNumber, poDate: d.poDate, ...extra,
  });
}

async function tryConvert(from, type, token = admin) {
  return api('POST', '/api/documents', token, {
    type, enquiryId: from.enquiryId, fromId: from.id, customer: { company: from.customer.company || 'X', name: 'Asha Menon', state: 'Maharashtra' }, items: [item()],
  });
}

async function revise(from, extra = {}, token = admin) {
  const d = await draftOf(token, { fromId: from.id, type: from.type, mode: 'revise' });
  return newDoc(token, {
    type: from.type, mode: 'revise', fromId: from.id, enquiryId: from.enquiryId, customer: d.customer, items: d.items,
    poNumber: d.poNumber, poDate: d.poDate, ...extra,
  });
}

async function detail(id, token = admin) {
  const r = await api('GET', `/api/documents/${id}`, token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

const stage = (id, action, reason, token = admin) => api('POST', `/api/documents/${id}/stage`, token, { action, reason });
const refused = (r) => [r.status, r.body.error];
const brief = (d) => ({ number: d.number, type: d.type, stage: d.stage });

async function printed(doc, html) {
  const r = await api('POST', '/api/sales-setup/print-templates/preview', admin, { docType: doc.type, documentId: doc.id, html, css: '' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return String(r.body.html).replace(/^[\s\S]*<body>/, '').replace(/<\/body>[\s\S]*$/, '').trim();
}

// ===========================================================================
// Making a sales order
// ===========================================================================

test('SO01 a new sales order: numbered SO-<year>-0001 on, Open, no payment status, its own terms and "Delivery by" date', async () => {
  const en = await enquiryFor(rahul);
  const d = await draftOf(admin, { enquiryId: en.id, type: 'sales_order' });
  assert.equal(d.typeLabel, 'Sales order');
  assert.equal(d.dueLabel, 'Delivery by');
  assert.equal(d.validUntil, '', 'no delivery date until one is typed');
  assert.equal(d.hasPo, true);
  assert.equal(d.poNumber, '');
  assert.match(d.terms, /tell us within 2 days/);
  assert.ok(d.items.length >= 1, 'the enquiry\'s products are on it');
  assert.ok(!d.settingsMissing.includes('bank details'), 'a sales order needs no bank account');

  const so = await newDoc(admin, {
    type: 'sales_order', enquiryId: en.id, customer: d.customer, items: d.items, validUntil: dayIST(20),
    poNumber: 'PO/2026/0457', poDate: dayIST(-2), terms: d.terms,
  });
  const fy = require('../../server/utils/documents').financialYear();
  assert.match(so.number, new RegExp(`^SO-${fy}-\\d{4}$`));
  assert.equal(so.type, 'sales_order');
  assert.equal(so.typeLabel, 'Sales order');
  assert.equal(so.stage, 'open');
  assert.equal(so.paymentStatus, '');
  assert.equal(so.poNumber, 'PO/2026/0457');
  assert.equal(so.poDate, dayIST(-2));
  assert.equal(so.validUntil, dayIST(20));
  assert.equal(so.status, 'created');

  // The next one takes the next number of its own series.
  const so2 = await quickDoc('sales_order');
  assert.equal(Number(so2.number.slice(-4)), Number(so.number.slice(-4)) + 1);

  const dd = await detail(so.id);
  assert.equal(dd.balance, null, 'a sales order has no payments');
  assert.deepEqual(dd.payments, []);
  assert.deepEqual(dd.actions.sort(), ['cancel', 'makeInvoice', 'makeProforma', 'pdf', 'revise', 'send'].sort());
  assert.equal(dd.bank, null, 'no bank account is printed on a sales order');

  // A quotation has no PO fields; the draft says so.
  const qd = await draftOf(admin, { enquiryId: en.id, type: 'quotation' });
  assert.equal(qd.hasPo, false);
});

test('SO02 the PO number and date and the delivery date are checked', async () => {
  const en = await enquiryFor(rahul);
  const body = (o) => ({ type: 'sales_order', enquiryId: en.id, customer: { company: en.company, name: 'Asha Menon', state: 'Maharashtra' }, items: [item()], ...o });
  const cases = [
    [{ poNumber: 'PO-1', poDate: dayIST(3) }, /PO date is in the future/],
    [{ poNumber: 'PO-1', poDate: '2026-02-30' }, /PO date must be a date/],
    [{ poNumber: '', poDate: dayIST(-1) }, /Enter the customer PO number/],
    [{ poNumber: 'x'.repeat(61) }, /Customer PO number/],
    [{ validUntil: dayIST(-1) }, /Delivery by date is in the past/],
    [{ validUntil: '2026-13-01' }, /Delivery by must be a date/],
  ];
  for (const [o, msg] of cases) {
    const r = await api('POST', '/api/documents', admin, body(o));
    assert.equal(r.status, 400, JSON.stringify(o));
    assert.match(r.body.error, msg, JSON.stringify(o));
  }
  // Today is fine for both; the PO number alone is fine.
  const ok = await newDoc(admin, body({ poNumber: '  PO 77  ', poDate: todayIST(), validUntil: todayIST() }));
  assert.equal(ok.poNumber, 'PO 77');
  const noDate = await newDoc(admin, body({ poNumber: 'PO 78' }));
  assert.equal(noDate.poDate, '');
  // A quotation ignores PO fields sent to it.
  const q = await newDoc(admin, { ...body({ poNumber: 'PO 79', poDate: todayIST() }), type: 'quotation' });
  assert.equal(q.poNumber, '');
  assert.equal(q.poDate, '');
});

// ===========================================================================
// Quotation -> sales order
// ===========================================================================

test('SO03 a quotation becomes one sales order: the quotation is accepted and nothing else can be made from it while the order stands', async () => {
  const q = await quickDoc('quotation');
  let d = await detail(q.id);
  assert.ok(d.actions.includes('makeOrder'), 'a quotation offers Make sales order');

  const so = await convert(q, 'sales_order', { poNumber: 'PO-A1', poDate: todayIST() });
  assert.equal(so.sourceDocumentId, q.id);
  d = await detail(q.id);
  assert.equal(d.document.stage, 'accepted');
  for (const a of ['makeOrder', 'makeProforma', 'makeInvoice', 'revise', 'reject', 'reopen']) assert.ok(!d.actions.includes(a), `no ${a} while ${so.number} stands`);
  assert.deepEqual(d.derived.map(brief), [brief(so)]);

  // A second order, a proforma or a tax invoice straight from the quotation: refused, pointing at the order.
  assert.deepEqual(refused(await tryConvert(q, 'sales_order')), [400, `${so.number} was already made from this quotation.`]);
  assert.deepEqual(refused(await tryConvert(q, 'proforma')), [400, `${so.number} was already made from this quotation. Make the proforma invoice from ${so.number}.`]);
  assert.deepEqual(refused(await tryConvert(q, 'invoice')), [400, `${so.number} was already made from this quotation. Make the tax invoice from ${so.number}.`]);
  const rv = await api('GET', `/api/documents/draft?${new URLSearchParams({ fromId: q.id, type: 'quotation', mode: 'revise' })}`, admin);
  assert.deepEqual(refused(rv), [400, `${so.number} was already made from this quotation, so it can't be revised. Revise ${so.number} instead.`]);
  assert.deepEqual(refused(await stage(q.id, 'reopen')), [400, `${so.number} was already made from this quotation, so it can't be reopened. Cancel ${so.number} first.`]);

  // The order shows where it came from.
  const od = await detail(so.id);
  assert.deepEqual(brief(od.source), brief({ ...q, stage: 'accepted' }));

  // Cancelling the order frees the quotation again (it stays accepted).
  assert.equal((await stage(so.id, 'cancel', 'Customer changed the quantity')).status, 200);
  d = await detail(q.id);
  assert.equal(d.document.stage, 'accepted');
  assert.ok(d.actions.includes('makeOrder') && d.actions.includes('makeProforma'));
  const so2 = await convert(q, 'sales_order');
  assert.notEqual(so2.number, so.number);
});

test('SO04 a rejected or revised quotation cannot become a sales order; an expired one can', async () => {
  const q = await quickDoc('quotation');
  assert.equal((await stage(q.id, 'reject', 'Price too high')).status, 200);
  assert.deepEqual(refused(await tryConvert(q, 'sales_order')), [400, 'This quotation was rejected. Reopen it first.']);
  assert.equal((await stage(q.id, 'reopen')).status, 200);
  const r1 = await revise(q);
  assert.deepEqual(refused(await tryConvert(q, 'sales_order')), [400, 'This quotation was revised. Use the newest version.']);
  // The newest version can; making an order from it also counts for the older one.
  const so = await convert(r1, 'sales_order');
  const old = await detail(q.id);
  assert.ok(!old.actions.includes('makeOrder'));

  // An expired quotation (its date passed) can still become an order.
  const q2 = await quickDoc('quotation');
  const db = require('../../server/db');
  await db.run("UPDATE sales_documents SET valid_until = ?, stage = 'expired' WHERE id = ?", [dayIST(-3), q2.id]);
  const d2 = await detail(q2.id);
  assert.equal(d2.document.stage, 'expired');
  assert.ok(d2.actions.includes('makeOrder'));
  const so2 = await convert(q2, 'sales_order');
  assert.equal((await detail(q2.id)).document.stage, 'accepted');
  assert.ok(so && so2);
});

// ===========================================================================
// Sales order -> tax invoice, and back when it is cancelled
// ===========================================================================

test('SO05 a sales order becomes a tax invoice: the order is Invoiced (with a history line), the PO goes on the invoice, and cancelling the invoice reopens the order', async () => {
  const so = await quickDoc('sales_order', { poNumber: 'PO-INV-9', poDate: dayIST(-5), validUntil: dayIST(10) });
  const draft = await draftOf(admin, { fromId: so.id, type: 'invoice' });
  assert.equal(draft.poNumber, 'PO-INV-9');
  assert.equal(draft.poDate, dayIST(-5));
  assert.equal(draft.source.type, 'sales_order');
  assert.match(draft.notes, new RegExp(`Against sales order ${so.number}`));
  const inv = await convert(so, 'invoice');
  assert.equal(inv.poNumber, 'PO-INV-9');
  assert.equal(inv.poDate, dayIST(-5));
  assert.equal(inv.paymentStatus, 'unpaid');
  assert.equal(inv.sourceDocumentId, so.id);

  let d = await detail(so.id);
  assert.equal(d.document.stage, 'invoiced');
  assert.deepEqual(d.actions.sort(), ['pdf', 'send']);
  assert.deepEqual(d.derived.map(brief), [brief(inv)]);
  const invoicedLine = d.history.find((h) => h.action === 'document_invoiced');
  assert.ok(invoicedLine, JSON.stringify(d.history));
  assert.equal(invoicedLine.label, 'Invoiced');
  assert.equal(invoicedLine.details.note, `Tax invoice ${inv.number}`);

  // Nothing more from an invoiced order; it can't be cancelled or revised either.
  assert.deepEqual(refused(await tryConvert(so, 'invoice')), [400, 'This sales order is invoiced']);
  assert.deepEqual(refused(await tryConvert(so, 'proforma')), [400, 'This sales order is invoiced']);
  assert.equal((await stage(so.id, 'cancel', 'x')).status, 400);
  const rv = await api('GET', `/api/documents/draft?${new URLSearchParams({ fromId: so.id, type: 'sales_order', mode: 'revise' })}`, admin);
  assert.deepEqual(refused(rv), [400, 'This sales order is invoiced and cannot be revised']);

  // The invoice is printed "against sales order" with the customer's PO.
  const html = await printed(inv, '{{doc.sourceLabel}}|{{doc.sourceNumber}}|{{doc.poNumber}}|{{doc.poDate}}');
  const fmt = require('../../server/utils/documents').formatDate(dayIST(-5));
  assert.equal(html, `Against sales order|${so.number}|PO-INV-9|${fmt}`);

  // Cancelling the tax invoice gives the order back, Open, with a history line.
  assert.equal((await stage(inv.id, 'cancel', 'Wrong GSTIN')).status, 200);
  d = await detail(so.id);
  assert.equal(d.document.stage, 'open');
  assert.ok(d.history.some((h) => h.action === 'document_reopened' && /was cancelled/.test(h.details.reason || '')));
  // The visitor's timeline says it in words.
  const timeline = (await api('GET', `/api/enquiries/${so.enquiryId}`, admin)).body.enquiry.edit_history.map((h) => h.text);
  assert.ok(timeline.some((t) => t === `Sales order ${so.number} invoiced (Tax invoice ${inv.number})`), JSON.stringify(timeline));
  assert.ok(timeline.some((t) => t === `Sales order ${so.number} reopened (${inv.number} was cancelled)`), JSON.stringify(timeline));
  assert.ok(d.actions.includes('makeInvoice'));
  const inv2 = await convert(so, 'invoice');
  assert.equal((await detail(so.id)).document.stage, 'invoiced');
  assert.notEqual(inv2.number, inv.number);
});

// ===========================================================================
// Sales order -> proforma -> tax invoice
// ===========================================================================

test('SO06 a sales order becomes a proforma, then the tax invoice is made from the proforma: the order stays Open until then, and follows the invoice both ways', async () => {
  const so = await quickDoc('sales_order', { poNumber: 'PO-PI-3', poDate: dayIST(-1) });
  const pi = await convert(so, 'proforma');
  assert.equal(pi.poNumber, 'PO-PI-3');
  assert.equal(pi.sourceDocumentId, so.id);

  let d = await detail(so.id);
  assert.equal(d.document.stage, 'open', 'a proforma does not invoice the order');
  for (const a of ['makeProforma', 'makeInvoice', 'revise', 'cancel']) assert.ok(!d.actions.includes(a), `no ${a} while ${pi.number} stands`);
  assert.deepEqual(d.derived.map(brief), [brief(pi)]);
  assert.deepEqual(refused(await tryConvert(so, 'invoice')), [400, `${pi.number} was already made from this sales order. Make the tax invoice from ${pi.number}.`]);
  assert.deepEqual(refused(await tryConvert(so, 'proforma')), [400, `${pi.number} was already made from this sales order.`]);
  assert.deepEqual(refused(await stage(so.id, 'cancel', 'x')), [400, `${pi.number} was already made from this sales order, so it can't be cancelled. Cancel ${pi.number} first.`]);
  const rv = await api('GET', `/api/documents/draft?${new URLSearchParams({ fromId: so.id, type: 'sales_order', mode: 'revise' })}`, admin);
  assert.deepEqual(refused(rv), [400, `${pi.number} was already made from this sales order, so it can't be revised. Revise ${pi.number} instead.`]);

  // An advance on the proforma, then the tax invoice from the proforma: the PO comes along again.
  const pay = await api('POST', '/api/payments', admin, { documentId: pi.id, amount: 5000, mode: 'upi', reference: 'UTR 4023 8812', paidOn: todayIST() });
  assert.equal(pay.status, 201, JSON.stringify(pay.body));
  const inv = await convert(pi, 'invoice');
  assert.equal(inv.poNumber, 'PO-PI-3');
  assert.equal((await detail(pi.id)).document.stage, 'invoiced');
  d = await detail(so.id);
  assert.equal(d.document.stage, 'invoiced');
  assert.ok(d.history.some((h) => h.action === 'document_invoiced' && h.details.note === `Tax invoice ${inv.number}`));
  const invd = await detail(inv.id);
  assert.equal(invd.balance.paid, 5000, 'the advance counts on the tax invoice');

  // A paid invoice can't be cancelled; once the payment is removed it can, and the proforma and the
  // order are both back to Open.
  assert.equal((await stage(inv.id, 'cancel', 'x')).status, 400);
  assert.equal((await api('DELETE', `/api/payments/${pay.body.payment.id}`, admin)).status, 200);
  assert.equal((await stage(inv.id, 'cancel', 'Wrong rate')).status, 200);
  assert.equal((await detail(pi.id)).document.stage, 'open');
  assert.equal((await detail(so.id)).document.stage, 'open');

  // Cancelling the proforma frees the order: it can be invoiced directly, or cancelled.
  assert.equal((await stage(pi.id, 'cancel', 'Not needed')).status, 200);
  d = await detail(so.id);
  assert.ok(d.actions.includes('makeInvoice') && d.actions.includes('cancel') && d.actions.includes('revise'));
});

test('SO07 a revised proforma made from an order still belongs to the order', async () => {
  const so = await quickDoc('sales_order', { poNumber: 'PO-R' });
  const pi = await convert(so, 'proforma');
  const pi2 = await revise(pi, { revisionNote: 'Extra discount' });
  assert.equal(pi2.sourceDocumentId, so.id);
  assert.equal(pi2.poNumber, 'PO-R');
  let d = await detail(so.id);
  assert.deepEqual(d.derived.map(brief), [brief(pi2)], 'the revised proforma is the one that stands');
  assert.ok(!d.actions.includes('makeInvoice'));
  const inv = await convert(pi2, 'invoice');
  d = await detail(so.id);
  assert.equal(d.document.stage, 'invoiced');
  assert.ok(inv);
});

// ===========================================================================
// Revise and cancel
// ===========================================================================

test('SO08 revising a sales order: -R1, the old one Revised, the PO kept, the quotation points at the new one', async () => {
  const q = await quickDoc('quotation');
  const so = await convert(q, 'sales_order', { poNumber: 'PO-REV', poDate: dayIST(-4), validUntil: dayIST(30) });
  const draft = await draftOf(admin, { fromId: so.id, type: 'sales_order', mode: 'revise' });
  assert.equal(draft.poNumber, 'PO-REV');
  assert.equal(draft.validUntil, dayIST(30));
  const r1 = await revise(so, { items: [item({ quantity: 3 })], revisionNote: 'Customer wants 3', validUntil: dayIST(30) });
  assert.equal(r1.number, `${so.number}-R1`);
  assert.equal(r1.poNumber, 'PO-REV');
  assert.equal(r1.sourceDocumentId, q.id, 'the revision is made from the same quotation');
  assert.equal((await detail(so.id)).document.stage, 'revised');
  const d = await detail(r1.id);
  assert.deepEqual(d.revisions.map((x) => x.number), [so.number, r1.number]);
  assert.ok(d.history.some((h) => h.action === 'document_revised' && h.details.revisionNote === 'Customer wants 3'));
  // The quotation's "made from this" is the revision now; the old order can't be converted.
  const qd = await detail(q.id);
  assert.deepEqual(qd.derived.map(brief), [brief(r1)]);
  assert.deepEqual(refused(await tryConvert(so, 'invoice')), [400, 'This sales order was revised. Use the newest version.']);
  const rv = await api('GET', `/api/documents/draft?${new URLSearchParams({ fromId: so.id, type: 'sales_order', mode: 'revise' })}`, admin);
  assert.deepEqual(refused(rv), [400, 'This sales order was already revised. Revise the newest version.']);
  // A revision with an old delivery date gets none rather than a date in the past.
  const db = require('../../server/db');
  await db.run('UPDATE sales_documents SET valid_until = ? WHERE id = ?', [dayIST(-2), r1.id]);
  const d2 = await draftOf(admin, { fromId: r1.id, type: 'sales_order', mode: 'revise' });
  assert.equal(d2.validUntil, '');
});

test('SO09 cancelling a sales order needs a reason; a cancelled order is not sent or converted', async () => {
  const so = await quickDoc('sales_order');
  assert.deepEqual(refused(await stage(so.id, 'cancel', '')), [400, 'Enter the reason for cancelling']);
  for (const a of ['accept', 'reject', 'reopen']) assert.equal((await stage(so.id, a, 'x')).status, 400, a);
  assert.equal((await stage(so.id, 'cancel', 'Order withdrawn')).status, 200);
  const d = await detail(so.id);
  assert.equal(d.document.stage, 'cancelled');
  assert.equal(d.document.stageReason, 'Order withdrawn');
  assert.deepEqual(d.actions, ['pdf']);
  assert.deepEqual(refused(await tryConvert(so, 'invoice')), [400, 'This sales order is cancelled']);
  const s = await api('POST', `/api/documents/${so.id}/send`, admin, { channel: 'email' });
  assert.equal(s.status, 502);
  assert.match(s.body.error, /cancelled/);
  // Cancelling twice is refused.
  assert.equal((await stage(so.id, 'cancel', 'again')).status, 400);
});

// ===========================================================================
// Who can do what
// ===========================================================================

test('SO10 a salesperson makes, converts and cancels orders of their own visitors only; payments and credit notes never go on an order', async () => {
  const en = await enquiryFor(rahul);
  const so = await newDoc(rahul, { type: 'sales_order', enquiryId: en.id, customer: { company: en.company, name: 'Asha', state: 'Maharashtra' }, items: [item()], poNumber: 'PO-RH' });
  assert.equal((await api('GET', `/api/documents/${so.id}`, priya)).status, 403, 'priya does not see rahul\'s order');
  assert.equal((await tryConvert(so, 'invoice', priya)).status, 403);
  assert.equal((await stage(so.id, 'cancel', 'x', priya)).status, 403);
  assert.equal((await api('GET', `/api/documents/${so.id}/pdf`, priya)).status, 403);
  const own = await detail(so.id, rahul);
  assert.ok(own.actions.includes('cancel') && own.actions.includes('makeInvoice'));
  const pi = await convert(so, 'proforma', {}, rahul);
  assert.equal(pi.poNumber, 'PO-RH');
  assert.equal((await stage(pi.id, 'cancel', 'Not needed', rahul)).status, 200);
  assert.equal((await stage(so.id, 'cancel', 'Customer cancelled', rahul)).status, 200);

  // Rahul's list holds his orders only.
  const list = await api('GET', '/api/documents?type=sales_order', priya);
  assert.ok(!list.body.documents.some((x) => x.id === so.id));

  // No payment against an order, no credit note from one.
  const so2 = await quickDoc('sales_order');
  const p = await api('POST', '/api/payments', admin, { documentId: so2.id, amount: 100, mode: 'cash', paidOn: todayIST() });
  assert.deepEqual(refused(p), [400, 'Payments are recorded against a proforma or tax invoice']);
  assert.deepEqual(refused(await tryConvert(so2, 'credit_note')), [400, 'A credit note cannot be made from a sales order']);
  // Nor an order from another order, a proforma or an invoice.
  const pi2 = await convert(so2, 'proforma');
  assert.deepEqual(refused(await tryConvert(pi2, 'sales_order')), [400, 'A sales order cannot be made from a proforma invoice']);
});

// ===========================================================================
// Lists, counts, print, settings, reports
// ===========================================================================

test('SO11 the list, filters and counts know sales orders', async () => {
  const a = await quickDoc('sales_order', { poNumber: `PO-LIST-${tag()}` });
  const b = await quickDoc('sales_order');
  assert.equal((await stage(b.id, 'cancel', 'Duplicate')).status, 200);
  const list = await api('GET', '/api/documents?type=sales_order', admin);
  assert.equal(list.status, 200);
  assert.ok(list.body.documents.every((x) => x.type === 'sales_order'));
  const row = list.body.documents.find((x) => x.id === a.id);
  assert.equal(row.balance, null);
  assert.equal(row.poNumber, a.poNumber);
  const open = await api('GET', '/api/documents?type=sales_order&stage=open', admin);
  assert.ok(open.body.documents.some((x) => x.id === a.id) && !open.body.documents.some((x) => x.id === b.id));
  const search = await api('GET', `/api/documents?type=sales_order&search=${encodeURIComponent(a.number)}`, admin);
  assert.deepEqual(search.body.documents.map((x) => x.id), [a.id]);
  const due = await api('GET', '/api/documents?type=sales_order&paymentStatus=due', admin);
  assert.deepEqual(due.body.documents, [], 'an order is never "money due"');
  const sum = await api('GET', '/api/documents/summary', admin);
  assert.ok(sum.body.summary.sales_order.total >= 2);
  assert.ok(sum.body.summary.sales_order.stages.cancelled >= 1);
  assert.equal(sum.body.summary.sales_order.due, 0);
  // The visitor's documents include the order.
  const mine = await api('GET', `/api/documents?enquiryId=${a.enquiryId}`, admin);
  assert.deepEqual(mine.body.documents.map((x) => x.type), ['sales_order']);
});

test('SO12 printing: "SALES ORDER", the customer PO and "Delivery by" on the standard design; no bank details', async () => {
  const so = await quickDoc('sales_order', { poNumber: 'PO/2026/0457', poDate: dayIST(-2), validUntil: dayIST(14) });
  const D = require('../../server/utils/documents');
  const tpl = await api('GET', '/api/sales-setup/print-templates', admin);
  const mine = tpl.body.templates.filter((t) => t.docType === 'sales_order');
  assert.deepEqual(mine.map((t) => [t.name, t.isDefault, t.isSystem]), [['Standard sales order', true, true]]);
  assert.equal(tpl.body.types.sales_order, 'Sales order');
  const std = fs.readFileSync(path.join(__dirname, '..', '..', 'server', 'print-templates', 'standard.html'), 'utf8');
  const html = await printed(so, std);
  assert.match(html, /SALES ORDER/);
  assert.match(html, /Customer PO<\/td><td>PO\/2026\/0457/);
  assert.match(html, new RegExp(`PO date</td><td>${D.formatDate(dayIST(-2))}`));
  assert.match(html, new RegExp(`Delivery by</td><td>${D.formatDate(dayIST(14))}`));
  assert.doesNotMatch(html, /Payment details/, 'no bank block on an order');
  assert.equal(await printed(so, '{{#if doc.isSalesOrder}}yes{{/if}}|{{doc.title}}|{{doc.dueLabel}}'), 'yes|SALES ORDER|Delivery by');

  // The design editor's sample for sales orders has a PO too.
  const sample = await api('POST', '/api/sales-setup/print-templates/preview', admin, { docType: 'sales_order', html: '{{doc.title}}|{{doc.poNumber}}|{{doc.number}}', css: '' });
  assert.equal(sample.status, 200);
  assert.match(sample.body.html, /SALES ORDER\|PO\/2026\/0457\|SO-/);

  // The PDF downloads; without Chrome the built-in design says SALES ORDER and the PO too.
  const pdf = await fetch(`${base}/api/documents/${so.id}/pdf`, { headers: { Authorization: `Bearer ${admin}` } });
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  const row = await require('../../server/db').get('SELECT * FROM sales_documents WHERE id = ?', [so.id]);
  const builtIn = await D.renderPdf(row, await require('../../server/db').query('SELECT * FROM sales_document_items WHERE document_id = ?', [so.id]), {});
  if (PDFTOTEXT) {
    const file = path.join(os.tmpdir(), `so-${process.pid}.pdf`);
    fs.writeFileSync(file, builtIn);
    const text = execFileSync(PDFTOTEXT, ['-layout', file, '-']).toString();
    fs.rmSync(file, { force: true });
    assert.match(text, /SALES ORDER/);
    assert.match(text, /Customer PO\s+PO\/2026\/0457/);
    assert.match(text, /Delivery by/);
    assert.doesNotMatch(text, /Payment details/);
  } else {
    assert.ok(builtIn.length > 1000);
  }
});

test('SO13 Settings > Documents: sales order terms and WhatsApp template are saved and used', async () => {
  const r = await api('PUT', '/api/documents/settings', admin, { sales_order_terms: 'Order terms QA', doc_sales_order_template: 'sales_order_doc', doc_sales_order_template_language: 'en' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.settings.sales_order_terms, 'Order terms QA');
  assert.equal(r.body.settings.doc_sales_order_template, 'sales_order_doc');
  const bad = await api('PUT', '/api/documents/settings', admin, { doc_sales_order_template: 'Bad Name' });
  assert.equal(bad.status, 400);
  const en = await enquiryFor(rahul);
  const d = await draftOf(admin, { enquiryId: en.id, type: 'sales_order' });
  assert.equal(d.terms, 'Order terms QA');
  // A salesperson can't change them.
  assert.equal((await api('PUT', '/api/documents/settings', rahul, { sales_order_terms: 'x' })).status, 403);
});

test('SO14 Reports: standing sales orders are counted as "Ordered", cancelled and replaced ones are not', async () => {
  const before = (await api('GET', '/api/reports/sales', admin)).body.totals;
  assert.equal(typeof before.orders, 'number');
  const a = await quickDoc('sales_order', { items: [item({ quantity: 1, unit_price: 1000 })] }); // ₹1,180
  const b = await quickDoc('sales_order', { items: [item({ quantity: 1, unit_price: 2000 })] }); // ₹2,360
  await revise(b, { items: [item({ quantity: 1, unit_price: 3000 })] }); // ₹3,540 replaces ₹2,360
  const cxl = await quickDoc('sales_order');
  await stage(cxl.id, 'cancel', 'x');
  const inv = await convert(a, 'invoice');
  const after = (await api('GET', '/api/reports/sales', admin)).body.totals;
  assert.equal(after.orders - before.orders, 2);
  assert.equal(Math.round((after.ordered - before.ordered) * 100) / 100, 1180 + 3540);
  assert.ok(inv);
});

test('SO15 the database has the PO columns and the migration can run again safely', async () => {
  const db = require('../../server/db');
  const m = await db.get("SELECT version FROM schema_migrations WHERE version = '015'");
  assert.ok(m, 'migration 015 ran');
  const mig = require('../../server/migrations/015_sales_orders');
  const config = require('../../server/config');
  const ctx = { query: db.query, get: db.get, run: db.run, execRaw: db.execRaw, transaction: db.transaction, dbClient: config.dbClient };
  await mig.up(ctx);
  const n = await db.get("SELECT COUNT(*) AS n FROM print_templates WHERE doc_type = 'sales_order'");
  assert.equal(Number(n.n), 1, 'running it again adds no second design');
  const row = await db.get('SELECT customer_po_number, customer_po_date FROM sales_documents LIMIT 1');
  assert.ok(row === undefined || row === null || ('customer_po_number' in row && 'customer_po_date' in row));
});

// ===========================================================================
// On screen: the admin and the phone app
// ===========================================================================

async function adminPage(browser, errors) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/admin`);
  await page.fill('#adminUsername', 'admin');
  await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
  await page.click('#adminLoginBtn');
  await page.waitForSelector('#view-dashboard:not(.hidden)');
  return { ctx, page };
}

test('SO16 admin: "Make sales order" on a quotation, with the customer PO; the order panel, list page, templates page, settings card and report tile', { timeout: 180000 }, async () => {
  const q = await quickDoc('quotation', { validUntil: dayIST(10) });
  const po = `PO/UI/${tag()}`;
  const browser = await qa.launchBrowser();
  const errors = [];
  try {
    const { page } = await adminPage(browser, errors);
    await page.goto(`${base}/admin/quotations?doc=${q.id}`);
    await page.waitForSelector('.docs-actions [data-do="makeOrder"]');
    await page.click('.docs-actions [data-do="makeOrder"]');
    await page.waitForSelector('[data-f="poNumber"]');
    assert.match(await page.textContent('.docs-sheet, .modal, body'), /New sales order/);
    // The PO date can't be in the future; the delivery date can't be in the past.
    assert.equal(await page.getAttribute('input[data-f="poDate"]', 'max'), todayIST());
    await page.fill('[data-f="poNumber"]', po);
    await page.fill('input[data-f="poDate"]', todayIST());
    await page.click('[data-act="save"]');
    await page.waitForSelector('.docs-actions [data-do="makeProforma"]');
    const panel = await page.textContent('.docs-panel-side, .docs-sheet, body');
    assert.match(panel, /SO-\d{4}-\d{2}-\d{4}/);
    assert.ok(panel.includes(po), 'the order panel shows the customer PO');
    assert.match(panel, /Quotation\s*·\s*Accepted/);
    const so = (await api('GET', `/api/documents?type=sales_order&search=${encodeURIComponent(po)}`, admin)).body.documents[0];
    assert.equal(so.poNumber, po);
    assert.equal(so.stage, 'open');
    assert.equal((await detail(q.id)).document.stage, 'accepted');

    // The list page: its own sidebar link and address, search by PO, still there after a refresh.
    await page.goto(`${base}/admin/sales-orders`);
    await page.waitForSelector('#docsList [data-doc-row]');
    assert.equal(await page.textContent('#pageTitle'), 'Sales orders');
    assert.equal(await page.getAttribute('.sidebar [data-view="documents"][data-channel="sales_order"]', 'aria-current'), 'page');
    await page.fill('#view-documents input[type="search"]', po);
    await page.waitForFunction((n) => document.querySelectorAll('#docsList [data-doc-row]').length === 1 && document.querySelector('#docsList').textContent.includes(n), so.number);
    await page.reload();
    await page.waitForSelector('#docsList [data-doc-row]');
    assert.equal(new URL(page.url()).pathname, '/admin/sales-orders');

    // Templates > Sales order: the built-in design.
    await page.goto(`${base}/admin/templates/sales-order`);
    await page.waitForSelector('[data-mount="tpl-sales-order"] tr[data-id]');
    assert.match(await page.textContent('[data-mount="tpl-sales-order"]'), /Standard sales order/);

    // Settings > Documents: the sales order card, its terms box the full width of the card.
    await page.goto(`${base}/admin/settings/documents`);
    await page.waitForSelector('[data-k="sales_order_terms"]');
    const terms = await page.$eval('[data-k="sales_order_terms"]', (el) => ({ value: el.value, w: el.getBoundingClientRect().width, card: el.closest('.dd-card').getBoundingClientRect().width }));
    const saved = (await api('GET', '/api/documents/settings', admin)).body.settings.sales_order_terms;
    assert.ok(saved, 'sales order terms are set');
    assert.equal(terms.value, saved);
    assert.ok(terms.w > terms.card * 0.8, `terms box ${terms.w}px in a ${terms.card}px card`);

    // Reports > Sales: an Ordered tile that opens the sales orders list.
    await page.goto(`${base}/admin/reports/sales`);
    await page.waitForSelector('#repSalesKpis .kpi-card');
    const tiles = await page.$$eval('#repSalesKpis .kpi-label', (els) => els.map((e) => e.textContent));
    assert.deepEqual(tiles, ['Quoted', 'Won', 'Ordered', 'Invoiced', 'Received', 'Due']);
    await page.click('#repSalesKpis .kpi-card:has-text("Ordered")');
    await page.waitForSelector('#docsList [data-doc-row]');
    assert.equal(new URL(page.url()).pathname, '/admin/sales-orders');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('SO17 phone app: a salesperson makes a sales order from the enquiry, with the PO, and sees it in the enquiry', { timeout: 180000 }, async () => {
  const en = await enquiryFor(rahul);
  const po = `PH-${tag()}`;
  const browser = await qa.launchBrowser();
  const errors = [];
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const p = await ctx.newPage();
    p.on('pageerror', (e) => errors.push(e.message));
    await p.goto(`${base}/app`);
    await p.fill('#loginIdentifier', 'rahul');
    await p.fill('#loginPassword', qa.SALES_PASSWORD);
    await p.click('#loginSubmitBtn');
    await p.waitForSelector('#homeScreenPane:not(.hidden)');
    await p.goto(`${base}/app/enquiries`);
    await p.click(`.enq-card:has-text("${en.company}")`);
    await p.waitForSelector('#spDocsPanel [data-new="sales_order"]');
    await p.click('#spDocsPanel [data-new="sales_order"]');
    await p.waitForSelector('[data-f="poNumber"]');
    // The enquiry's product comes in; a rate is needed before it can be saved.
    const rate = p.locator('[data-k="unit_price"]').first();
    if (await rate.count()) { const v = await rate.inputValue(); if (!Number(v)) await rate.fill('12500'); }
    await p.fill('[data-f="poNumber"]', po);
    await p.click('[data-act="save"]');
    await p.waitForSelector('[data-f="poNumber"]', { state: 'detached' });
    const r = await api('GET', `/api/documents?type=sales_order&search=${encodeURIComponent(po)}`, rahul);
    assert.equal(r.body.documents.length, 1, 'the order was saved');
    assert.equal(r.body.documents[0].enquiryId, en.id);
    assert.equal(r.body.documents[0].stage, 'open');
    // The enquiry's panel lists it.
    await p.waitForFunction((n) => document.querySelector('#spDocsPanel').textContent.includes(n), r.body.documents[0].number);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('SO18 admin: revising an order from its panel keeps the PO; an invoiced order offers no Revise or Cancel', { timeout: 180000 }, async () => {
  const so = await quickDoc('sales_order', { poNumber: 'PO-REV-UI', poDate: dayIST(-2), validUntil: dayIST(20) });
  const done = await convert(await quickDoc('sales_order', { poNumber: 'PO-DONE-UI' }), 'invoice');
  const invoicedOrder = (await detail(done.sourceDocumentId)).document;
  const browser = await qa.launchBrowser();
  const errors = [];
  try {
    const { page } = await adminPage(browser, errors);
    await page.goto(`${base}/admin/sales-orders?doc=${so.id}`);
    await page.waitForSelector('.docs-actions [data-do="revise"]');
    await page.click('.docs-actions [data-do="revise"]');
    await page.waitForSelector('[data-f="poNumber"]');
    assert.equal(await page.inputValue('[data-f="poNumber"]'), 'PO-REV-UI');
    assert.equal(await page.inputValue('input[data-f="poDate"]'), dayIST(-2));
    await page.click('[data-act="save"]');
    await page.waitForFunction((n) => document.body.textContent.includes(`${n}-R1`), so.number);
    const r1 = (await api('GET', `/api/documents?type=sales_order&search=${encodeURIComponent(`${so.number}-R1`)}`, admin)).body.documents[0];
    assert.equal(r1.poNumber, 'PO-REV-UI');
    assert.equal((await detail(so.id)).document.stage, 'revised');

    await page.goto(`${base}/admin/sales-orders?doc=${invoicedOrder.id}`);
    await page.waitForSelector('.docs-actions [data-do]');
    const buttons = await page.$$eval('.docs-actions [data-do]', (els) => els.map((e) => e.dataset.do));
    assert.equal(invoicedOrder.stage, 'invoiced');
    for (const b of ['revise', 'cancel', 'makeInvoice', 'makeProforma', 'recordPayment', 'creditNote']) assert.ok(!buttons.includes(b), `${b} on an invoiced order: ${buttons}`);
    assert.match(await page.textContent('body'), new RegExp(`${done.number}`));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
