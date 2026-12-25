// QA SALES screens: what the quotation, invoice, payment and customer screens show, beyond
// tests/qa/sales_flows.test.js. Each test drives the admin in a browser against its own throwaway
// SQLite database (tests/qa/helpers.js start()).
//
// Run alone:  NODE_ENV=test node --test tests/qa/sales_ui.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./helpers');

let base;
let c;
let browser;
let admin;
let rahul;

test.before(async () => {
  base = await qa.start();
  c = qa.client(base);
  admin = await c.admin();
  rahul = await c.rep('rahul');
  // The company sells from Gujarat (as in sales_flows.test.js).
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
const num = (s) => Number(String(s).replace(/[^0-9.-]/g, ''));
let seq = 0;
const tag = () => `${Date.now().toString(36)}${++seq}`;
const mobile = () => `9${String(Date.now()).slice(-6)}${String(++seq % 1000).padStart(3, '0')}`;
const item = (o = {}) => ({ name: 'Monoblock pump', quantity: 1, unit_price: 10000, discount_pct: 0, gst_rate: 18, hsn_code: '8413', unit_label: 'Nos', ...o });

// A GSTIN with a correct check digit (the 15th character, mod 36 over the first 14).
const CH = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
function checkChar(first14) {
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const p = CH.indexOf(first14[i]) * (i % 2 ? 2 : 1);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return CH[(36 - (sum % 36)) % 36];
}
function gstinFor(stateCode) {
  const L = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const pick = () => L[Math.floor(Math.random() * L.length)];
  const head = `${stateCode}AAAC${pick()}${String(1000 + Math.floor(Math.random() * 9000))}${pick()}1Z`;
  return head + checkChar(head);
}
const mistyped = (g) => g.slice(0, 14) + (g[14] === '0' ? '1' : '0');

async function enquiryFor(token, over = {}) {
  const ex = await qa.firstActiveExhibitionFor(c, token);
  const company = over.company_name || `QA Screens ${tag()}`;
  const r = await api('POST', '/api/enquiries', token, {
    exhibition_id: ex, company_name: company, contact_name: 'Asha Menon', mobile: mobile(), state: 'Maharashtra',
    products: [{ product_id: 1, quantity: 2 }], ...over,
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { ...r.body.enquiry, company };
}
async function newDoc(token, body) {
  const r = await api('POST', '/api/documents', token, body);
  assert.equal(r.status, 201, `${body.type}: ${JSON.stringify(r.body)}`);
  return r.body.document;
}
async function quickDoc(type, { state = 'Maharashtra', items = [item()], customer = {}, company, ...extra } = {}) {
  const en = await enquiryFor(rahul, { state, ...(company ? { company_name: company } : {}) });
  return newDoc(admin, { type, enquiryId: en.id, customer: { company: en.company, name: 'Asha Menon', state, ...customer }, items, ...extra });
}
async function convert(from, type, extra = {}) {
  const r = await api('GET', `/api/documents/draft?${new URLSearchParams({ fromId: from.id, type })}`, admin);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = r.body;
  return newDoc(admin, {
    type, enquiryId: from.enquiryId, fromId: from.id, customer: d.customer, items: d.items, currency: d.currency,
    branchId: d.branchId, bankAccountId: d.bankAccountId, ...extra,
  });
}
async function detail(id) {
  const r = await api('GET', `/api/documents/${id}`, admin);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}
const pay = (documentId, amount, extra = {}) => api('POST', '/api/payments', admin, { documentId, amount, mode: 'cash', paidOn: todayIST(), ...extra });

// A signed-in admin page; closed by the caller (in a finally) so a failed check never hangs the run.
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
const settle = (page) => page.waitForTimeout(350);
async function sheetError(sheet) {
  await sheet.page().waitForFunction((el) => el && !el.classList.contains('hidden') && el.textContent.trim().length > 0, await sheet.locator('[data-el="error"]').elementHandle(), { timeout: 8000 });
  return (await sheet.locator('[data-el="error"]').innerText()).trim();
}
async function totalsOf(sheet) {
  const lines = (await sheet.locator('[data-el="totals"]').innerText()).split('\n').map((s) => s.trim()).filter(Boolean);
  const out = {};
  for (let i = 0; i + 1 < lines.length; i += 2) out[lines[i]] = lines[i + 1];
  return out;
}
// Opens the composer for a new quotation for `enquiryId` on the Quotations page.
async function composer(page, opts) {
  await page.waitForSelector('#view-documents:not(.hidden)');
  await page.evaluate((o) => window.LiscoDocs.openComposer(o), opts);
  const sheet = page.locator('.docs-sheet').last();
  await sheet.locator('.docs-item').first().waitFor();
  return sheet;
}
const fieldNote = (sheet) => sheet.locator('[data-el="gstinNote"]');
const noteText = async (sheet) => ((await fieldNote(sheet).isVisible()) ? (await fieldNote(sheet).innerText()).trim() : '');

// ===========================================================================
// The composer
// ===========================================================================

test('SALES-UX01 composer: switching the currency away and back gives the same prices; a price typed in USD stays exact', async () => {
  const en = await enquiryFor(rahul);
  const usd = (await api('GET', '/api/sales-setup/currencies', admin)).body.currencies.find((x) => x.code === 'USD');
  assert.ok(usd && Number(usd.rate) > 1, 'USD is set up');
  const { ctx, page, errors } = await adminPage('/admin/quotations');
  try {
    const s = await composer(page, { type: 'quotation', enquiryId: en.id });
    await s.locator('[data-act="addCustom"]').click();
    const price = (i) => s.locator('.docs-item').nth(i).locator('[data-k="unit_price"]');
    await s.locator('.docs-item').nth(1).locator('[data-k="name"]').fill('Installation');
    await price(1).fill('2500.40');
    const before = [num(await price(0).inputValue()), num(await price(1).inputValue())];
    assert.ok(before[0] > 0);
    await s.locator('[data-el="currency"]').selectOption('USD');
    const inUsd = [num(await price(0).inputValue()), num(await price(1).inputValue())];
    const r2 = (n) => Math.round(n * 100) / 100;
    assert.deepEqual(inUsd, [r2(before[0] / Number(usd.rate)), r2(2500.40 / Number(usd.rate))], 'converted at the rate in Settings');
    await s.locator('[data-el="currency"]').selectOption('INR');
    assert.deepEqual([num(await price(0).inputValue()), num(await price(1).inputValue())], before, 'back in rupees: the prices as they were');
    // A price typed in dollars comes back exactly after a trip through rupees.
    await s.locator('[data-el="currency"]').selectOption('USD');
    await price(1).fill('100');
    await s.locator('[data-el="currency"]').selectOption('INR');
    await s.locator('[data-el="currency"]').selectOption('USD');
    assert.equal(num(await price(1).inputValue()), 100);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('SALES-UX02 export: each line says "0% export" instead of its GST rate, the totals carry no GST, the panel says No GST', async () => {
  const en = await enquiryFor(rahul);
  const { ctx, page, errors } = await adminPage('/admin/quotations');
  try {
    const s = await composer(page, { type: 'quotation', enquiryId: en.id });
    const line = s.locator('.docs-item').first();
    assert.equal(await line.locator('[data-k="tax"]').isVisible(), true, 'the GST rate shows on a sale in India');
    assert.equal(await line.locator('.docs-tax-export').isVisible(), false);
    await s.locator('[data-el="supply"]').selectOption('export');
    assert.equal(await line.locator('[data-k="tax"]').isVisible(), false, 'no GST rate on an export line');
    assert.equal((await line.locator('.docs-tax-export').innerText()).trim(), '0% export');
    const t = await totalsOf(s);
    assert.deepEqual(Object.keys(t).filter((k) => /GST/.test(k)), [], 'no CGST, SGST or IGST in the totals');
    assert.equal(num(t.Total), Math.round(num(t['Taxable value'])));
    await s.locator('[data-el="supply"]').selectOption('auto');
    assert.equal(await line.locator('[data-k="tax"]').isVisible(), true);
    // The panel of a saved export quotation
    const q = await quickDoc('quotation', { supplyType: 'export', items: [item({ gst_rate: 18 })] });
    await page.goto(`${base}/admin/quotations?doc=${q.id}`, { waitUntil: 'domcontentloaded' });
    const lines = await page.locator('.docs-overlay-side .docs-lines').first().innerText();
    assert.match(lines, /No GST \(export\)/);
    assert.doesNotMatch(lines, /GST 18%/);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('SALES-UX03 composer GSTIN: the State fills in from it; a mistyped check digit, a wrong state code or another State are pointed out, softly', async () => {
  const en = await enquiryFor(rahul);
  const { ctx, page, errors } = await adminPage('/admin/quotations');
  try {
    const s = await composer(page, { type: 'quotation', enquiryId: en.id });
    const gstin = s.locator('[data-c="gstin"]');
    const st = s.locator('[data-c="state"]');
    assert.match(await gstin.getAttribute('placeholder'), /^e\.g\. /, 'the placeholder reads as an example');
    await st.fill('');
    const ka = gstinFor('29');
    await gstin.fill(mistyped(ka));
    assert.equal(await st.inputValue(), 'Karnataka', 'State filled from the GSTIN');
    assert.equal(await noteText(s), 'Check this GSTIN for a typo: its last character does not match the rest.');
    assert.match(await s.locator('[data-el="supplyNote"]').innerText(), /IGST/, 'Karnataka is another state than Gujarat');
    const mh = gstinFor('27');
    await gstin.fill(mh);
    assert.equal(await st.inputValue(), 'Maharashtra', 'the State it filled in follows the GSTIN');
    assert.equal(await noteText(s), '');
    await st.fill('Gujarat');
    assert.equal(await noteText(s), 'This GSTIN is registered in Maharashtra, not Gujarat. The tax follows the GSTIN.');
    assert.match(await s.locator('[data-el="supplyNote"]').innerText(), /IGST/, 'the tax follows the GSTIN');
    await gstin.fill(`99${mh.slice(2)}`);
    assert.equal(await noteText(s), 'This GSTIN starts with 99, which is not a GST state code (e.g. 27 for Maharashtra).');
    await gstin.fill(mh.slice(0, 14));
    assert.equal(await noteText(s), '', 'no word while it is still being typed');
    await gstin.blur();
    // The example in the note passes the check digit itself (27ABCDE1234F1Z5 did not).
    assert.equal(await noteText(s), 'A GSTIN has 15 characters, e.g. 27ABCDE1234F1Z0.');
    assert.equal(await s.locator('[data-el="error"]').isVisible(), false, 'the notes are not errors');
    assert.equal(await s.locator('[data-act="save"]').isDisabled(), false, 'and do not stop the save');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('SALES-UX04 a negative amount reads "−₹0.49" in the composer', async () => {
  const en = await enquiryFor(rahul);
  const { ctx, page } = await adminPage('/admin/quotations');
  try {
    const s = await composer(page, { type: 'quotation', enquiryId: en.id });
    await s.locator('[data-el="supply"]').selectOption('export');
    const l1 = s.locator('.docs-item').first();
    await l1.locator('[data-k="quantity"]').fill('1');
    await l1.locator('[data-k="unit_price"]').fill('100.49');
    const t = await totalsOf(s);
    assert.equal(t['Round off'], '\u2212\u20b90.49');
    assert.equal(t.Total, '\u20b9100.00');
  } finally { await ctx.close(); }
});

test('SALES-UX05 Revise: the note typed goes to the server as revisionNote, not as a reason, and shows in the history', async () => {
  const q = await quickDoc('quotation');
  const { ctx, page, errors } = await adminPage('/admin/quotations');
  try {
    const s = await composer(page, { type: 'quotation', fromId: q.id, mode: 'revise' });
    const note = `QA extra 5% on pumps ${tag()}`;
    await s.locator('[data-f="revisionNote"]').fill(note);
    const [res] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && /\/api\/documents$/.test(r.url())),
      page.waitForEvent('download', { timeout: 30000 }),
      s.locator('[data-act="save"]').click(),
    ]);
    const body = res.request().postDataJSON();
    assert.equal(body.revisionNote, note);
    assert.equal(body.reason, '', 'a revision has no reason to print');
    const revised = (await res.json()).document;
    await page.goto(`${base}/admin/quotations?doc=${revised.id}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.docs-overlay-side .docs-history');
    assert.match(await page.locator('.docs-overlay-side .docs-history').innerText(), new RegExp(note));
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// ===========================================================================
// The document panel
// ===========================================================================

test('SALES-UX06 quotation panel: Make proforma invoice comes first; once one is made, the panel links to it and offers no second one', async () => {
  const q = await quickDoc('quotation');
  const { ctx, page, errors } = await adminPage(`/admin/quotations?doc=${q.id}`);
  try {
    const panel = page.locator('.docs-overlay-side').last();
    await panel.locator('.docs-title').waitFor();
    assert.equal(await panel.locator('.docs-actions .docs-btn-primary').getAttribute('data-do'), 'makeProforma');
    assert.equal(await panel.locator('[data-el="madeFrom"]').count(), 0);
    const pi = await convert(q, 'proforma');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await panel.locator('.docs-title').waitFor();
    const note = panel.locator('[data-el="madeFrom"]');
    assert.equal((await note.innerText()).replace(/\s+/g, ' ').trim(), `${pi.number} was made from this quotation.`);
    assert.equal(await panel.locator('[data-do="makeProforma"], [data-do="makeInvoice"]').count(), 0, 'no second proforma or tax invoice');
    await note.locator(`[data-open-doc="${pi.id}"]`).click();
    await page.waitForFunction((n) => (document.querySelector('.docs-overlay-side .docs-title')?.innerText || '').includes(n), pi.number);
    assert.equal(new URL(page.url()).searchParams.get('doc'), String(pi.id));
    // Cancelled, the proforma no longer stands: the quotation can be made into one again.
    assert.equal((await api('POST', `/api/documents/${pi.id}/stage`, admin, { action: 'cancel', reason: 'QA' })).status, 200);
    await page.goto(`${base}/admin/quotations?doc=${q.id}`, { waitUntil: 'domcontentloaded' });
    await panel.locator('.docs-title').waitFor();
    assert.equal(await panel.locator('[data-el="madeFrom"]').count(), 0);
    assert.equal(await panel.locator('[data-do="makeProforma"]').count(), 1);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('SALES-UX07 invoice panel: Credited when fully credited, Refund due when paid and then credited, nothing due when cancelled', async () => {
  const summaryOf = async (page, id) => {
    await page.goto(`${base}/admin/tax-invoices?doc=${id}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.docs-overlay-side .docs-summary');
    return page.locator('.docs-overlay-side .docs-summary');
  };
  // Fully credited, nothing paid
  const inv1 = await quickDoc('invoice');
  await convert(inv1, 'credit_note', { reason: 'QA order cancelled' });
  assert.equal((await detail(inv1.id)).balance.status, 'credited');
  // Paid in full, then ₹1,180 credited back
  const inv2 = await quickDoc('invoice');
  assert.equal((await pay(inv2.id, inv2.totals.grand)).status, 201);
  const d2 = (await api('GET', `/api/documents/draft?fromId=${inv2.id}&type=credit_note`, admin)).body;
  await newDoc(admin, { type: 'credit_note', enquiryId: inv2.enquiryId, fromId: inv2.id, customer: d2.customer, items: d2.items.map((i) => ({ ...i, unit_price: 1000 })), reason: 'QA price corrected' });
  assert.equal((await detail(inv2.id)).balance.refundDue, 1180);
  // Cancelled
  const inv3 = await quickDoc('invoice');
  assert.equal((await api('POST', `/api/documents/${inv3.id}/stage`, admin, { action: 'cancel', reason: 'QA' })).status, 200);
  const { ctx, page, errors } = await adminPage('/admin/tax-invoices');
  try {
    let s = await summaryOf(page, inv1.id);
    assert.match(await s.innerText(), /CREDITED\s*₹11,800\.00\s*Nothing paid, nothing due/i);
    assert.match(await page.locator('.docs-overlay-side .docs-title').innerText(), /Credited/, 'the Credited chip');
    assert.equal(await s.locator('.docs-summary-due').count(), 0);
    s = await summaryOf(page, inv2.id);
    assert.match(await s.innerText(), /REFUND DUE\s*₹1,180\.00/i);
    assert.equal(await s.locator('.docs-summary-refund').count(), 1);
    assert.equal(await s.locator('.docs-summary-due').count(), 0);
    s = await summaryOf(page, inv3.id);
    assert.match(await s.innerText(), /Cancelled, nothing due/);
    assert.equal(await s.locator('.docs-summary-due').count(), 0, 'no amber Due box');
    // The customer's panel shows the refund owed too.
    assert.ok(inv2.customerId, 'the invoice made a customer record');
    await page.goto(`${base}/admin/customers?customer=${inv2.customerId}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.docs-overlay-side .sa-stats');
    assert.match(await page.locator('.docs-overlay-side .sa-stats').innerText(), /Refund due\s*₹1,180\b/i);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('SALES-UX08 the panel shows the document opened last, even when an earlier one arrives later', async () => {
  const a = await quickDoc('quotation');
  const b = await quickDoc('quotation');
  const { ctx, page, errors } = await adminPage('/admin/quotations');
  try {
    await page.waitForSelector('#view-documents:not(.hidden)');
    await page.route(new RegExp(`/api/documents/${a.id}$`), async (route) => { await new Promise((r) => setTimeout(r, 800)); await route.continue(); });
    await page.evaluate(([x, y]) => { window.LiscoDocs.openDocument(x); window.LiscoDocs.openDocument(y); }, [a.id, b.id]);
    await page.waitForTimeout(1600);
    const titles = await page.locator('.docs-overlay-side .docs-title').allInnerTexts();
    assert.equal(titles.length, 1, 'one panel');
    assert.match(titles[0], new RegExp(b.number));
    assert.equal(new URL(page.url()).searchParams.get('doc'), String(b.id));
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// ===========================================================================
// Payments and customers
// ===========================================================================

test('SALES-UX09 Payments: the Due tab and its search survive a refresh and Back; Record payment reads the document\'s own balance', async () => {
  const inv = await quickDoc('invoice');
  const cancelled = await quickDoc('invoice');
  assert.equal((await api('POST', `/api/documents/${cancelled.id}/stage`, admin, { action: 'cancel', reason: 'QA' })).status, 200);
  const { ctx, page, errors } = await adminPage('/admin/payments');
  try {
    const P = page.locator('[data-mount="payments"]');
    await P.locator('[data-fl-tab="due"]').click();
    await page.waitForURL(/[?&]tab=due/);
    await P.locator('.fl-search input').fill(inv.number);
    await page.waitForURL((u) => u.searchParams.get('q') === inv.number);
    await page.waitForFunction((n) => { const r = document.querySelectorAll('[data-mount="payments"] tbody tr'); return r.length === 1 && r[0].innerText.includes(n); }, inv.number);
    const shows = async () => {
      await page.waitForFunction((n) => [...document.querySelectorAll('[data-mount="payments"] tbody tr')].some((r) => r.innerText.includes(n)), inv.number);
      assert.equal(await P.locator('[data-fl-tab="due"]').getAttribute('aria-selected'), 'true');
      assert.equal(await P.locator('.fl-search input').inputValue(), inv.number);
    };
    await page.reload({ waitUntil: 'domcontentloaded' });
    await shows();
    await page.click('.side-link[data-view="customers"]');
    await page.waitForSelector('#view-customers:not(.hidden)');
    await page.goBack();
    await page.waitForSelector('#view-payments:not(.hidden)');
    await shows();
    // Record payment: the amount starts at the document's own balance.
    await P.locator(`tbody [data-pact="pay"][data-id="${inv.id}"]`).click();
    const s = page.locator('.docs-sheet').last();
    await s.locator('[data-k="amount"]').waitFor();
    assert.equal(num(await s.locator('[data-k="amount"]').inputValue()), inv.totals.grand);
    assert.match(await s.locator('[data-el="balanceNote"]').innerText(), /due ₹11,800\.00/);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.docs-sheet'));
    // Nothing is due on a cancelled invoice, and the message says why.
    await page.evaluate((id) => window.LiscoSalesAdmin.recordPayment(id), cancelled.id);
    await toast(page, new RegExp(`${cancelled.number} is cancelled, so nothing is due on it`));
    assert.equal(await page.locator('.docs-sheet [data-k="amount"]').count(), 0);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('SALES-UX10 Payments > Due sorts Total in rupees, so dollars and rupees are not mixed', async () => {
  const co = `QA Sortco ${tag()}`;
  const inr = await quickDoc('invoice', { company: `${co} A`, items: [item({ unit_price: 5000 })] }); // ₹5,900
  const usd = await quickDoc('invoice', { company: `${co} B`, currency: 'USD', items: [item({ unit_price: 100 })] }); // $118, about ₹9,800
  assert.equal(usd.currency, 'USD');
  const { ctx, page, errors } = await adminPage('/admin/payments');
  try {
    const P = page.locator('[data-mount="payments"]');
    await P.locator('[data-fl-tab="due"]').click();
    await P.locator('.fl-search input').fill(co);
    await page.waitForFunction(() => document.querySelectorAll('[data-mount="payments"] tbody tr').length === 2);
    await P.locator('thead [data-fl-sort]', { hasText: 'Total' }).click();
    const first = await P.locator('tbody tr').first().innerText();
    assert.match(first, new RegExp(inr.number), '₹5,900 comes before $118 (about ₹9,800)');
    assert.match(await P.locator('tbody tr').nth(1).innerText(), /USD 118\.00/);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('SALES-UX11 Payments: a list cut at 500 rows says so', async () => {
  const { ctx, page, errors } = await adminPage('/admin');
  try {
    await page.route(/\/api\/payments\?/, (route) => route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ payments: [{ id: 1, receiptNumber: 'RCPT-QA-0001', documentId: 1, documentNumber: 'INV-QA-1', documentTypeLabel: 'Tax invoice', customer: 'QA', mode: 'cash', modeLabel: 'Cash', reference: '', paidOn: todayIST(), amount: 100, amountInr: 100, currency: 'INR', recordedBy: 'Admin' }], totalInr: 100, truncated: true, modes: {} }),
    }));
    await page.goto(`${base}/admin/payments`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => /RCPT-QA-0001/.test(document.querySelector('[data-mount="payments"] tbody')?.innerText || ''));
    assert.match(await page.locator('[data-mount="payments"] .fl-summary').innerText(), /Showing the first 500\. Search or filter to see the rest\./);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('SALES-UX12 customer form: the GSTIN fills in the billing state and says when they disagree; the list search survives a refresh', async () => {
  const company = `QA Udupi Agro ${tag()}`;
  const ka = gstinFor('29');
  const { ctx, page, errors } = await adminPage('/admin/customers');
  try {
    await page.waitForSelector('#view-customers:not(.hidden)');
    await page.click('text=+ New customer');
    const s = page.locator('.docs-sheet').last();
    await s.locator('[data-k="company_name"]').waitFor();
    assert.match(await s.locator('[data-k="gstin"]').getAttribute('placeholder'), /^e\.g\. /);
    await s.locator('[data-k="company_name"]').fill(company);
    await s.locator('[data-k="gstin"]').fill(ka.toLowerCase());
    assert.equal(await s.locator('[data-k="billing_state"]').inputValue(), 'Karnataka');
    assert.equal(await noteText(s), '');
    await s.locator('[data-k="billing_state"]').fill('Kerala');
    assert.equal(await noteText(s), 'This GSTIN is registered in Karnataka, not Kerala.');
    await s.locator('[data-act="save"]').click();
    assert.equal(await sheetError(s), 'This GSTIN is registered in Karnataka, not Kerala');
    await s.locator('[data-k="billing_state"]').fill('');
    assert.equal(await s.locator('[data-k="billing_state"]').inputValue(), '', 'emptied by hand, it stays empty');
    await s.locator('[data-k="gstin"]').fill(mistyped(ka));
    assert.equal(await s.locator('[data-k="billing_state"]').inputValue(), 'Karnataka');
    assert.equal(await noteText(s), 'Check this GSTIN for a typo: its last character does not match the rest.');
    await s.locator('[data-k="gstin"]').fill(ka);
    await s.locator('[data-act="save"]').click();
    await toast(page, /Customer added/);
    const search = page.locator('[data-mount="customers"] .fl-search input');
    await search.fill(company);
    await page.waitForURL((u) => u.searchParams.get('q') === company);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction((n) => { const r = document.querySelectorAll('[data-mount="customers"] tbody tr'); return r.length === 1 && r[0].innerText.includes(n); }, company);
    assert.equal(await search.inputValue(), company);
    assert.match(await page.locator('[data-mount="customers"] tbody tr').first().innerText(), /Karnataka/);
    // The branch form's GSTIN placeholder is an example too.
    await page.goto(`${base}/admin/settings/branches-banks`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-mount="branches"] .sa-tile');
    await page.click('[data-act="addBranch"]');
    const b = page.locator('.docs-sheet').last();
    await b.locator('[data-k="gstin"]').waitFor();
    assert.match(await b.locator('[data-k="gstin"]').getAttribute('placeholder'), /^e\.g\. /);
    await b.locator('[data-k="gstin"]').fill(gstinFor('33'));
    assert.equal(await b.locator('[data-k="state"]').inputValue(), 'Tamil Nadu');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// ===========================================================================
// Settings and print designs
// ===========================================================================

test('SALES-UX13 Settings > Documents: the LUT / bond number for export invoices is saved and shown again', async () => {
  const { ctx, page, errors } = await adminPage('/admin/settings/documents');
  try {
    const f = page.locator('[data-mount="doc-defaults"] [data-el="form"]');
    const lut = f.locator('[data-k="doc_lut_number"]');
    await lut.waitFor();
    assert.equal((await f.locator(`label[for="${await lut.getAttribute('id')}"]`).innerText()).trim(), 'LUT / bond number (for export invoices)');
    assert.equal(await lut.getAttribute('maxlength'), '50');
    await settle(page);
    await lut.fill('AD2403260123456');
    await f.locator('[data-el="save"]').click();
    await toast(page, /Document settings saved/);
    assert.equal((await api('GET', '/api/documents/settings', admin)).body.settings.doc_lut_number, 'AD2403260123456');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('[data-mount="doc-defaults"] [data-k="doc_lut_number"]')?.value === 'AD2403260123456');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await api('PUT', '/api/documents/settings', admin, { doc_lut_number: '' });
  }
});

test('SALES-UX14 print design editor: a field LISCO does not know is pointed out under the editor, and the design still saves', async () => {
  const { ctx, page, errors } = await adminPage('/admin/templates/quotation');
  try {
    const root = page.locator('[data-mount="tpl-quotation"]');
    await root.locator('[data-act="new"]').click();
    const ed = page.locator('.docs-sheet').last();
    const ta = ed.locator('[data-code="html"]');
    await ta.waitFor();
    await page.waitForFunction(() => (document.querySelector('.docs-sheet [data-el="frame"]')?.srcdoc || '').length > 100);
    const warn = ed.locator('[data-el="warnings"]');
    assert.equal(await warn.isVisible(), false);
    await ed.locator('[data-el="name"]').fill(`QA warn ${tag()}`);
    await ta.click();
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home');
    await page.keyboard.type('<p>{{doc.qaNoSuchField}}</p>');
    await warn.waitFor({ state: 'visible', timeout: 10000 });
    assert.match(await warn.innerText(), /qaNoSuchField/);
    assert.equal(await ed.locator('[data-el="error"]').isVisible(), false, 'a warning, not an error');
    await ed.locator('[data-act="save"]').click();
    await toast(page, /Design saved/);
    assert.match(await warn.innerText(), /qaNoSuchField/, 'still shown after saving');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// ===========================================================================
// Lists
// ===========================================================================

test('SALES-UX15 quotations list: the Date column is never covered, at 1440, 1280 and 1024 px wide', async () => {
  await quickDoc('quotation', { company: 'QA Sharma Industrial Automation & Controls Private Limited' });
  await quickDoc('quotation');
  for (const width of [1440, 1280, 1024]) {
    const { ctx, page, errors } = await adminPage('/admin/quotations', { width, height: 900 });
    try {
      await page.locator('#docsList tbody tr[data-doc-row]').first().waitFor();
      await page.waitForTimeout(300);
      const r = await page.evaluate(() => {
        const wrap = document.querySelector('#docsList .table-wrap').getBoundingClientRect();
        const ths = [...document.querySelectorAll('#docsList thead th')];
        const at = ths.findIndex((th) => th.innerText.trim() === 'Date');
        const row = document.querySelector('#docsList tbody tr[data-doc-row]');
        const date = row.children[at].getBoundingClientRect();
        const act = row.lastElementChild.getBoundingClientRect();
        // What is painted at the middle of the date: the date cell itself (or its text)?
        const hit = document.elementFromPoint(date.left + date.width / 2, date.top + date.height / 2);
        return {
          inside: date.left >= wrap.left - 1 && date.right <= wrap.right + 1,
          beforeButtons: date.right <= act.left + 1,
          onTop: Boolean(hit && row.children[at].contains(hit)),
          text: row.children[at].innerText.trim(),
          pageScroll: document.documentElement.scrollWidth > window.innerWidth,
        };
      });
      assert.deepEqual([r.inside, r.beforeButtons, r.onTop, r.pageScroll], [true, true, true, false], `${width}px: ${JSON.stringify(r)}`);
      assert.match(r.text, /^\d{2} [A-Z][a-z]{2} \d{4}$/, `${width}px: the whole date shows`);
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
});

test('SALES-UX16 table badges keep the case of names (product categories); status words read in sentence case', async () => {
  const { ctx, page, errors } = await adminPage('/admin/products');
  try {
    const products = (await api('GET', '/api/products', admin)).body.products;
    const named = products.find((p) => p.category_name && /[A-Z]/.test(p.category_name.slice(1)));
    assert.ok(named, 'a seeded category with capitals inside its name');
    await page.waitForSelector('#productsTableBody tr .badge');
    const shown = await page.locator('#productsTableBody tr', { hasText: named.name }).first().locator('.badge').first().innerText();
    assert.equal(shown, named.category_name);
    await page.goto(`${base}/admin/enquiries`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#enquiriesTableBody tr td > .badge');
    const status = await page.locator('#enquiriesTableBody tr td > .badge').first().innerText();
    assert.match(status, /^[A-Z][a-z]+( [a-z]+)*$/, `sentence case: ${status}`);
    const welcome = await page.locator('#enquiriesTableBody .welcome-cell .badge').first().innerText();
    assert.match(welcome, /^WA /, 'WA stays in capitals');
    await page.goto(`${base}/admin/salespeople`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#view-salespeople tbody tr td > .badge');
    assert.match(await page.locator('#view-salespeople tbody tr td > .badge').first().innerText(), /^(Active|Inactive)$/);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// ===========================================================================
// Totals and credit notes in the composer
// ===========================================================================

test('SALES-UX17 composer totals match the saved document to the paisa: CGST = SGST from each line\'s half, and ₹8.20 less 2.5% is ₹8.00', async () => {
  const items = [
    ...Array.from({ length: 10 }, (_, i) => item({ name: `Gasket ${i + 1}`, unit_price: 100.05 })),
    item({ name: 'Washer', unit_price: 8.2, discount_pct: 2.5 }),
  ];
  const q = await quickDoc('quotation', { state: 'Gujarat', items }); // the seller's own state: CGST + SGST
  assert.equal(q.supplyType, 'intra');
  assert.deepEqual([q.totals.taxable, q.totals.cgst, q.totals.sgst, q.totals.grand], [1008.5, 90.72, 90.72, 1190]);
  const { ctx, page, errors } = await adminPage('/admin/quotations');
  try {
    const s = await composer(page, { type: 'quotation', fromId: q.id, mode: 'revise' });
    const t = await totalsOf(s);
    assert.deepEqual(
      { taxable: num(t['Taxable value']), cgst: num(t.CGST), sgst: num(t.SGST), total: num(t.Total) },
      { taxable: q.totals.taxable, cgst: q.totals.cgst, sgst: q.totals.sgst, total: q.totals.grand },
      'the composer shows what the server saved'
    );
    assert.equal(t['Round off'], '\u20b90.06');
    assert.equal((await s.locator('[data-el="amt10"]').innerText()).trim(), '\u20b99.44', '₹8.00 + CGST ₹0.72 + SGST ₹0.72');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('SALES-UX18 credit-note composer: the invoice\'s branch is shown locked, no bank or product picker, lines come back only from the invoice', async () => {
  // Two branches and two bank accounts, so the composer would offer a choice on a tax invoice.
  for (const [name, code] of [['QA Surat', '24'], ['QA Bengaluru', '29']]) {
    const r = await api('POST', '/api/sales-setup/branches', admin, { name, legalName: 'Apex Pumps Pvt Ltd', gstin: gstinFor(code), address: `${name} works` });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  }
  const branchList = (await api('GET', '/api/sales-setup/branches', admin)).body.branches;
  const blr = branchList.find((b) => b.name === 'QA Bengaluru');
  for (const no of ['000405012345', '000405067890']) {
    const r = await api('POST', '/api/sales-setup/banks', admin, { bankName: 'ICICI Bank', accountName: 'Apex Pumps', accountNumber: no, ifsc: 'ICIC0000004' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  }
  const en = await enquiryFor(rahul);
  const inv = await newDoc(admin, {
    type: 'invoice', enquiryId: en.id, branchId: blr.id, customer: { company: en.company, name: 'Asha Menon', state: 'Maharashtra' },
    items: [item(), item({ name: 'Control panel', unit_price: 2500, gst_rate: 12 })],
  });
  assert.equal(inv.supplyType, 'inter');
  const draft = (await api('GET', `/api/documents/draft?fromId=${inv.id}&type=credit_note`, admin)).body;
  assert.ok(draft.branches.length > 1 && draft.banks.length > 1, 'there is a choice of branch and bank');
  assert.equal(draft.branchId, blr.id);
  const { ctx, page, errors } = await adminPage('/admin/tax-invoices');
  try {
    await page.waitForSelector('#view-documents:not(.hidden)');
    await page.evaluate((id) => window.LiscoDocs.openComposer({ type: 'credit_note', fromId: id }), inv.id);
    const s = page.locator('.docs-sheet').last();
    await s.locator('.docs-item').first().waitFor();
    const branch = s.locator('[data-el="branch"]');
    assert.equal(await branch.isDisabled(), true, 'the branch is locked');
    assert.equal(await branch.inputValue(), String(blr.id), 'the invoice\'s branch');
    assert.equal(await s.locator('[data-el="bank"]').count(), 0, 'the bank account comes from the invoice');
    assert.equal(await s.locator('[data-el="addProduct"], [data-act="addCustom"]').count(), 0, 'no products or custom lines');
    // A line removed can be added back from the invoice, with the invoice's GST rate.
    await s.locator('.docs-item').nth(1).locator('[data-remove]').click();
    assert.equal(await s.locator('.docs-item').count(), 1);
    const pick = s.locator('[data-el="addLine"]');
    assert.match(await pick.locator('option').first().textContent(), new RegExp(`Add a line from ${inv.number}`));
    await pick.selectOption('1'); // the invoice's second line
    const back = s.locator('.docs-item').nth(1);
    assert.equal(await back.locator('[data-k="name"]').inputValue(), 'Control panel');
    assert.equal((await back.locator('[data-k="tax"] option:checked').textContent()).trim(), '12%');
    assert.equal(await back.locator('[data-k="tax"]').isDisabled(), true);
    // Saved, the credit note has the invoice's tax.
    await s.locator('[data-f="reason"]').fill('QA one control panel returned');
    await s.locator('.docs-item').first().locator('[data-remove]').click();
    const [res] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && /\/api\/documents$/.test(r.url())),
      page.waitForEvent('download', { timeout: 30000 }),
      s.locator('[data-act="save"]').click(),
    ]);
    const body = res.request().postDataJSON();
    assert.equal(body.branchId, blr.id);
    assert.deepEqual(body.items.map((i) => Number(i.gst_rate)), [12]);
    const cn = (await res.json()).document;
    assert.equal(cn.supplyType, 'inter');
    assert.equal(cn.totals.igst, 300);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('SALES-UX19 credit note on a one-rate invoice: "+ Custom line" adds a line at the invoice\'s rate, locked, and it is saved', async () => {
  const inv = await quickDoc('invoice'); // one line at 18%, Maharashtra customer: IGST
  const { ctx, page, errors } = await adminPage('/admin/tax-invoices');
  try {
    await page.waitForSelector('#view-documents:not(.hidden)');
    await page.evaluate((id) => window.LiscoDocs.openComposer({ type: 'credit_note', fromId: id }), inv.id);
    const s = page.locator('.docs-sheet').last();
    await s.locator('.docs-item').first().waitFor();
    const add = s.locator('[data-act="addCustom"]');
    assert.equal(await add.count(), 1, 'a line of its own can be added (a rate difference, a discount after billing)');
    assert.equal(await add.getAttribute('title'), `At 18% GST, as on ${inv.number}`);
    await add.click();
    const line = s.locator('.docs-item').nth(1);
    assert.equal(await line.locator('[data-k="name"]').evaluate((el) => el === document.activeElement), true, 'typing starts in its name');
    assert.equal((await line.locator('[data-k="tax"] option:checked').textContent()).trim(), '18%');
    assert.equal(await line.locator('[data-k="tax"]').isDisabled(), true, 'the GST rate is the invoice\'s');
    await line.locator('[data-k="name"]').fill('Rate difference');
    await line.locator('[data-k="unit_price"]').fill('500');
    await s.locator('.docs-item').first().locator('[data-remove]').click(); // only the new line is credited
    await s.locator('[data-f="reason"]').fill('QA price agreed lower after billing');
    const [res] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && /\/api\/documents$/.test(r.url())),
      page.waitForEvent('download', { timeout: 30000 }),
      s.locator('[data-act="save"]').click(),
    ]);
    const body = res.request().postDataJSON();
    assert.deepEqual(body.items.map((i) => [i.name, Number(i.gst_rate)]), [['Rate difference', 18]]);
    assert.equal(res.status(), 201);
    const cn = (await res.json()).document;
    assert.equal(cn.totals.igst, 90, '18% of ₹500');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('SALES-UX20 panel wording: an older revision says the proforma came from a later revision; an invoiced proforma with nothing paid says so', async () => {
  const q1 = await quickDoc('quotation');
  const rev = (await api('GET', `/api/documents/draft?${new URLSearchParams({ fromId: q1.id, type: 'quotation', mode: 'revise' })}`, admin)).body;
  const q2 = await newDoc(admin, { type: 'quotation', mode: 'revise', fromId: q1.id, enquiryId: q1.enquiryId, customer: rev.customer, items: rev.items });
  const pi = await convert(q2, 'proforma');
  const pi2 = await quickDoc('proforma');
  const inv2 = await convert(pi2, 'invoice');
  const { ctx, page, errors } = await adminPage(`/admin/quotations?doc=${q1.id}`);
  try {
    const panel = page.locator('.docs-overlay-side').last();
    const madeFrom = async (id) => {
      await page.goto(`${base}/admin/quotations?doc=${id}`, { waitUntil: 'domcontentloaded' });
      await panel.locator('[data-el="madeFrom"]').waitFor();
      return (await panel.locator('[data-el="madeFrom"]').innerText()).replace(/\s+/g, ' ').trim();
    };
    assert.equal(await madeFrom(q1.id), `${pi.number} was made from a later revision of this quotation.`);
    assert.equal(await madeFrom(q2.id), `${pi.number} was made from this quotation.`);
    // Invoiced with nothing paid on it: no "Paid ₹0.00", and the money is due on the tax invoice.
    await page.goto(`${base}/admin/proforma-invoices?doc=${pi2.id}`, { waitUntil: 'domcontentloaded' });
    const summary = page.locator('.docs-overlay-side .docs-summary');
    await summary.waitFor();
    const text = (await summary.innerText()).replace(/\s+/g, ' ');
    assert.match(text, new RegExp(`Nothing paid on this proforma The amount is due on ${inv2.number}`));
    assert.doesNotMatch(text, /Paid ₹0\.00/i);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('SALES-UX21 GSTIN examples pass the check digit; a GSTIN of the wrong shape gets its own note, not "15 characters"', async () => {
  const valid = (g) => g.length === 15 && checkChar(g.slice(0, 14)) === g[14];
  const en = await enquiryFor(rahul);
  const { ctx, page, errors } = await adminPage('/admin/quotations');
  try {
    const s = await composer(page, { type: 'quotation', enquiryId: en.id });
    const gstin = s.locator('[data-c="gstin"]');
    const example = (await gstin.getAttribute('placeholder')).replace(/^e\.g\. /, '');
    assert.ok(valid(example), `the composer's example ${example} passes the check digit`);
    await s.locator('[data-c="state"]').fill('');
    await gstin.fill(example);
    await gstin.blur();
    assert.equal(await noteText(s), '', 'typing the example in gives no warning');
    await gstin.fill('27ABCDE1234F1X5'); // 15 characters, but not the shape of a GSTIN
    assert.equal(await noteText(s), `This doesn't look like a GSTIN. A GSTIN is 2 digits, the 10-character PAN, then 3 more characters, e.g. ${example}.`);
    await gstin.fill('27ABCDE1234F1'); // too short, once the field is left
    await gstin.blur();
    assert.equal(await noteText(s), `A GSTIN has 15 characters, e.g. ${example}.`);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
  // The customer form and the branch form show examples that pass too.
  const cust = await adminPage('/admin/customers');
  try {
    await cust.page.waitForSelector('#view-customers:not(.hidden)');
    await cust.page.click('text=+ New customer');
    const cs = cust.page.locator('.docs-sheet').last();
    await cs.locator('[data-k="gstin"]').waitFor();
    const custExample = (await cs.locator('[data-k="gstin"]').getAttribute('placeholder')).replace(/^e\.g\. /, '');
    assert.ok(valid(custExample), `the customer form's example ${custExample} passes`);
    assert.deepEqual(cust.errors, []);
  } finally { await cust.ctx.close(); }
  const br = await adminPage('/admin/settings/branches-banks');
  try {
    await br.page.waitForFunction(() => /branch/.test(document.querySelector('#view-billing [data-el="branchCount"]')?.textContent || ''));
    await br.page.click('#view-billing [data-act="addBranch"]');
    const bs = br.page.locator('.docs-sheet').last();
    await bs.locator('[data-k="gstin"]').waitFor();
    const branchExample = (await bs.locator('[data-k="gstin"]').getAttribute('placeholder')).replace(/^e\.g\. /, '');
    assert.ok(valid(branchExample), `the branch form's example ${branchExample} passes`);
    assert.equal(branchExample.slice(0, 2), '24', 'a Gujarat example for the company\'s own branches');
    assert.deepEqual(br.errors, []);
  } finally { await br.ctx.close(); }
});

test('SALES-UX22 credit note in dollars: the Delivery state is locked, and the rate note says the invoice\'s rate is used', async () => {
  const inv = await quickDoc('invoice', { currency: 'USD', items: [item({ unit_price: 100 })] });
  assert.equal(inv.currency, 'USD');
  const { ctx, page, errors } = await adminPage('/admin/tax-invoices');
  try {
    await page.waitForSelector('#view-documents:not(.hidden)');
    await page.evaluate((id) => window.LiscoDocs.openComposer({ type: 'credit_note', fromId: id }), inv.id);
    const s = page.locator('.docs-sheet').last();
    await s.locator('.docs-item').first().waitFor();
    assert.equal(await s.locator('[data-c="shippingState"]').getAttribute('readonly'), '', 'Delivery state can\'t be changed');
    assert.equal(await s.locator('[data-c="state"]').getAttribute('readonly'), '');
    const note = s.locator('[data-el="currencyNote"]');
    assert.equal(await note.isVisible(), true);
    assert.match(await note.innerText(), new RegExp(`^1 USD = ₹[0-9.]+ \\(the rate on ${inv.number}\\)\\. The total is about ₹`));
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('SALES-UX23 Payments: an unknown tab opens Due, highlighted; Due rows carry each document\'s own rate, so the ₹ line doesn\'t move with today\'s rate', async () => {
  const co = `QA Ratefix ${tag()}`;
  const usd = await quickDoc('invoice', { company: co, currency: 'USD', items: [item({ unit_price: 100 })] }); // $118
  const due = (await api('GET', `/api/payments/due?search=${encodeURIComponent(usd.number)}`, admin)).body.documents;
  const row = due.find((d) => d.id === usd.id);
  assert.ok(row, 'the invoice is due');
  const rate = row.exchangeRate;
  assert.ok(rate > 1, 'the invoice\'s own rate');
  assert.ok(Math.abs(row.totalInr - 118 * rate) < 0.01, `total in rupees ${row.totalInr} at ${rate}`);
  assert.equal(row.balanceInr, row.totalInr);
  // Today's rate in Settings changes; the invoice keeps its own.
  const cur = (await api('GET', '/api/sales-setup/currencies', admin)).body.currencies.find((x) => x.code === 'USD');
  assert.equal((await api('PUT', `/api/sales-setup/currencies/${cur.id}`, admin, { rate: Math.round(rate * 2) })).status, 200);
  const { ctx, page, errors } = await adminPage('/admin');
  try {
    await page.goto(`${base}/admin/payments?tab=bogus`, { waitUntil: 'domcontentloaded' });
    const P = page.locator('[data-mount="payments"]');
    await P.locator('[data-fl-tab="due"][aria-selected="true"]').waitFor();
    assert.equal(await P.locator('[data-fl-tab="received"]').getAttribute('aria-selected'), 'false');
    await P.locator('.fl-search input').fill(usd.number);
    await page.waitForFunction((n) => { const r = document.querySelectorAll('[data-mount="payments"] tbody tr'); return r.length === 1 && r[0].innerText.includes(n); }, usd.number);
    const inr = Math.round(118 * rate).toLocaleString('en-IN');
    assert.match(await P.locator('tbody tr').first().innerText(), new RegExp(`USD 118\\.00\\s*₹${inr}\\b`), 'the ₹ line uses the invoice\'s rate');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await api('PUT', `/api/sales-setup/currencies/${cur.id}`, admin, { rate: cur.rate });
  }
});

test('SALES-UX24 quotation composer on a 390 px phone: the three buttons fit in one row, no keyboard opens, and only an admin is told to fill in company details', async () => {
  const en = await enquiryFor(rahul, { company_name: `QA Phone Footer ${tag()}` });
  // The company details are complete here; the draft is made to say one is missing.
  const missingState = async (route) => {
    const r = await route.fetch();
    const json = await r.json();
    json.settingsMissing = ['company state'];
    await route.fulfill({ response: r, json });
  };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.route(/\/api\/documents\/draft/, missingState);
    await page.goto(`${base}/app`, { waitUntil: 'domcontentloaded' });
    await page.fill('#loginIdentifier', 'rahul');
    await page.fill('#loginPassword', qa.SALES_PASSWORD);
    await page.click('#loginSubmitBtn');
    await page.waitForSelector('#homeScreenPane:not(.hidden)');
    await page.tap('.pwa-nav-btn[data-tab="history"]');
    const quote = `.enq-card:has(.inspect-my-enq-btn[data-enq-id="${en.id}"]) .enq-quote-btn`;
    await page.waitForSelector(quote);
    await page.tap(quote);
    await page.waitForSelector('.docs-sheet .docs-foot .docs-btn');
    await page.waitForTimeout(300);
    const info = await page.evaluate(() => {
      const btns = [...document.querySelectorAll('.docs-sheet .docs-foot .docs-btn')];
      const a = document.activeElement;
      return {
        typing: Boolean(a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)),
        rows: new Set(btns.map((b) => Math.round(b.getBoundingClientRect().top))).size,
        labels: btns.map((b) => b.innerText.trim()),
        cut: btns.filter((b) => b.scrollWidth > b.clientWidth + 1).length,
        right: Math.max(...btns.map((b) => b.getBoundingClientRect().right)),
        warn: [...document.querySelectorAll('.docs-sheet .docs-warn')].map((w) => w.innerText).join(' | '),
      };
    });
    assert.equal(info.typing, false, 'no field has the focus, so the keyboard stays down');
    assert.equal(info.rows, 1, `the buttons sit in one row: ${JSON.stringify(info.labels)}`);
    assert.deepEqual(info.labels, ['Save PDF', 'Email', 'WhatsApp']);
    assert.equal(info.cut, 0, 'no label is cut off');
    assert.ok(info.right <= 390, 'all inside the screen');
    assert.doesNotMatch(info.warn, /Company details missing|Ask an admin/, 'a salesperson can\'t fill in company details');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
  // An admin is told, with the way to fix it; on a computer the buttons keep their full words.
  const a = await adminPage('/admin/quotations');
  try {
    await a.page.route(/\/api\/documents\/draft/, missingState);
    const s = await composer(a.page, { type: 'quotation', enquiryId: en.id });
    assert.match(await s.locator('.docs-warn').first().innerText(), /^Company details missing: company state\./);
    assert.deepEqual(await s.locator('.docs-foot .docs-btn').evaluateAll((bs) => bs.map((b) => b.innerText.trim())), ['Save & download PDF', 'Save & email', 'Save & send on WhatsApp']);
    assert.deepEqual(a.errors, []);
  } finally { await a.ctx.close(); }
});
