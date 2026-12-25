// QA SALES: quotations, proforma and tax invoices, credit notes, payments, customers, products,
// the sales settings pages and the print designs, through the API and in the admin in a browser.
//
// Run alone:  NODE_ENV=test node --test tests/qa/sales_flows.test.js
//
// Money is checked against an independent calculation (integer paise, rounding half up), and what
// the PDF prints is read through the design preview, which renders a document with the same data
// the PDF uses. Tests marked "// BUG:" state what the app should do; they fail until that bug is
// fixed. Everything else is expected to pass today.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const qa = require('./helpers');

const REPO = path.join(__dirname, '..', '..');
const PDFTOTEXT = ['/opt/homebrew/bin/pdftotext', '/usr/local/bin/pdftotext', '/usr/bin/pdftotext'].find((p) => fs.existsSync(p));

let base;
let c;
let browser;
let admin;
let rahul;
let priya;
const shared = {}; // data one test leaves for a later one (tests in a file run in order)

test.before(async () => {
  base = await qa.start();
  c = qa.client(base);
  admin = await c.admin();
  rahul = await c.rep('rahul');
  priya = await c.rep('priya');
  // The company sells from Gujarat, as an admin sets it up on the first day (makes the Head office
  // branch and the default bank account).
  const r = await c.api('PUT', '/api/documents/settings', { token: admin, body: {
    seller_name: 'Apex Pumps Pvt Ltd', seller_state: 'Gujarat', seller_gstin: '24ABCDE1234F1Z5', seller_address: 'GIDC, Ahmedabad',
    bank_name: 'HDFC Bank', bank_account_name: 'Apex Pumps', bank_account_number: '50200012345678', bank_ifsc: 'HDFC0001234',
  } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(qa.browserExe, 'Chrome or Edge must be installed for browser tests');
  browser = await qa.launchBrowser();
});
test.after(async () => {
  if (browser) await browser.close();
  try { await require('../../server/utils/printTemplates').closeBrowser(); } catch { /* not started */ }
  await qa.stop();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const api = (method, url, token, body) => c.api(method, url, { token, body });
const todayIST = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const dayIST = (n) => new Date(Date.now() + 5.5 * 3600e3 + n * 864e5).toISOString().slice(0, 10);
const fyNow = () => { const [y, m] = todayIST().split('-').map(Number); const s = m >= 4 ? y : y - 1; return `${s}-${String((s + 1) % 100).padStart(2, '0')}`; };
const num = (s) => Number(String(s).replace(/[^0-9.-]/g, ''));
let seq = 0;
const tag = () => `${Date.now().toString(36)}${++seq}`;
const mobile = () => `9${String(Date.now()).slice(-6)}${String(++seq % 1000).padStart(3, '0')}`;

async function enquiryFor(token, over = {}) {
  const ex = await qa.firstActiveExhibitionFor(c, token);
  const company = over.company_name || `QA Sales ${tag()}`;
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

// A document made straight from a new enquiry. `state` is the customer's state (the seller is in Gujarat).
async function quickDoc(type, { token = admin, state = 'Maharashtra', items = [item()], customer = {}, enquiry = null, ...extra } = {}) {
  const en = enquiry || await enquiryFor(rahul, { state, ...(extra.enquiryOver || {}) });
  delete extra.enquiryOver;
  return newDoc(token, { type, enquiryId: en.id, customer: { company: en.company, name: 'Asha Menon', state, ...customer }, items, ...extra });
}

// The next document made from `from` (proforma from a quotation, invoice from a proforma, credit note ...).
async function convert(from, type, extra = {}, token = admin) {
  const d = await draftOf(token, { fromId: from.id, type });
  return newDoc(token, {
    type, enquiryId: from.enquiryId, fromId: from.id, customer: d.customer, items: d.items, currency: d.currency,
    branchId: d.branchId, bankAccountId: d.bankAccountId, ...extra,
  });
}

async function detail(id, token = admin) {
  const r = await api('GET', `/api/documents/${id}`, token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

const pay = (documentId, amount, extra = {}) => api('POST', '/api/payments', admin, { documentId, amount, mode: 'cash', paidOn: todayIST(), ...extra });

// What the PDF prints for `doc`, through a one-line design rendered with the document's own data.
async function printed(doc, html) {
  const r = await api('POST', '/api/sales-setup/print-templates/preview', admin, { docType: doc.type, documentId: doc.id, html, css: '' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return String(r.body.html).replace(/^[\s\S]*<body>/, '').replace(/<\/body>[\s\S]*$/, '').trim();
}

// Independent totals in integer paise, each amount rounded half up, CGST and SGST each at half the
// rate per line. Rupee documents round the total to the rupee.
function expectTotals(items, supply, { roundToRupee = true } = {}) {
  const R = (n, d) => (2n * n + d) / (2n * d);
  let sub = 0n; let taxable = 0n; let cgst = 0n; let sgst = 0n; let igst = 0n;
  for (const it of items) {
    const gross = R(BigInt(Math.round(it.unit_price * 100)) * BigInt(Math.round(it.quantity * 100)), 100n);
    const tx = R(gross * BigInt(10000 - Math.round((it.discount_pct || 0) * 100)), 10000n);
    const bp = BigInt(Math.round((supply === 'export' ? 0 : it.gst_rate) * 100));
    sub += gross; taxable += tx;
    if (supply === 'intra') { const h = R(tx * bp, 20000n); cgst += h; sgst += h; } else if (supply === 'inter') igst += R(tx * bp, 10000n);
  }
  const exact = taxable + cgst + sgst + igst;
  const grand = roundToRupee ? R(exact, 100n) * 100n : exact;
  const r = (p) => Number(p) / 100;
  return { subtotal: r(sub), discount: r(sub - taxable), taxable: r(taxable), cgst: r(cgst), sgst: r(sgst), igst: r(igst), grand: r(grand), roundOff: r(grand - exact) };
}

async function taxByName(name) {
  const t = (await api('GET', '/api/sales-setup/taxes', admin)).body.taxes.find((x) => x.name === name);
  assert.ok(t, `tax rate ${name} exists`);
  return t;
}

// Browser: a signed-in admin page.
async function adminPage(urlPath = '/admin', viewport = { width: 1440, height: 900 }) {
  const ctx = await browser.newContext({ viewport, acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/admin`, { waitUntil: 'domcontentloaded' });
  await page.fill('#adminUsername', 'admin');
  await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
  await page.click('#adminLoginBtn');
  await page.waitForSelector('#view-dashboard:not(.hidden)');
  if (urlPath !== '/admin') await page.goto(base + urlPath, { waitUntil: 'domcontentloaded' });
  return { ctx, page, errors };
}
const toast = (page, re) => page.waitForFunction((src) => new RegExp(src, 'i').test(document.querySelector('#toastContainer')?.innerText || ''), re.source, { timeout: 10000 });
const settle = (page) => page.waitForTimeout(350); // save-state.js arms Save buttons on the next tick
// The pop-up's message: the general box at the top, or (when the server names a field) the note
// under that field.
async function sheetError(sheet) {
  const box = await sheet.elementHandle();
  const shown = (el) => {
    const top = el.querySelector('[data-el="error"]');
    if (top && !top.classList.contains('hidden') && top.textContent.trim()) return top.textContent.trim();
    const under = el.querySelector('[data-el="fieldError"]');
    return under && under.textContent.trim() ? under.textContent.trim() : '';
  };
  await sheet.page().waitForFunction(shown, box, { timeout: 8000 });
  return box.evaluate(shown);
}
// Which field the pop-up's field note belongs to ('' when the message is in the general box).
const fieldWithError = (sheet) => sheet.evaluate((el) => el.querySelector('[data-k][aria-invalid="true"]')?.dataset.k || '');
// "Subtotal\n₹1.00\nDiscount\n..." -> { Subtotal: '₹1.00', ... }
async function totalsOf(sheet) {
  const lines = (await sheet.locator('[data-el="totals"]').innerText()).split('\n').map((s) => s.trim()).filter(Boolean);
  const out = {};
  for (let i = 0; i + 1 < lines.length; i += 2) out[lines[i]] = lines[i + 1];
  return out;
}

// ===========================================================================
// API: money and tax
// ===========================================================================

test('SALES01 quotation totals match an independent calculation (two GST rates, discount, custom line, HSN, round-off) and the PDF prints the same', async () => {
  const items = [
    item({ product_id: 1, name: 'Apex ProPLC X500 Controller', quantity: 2, unit_price: 48500, discount_pct: 10, gst_rate: 18, hsn_code: '8537' }),
    item({ name: 'Installation and commissioning', quantity: 1, unit_price: 2500.40, gst_rate: 5, hsn_code: '9987' }),
  ];
  const q = await quickDoc('quotation', { state: 'Gujarat', items });
  const e = expectTotals(items, 'intra');
  assert.equal(q.supplyType, 'intra');
  assert.deepEqual(
    { subtotal: q.totals.subtotal, discount: q.totals.discount, taxable: q.totals.taxable, cgst: q.totals.cgst, sgst: q.totals.sgst, igst: q.totals.igst, grand: q.totals.grand },
    { subtotal: e.subtotal, discount: e.discount, taxable: e.taxable, cgst: e.cgst, sgst: e.sgst, igst: e.igst, grand: e.grand },
  );
  assert.equal(e.grand, 105639);
  assert.equal(e.roundOff, -0.42);
  const d = await detail(q.id);
  assert.deepEqual(d.items.map((i) => i.hsnCode ?? i.hsn_code ?? i.hsn), ['8537', '9987'], 'HSN kept on each line');
  const p = await printed(q, '{{totals.subtotal}}|{{totals.discount}}|{{totals.taxable}}|{{totals.cgst}}|{{totals.sgst}}|{{totals.roundOff}}|{{totals.grand}}|{{totals.inWords}}|{{#each items}}{{hsn}},{{/each}}');
  // A negative amount prints with a minus sign (U+2212), e.g. the round-off "−0.42".
  assert.match(p.split('|')[5], /^\u22120\.42$/);
  const [sub, disc, taxable, cgst, sgst, ro, grand, words, hsn] = p.replace(/\u2212/g, '-').split('|');
  assert.deepEqual([num(sub), num(disc), num(taxable), num(cgst), num(sgst), num(ro), num(grand)], [e.subtotal, e.discount, e.taxable, e.cgst, e.sgst, e.roundOff, e.grand]);
  assert.match(words, /One Lakh Five Thousand Six Hundred (and )?Thirty[- ]Nine/i);
  assert.equal(hsn, '8537,9987,');
});

test('SALES02 tax type: same state CGST+SGST, other state IGST, the GSTIN state wins over a typed state, export has no GST', async () => {
  const intra = await quickDoc('quotation', { state: 'Gujarat' });
  assert.equal(intra.supplyType, 'intra');
  assert.deepEqual([intra.totals.cgst, intra.totals.sgst, intra.totals.igst, intra.totals.grand], [900, 900, 0, 11800]);
  const inter = await quickDoc('quotation', { state: 'Maharashtra' });
  assert.equal(inter.supplyType, 'inter');
  assert.deepEqual([inter.totals.cgst, inter.totals.sgst, inter.totals.igst], [0, 0, 1800]);
  // GSTIN 24... is Gujarat although Maharashtra is typed: tax follows the GSTIN.
  const byGstin = await quickDoc('quotation', { state: 'Maharashtra', customer: { gstin: '24AAACQ1234F1Z5' } });
  assert.equal(byGstin.supplyType, 'intra');
  const exp = await quickDoc('quotation', { state: '', enquiryOver: { country: 'United Arab Emirates', state: '' } });
  assert.equal(exp.supplyType, 'export');
  assert.deepEqual([exp.totals.cgst, exp.totals.sgst, exp.totals.igst, exp.totals.grand], [0, 0, 0, 10000]);
  assert.match(await printed(exp, '{{doc.supplyLabel}}'), /export/i);
});

test('SALES03 CGST equals SGST, and the GST table on the PDF agrees with the totals', async () => {
  // Ten lines of ₹100.05 at 18% within the state.
  const items = Array.from({ length: 10 }, (_, i) => item({ name: `Bolt pack ${i + 1}`, unit_price: 100.05, gst_rate: 18 }));
  const q = await quickDoc('quotation', { state: 'Gujarat', items });
  const p = (await printed(q, '{{totals.cgst}}|{{totals.sgst}}|{{#each taxSummary}}{{cgst}}|{{sgst}}{{/each}}')).split('|').map(num);
  // Each line's CGST and SGST are the same rounded half of its GST; the totals and the GST-by-rate
  // table add up those same halves.
  assert.equal(q.totals.cgst, q.totals.sgst, `CGST ${q.totals.cgst} and SGST ${q.totals.sgst} must be equal`);
  assert.deepEqual([p[2], p[3]], [p[0], p[1]], `GST table ${p[2]}/${p[3]} must match the totals ${p[0]}/${p[1]}`);
});

test('SALES04 a tax of exactly half a paisa rounds up (5% of ₹84.50 is ₹4.225, so ₹4.23)', async () => {
  const q = await quickDoc('quotation', { state: 'Maharashtra', items: [item({ name: 'Gasket', unit_price: 84.5, gst_rate: 5 })] });
  // round2() rounds half away from zero at any size: ₹4.225 is ₹4.23, and ₹8.20 less 2.5% is ₹8.00.
  assert.equal(q.totals.igst, 4.23);
  const d = await quickDoc('quotation', { state: 'Maharashtra', items: [item({ name: 'Washer', unit_price: 8.2, discount_pct: 2.5 })] });
  assert.equal(d.totals.taxable, 8);
});

test('SALES05 a USD export quotation keeps cents, stores its exchange rate, prints the INR equivalent and words in dollars', async () => {
  const items = [item({ name: 'Servo kit', quantity: 3, unit_price: 1234.56, discount_pct: 2.5, gst_rate: 18 })];
  const q = await quickDoc('quotation', { state: '', items, currency: 'USD', enquiryOver: { country: 'United Arab Emirates', state: '' } });
  const e = expectTotals(items, 'export', { roundToRupee: false });
  assert.equal(q.currency, 'USD');
  assert.equal(q.supplyType, 'export');
  assert.equal(q.exchangeRate, 84);
  assert.deepEqual([q.totals.subtotal, q.totals.discount, q.totals.taxable, q.totals.grand], [e.subtotal, e.discount, e.taxable, e.grand]);
  assert.equal(q.totals.grandInr, Math.round(e.grand * 84 * 100) / 100);
  const p = await printed(q, '{{totals.inWords}}|{{currency.grandInr}}|{{totals.grand}}');
  assert.match(p, /US Dollars Three Thousand Six Hundred Eleven and Nine Cents Only/);
  assert.match(p, /3,03,331\.56/);
  // A later rate change does not touch documents already made.
  const usd = (await api('GET', '/api/sales-setup/currencies', admin)).body.currencies.find((x) => x.code === 'USD');
  assert.equal((await api('PUT', `/api/sales-setup/currencies/${usd.id}`, admin, { rate: 85 })).status, 200);
  assert.equal((await detail(q.id)).document.exchangeRate, 84);
  await api('PUT', `/api/sales-setup/currencies/${usd.id}`, admin, { rate: 84 });
});

// ===========================================================================
// API: the document chain
// ===========================================================================

test('SALES06 quotation -> proforma -> tax invoice carries lines, totals and the advance; numbers run per financial year', async () => {
  const fy = fyNow();
  const q = await quickDoc('quotation', { items: [item({ quantity: 2, unit_price: 25000 })] });
  assert.match(q.number, new RegExp(`^QT-${fy}-\\d{4}$`));
  assert.equal((await api('POST', `/api/documents/${q.id}/stage`, admin, { action: 'accept' })).status, 200);
  const pi = await convert(q, 'proforma');
  assert.match(pi.number, new RegExp(`^PI-${fy}-\\d{4}$`));
  assert.equal(pi.sourceDocumentId, q.id);
  assert.equal(pi.totals.grand, q.totals.grand);
  const r = await pay(pi.id, 20000);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.match(r.body.payment.receiptNumber, new RegExp(`^RCPT-${fy}-\\d{4}$`));
  assert.equal((await detail(pi.id)).balance.status, 'partial');
  const inv = await convert(pi, 'invoice');
  assert.match(inv.number, new RegExp(`^INV-${fy}-\\d{4}$`));
  const id = await detail(inv.id);
  assert.equal(id.balance.paid, 20000, 'the advance on the proforma counts on the invoice');
  assert.equal(id.balance.balance, inv.totals.grand - 20000);
  assert.equal((await detail(pi.id)).document.stage, 'invoiced');
  const inv2 = await quickDoc('invoice');
  assert.equal(Number(inv2.number.slice(-4)), Number(inv.number.slice(-4)) + 1, 'invoice numbers have no gaps');
});

test('SALES07 revising keeps the old version; the "What changed?" note is kept in the history, not printed for the customer', async () => {
  const q = await quickDoc('quotation');
  const d = await draftOf(admin, { fromId: q.id, type: 'quotation', mode: 'revise' });
  const note = `QA note ${tag()}: 5% extra discount`;
  const r1 = await newDoc(admin, { type: 'quotation', mode: 'revise', fromId: q.id, enquiryId: q.enquiryId, customer: d.customer, items: d.items.map((i) => ({ ...i, discount_pct: 5 })), revisionNote: note });
  assert.equal(r1.number, `${q.number}-R1`);
  assert.equal((await detail(q.id)).document.stage, 'revised');
  const rd = await detail(r1.id);
  assert.equal(rd.document.stage, 'open');
  assert.ok(rd.revisions.length >= 2, 'both versions are listed');
  assert.equal(r1.totals.taxable, 9500);
  // The composer sends the note as "revisionNote"; it is kept in the revision's history (activity
  // details) and is not stored as the document's reason, which only credit notes print.
  assert.equal(rd.history.find((x) => x.details && x.details.revisionNote === note)?.details.revisionNote, note, 'note is in the history');
  assert.equal(await printed(r1, '{{doc.reason}}'), '', 'note is not printed on the customer PDF');
});

// "Valid until" cannot be saved in the past, so a test that needs an expired quotation moves the
// date of a new one back in the throwaway test database (not possible against a running server).
const NEEDS_TEST_DB = process.env.QA_BASE_URL ? 'needs the throwaway test database to date a quotation in the past' : false;
async function expiredQuotation() {
  const q = await quickDoc('quotation');
  await require('../../server/db').run('UPDATE sales_documents SET valid_until = ? WHERE id = ?', [dayIST(-3), q.id]);
  return { ...q, validUntil: dayIST(-3) };
}

test('SALES08 accept, reject (reason required), expiry and reopen', { skip: NEEDS_TEST_DB }, async () => {
  const q = await expiredQuotation();
  const list = (await api('GET', `/api/documents?type=quotation&enquiryId=${q.enquiryId}`, admin)).body.documents;
  assert.equal(list[0].stage, 'expired', 'a quotation past its date shows as expired');
  assert.deepEqual((await detail(q.id)).actions.filter((a) => ['accept', 'reject', 'revise'].includes(a)).sort(), ['accept', 'reject', 'revise']);
  let r = await api('POST', `/api/documents/${q.id}/stage`, admin, { action: 'accept' });
  assert.equal(r.body.document.stage, 'accepted');
  r = await api('POST', `/api/documents/${q.id}/stage`, admin, { action: 'reopen' });
  assert.equal(r.body.document.stage, 'expired', 'reopening a quotation past its date makes it expired again');
  r = await api('POST', `/api/documents/${q.id}/stage`, admin, { action: 'reject' });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'Choose why the quotation was rejected');
  r = await api('POST', `/api/documents/${q.id}/stage`, admin, { action: 'reject', reason: 'Price too high' });
  assert.equal(r.body.document.stage, 'rejected');
  const h = (await detail(q.id)).history;
  assert.deepEqual(h.map((x) => x.label), ['Created', 'Marked accepted', 'Reopened', 'Marked rejected']);
  assert.equal(h[3].details.reason, 'Price too high');
});

test('SALES09 a quotation cannot start already expired, and a revision of an expired one gets a fresh validity', { skip: NEEDS_TEST_DB }, async () => {
  const en = await enquiryFor(rahul);
  const d = await draftOf(admin, { enquiryId: en.id, type: 'quotation' });
  const old = await api('POST', '/api/documents', admin, { type: 'quotation', enquiryId: en.id, customer: d.customer, items: d.items, validUntil: '2020-01-01' });
  const expired = await expiredQuotation();
  const rev = await draftOf(admin, { fromId: expired.id, type: 'quotation', mode: 'revise' });
  // A past "Valid until" is refused on a new quotation, and the revision draft of an expired one
  // carries the default validity instead of the old date.
  assert.equal(old.status, 400, `valid until 2020-01-01 was accepted: ${JSON.stringify(old.body.document && old.body.document.number)}`);
  assert.equal(old.body.error, 'Valid until date is in the past. Choose today or a later date.');
  assert.ok(rev.validUntil >= todayIST(), `revision draft is valid until ${rev.validUntil}`);
  // An older screen that sends the old, past date back still gets a revision with the default validity.
  const revBody = { type: 'quotation', mode: 'revise', fromId: expired.id, enquiryId: expired.enquiryId, customer: rev.customer, items: rev.items };
  const r1 = await newDoc(admin, { ...revBody, validUntil: expired.validUntil });
  assert.equal(r1.validUntil, rev.validUntil);
  assert.equal((await detail(r1.id)).document.stage, 'open');
  // Another past date typed on a revision is refused.
  const rev2 = await draftOf(admin, { fromId: r1.id, type: 'quotation', mode: 'revise' });
  const bad = await api('POST', '/api/documents', admin, { ...revBody, fromId: r1.id, customer: rev2.customer, items: rev2.items, validUntil: dayIST(-1) });
  assert.equal(bad.status, 400, JSON.stringify(bad.body));
});

test('SALES10 an issued tax invoice is locked; cancelling needs a reason, prints CANCELLED and leaves nothing due', async () => {
  const inv = await quickDoc('invoice', { items: [item({ unit_price: 5000 })] });
  const d = await detail(inv.id);
  assert.ok(!d.actions.includes('revise'), 'no revise on a tax invoice');
  const rev = await api('GET', `/api/documents/draft?fromId=${inv.id}&type=invoice&mode=revise`, admin);
  assert.equal(rev.status, 400, JSON.stringify(rev.body));
  assert.equal((await api('PUT', `/api/documents/${inv.id}`, admin, { notes: 'edited' })).status, 404, 'there is no way to edit a document in place');
  let r = await api('POST', `/api/documents/${inv.id}/stage`, admin, { action: 'cancel' });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'Enter the reason for cancelling');
  r = await api('POST', `/api/documents/${inv.id}/stage`, admin, { action: 'cancel', reason: 'Wrong customer billed' });
  assert.equal(r.body.document.stage, 'cancelled');
  assert.equal(await printed(inv, '{{#if doc.isCancelled}}CANCELLED{{/if}}'), 'CANCELLED');
  const pdf = await fetch(`${base}/api/documents/${inv.id}/pdf`, { headers: { Authorization: `Bearer ${admin}` } });
  assert.equal(pdf.status, 200);
  assert.match(pdf.headers.get('content-type'), /pdf/);
  const due = (await api('GET', '/api/payments/due', admin)).body.documents;
  assert.ok(!due.some((x) => x.id === inv.id), 'a cancelled invoice is not in the due list');
  const pr = await pay(inv.id, 100);
  assert.equal(pr.status, 400);
  assert.ok(!(await detail(inv.id)).actions.includes('recordPayment'));
  shared.cancelledInvoice = inv;
});

test('SALES11 credit notes: partial reduces the due, more than what is left is refused, a full credit closes the invoice', async () => {
  const inv = await quickDoc('invoice'); // ₹10,000 + 18% IGST = ₹11,800
  const cn1 = await convert(inv, 'credit_note', { reason: '2 pumps returned', items: [item({ unit_price: 2000 })] });
  assert.equal(cn1.totals.grand, 2360);
  let b = (await detail(inv.id)).balance;
  assert.deepEqual([b.credited, b.balance], [2360, 9440]);
  const d = await draftOf(admin, { fromId: inv.id, type: 'credit_note' });
  assert.equal(d.creditable, 9440);
  const tooMuch = await api('POST', '/api/documents', admin, { type: 'credit_note', enquiryId: inv.enquiryId, fromId: inv.id, reason: 'x', customer: d.customer, items: [item({ unit_price: 9000 })] });
  assert.equal(tooMuch.status, 400);
  assert.match(tooMuch.body.error, /A credit note can be at most ₹9,440\.00/);
  const noReason = await api('POST', '/api/documents', admin, { type: 'credit_note', enquiryId: inv.enquiryId, fromId: inv.id, customer: d.customer, items: [item({ unit_price: 100 })] });
  assert.equal(noReason.status, 400);
  assert.equal(noReason.body.error, 'Enter the reason for the credit note');
  await convert(inv, 'credit_note', { reason: 'Order cancelled', items: [item({ unit_price: 8000 })] });
  b = (await detail(inv.id)).balance;
  assert.deepEqual([b.credited, b.balance], [11800, 0]);
  assert.ok(!(await api('GET', '/api/payments/due', admin)).body.documents.some((x) => x.id === inv.id));
  // A fully credited invoice on which nothing was paid has the status "credited", not "paid".
  assert.notEqual(b.status, 'paid', 'nothing was paid on this invoice');
  assert.equal(b.status, 'credited');
  assert.equal(b.refundDue, 0);
});

test('SALES12 a credit note keeps the GST rate of its invoice after the rate is changed in Settings', async () => {
  const t = (await api('POST', '/api/sales-setup/taxes', admin, { name: `QA rate ${tag()}`, rate: 12 })).body.tax;
  assert.ok(t && t.id, 'tax rate made');
  const inv = await quickDoc('invoice', { items: [item({ name: 'Valve', unit_price: 10000, gst_rate: undefined, tax_template_id: t.id })] });
  assert.equal(inv.totals.igst, 1200);
  assert.equal((await api('PUT', `/api/sales-setup/taxes/${t.id}`, admin, { rate: 5 })).status, 200);
  const d = await draftOf(admin, { fromId: inv.id, type: 'credit_note' });
  assert.equal(d.items[0].gst_rate, 12, 'the draft shows the invoice rate');
  const cn = await newDoc(admin, { type: 'credit_note', enquiryId: inv.enquiryId, fromId: inv.id, reason: 'Full return', customer: d.customer, items: d.items, branchId: d.branchId });
  // A credit note's GST rates come from its invoice's lines, whatever rate the request names.
  assert.equal(cn.totals.igst, 1200);
  assert.equal((await detail(inv.id)).balance.balance, 0);
});

test('SALES13 a credit note keeps its invoice\'s branch (GSTIN) and tax type', async () => {
  let br = (await api('GET', '/api/sales-setup/branches', admin)).body.branches.find((b) => b.gstin === '29AAACQ1234F1Z5');
  if (!br) {
    const r = await api('POST', '/api/sales-setup/branches', admin, { name: 'QA Bengaluru', legalName: 'Apex Pumps Pvt Ltd', gstin: '29AAACQ1234F1Z5', address: 'MG Road, Bengaluru' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    br = r.body.branch;
  }
  const en = await enquiryFor(rahul);
  const inv = await newDoc(admin, { type: 'invoice', enquiryId: en.id, branchId: br.id, customer: { company: en.company, name: 'Asha Menon', state: 'Maharashtra' }, items: [item()] });
  assert.equal(inv.supplyType, 'inter');
  assert.equal(await printed(inv, '{{company.gstin}}'), '29AAACQ1234F1Z5');
  const d = await draftOf(admin, { fromId: inv.id, type: 'credit_note' });
  const body = (extra) => ({ type: 'credit_note', enquiryId: en.id, fromId: inv.id, reason: 'Return', customer: d.customer, items: [item({ unit_price: 1000 })], ...extra });
  const noBranch = await newDoc(admin, body({}));
  const otherState = await newDoc(admin, body({ branchId: d.branchId, customer: { ...d.customer, state: 'Karnataka' } }));
  const forced = await api('POST', '/api/documents', admin, body({ branchId: d.branchId, supplyType: 'export' }));
  // A credit note takes its seller (branch GSTIN), tax type and place of supply from its invoice;
  // the branch, state and tax type in the request are ignored.
  assert.equal(await printed(noBranch, '{{company.gstin}}'), '29AAACQ1234F1Z5', 'same GSTIN as the invoice');
  assert.equal(otherState.supplyType, 'inter', 'same tax type as the invoice');
  assert.ok(forced.status === 400 || forced.body.document.supplyType === 'inter', 'a credit note cannot change the tax type');
});

test('SALES14 revising a part-paid proforma keeps the advance', async () => {
  const pi = await quickDoc('proforma', { items: [item({ unit_price: 20000 })] }); // ₹23,600
  assert.equal((await pay(pi.id, 10000)).status, 201);
  const d = await draftOf(admin, { fromId: pi.id, type: 'proforma', mode: 'revise' });
  // A revision whose total is below what was already received is refused.
  const low = await api('POST', '/api/documents', admin, { type: 'proforma', mode: 'revise', fromId: pi.id, enquiryId: pi.enquiryId, customer: d.customer, items: d.items.map((i) => ({ ...i, unit_price: 5000 })) });
  assert.equal(low.status, 400, JSON.stringify(low.body));
  assert.equal(low.body.error, `₹10,000.00 was already received against ${pi.number}, so the revised total (₹5,900.00) cannot be less than that.`);
  const r = await api('POST', '/api/documents', admin, { type: 'proforma', mode: 'revise', fromId: pi.id, enquiryId: pi.enquiryId, customer: d.customer, items: d.items.map((i) => ({ ...i, discount_pct: 1 })) });
  // The payments move to the revision in the same save, so R1 and the tax invoice made from it
  // count the advance.
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const r1 = await detail(r.body.document.id);
  assert.equal(r1.balance.paid, 10000, 'the advance is still counted on the revision');
  assert.equal(r1.payments.length, 1);
  assert.equal((await detail(pi.id)).payments.length, 0, 'the old version has no payments left');
  const inv = await convert(r.body.document, 'invoice');
  const id = await detail(inv.id);
  assert.equal(id.balance.paid, 10000);
  assert.equal(id.balance.balance, inv.totals.grand - 10000);
});

test('SALES15 an invoiced proforma does not offer "Record payment" (the money is due on the tax invoice)', async () => {
  const pi = await quickDoc('proforma');
  assert.equal((await pay(pi.id, 5000)).status, 201);
  const inv = await convert(pi, 'invoice');
  const r = await pay(pi.id, 100);
  assert.equal(r.status, 400, 'the API refuses a payment on the invoiced proforma');
  assert.equal((await detail(inv.id)).balance.balance, 6800);
  // A proforma offers "Record payment" only while it is open; once invoiced the money is due on the
  // tax invoice, and the API says so.
  assert.ok(!(await detail(pi.id)).actions.includes('recordPayment'));
  assert.equal(r.body.error, 'A tax invoice was made from this proforma. Record the payment against the tax invoice.');
});

// ===========================================================================
// API: payments
// ===========================================================================

test('SALES16 payments: admin only, clear validation, part paid -> paid, deleting brings the due back, receipt PDF', async () => {
  const pi = await quickDoc('proforma'); // ₹11,800
  const sales = await api('POST', '/api/payments', rahul, { documentId: pi.id, amount: 100, mode: 'cash', paidOn: todayIST() });
  assert.equal(sales.status, 403);
  const bad = async (body, re) => { const r = await pay(pi.id, body.amount ?? 100, body); assert.equal(r.status, 400, JSON.stringify(r.body)); assert.match(r.body.error, re); };
  await bad({ amount: 0 }, /amount/i);
  await bad({ amount: 20000 }, /more than the balance due \(₹11,800\.00\)/);
  await bad({ paidOn: dayIST(3) }, /future/i);
  await bad({ mode: 'upi' }, /Enter the transaction reference \(UTR\)/);
  await bad({ mode: 'cheque' }, /Enter the cheque number/);
  const p1 = await pay(pi.id, 4000, { mode: 'upi', reference: 'UTR1234' });
  assert.equal(p1.status, 201);
  assert.deepEqual([p1.body.balance.paid, p1.body.balance.balance, p1.body.balance.status], [4000, 7800, 'partial']);
  const list = (await api('GET', `/api/payments?search=${p1.body.payment.receiptNumber}`, admin)).body.payments;
  assert.equal(list.length, 1);
  const rc = await fetch(`${base}/api/payments/${p1.body.payment.id}/receipt`, { headers: { Authorization: `Bearer ${admin}` } });
  assert.equal(rc.status, 200);
  assert.match(rc.headers.get('content-type'), /pdf/);
  const p2 = await pay(pi.id, 7800);
  assert.equal(p2.body.balance.status, 'paid');
  assert.ok(!(await api('GET', '/api/payments/due', admin)).body.documents.some((x) => x.id === pi.id));
  const del = await api('DELETE', `/api/payments/${p2.body.payment.id}`, admin);
  assert.equal(del.status, 200);
  assert.deepEqual([del.body.balance.balance, del.body.balance.status], [7800, 'partial']);
  assert.equal((await api('DELETE', `/api/payments/${p1.body.payment.id}`, rahul)).status, 403);
});

test('SALES17 a deleted receipt number is never issued again', async () => {
  const pi = await quickDoc('proforma');
  const a = (await pay(pi.id, 100)).body.payment;
  const b = (await pay(pi.id, 100)).body.payment;
  assert.equal((await api('DELETE', `/api/payments/${b.id}`, admin)).status, 200);
  const n = (await pay(pi.id, 100)).body.payment;
  assert.ok(Number(b.receiptNumber.slice(-4)) > Number(a.receiptNumber.slice(-4)));
  // nextNumber() remembers the highest number given out in each series (app_settings), so the
  // number of a deleted receipt is never given to another payment.
  assert.notEqual(n.receiptNumber, b.receiptNumber);
  assert.equal(Number(n.receiptNumber.slice(-4)), Number(b.receiptNumber.slice(-4)) + 1);
});

test('SALES18 the due list (Payments > Due, the "Record payment" picker, the sidebar count) has every document with money due', async () => {
  const en = await enquiryFor(rahul);
  const ids = [];
  for (let i = 0; i < 52; i += 1) {
    const pi = await newDoc(admin, { type: 'proforma', enquiryId: en.id, customer: { company: en.company, name: 'Asha Menon', state: 'Maharashtra' }, items: [item({ unit_price: 100 + i })] });
    ids.push(pi.id);
  }
  shared.flood = { first: ids[0], company: en.company };
  const due = (await api('GET', '/api/payments/due', admin)).body.documents;
  const summary = (await api('GET', '/api/documents/summary', admin)).body.summary;
  assert.ok(summary.proforma.total >= 52);
  // GET /api/payments/due lists every document with money due (no row cap).
  assert.ok(due.some((x) => x.id === ids[0]), `oldest of 52 new proformas missing (list has ${due.length})`);
  assert.ok(due.length >= 52);
  const found = (await api('GET', `/api/payments/due?search=${encodeURIComponent(en.company)}`, admin)).body.documents;
  assert.equal(found.length, 52, 'search still works on the due list');
});

// ===========================================================================
// API: customers, products, settings, designs, permissions
// ===========================================================================

test('SALES19 customers: GSTIN validation, state from GSTIN, duplicate GSTIN refused, phone search in any format, salesperson sees only own', async () => {
  const t = String(Date.now()).slice(-4);
  const gstin = `29AAACK${t}F1Z5`;
  let r = await api('POST', '/api/customers', rahul, { company_name: 'Kaveri Pumps', gstin: '29AAACK1234F1Z' });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'GSTIN is not valid (15 characters, e.g. 27ABCDE1234F1Z0)');
  r = await api('POST', '/api/customers', rahul, { company_name: `Kaveri Pumps ${t}`, gstin: gstin.toLowerCase(), phone: `+91 98450 1${t}`, email: 'not-an-email' });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'Email is not valid');
  r = await api('POST', '/api/customers', rahul, { company_name: `Kaveri Pumps ${t}`, gstin: gstin.toLowerCase(), phone: `+91 98450 1${t}` });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.customer.gstin, gstin);
  assert.equal(r.body.customer.billingState, 'Karnataka');
  const id = r.body.customer.id;
  r = await api('POST', '/api/customers', rahul, { company_name: 'Someone else', gstin });
  assert.equal(r.status, 409);
  for (const q of [`984501${t}`, `+91 98450 1${t}`, `098450-1${t}`, `91984501${t}`]) {
    const s = (await api('GET', `/api/customers?search=${encodeURIComponent(q)}`, rahul)).body.customers;
    assert.ok(s.some((x) => x.id === id), `search "${q}" finds the customer`);
  }
  assert.ok(!(await api('GET', `/api/customers?search=984501${t}`, priya)).body.customers.length, 'another salesperson does not see it');
  assert.equal((await api('GET', `/api/customers/${id}`, priya)).status, 403);
  assert.equal((await api('PUT', `/api/customers/${id}`, priya, { notes: 'x' })).status, 403);
  // A document for an enquiry with the same phone written differently links this customer.
  const en = await enquiryFor(rahul, { company_name: `Kaveri Pumps ${t}`, mobile: `+91 98450-1${t}` });
  assert.equal((await draftOf(rahul, { enquiryId: en.id, type: 'quotation' })).customerId, id);
  assert.equal((await api('DELETE', `/api/customers/${id}`, rahul)).status, 403, 'only an admin deletes customers');
});

test('SALES20 the duplicate-GSTIN message does not reveal another salesperson\'s customer', async () => {
  const gstin = `27AAACR${String(Date.now()).slice(-4)}K1Z7`;
  const made = await api('POST', '/api/customers', rahul, { company_name: 'Rahul Private Client Pvt Ltd', gstin });
  assert.equal(made.status, 201);
  const r = await api('POST', '/api/customers', priya, { company_name: 'Mine', gstin });
  assert.equal(r.status, 409);
  // A salesperson is told only that another salesperson has it; an admin is told which customer.
  assert.doesNotMatch(r.body.error, /Rahul Private Client/);
  assert.equal(r.body.error, 'Another salesperson already has a customer with this GSTIN. Ask your admin for help.');
  assert.equal(r.body.existingCustomerId, undefined);
  const a = await api('POST', '/api/customers', admin, { company_name: 'Mine', gstin });
  assert.equal(a.status, 409);
  assert.equal(a.body.error, 'Another customer already has this GSTIN: Rahul Private Client Pvt Ltd');
  assert.equal(a.body.existingCustomerId, made.body.customer.id);
});

test('SALES21 a customer made from a document with a GSTIN already on file can still be edited', async () => {
  const gstin = `29AAACS${String(Date.now()).slice(-4)}K1Z7`;
  const made = await api('POST', '/api/customers', rahul, { company_name: 'Shared Co Pvt Ltd', gstin });
  assert.equal(made.status, 201);
  const ownerId = made.body.customer.id;
  const en = await enquiryFor(priya, { company_name: 'Shared Co Pvt Ltd' });
  const d = await draftOf(priya, { enquiryId: en.id, type: 'quotation' });
  const body = { type: 'quotation', enquiryId: en.id, customer: { ...d.customer, company: 'Shared Co Pvt Ltd', gstin }, items: d.items };
  // One customer per GSTIN. A document no longer makes a second one: a salesperson whose document
  // names another salesperson's customer's GSTIN is refused without being told whose it is ...
  const r = await api('POST', '/api/documents', priya, body);
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.error, 'Another salesperson already has a customer with this GSTIN. Ask your admin for help.');
  assert.equal(r.body.existingCustomerId, undefined);
  // ... and an admin's document is linked to the customer already on file.
  const q = await newDoc(admin, body);
  assert.equal((await detail(q.id)).document.customerId, ownerId);
  const all = (await api('GET', `/api/customers?search=${gstin}`, admin)).body.customers;
  assert.deepEqual(all.map((x) => x.id), [ownerId], 'still one customer with this GSTIN');
  // A duplicate saved before this rule (put straight into the test database here) can still be
  // edited: a GSTIN that did not change is not checked again.
  if (!process.env.QA_BASE_URL) {
    await require('../../server/db').run("INSERT INTO customers (company_name, gstin, billing_state) VALUES (?, ?, 'Karnataka')", ['Shared Co (older copy)', gstin]);
    const dup = (await api('GET', `/api/customers?search=${gstin}`, admin)).body.customers.find((x) => x.id !== ownerId);
    assert.ok(dup, 'the older duplicate is listed');
    const full = (await api('GET', `/api/customers/${dup.id}`, admin)).body.customer;
    const put = await api('PUT', `/api/customers/${dup.id}`, admin, { company_name: full.companyName, gstin: full.gstin, phone: full.phone, notes: 'edited' });
    assert.equal(put.status, 200, JSON.stringify(put.body));
  }
});

test('SALES22 a GSTIN with an impossible state code is refused; a wrong check digit is only a warning on screen', async () => {
  const bad = [];
  for (const g of ['99AAACR5055K1Z7']) {
    const r = await api('POST', '/api/customers', admin, { company_name: `GSTIN check ${g}`, gstin: g });
    if (r.status === 201) { bad.push(g); await api('DELETE', `/api/customers/${r.body.customer.id}`, admin); }
  }
  // The first two digits must be a GST state code, for customers, branches and the customer typed
  // on a document.
  assert.deepEqual(bad, []);
  const msg = 'GSTIN starts with 99, which is not a GST state code (e.g. 27 for Maharashtra)';
  let r = await api('POST', '/api/customers', admin, { company_name: 'GSTIN check', gstin: '99AAACR5055K1Z7' });
  assert.deepEqual([r.status, r.body.error], [400, msg]);
  r = await api('POST', '/api/sales-setup/branches', admin, { name: 'QA 99', legalName: 'QA 99 Pvt Ltd', gstin: '99AAACR5055K1Z7' });
  assert.deepEqual([r.status, r.body.error], [400, msg]);
  const en = await enquiryFor(rahul);
  r = await api('POST', '/api/documents', admin, { type: 'quotation', enquiryId: en.id, customer: { company: en.company, name: 'Asha Menon', gstin: '99AAACR5055K1Z7' }, items: [item()] });
  assert.deepEqual([r.status, r.body.error], [400, `Customer ${msg}`]);
  // The check digit (15th character) is not enforced by the server, as agreed: records and the
  // demo data made earlier use made-up GSTINs, so the screens show a warning instead.
  r = await api('POST', '/api/customers', admin, { company_name: `GSTIN check ${tag()}`, gstin: '27AAACR5055K1Z0' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  await api('DELETE', `/api/customers/${r.body.customer.id}`, admin);
});

test('SALES23 products: HSN 4-8 digits, price not negative, duplicate SKU, inactive ones gone from the stall app and new documents', async () => {
  const form = (o) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.append(k, String(v)); return f; };
  let r = await api('POST', '/api/products', admin, form({ name: 'QA valve', hsn_code: '84A1' }));
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'HSN code must be 4 to 8 digits');
  r = await api('POST', '/api/products', admin, form({ name: 'QA valve', unit_price: -5 }));
  assert.equal(r.body.error, 'Unit price must be a non-negative number');
  r = await api('POST', '/api/products', admin, form({ name: 'QA valve', sku: 'apx-plc-500' }));
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'A product with this SKU already exists');
  r = await api('POST', '/api/products', admin, form({ name: `QA valve ${tag()}`, hsn_code: '84818030', unit_price: 1234.56, gst_rate: 12 }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const p = r.body.product;
  assert.deepEqual([p.hsn_code, Number(p.gst_rate)], ['84818030', 12]);
  assert.ok((await api('GET', '/api/products', rahul)).body.products.some((x) => x.id === p.id));
  r = await api('PUT', `/api/products/${p.id}`, admin, form({ name: p.name, is_active: '0' }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(!(await api('GET', '/api/products', rahul)).body.products.some((x) => x.id === p.id), 'not in the stall app');
  const en = await enquiryFor(rahul);
  assert.ok(!(await draftOf(admin, { enquiryId: en.id, type: 'quotation' })).products.some((x) => x.id === p.id), 'not offered on new documents');
  const ex = await qa.firstActiveExhibitionFor(c, rahul);
  r = await api('POST', '/api/enquiries', rahul, { exhibition_id: ex, company_name: 'Inactive product buyer', contact_name: 'X', mobile: mobile(), products: [{ product_id: p.id, quantity: 1 }] });
  assert.equal(r.status, 400);
});

test('SALES24 settings validation: GST rates, currencies, branches, bank accounts, document defaults', async () => {
  const bad = async (method, url, body, status, re) => { const r = await api(method, url, admin, body); assert.equal(r.status, status, JSON.stringify(r.body)); assert.match(r.body.error, re); };
  await bad('POST', '/api/sales-setup/taxes', { name: 'Too high', rate: 45 }, 400, /GST rate must be between 0 and 40%/);
  await bad('POST', '/api/sales-setup/taxes', { name: 'GST 18%', rate: 18 }, 409, /That name is already used/);
  const def = (await api('GET', '/api/sales-setup/taxes', admin)).body.taxes.find((t) => t.isDefault);
  await bad('DELETE', `/api/sales-setup/taxes/${def.id}`, undefined, 400, /default tax rate cannot be deleted/);
  const used = await taxByName('GST 5% (machinery)').catch(() => null);
  if (used && used.products) await bad('DELETE', `/api/sales-setup/taxes/${used.id}`, undefined, 409, /used by products or documents/);
  await bad('POST', '/api/sales-setup/currencies', { code: 'SG', name: 'x', rate: 62 }, 400, /The code is 3 letters, e.g. USD/);
  await bad('POST', '/api/sales-setup/currencies', { code: 'SGD', name: 'Singapore dollar', rate: 0 }, 400, /Enter the rate/);
  const usd = (await api('GET', '/api/sales-setup/currencies', admin)).body.currencies.find((x) => x.code === 'USD');
  await bad('DELETE', `/api/sales-setup/currencies/${usd.id}`, undefined, 409, /Documents use this currency/);
  await bad('POST', '/api/sales-setup/branches', { name: 'X', legalName: 'X Pvt Ltd', gstin: '29AAACZ1234F1Z5', state: 'Maharashtra' }, 400, /This GSTIN is registered in Karnataka, not Maharashtra/);
  await bad('POST', '/api/sales-setup/branches', { name: 'X' }, 400, /Legal name is required/);
  await bad('POST', '/api/sales-setup/banks', { bankName: 'ICICI Bank', accountNumber: '12-34' }, 400, /Account number should be 6 to 34 letters or digits/);
  await bad('POST', '/api/sales-setup/banks', { bankName: 'ICICI Bank', accountNumber: '000123456789', ifsc: 'icic123456' }, 400, /IFSC must be 11 characters/);
  await bad('PUT', '/api/documents/settings', { quotation_validity_days: 400 }, 400, /Days must be 0 to 365/);
  const branches = (await api('GET', '/api/sales-setup/branches', admin)).body.branches;
  const head = branches.find((b) => b.isDefault);
  await bad('DELETE', `/api/sales-setup/branches/${head.id}`, undefined, 400, /.+/);
});

test('SALES25 print designs: broken syntax, unknown helpers and <script> are refused with a clear message; PDFs keep printing', async () => {
  const list = (await api('GET', '/api/sales-setup/print-templates', admin)).body.templates;
  const std = list.find((t) => t.docType === 'quotation' && t.isSystem);
  const tryHtml = async (html) => api('PUT', `/api/sales-setup/print-templates/${std.id}`, admin, { html });
  let r = await tryHtml('<p>{{#if doc.number}}open block</p>');
  assert.equal(r.status, 400);
  assert.match(r.body.error, /^The template has an error/);
  // Errors are explained in plain words, with the line (Handlebars' own wording was "unknown helper
  // shout" or "Parse error ... Expecting 'OPEN_INVERSE_CHAIN'").
  assert.equal(r.body.error, 'The template has an error on line 1: {{#if doc.number}} is never closed. Add {{/if}} where it should end.');
  r = await tryHtml('<p>{{shout doc.number}}</p>');
  assert.equal(r.status, 400);
  assert.match(r.body.error, /^The template has an error on line 1: "shout" is not something LISCO knows/);
  // A field LISCO does not fill in is not an error, but the editor gets a warning about it.
  r = await api('POST', '/api/sales-setup/print-templates/preview', admin, { docType: 'quotation', html: '<p>{{doc.number}}</p>\n<p>{{doc.numbr}}</p>', css: '' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.warnings, ['Line 2: {{doc.numbr}} is not a field LISCO fills in, so it prints nothing. Did you mean {{doc.number}}?']);
  r = await api('POST', '/api/sales-setup/print-templates/preview', admin, { docType: 'quotation', html: '<script>alert(1)</script>', css: '' });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'Templates cannot contain <script>');
  const current = (await api('GET', `/api/sales-setup/print-templates/${std.id}`, admin)).body.template;
  assert.equal(current.html, fs.readFileSync(path.join(REPO, 'server/print-templates/standard.html'), 'utf8'), 'the refused edits did not change the design');
  // A design made, used on a quotation and deleted: the quotation still prints (default design).
  const made = await api('POST', '/api/sales-setup/print-templates', admin, { docType: 'quotation', name: `QA design ${tag()}`, html: '<div class="page"><h1>QA-DESIGN {{doc.number}}</h1></div>', css: '' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const q = await quickDoc('quotation', { templateId: made.body.template.id });
  assert.equal(q.printTemplateId, made.body.template.id);
  assert.equal((await api('DELETE', `/api/sales-setup/print-templates/${made.body.template.id}`, admin)).status, 200);
  const pdf = await fetch(`${base}/api/documents/${q.id}/pdf`, { headers: { Authorization: `Bearer ${admin}` } });
  assert.equal(pdf.status, 200);
  assert.match(pdf.headers.get('content-type'), /pdf/);
});

test('SALES26 a salesperson works only on their own visitors\' documents and cannot credit, cancel or take payments', async () => {
  const en = await enquiryFor(rahul);
  const d = await draftOf(rahul, { enquiryId: en.id, type: 'quotation' });
  const q = await newDoc(rahul, { type: 'quotation', enquiryId: en.id, customer: d.customer, items: d.items });
  for (const [m, u, b] of [['GET', `/api/documents/${q.id}`], ['GET', `/api/documents/${q.id}/pdf`], ['POST', `/api/documents/${q.id}/stage`, { action: 'accept' }],
    ['GET', `/api/documents/draft?fromId=${q.id}&type=proforma`], ['POST', `/api/documents/${q.id}/send`, { channel: 'email' }]]) {
    assert.equal((await api(m, u, priya, b)).status, 403, `priya ${m} ${u}`);
  }
  assert.equal((await api('POST', '/api/documents', priya, { type: 'quotation', enquiryId: en.id, customer: d.customer, items: d.items })).status, 403);
  assert.ok(!(await api('GET', '/api/documents', priya)).body.documents.some((x) => x.id === q.id));
  const pi = await convert(q, 'proforma', {}, rahul);
  const inv = await convert(pi, 'invoice', {}, rahul);
  assert.deepEqual((await detail(inv.id, rahul)).actions, ['pdf', 'send']);
  let r = await api('GET', `/api/documents/draft?fromId=${inv.id}&type=credit_note`, rahul);
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'Only an admin can issue a credit note');
  r = await api('POST', `/api/documents/${inv.id}/stage`, rahul, { action: 'cancel', reason: 'x' });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'Only an admin can cancel a tax invoice or credit note');
  const p = await pay(inv.id, 100);
  for (const [m, u] of [['GET', '/api/payments'], ['GET', '/api/payments/due'], ['GET', `/api/payments/${p.body.payment.id}/receipt`], ['DELETE', `/api/payments/${p.body.payment.id}`]]) {
    assert.equal((await api(m, u, rahul)).status, 403, `rahul ${m} ${u}`);
  }
  for (const [m, u, b] of [['PUT', '/api/documents/settings', { quotation_validity_days: 1 }], ['GET', '/api/sales-setup/print-templates'], ['POST', '/api/sales-setup/taxes', { name: 'x', rate: 1 }]]) {
    assert.equal((await api(m, u, rahul, b)).status, 403, `rahul ${m} ${u}`);
  }
  const banks = (await api('GET', '/api/sales-setup/banks', rahul)).body.banks;
  assert.ok(banks.every((k) => k.accountNumber === undefined), 'full account numbers are admin-only');
});

test('SALES27 the financial year follows the Indian date even when the server clock is UTC', () => {
  const script = `const d = require(${JSON.stringify(path.join(REPO, 'server/utils/documents.js'))});
    process.stdout.write(d.financialYear(new Date('2027-03-31T20:00:00Z')));`; // 01:30 on 1 April 2027 in India
  const out = execFileSync(process.execPath, ['-e', script], { env: { ...process.env, TZ: 'UTC' }, cwd: REPO }).toString().trim();
  // financialYear() works on the Indian date (UTC+5:30), whatever the server's timezone, so the
  // series matches the date printed on the document.
  assert.equal(out, '2027-28');
});

// ===========================================================================
// Browser: the admin pages
// ===========================================================================

test('SALES-UI01 composer from Quotations: picker, product + custom line, totals match the server, unsaved prompt, Save & download PDF, panel survives a refresh', async () => {
  const en = await enquiryFor(rahul, { company_name: `QA Composer Works ${tag()}`, state: 'Gujarat' });
  const { ctx, page, errors } = await adminPage('/admin');
  await page.click('.side-link[data-channel="quotation"]');
  await page.waitForURL(/\/admin\/quotations$/);
  await page.click('text=+ New quotation');
  await page.fill('#docPickSearch', en.company);
  await page.waitForFunction((n) => (document.querySelector('#docPickList')?.innerText || '').includes(n), en.company);
  await page.click('#docPickList [data-pick]');
  const sheet = page.locator('.docs-sheet').last();
  await sheet.locator('[data-el="items"] .docs-item').first().waitFor();
  assert.match(await sheet.locator('[data-el="supplyNote"]').innerText(), /CGST \+ SGST/);
  const l1 = sheet.locator('.docs-item').first();
  await l1.locator('[data-k="discount_pct"]').fill('10');
  await l1.locator('[data-k="hsn_code"]').fill('8537');
  await sheet.locator('[data-act="addCustom"]').click();
  const l2 = sheet.locator('.docs-item').nth(1);
  await l2.locator('[data-k="name"]').fill('Installation and commissioning');
  await l2.locator('[data-k="quantity"]').fill('1');
  await l2.locator('[data-k="unit_price"]').fill('2500.40');
  await l2.locator('[data-k="hsn_code"]').fill('9987');
  await l2.locator('[data-k="tax"]').selectOption(String((await taxByName('GST 5%')).id));
  await page.waitForTimeout(300);
  const e = expectTotals([item({ quantity: 2, unit_price: 48500, discount_pct: 10 }), item({ unit_price: 2500.40, gst_rate: 5 })], 'intra');
  const t = await totalsOf(sheet);
  assert.deepEqual([num(t.Subtotal), num(t.Discount.replace(/^-\s*/, '')), num(t['Taxable value']), num(t.CGST), num(t.SGST), num(t.Total)], [e.subtotal, e.discount, e.taxable, e.cgst, e.sgst, e.grand]);
  await page.keyboard.press('Escape');
  await page.waitForSelector('.unsaved-layer.open');
  await page.click('.unsaved-layer.open [data-keep]');
  assert.equal(await page.locator('.docs-sheet').count(), 1, 'Keep editing keeps the composer');
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), sheet.locator('[data-act="save"]').click()]);
  assert.match(dl.suggestedFilename(), /^QT-.*\.pdf$/);
  await page.waitForSelector('.docs-overlay-side .docs-title');
  await page.waitForURL(/\?doc=\d+/);
  const id = Number(new URL(page.url()).searchParams.get('doc'));
  const saved = await detail(id);
  assert.deepEqual([saved.document.totals.taxable, saved.document.totals.cgst, saved.document.totals.grand], [e.taxable, e.cgst, e.grand]);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.docs-overlay-side .docs-title');
  assert.match(await page.locator('.docs-overlay-side .docs-title').innerText(), new RegExp(saved.document.number));
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.docs-overlay-side') && !location.search.includes('doc='));
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SALES-UI02 the composer rounds half a paisa up too (5% of ₹84.50 shows ₹4.23)', async () => {
  const en = await enquiryFor(rahul, { state: 'Maharashtra' });
  const { ctx, page } = await adminPage('/admin/quotations');
  await page.waitForSelector('#view-documents:not(.hidden)');
  await page.evaluate((id) => window.LiscoDocs.openComposer({ type: 'quotation', enquiryId: id }), en.id);
  const sheet = page.locator('.docs-sheet').last();
  const l1 = sheet.locator('.docs-item').first();
  await l1.waitFor();
  await l1.locator('[data-k="quantity"]').fill('1');
  await l1.locator('[data-k="unit_price"]').fill('84.50');
  await l1.locator('[data-k="tax"]').selectOption(String((await taxByName('GST 5%')).id));
  await page.waitForTimeout(300);
  const t = await totalsOf(sheet);
  await ctx.close();
  // The composer rounds with the server's round2() (half away from zero): ₹4.225 shows as ₹4.23.
  assert.equal(num(t.IGST), 4.23);
});

test('SALES-UI03 document panel: reject needs a reason (Escape closes it), reopen, accept; record payment checks the UTR and marks Part paid', async () => {
  const q = await quickDoc('quotation');
  const { ctx, page, errors } = await adminPage(`/admin/quotations?doc=${q.id}`);
  const panel = page.locator('.docs-overlay-side').last();
  await panel.locator('.docs-title').waitFor();
  await panel.locator('[data-do="reject"]').click();
  await page.waitForSelector('.docs-sheet-sm textarea');
  await page.click('.docs-sheet-sm [data-act="ok"]');
  assert.ok((await sheetError(page.locator('.docs-sheet-sm'))).length > 0, 'a reason is asked for');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.docs-sheet-sm'));
  assert.equal(await page.locator('.docs-overlay-side').count(), 1, 'Escape closed only the reason pop-up');
  await panel.locator('[data-do="reject"]').click();
  await page.fill('.docs-sheet-sm textarea', 'Price too high');
  await page.click('.docs-sheet-sm [data-act="ok"]');
  await page.waitForFunction(() => /Rejected/.test(document.querySelector('.docs-overlay-side .docs-title')?.innerText || ''));
  await panel.locator('[data-do="reopen"]').click();
  await page.waitForFunction(() => /Open/.test(document.querySelector('.docs-overlay-side .docs-title')?.innerText || ''));
  await panel.locator('[data-do="accept"]').click();
  await page.waitForFunction(() => /Accepted/.test(document.querySelector('.docs-overlay-side .docs-title')?.innerText || ''));
  assert.match(await panel.locator('.docs-history').innerText(), /Price too high/);
  // Proforma: record payment from the panel
  const pi = await convert(q, 'proforma');
  await page.goto(`${base}/admin/proforma-invoices?doc=${pi.id}`, { waitUntil: 'domcontentloaded' });
  await panel.locator('[data-do="recordPayment"]').waitFor();
  await panel.locator('[data-do="recordPayment"]').click();
  const s = page.locator('.docs-sheet').last();
  await s.locator('[data-k="amount"]').waitFor();
  assert.equal(num(await s.locator('[data-k="amount"]').inputValue()), pi.totals.grand, 'amount starts at what is due');
  await s.locator('[data-k="amount"]').fill('500');
  await s.locator('[data-k="mode"]').selectOption('upi');
  await s.locator('[data-act="save"]').click();
  assert.equal(await sheetError(s), 'Enter the transaction reference (UTR)');
  await s.locator('[data-k="reference"]').fill('UTR998877');
  await s.locator('[data-act="save"]').click();
  await page.waitForFunction(() => /Part paid/.test(document.querySelector('.docs-overlay-side .docs-title')?.innerText || ''), null, { timeout: 10000 });
  assert.equal((await detail(pi.id)).balance.paid, 500);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SALES-UI04 a cancelled tax invoice does not show money due', async () => {
  const inv = shared.cancelledInvoice || await (async () => { const i = await quickDoc('invoice'); await api('POST', `/api/documents/${i.id}/stage`, admin, { action: 'cancel', reason: 'QA' }); return i; })();
  const { ctx, page } = await adminPage(`/admin/tax-invoices?doc=${inv.id}`);
  await page.waitForSelector('.docs-overlay-side .docs-summary');
  await page.waitForTimeout(500);
  const summary = await page.locator('.docs-overlay-side .docs-summary').innerText();
  await ctx.close();
  // A cancelled invoice's panel says "Cancelled, nothing due" instead of an amber Due box.
  assert.doesNotMatch(summary, /due\s*₹\s*[1-9]/i);
});

test('SALES-UI05 Payments > Due: "Record payment" works for every due document, also the 51st', async () => {
  if (!shared.flood) return; // made by SALES18
  const old = (await detail(shared.flood.first)).document;
  const { ctx, page } = await adminPage('/admin/payments');
  await page.waitForSelector('[data-mount="payments"] [data-fl-tab="due"]');
  await page.click('[data-fl-tab="due"]');
  await page.fill('[data-mount="payments"] .fl-search input', old.number);
  await page.waitForFunction((n) => { const r = document.querySelectorAll('[data-mount="payments"] tbody tr'); return r.length === 1 && r[0].innerText.includes(n); }, old.number);
  await page.click('[data-mount="payments"] tbody [data-pact="pay"]');
  const outcome = await page.waitForFunction(() => {
    if (document.querySelector('.docs-sheet [data-k="amount"]')) return 'popup';
    const t = (document.querySelector('#toastContainer')?.innerText || '').trim();
    return t ? `toast: ${t}` : false;
  }, null, { timeout: 8000 }).then((h) => h.jsonValue()).catch(() => 'nothing happened');
  await ctx.close();
  // Record payment reads the document's own balance (GET /api/documents/:id), so the pop-up opens
  // for every due document, not only for the first 50.
  assert.equal(outcome, 'popup', 'the payment pop-up opens');
});

test('SALES-UI06 document lists: search, filter chips, sort by total, CSV export, empty state, Back closes the panel then returns', async () => {
  const { ctx, page, errors } = await adminPage('/admin');
  await page.click('.side-link[data-channel="quotation"]');
  const L = page.locator('#docsList');
  await L.locator('tbody tr[data-doc-row]').first().waitFor();
  const rows = () => L.locator('tbody tr[data-doc-row]');
  const all = (await api('GET', '/api/documents?type=quotation&current=1', admin)).body.documents.length;
  assert.match(await L.locator('.fl-range').innerText(), new RegExp(`of ${Math.min(all, 99999)}`));
  await L.locator('.fl-filter-wrap button').first().click();
  await L.locator('.fl-pop [data-fl-filter="stage"]').selectOption('rejected');
  await page.waitForFunction(() => { const r = [...document.querySelectorAll('#docsList tbody tr[data-doc-row]')]; return r.length > 0 && r.every((x) => /Rejected/.test(x.innerText)); });
  assert.ok((await L.locator('.fl-chip').allInnerTexts()).some((x) => /Rejected/.test(x)), 'the filter shows as a chip');
  await page.keyboard.press('Escape');
  await L.locator('.fl-chip button').first().click();
  await L.locator('.fl-search input').fill('zz-no-such-quote');
  await page.waitForFunction(() => /No quotations match/.test(document.querySelector('#docsList tbody')?.innerText || ''));
  await L.locator('.fl-search input').fill('');
  await rows().first().waitFor();
  await L.locator('thead [data-fl-sort]', { hasText: 'Total' }).click();
  // Totals sort in rupees (a USD quotation by its rupee value), so compare the rupee totals of the rows.
  const inr = new Map((await api('GET', '/api/documents?type=quotation&current=1', admin)).body.documents.map((d) => [String(d.id), Number(d.totals.grandInr ?? d.totals.grand)]));
  const asc = await L.locator('tbody tr[data-doc-row]').evaluateAll((trs, m) => trs.map((tr) => m[tr.dataset.docRow]), Object.fromEntries(inr));
  assert.deepEqual(asc, [...asc].sort((a, b) => a - b), 'sorted by total');
  const [dl] = await Promise.all([page.waitForEvent('download'), L.locator('button', { hasText: 'Export' }).click()]);
  const csv = fs.readFileSync(await dl.path(), 'utf8').replace(/^\uFEFF/, '');
  assert.match(csv.split(/\r?\n/)[0], /^Number,Customer,Contact,Enquiry,Salesperson,Total,Currency,Stage,Delivery,Date/);
  await page.click('.side-link[data-channel="invoice"]');
  await page.waitForURL(/tax-invoices/);
  await rows().first().waitFor();
  await rows().first().click();
  await page.waitForURL(/doc=\d+/);
  await page.waitForSelector('.docs-overlay-side .docs-title'); // pressing Back sooner is SALES-UI14
  await page.goBack();
  await page.waitForFunction(() => !location.search.includes('doc=') && !document.querySelector('.docs-overlay-side'));
  assert.match(page.url(), /\/admin\/tax-invoices$/);
  await page.goBack();
  await page.waitForURL(/\/admin\/quotations\?sort=total$/); // the list keeps its sort in the address
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, 'no sideways scroll');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SALES-UI07 Customers page: Add disabled until typing, GSTIN error, state from GSTIN, phone search, panel tabs, edit, inactive, delete', async () => {
  const t = String(Date.now()).slice(-4);
  const company = `Kaveri Motors ${t}`;
  const { ctx, page, errors } = await adminPage('/admin/customers');
  await page.waitForSelector('#view-customers:not(.hidden)');
  await page.click('text=+ New customer');
  const s = page.locator('.docs-sheet').last();
  await s.locator('[data-k="company_name"]').waitFor();
  await settle(page);
  assert.equal(await s.locator('[data-act="save"]').isDisabled(), true, 'Add customer is off until something is typed');
  await s.locator('[data-k="company_name"]').fill(company);
  assert.equal(await s.locator('[data-act="save"]').isDisabled(), false);
  await s.locator('[data-k="gstin"]').fill('29AAACM1234F1Z');
  await s.locator('[data-act="save"]').click();
  assert.equal(await sheetError(s), 'GSTIN is not valid (15 characters, e.g. 27ABCDE1234F1Z0)');
  await s.locator('[data-k="gstin"]').fill(`29aaacm${t}f1z5`);
  await s.locator('[data-k="phone"]').fill(`+91 97400 1${t}`);
  await s.locator('[data-act="save"]').click();
  await toast(page, /Customer added/);
  const search = page.locator('[data-mount="customers"] .fl-search input');
  for (const q of [company, `974001${t}`, `097400-1${t}`, `+91 97400 1${t}`]) {
    await search.fill(q);
    await page.waitForFunction((n) => [...document.querySelectorAll('[data-mount="customers"] tbody tr')].some((r) => r.innerText.includes(n)), company);
  }
  const row = page.locator('[data-mount="customers"] tbody tr', { hasText: company });
  assert.match(await row.innerText(), /Karnataka/, 'state filled from the GSTIN');
  await row.click();
  const p = page.locator('.docs-overlay-side').last();
  await p.locator('.sa-stats').waitFor();
  // The list's search is kept in the address too (?q=...), so ?customer= may come after it.
  assert.match(page.url(), /[?&]customer=\d+/);
  for (const tab of ['enq', 'pay', 'docs', 'info']) await p.locator(`[data-tab="${tab}"]`).click();
  assert.match(await p.locator('[data-pane="info"]').innerText(), new RegExp(`97400 1${t}`));
  await p.locator('[data-act="edit"]').click();
  const e = page.locator('.docs-sheet').last();
  await e.locator('[data-k="contact_name"]').waitFor();
  await settle(page);
  assert.equal(await e.locator('[data-act="save"]').isDisabled(), true, 'Save changes is off until something changes');
  await e.locator('[data-k="contact_name"]').fill('Vinay Rao');
  await e.locator('[data-act="save"]').click();
  await toast(page, /Customer saved/);
  await p.locator('[data-act="active"]').click();
  await page.waitForFunction(() => /Mark active/.test(document.querySelector('.docs-overlay-side [data-act="active"]')?.innerText || ''));
  await p.locator('[data-act="delete"]').click();
  await page.click('.docs-sheet-sm [data-act="yes"]');
  await toast(page, /Customer deleted/);
  await page.waitForFunction(() => !location.search.includes('customer='));
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SALES-UI08 Products page: Add disabled until typing, HSN message, unsaved prompt, edit price, remove; gone from the stall app', async () => {
  const name = `QA Ball Valve ${tag()}`;
  const { ctx, page, errors } = await adminPage('/admin/products');
  await page.waitForSelector('#productsTableBody tr');
  await page.click('#openNewProductBtn');
  await page.waitForSelector('#prodForm');
  await settle(page);
  assert.equal(await page.locator('#prodSubmitBtn').isDisabled(), true);
  await page.fill('#pName', name);
  await page.fill('#pPrice', '1234.56');
  await page.fill('#pHsn', '848');
  await page.click('#prodSubmitBtn');
  await toast(page, /HSN code must be 4 to 8 digits/);
  await page.fill('#pHsn', '84818030');
  await page.click('#prodSubmitBtn');
  await toast(page, /Product saved/);
  await page.fill('#adminProdSearch', name);
  const row = page.locator('#productsTableBody tr', { hasText: name });
  await row.waitFor();
  assert.match(await row.innerText(), /84818030/);
  await row.locator('.edit-prod-btn').click();
  await page.waitForSelector('#prodForm');
  await settle(page);
  assert.equal(await page.locator('#prodSubmitBtn').isDisabled(), true, 'Save Product is off until something changes');
  await page.fill('#pPrice', '1500');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.unsaved-layer.open');
  await page.click('.unsaved-layer.open [data-keep]');
  await page.click('#prodSubmitBtn');
  await page.waitForFunction((n) => [...document.querySelectorAll('#productsTableBody tr')].some((r) => r.innerText.includes(n) && r.innerText.includes('1,500')), name);
  const pid = (await api('GET', '/api/products', admin)).body.products.find((x) => x.name === name).id;
  assert.ok((await api('GET', '/api/products', rahul)).body.products.some((x) => x.id === pid));
  await row.locator('.del-prod-btn').click();
  await page.click('#confirmProceedBtn');
  await toast(page, /Product removed/);
  assert.ok(!(await api('GET', '/api/products', rahul)).body.products.some((x) => x.id === pid), 'removed product is gone from the stall app');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SALES-UI09 Settings > Branches & banks: GSTIN/state message, add, default, delete; bank validation', async () => {
  const { ctx, page, errors } = await adminPage('/admin/settings/branches-banks');
  await page.waitForSelector('[data-mount="branches"] .sa-tile');
  await page.click('[data-act="addBranch"]');
  const s = page.locator('.docs-sheet').last();
  await s.locator('[data-k="name"]').waitFor();
  await settle(page);
  assert.equal(await s.locator('[data-act="save"]').isDisabled(), true);
  const name = `QA Chennai ${tag()}`;
  await s.locator('[data-k="name"]').fill(name);
  await s.locator('[data-k="legalName"]').fill('Apex Pumps Pvt Ltd');
  await s.locator('[data-k="gstin"]').fill('33aaacq1234f1z5');
  await s.locator('[data-k="state"]').fill('Kerala');
  await s.locator('[data-act="save"]').click();
  assert.equal(await sheetError(s), 'This GSTIN is registered in Tamil Nadu, not Kerala');
  assert.ok(['state', 'gstin'].includes(await fieldWithError(s)), 'the message is shown by the GSTIN or State field');
  await s.locator('[data-k="state"]').fill('');
  await s.locator('[data-act="save"]').click();
  await toast(page, /Branch saved/);
  const tile = page.locator('[data-mount="branches"] .sa-tile', { hasText: name });
  await tile.waitFor();
  assert.match(await tile.innerText(), /Tamil Nadu/);
  await tile.locator('[data-bact="branch:default"]').click();
  await toast(page, new RegExp(`${name} is now the default`));
  await page.locator('[data-mount="branches"] .sa-tile', { hasText: 'Head office' }).locator('[data-bact="branch:default"]').click();
  await toast(page, /Head office is now the default/);
  await tile.locator('[data-bact="branch:delete"]').click();
  await page.waitForSelector('.docs-sheet-sm [data-act="yes"]');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.docs-sheet-sm'));
  await tile.locator('[data-bact="branch:delete"]').click();
  await page.click('.docs-sheet-sm [data-act="yes"]');
  await page.waitForFunction((n) => ![...document.querySelectorAll('[data-mount="branches"] .sa-tile')].some((x) => x.innerText.includes(n)), name);
  await page.click('[data-act="addBank"]');
  const k = page.locator('.docs-sheet').last();
  await k.locator('[data-k="bankName"]').waitFor();
  await k.locator('[data-k="bankName"]').fill('ICICI Bank');
  await k.locator('[data-k="accountNumber"]').fill('12-34');
  await k.locator('[data-act="save"]').click();
  assert.equal(await sheetError(k), 'Account number should be 6 to 34 letters or digits');
  await k.locator('[data-k="accountNumber"]').fill('0001 2345 6789');
  await k.locator('[data-k="ifsc"]').fill('icic0001234');
  await k.locator('[data-act="save"]').click();
  await toast(page, /Bank account saved/);
  const bank = page.locator('[data-mount="banks"] .sa-tile', { hasText: 'ICICI' });
  assert.match(await bank.innerText(), /•••• 6789/);
  assert.match(await bank.innerText(), /ICIC0001234/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SALES-UI10 Settings > GST rates and Currencies: add, messages, edit (Save off until a change), default, delete', async () => {
  const { ctx, page, errors } = await adminPage('/admin/settings/gst');
  const T = page.locator('[data-mount="taxes"]');
  await T.locator('tbody tr').first().waitFor();
  await T.locator('[data-act="new"]').click();
  let s = page.locator('.docs-sheet').last();
  await s.locator('[data-k="name"]').waitFor();
  await s.locator('[data-k="name"]').fill('QA 1.5%');
  await s.locator('[data-k="rate"]').fill('45');
  await s.locator('[data-act="save"]').click();
  assert.equal(await sheetError(s), 'GST rate must be between 0 and 40%');
  await s.locator('[data-k="rate"]').fill('1.5');
  await s.locator('[data-act="save"]').click();
  await toast(page, /GST rate saved/);
  const r = T.locator('tbody tr', { hasText: 'QA 1.5%' });
  await r.waitFor();
  await r.locator('[data-tact="edit"]').click();
  s = page.locator('.docs-sheet').last();
  await s.locator('[data-k="rate"]').waitFor();
  await settle(page);
  assert.equal(await s.locator('[data-act="save"]').isDisabled(), true);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.docs-sheet'));
  await r.locator('[data-tact="default"]').click();
  await toast(page, /QA 1.5% is now the default/);
  assert.equal(await r.locator('[data-tact="delete"]').count(), 0, 'the default rate cannot be deleted');
  await T.locator('tbody tr', { hasText: 'GST 18%' }).first().locator('[data-tact="default"]').click();
  await toast(page, /GST 18% is now the default/);
  await r.locator('[data-tact="delete"]').click();
  await page.click('.docs-sheet-sm [data-act="yes"]');
  await toast(page, /GST rate deleted/);
  // Currencies
  await page.goto(`${base}/admin/settings/currencies`, { waitUntil: 'domcontentloaded' });
  const C = page.locator('[data-mount="currencies"]');
  await C.locator('tbody tr').first().waitFor();
  await C.locator('[data-act="new"]').click();
  s = page.locator('.docs-sheet').last();
  await s.locator('[data-k="code"]').waitFor();
  await s.locator('[data-k="code"]').fill('SG');
  await s.locator('[data-k="rate"]').fill('62');
  await s.locator('[data-act="save"]').click();
  assert.equal(await sheetError(s), 'The code is 3 letters, e.g. USD');
  await s.locator('[data-k="code"]').fill('SGD');
  await s.locator('[data-k="name"]').fill('Singapore dollar');
  await s.locator('[data-k="symbol"]').fill('S$');
  await s.locator('[data-k="rate"]').fill('62.1234');
  await s.locator('[data-act="save"]').click();
  await toast(page, /Currency saved/);
  const sgd = C.locator('tbody tr', { hasText: 'SGD' });
  await sgd.waitFor();
  assert.match(await sgd.innerText(), /₹62\.1234/);
  await sgd.locator('[data-cact="edit"]').click();
  s = page.locator('.docs-sheet').last();
  await s.locator('[data-k="rate"]').waitFor();
  await settle(page);
  assert.equal(await s.locator('[data-act="save"]').isDisabled(), true);
  assert.equal(await s.locator('[data-k="code"]').isDisabled(), true, 'the code cannot be changed');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.docs-sheet'));
  await sgd.locator('[data-cact="delete"]').click();
  await page.click('.docs-sheet-sm [data-act="yes"]');
  await toast(page, /SGD deleted/);
  await C.locator('tbody tr', { hasText: 'USD' }).locator('[data-cact="delete"]').click();
  await page.click('.docs-sheet-sm [data-act="yes"]');
  await toast(page, /Documents use this currency/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SALES-UI11 Settings > Documents: Save and Discard off until a change, range message, saved value survives a refresh, leaving asks first', async () => {
  const { ctx, page, errors } = await adminPage('/admin/settings/documents');
  const f = page.locator('[data-mount="doc-defaults"] [data-el="form"]');
  await f.locator('[data-k="quotation_validity_days"]').waitFor();
  await page.waitForFunction(() => document.querySelector('[data-mount="doc-defaults"] [data-k="quotation_validity_days"]').value !== '');
  await settle(page);
  assert.equal(await f.locator('[data-el="save"]').isDisabled(), true);
  assert.equal(await f.locator('[data-act="discard"]').isDisabled(), true);
  const days = f.locator('[data-k="quotation_validity_days"]');
  const before = await days.inputValue();
  await days.fill(String(Number(before) + 5));
  assert.equal(await f.locator('[data-el="save"]').isDisabled(), false);
  assert.equal(await f.locator('[data-save-status]').innerText(), 'Unsaved changes');
  await f.locator('[data-act="discard"]').click();
  assert.equal(await days.inputValue(), before);
  assert.equal(await f.locator('[data-el="save"]').isDisabled(), true);
  await days.fill('400');
  await f.locator('[data-el="save"]').click();
  await page.waitForFunction(() => /Days must be 0 to 365/.test(document.querySelector('[data-mount="doc-defaults"] [data-el="error"]')?.innerText || ''));
  await days.fill('21');
  await f.locator('[data-el="save"]').click();
  await toast(page, /Document settings saved/);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelector('[data-mount="doc-defaults"] [data-k="quotation_validity_days"]')?.value === '21');
  assert.match(page.url(), /\/admin\/settings\/documents$/);
  await page.locator('[data-mount="doc-defaults"] [data-k="quotation_validity_days"]').fill('22');
  await page.click('.side-link[data-channel="quotation"]');
  await page.waitForSelector('.unsaved-layer.open');
  await page.click('.unsaved-layer.open [data-keep]');
  assert.match(page.url(), /\/admin\/settings\/documents$/);
  assert.deepEqual(errors, []);
  await ctx.close();
  await api('PUT', '/api/documents/settings', admin, { quotation_validity_days: Number(before) });
});

test('SALES-UI12 print design editor: live preview while typing, broken syntax reported and not saved, Restore original, new design chosen on a quotation', async () => {
  const shipped = fs.readFileSync(path.join(REPO, 'server/print-templates/standard.html'), 'utf8');
  const { ctx, page, errors } = await adminPage('/admin/templates/quotation');
  const root = page.locator('[data-mount="tpl-quotation"]');
  await root.locator('tbody tr[data-id]').first().click();
  const ed = page.locator('.docs-sheet').last();
  const ta = ed.locator('[data-code="html"]');
  await ta.waitFor();
  await page.waitForFunction(() => (document.querySelector('.docs-sheet [data-el="frame"]')?.srcdoc || '').length > 100);
  await settle(page);
  assert.equal(await ed.locator('[data-act="save"]').isDisabled(), true);
  await ta.click();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home');
  await page.keyboard.type('<p>QA-LIVE-MARK</p>');
  await page.waitForFunction(() => document.querySelector('.docs-sheet [data-el="frame"]').srcdoc.includes('QA-LIVE-MARK'), null, { timeout: 10000 });
  await page.keyboard.type('{{#if doc.number}}');
  assert.match(await sheetError(ed), /^The template has an error/);
  await ed.locator('[data-act="save"]').click();
  await page.waitForTimeout(800);
  const id = await root.locator('tbody tr[data-id]').first().getAttribute('data-id');
  assert.ok(!(await api('GET', `/api/sales-setup/print-templates/${id}`, admin)).body.template.html.includes('QA-LIVE-MARK'), 'the broken design was not saved');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.unsaved-layer.open');
  await page.click('.unsaved-layer.open [data-keep]');
  await ed.locator('[data-act="restore"]').click();
  await page.click('.docs-sheet-sm [data-act="yes"]');
  await toast(page, /Original design restored/);
  assert.equal(await ta.inputValue(), shipped);
  await ed.locator('.docs-foot [data-act="close"]').click();
  await page.waitForFunction(() => !document.querySelector('.docs-sheet'));
  // New design, used on a quotation
  await root.locator('[data-act="new"]').click();
  const nd = page.locator('.docs-sheet').last();
  await nd.locator('[data-code="html"]').waitFor();
  await settle(page);
  assert.equal(await nd.locator('[data-act="save"]').isDisabled(), false, 'a new copy can be saved as it is');
  const dname = `QA Blue ${tag()}`;
  await nd.locator('[data-el="name"]').fill(dname);
  await nd.locator('[data-code="html"]').click();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home');
  await page.keyboard.type('<p>QA-BLUE-DESIGN</p>');
  await nd.locator('[data-act="save"]').click();
  await toast(page, /Design saved/);
  await nd.locator('.docs-foot [data-act="close"]').click();
  await page.waitForFunction(() => !document.querySelector('.docs-sheet'));
  const design = (await api('GET', '/api/sales-setup/print-templates', admin)).body.templates.find((x) => x.name === dname);
  const en = await enquiryFor(rahul);
  await page.evaluate((eid) => window.LiscoDocs.openComposer({ type: 'quotation', enquiryId: eid }), en.id);
  const cs = page.locator('.docs-sheet').last();
  await cs.locator('[data-el="template"]').waitFor();
  await cs.locator('[data-el="template"]').selectOption(String(design.id));
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), cs.locator('[data-act="save"]').click()]);
  const made = (await api('GET', `/api/documents?type=quotation&enquiryId=${en.id}`, admin)).body.documents[0];
  assert.equal(made.printTemplateId, design.id, 'the quotation uses the chosen design');
  if (PDFTOTEXT) assert.match(execFileSync(PDFTOTEXT, [await dl.path(), '-']).toString(), /QA-BLUE-DESIGN/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SALES-UI13 the credit-note composer keeps the invoice\'s tax: tax type, customer state and GST rates are locked', async () => {
  const inv = await quickDoc('invoice');
  const { ctx, page } = await adminPage('/admin/tax-invoices');
  await page.waitForSelector('#view-documents:not(.hidden)');
  await page.evaluate((id) => window.LiscoDocs.openComposer({ type: 'credit_note', fromId: id }), inv.id);
  const s = page.locator('.docs-sheet').last();
  await s.locator('.docs-item').first().waitFor();
  const locked = {
    company: await s.locator('[data-c="company"]').evaluate((e) => e.readOnly),
    gstin: await s.locator('[data-c="gstin"]').evaluate((e) => e.readOnly),
    currency: await s.locator('[data-el="currency"]').isDisabled(),
    taxType: await s.locator('[data-el="supply"]').isDisabled(),
    state: await s.locator('[data-c="state"]').evaluate((e) => e.readOnly || e.disabled),
    lineGst: await s.locator('.docs-item [data-k="tax"]').first().isDisabled(),
  };
  await ctx.close();
  assert.deepEqual([locked.company, locked.gstin, locked.currency], [true, true, true]);
  // "Tax" (CGST+SGST / IGST / Export), the customer's state and each line's GST rate stay as on the
  // invoice: the credit-note composer shows them locked (and the server takes them from the invoice).
  assert.deepEqual([locked.taxType, locked.state, locked.lineGst], [true, true, true]);
});

test('SALES-UI14 pressing Back while a document is still opening closes it', async () => {
  const { ctx, page } = await adminPage('/admin');
  await page.click('.side-link[data-channel="invoice"]');
  const L = page.locator('#docsList');
  await L.locator('tbody tr[data-doc-row]').first().waitFor();
  // A slow connection, as on exhibition Wi-Fi: the document takes 0.6 s to arrive.
  await page.route(/\/api\/documents\/\d+$/, async (route) => { await new Promise((r) => setTimeout(r, 600)); await route.continue(); });
  await L.locator('tbody tr[data-doc-row]').first().click();
  await page.waitForURL(/doc=\d+/);
  await page.goBack();
  await page.waitForTimeout(1500);
  const state = { search: new URL(page.url()).search, panel: await page.locator('.docs-overlay-side').count() };
  await ctx.close();
  // When the data arrives after Back, openDocument() sees the address no longer names the document
  // and gives up, so no panel pops up and Back stays done.
  assert.deepEqual(state, { search: '', panel: 0 });
});
