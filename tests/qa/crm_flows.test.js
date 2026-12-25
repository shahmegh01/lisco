'use strict';
// QA CRM FLOWS: the admin's Dashboard, Enquiries list, enquiry drawer and Reports, driven in a real
// browser the way an admin uses them and checked against what the API says about the same records.
//
// The file makes its own visitors (two exhibitions, four salespeople and the admin, eight products,
// every status, capture method and welcome result, dates from today back to last year), notes,
// follow-ups, quotations, proformas and payments, so every filter, chart and report has something to
// show. It back-dates records in its throwaway database, so it is skipped when QA_BASE_URL points at
// a running site.
//
// A test whose comment starts with `// BUG:` fails today because of the bug it describes and passes
// once that bug is fixed. Tests marked { todo } are flows the app does not offer yet.
//
//   NODE_ENV=test node --test tests/qa/crm_flows.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const qa = require('./helpers');

const EXTERNAL = Boolean(process.env.QA_BASE_URL);
const NO_DB = EXTERNAL ? 'needs its own throwaway database (it back-dates records)' : false;
const NO_UI = NO_DB || (qa.browserExe ? false : 'no Chrome or Edge to drive');
const apiTest = (name, fn) => test(name, { skip: NO_DB }, fn);
const uiTest = (name, fn) => test(name, { skip: NO_UI }, fn);

let base;
let c;
let db;
let browser;
const tok = {};
const U = {}; // user ids: admin, rahul, priya, arjun, neha
const NAME = {}; // their names
const EX = {}; // exhibition ids
let PROD = []; // active products [{ id, name, category }]
const S = {}; // this file's visitors, by key
const DOCS = {}; // this file's sales documents
const DOWNLOADS = fs.mkdtempSync(path.join(os.tmpdir(), 'lisco-crm-'));

// ---------------------------------------------------------------- time, numbers
const DAY = 86400000;
const IST = 5.5 * 3600000;
const utcDay = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);
const istDay = (ms = Date.now()) => new Date(ms + IST).toISOString().slice(0, 10);
const stamp = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const digits = (s) => String(s ?? '').replace(/\D/g, '');
const num = (s) => Number(digits(s)) || 0;
const rupees = (n) => `\u20b9${Math.round(Number(n || 0)).toLocaleString('en-IN')}`;
const round2 = (n) => Math.round(n * 100) / 100;

// Mobiles for this run, all different in their last five digits.
const MOBILE_BASE = Number(qa.uniqueMobile().slice(1));
let mobileCount = 0;
const newMobile = () => {
  mobileCount += 1;
  return `9${String((MOBILE_BASE + mobileCount * 7919) % 1e9).padStart(9, '0')}`;
};

// ---------------------------------------------------------------- API helpers
async function capture(who, body) {
  const r = await c.api('POST', '/api/enquiries', { token: tok[who], body: { confirm_duplicate: true, ...body } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.enquiry;
}
async function setStatus(id, status) {
  const r = await c.api('PATCH', `/api/enquiries/${id}/status`, { token: tok.admin, body: { status } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
}
async function getEnquiry(id) {
  const r = await c.api('GET', `/api/enquiries/${id}`, { token: tok.admin });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.enquiry;
}
async function apiList(qs = '', limit = 100) {
  const r = await c.api('GET', `/api/enquiries?limit=${limit}${qs ? `&${qs}` : ''}`, { token: tok.admin });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { total: r.body.pagination.total, codes: r.body.enquiries.map((e) => e.enquiry_code), rows: r.body.enquiries };
}
const apiTotal = async (qs = '') => (await apiList(qs, 1)).total;

async function makeDocument(type, enquiryId) {
  const d = await c.api('GET', `/api/documents/draft?type=${type}&enquiryId=${enquiryId}`, { token: tok.admin });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  const draft = d.body.data || d.body;
  const r = await c.api('POST', '/api/documents', {
    token: tok.admin,
    body: { type, enquiryId, items: draft.items, customer: draft.customer, supplyType: 'auto', currency: 'INR', validUntil: draft.validUntil, notes: '', terms: draft.terms || '' },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return (r.body.data || r.body).document;
}
async function stage(id, body) {
  const r = await c.api('POST', `/api/documents/${id}/stage`, { token: tok.admin, body });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
}
async function pay(documentId, amount, paidOn = istDay()) {
  const r = await c.api('POST', '/api/payments', { token: tok.admin, body: { documentId, amount, mode: 'cash', paidOn } });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
}

// ---------------------------------------------------------------- test data
async function seedVisitors() {
  const now = Date.now();
  // 01:00 in India today is 19:30 UTC the day before: the edge case for "today".
  const indiaOneAm = Date.parse(`${istDay(now)}T01:00:00Z`) - IST;
  const lateNight = indiaOneAm < now - 60000 ? indiaOneAm : indiaOneAm - DAY;
  const P = (i, quantity = 1) => ({ product_id: PROD[i].id, quantity });
  const defs = {
    A: { who: 'rahul', ex: 'indtech', scan: 'qr', products: [P(0, 2)], status: 'qualified', company: 'Acme Forgings QAC', contact: 'Ravi Kumar QAC', email: 'ravi@acmeforge-qac.in', format: (m) => `+91 ${m.slice(0, 5)} ${m.slice(5)}` },
    B: { who: 'rahul', ex: 'auto', scan: 'ocr', products: [P(2), P(4, 4)], status: 'contacted', company: 'Bluefin Plastics QAC', contact: 'Sunita Rao QAC', email: 'sunita@bluefin-qac.in' },
    C: { who: 'priya', ex: 'indtech', scan: 'manual', products: [P(1)], status: 'closed', company: 'Crescent Textiles QAC', contact: 'Imran Shaikh QAC', format: (m) => `+91-${m.slice(0, 5)}-${m.slice(5)}` },
    D: { who: 'arjun', ex: 'auto', scan: 'qr', products: [P(6)], status: 'qualified', company: 'Delta Pumps QAC', contact: 'Lakshmi Iyer QAC', email: 'lakshmi@deltapumps-qac.in' },
    E: { who: 'neha', ex: 'auto', scan: 'manual', products: [P(7, 3)], status: 'new', company: 'Everest Foods QAC', contact: 'Gurpreet Singh QAC', email: 'gurpreet@everest-qac.in' },
    F: { who: 'priya', ex: 'indtech', scan: 'ocr', products: [P(0)], status: 'qualified', company: 'Falcon Auto QAC', contact: 'Anil Kapoor QAC', at: now - 15 * DAY },
    G: { who: 'rahul', ex: 'indtech', scan: 'qr', products: [P(3)], status: 'new', company: 'Gemini Steel QAC', contact: 'Pooja Bhatt QAC', at: now - 40 * DAY },
    H: { who: 'arjun', ex: 'auto', scan: 'manual', products: [P(5)], status: 'contacted', company: 'Horizon Agro QAC', contact: 'Vijay Reddy QAC', at: now - 190 * DAY },
    I: { who: 'neha', ex: 'auto', scan: 'ocr', products: [P(0), P(1)], status: 'closed', company: 'Indus Valves QAC', contact: 'Farah Khan QAC', at: now - 400 * DAY },
    J: { who: 'admin', ex: 'indtech', scan: 'manual', products: [P(2)], status: 'qualified', company: 'Jupiter Admin Lead QAC', contact: 'Owner Captured QAC' },
    K: { who: 'rahul', ex: 'indtech', scan: 'qr', products: [P(0)], status: 'new', company: 'Kestrel Late Night QAC', contact: 'Night Owl QAC', at: lateNight },
    // Visitors that the drawer tests change, so the figures above stay put.
    EDIT: { who: 'priya', ex: 'indtech', scan: 'manual', products: [P(1)], status: 'new', company: 'Edit Me QAC', contact: 'Meera Joshi QAC', email: 'meera@editme-qac.in', notes: 'Needs 20 units by March; call after 4 pm' },
    STATUS: { who: 'arjun', ex: 'auto', scan: 'manual', products: [P(5)], status: 'new', company: 'Status Change QAC', contact: 'Rohit Status QAC' },
    LINES: { who: 'rahul', ex: 'auto', scan: 'manual', products: [P(2, 1), P(4, 4)], status: 'new', company: 'Product Lines QAC', contact: 'Kiran Lines QAC' },
    QTY: { who: 'rahul', ex: 'auto', scan: 'manual', products: [P(2, 1), P(4, 4)], status: 'new', company: 'Quantity Zero QAC', contact: 'Zero Qty QAC' },
    MOBILE: { who: 'arjun', ex: 'auto', scan: 'manual', products: [P(5)], status: 'new', company: 'Typo Mobile QAC', contact: 'Typo Person QAC' },
    SEVEN: { who: 'priya', ex: 'indtech', scan: 'manual', products: [0, 1, 2, 3, 4, 5, 6].map((i) => P(i)), status: 'new', company: 'Seven Products QAC', contact: 'Many Things QAC' },
    DUP1: { who: 'priya', ex: 'indtech', scan: 'manual', products: [P(1)], status: 'new', company: 'Dup Visitor QAC', contact: 'Same Person QAC' },
    DUP2: { who: 'priya', ex: 'indtech', scan: 'manual', products: [P(1)], status: 'new', company: 'Dup Visitor QAC', contact: 'Same Person QAC', sameMobileAs: 'DUP1' },
  };
  for (const [key, d] of Object.entries(defs)) {
    const mobile = d.sameMobileAs ? S[d.sameMobileAs].mobile : newMobile();
    const en = await capture(d.who, {
      exhibition_id: EX[d.ex], company_name: d.company, contact_name: d.contact,
      mobile: d.format ? d.format(mobile) : mobile, email: d.email || '', notes: d.notes || '',
      scan_method: d.scan, products: d.products,
    });
    if (d.status !== 'new') await setStatus(en.id, d.status);
    if (d.at) await db.run('UPDATE enquiries SET created_at = ? WHERE id = ?', [stamp(d.at), en.id]);
    S[key] = { ...d, id: en.id, code: en.enquiry_code, mobile };
  }
  // Each capture queues its welcome (skipped here: WhatsApp and email are off in tests). Let those
  // settle, then give A, B and D the results a real send would have left.
  const ids = Object.values(S).map((s) => s.id);
  for (let i = 0; i < 100; i += 1) {
    const rows = await db.query(`SELECT wa_status, email_status FROM enquiries WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    if (rows.every((r) => r.wa_status && r.wa_status !== 'pending' && r.email_status && r.email_status !== 'pending')) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  await db.run("UPDATE enquiries SET wa_status = 'failed', wa_error = '(#131026) Message undeliverable' WHERE id = ?", [S.A.id]);
  await db.run("UPDATE enquiries SET wa_status = 'sent', wa_error = '' WHERE id = ?", [S.B.id]);
  await db.run("UPDATE enquiries SET email_status = 'read', email_error = '' WHERE id = ?", [S.D.id]);
}

async function seedDocuments() {
  DOCS.qA = await makeDocument('quotation', S.A.id);
  await stage(DOCS.qA.id, { action: 'accept' });
  DOCS.qD = await makeDocument('quotation', S.D.id);
  await stage(DOCS.qD.id, { action: 'reject', reason: 'Price too high' });
  DOCS.qJ = await makeDocument('quotation', S.J.id); // for the visitor the admin captured
  // A proforma made 40 days ago and paid in full two days ago (no other document is dated that day),
  // and one made today and half paid today.
  DOCS.pG = await makeDocument('proforma', S.G.id);
  await db.run('UPDATE sales_documents SET created_at = ? WHERE id = ?', [stamp(Date.now() - 40 * DAY), DOCS.pG.id]);
  await pay(DOCS.pG.id, DOCS.pG.totals.grand, istDay(Date.now() - 2 * DAY));
  DOCS.pB = await makeDocument('proforma', S.B.id);
  await pay(DOCS.pB.id, Math.round(DOCS.pB.totals.grand / 2));
}

test.before(async () => {
  if (EXTERNAL) return;
  base = await qa.start();
  c = qa.client(base);
  db = require('../../server/db'); // the throwaway database the app above is using
  tok.admin = await c.admin();
  for (const u of ['rahul', 'priya', 'arjun', 'neha']) tok[u] = await c.rep(u);
  for (const k of Object.keys(tok)) {
    const me = (await c.api('GET', '/api/auth/me', { token: tok[k] })).body.user;
    U[k] = me.id;
    NAME[k] = me.name;
  }
  const exs = (await c.api('GET', '/api/exhibitions', { token: tok.admin })).body.exhibitions;
  EX.indtech = exs.find((e) => /IND-TECH/i.test(e.name)).id;
  EX.auto = exs.find((e) => /Automation/i.test(e.name)).id;
  EX.names = Object.fromEntries(exs.map((e) => [e.id, e.name]));
  PROD = (await c.api('GET', '/api/products', { token: tok.admin })).body.products
    .filter((p) => p.is_active).map((p) => ({ id: p.id, name: p.name, category: p.category_name || 'Uncategorized' }));
  assert.ok(PROD.length >= 8, 'the demo catalog has eight products');
  await seedVisitors();
  await seedDocuments();
  if (qa.browserExe) browser = await qa.launchBrowser();
});
test.after(async () => {
  if (browser) await browser.close();
  fs.rmSync(DOWNLOADS, { recursive: true, force: true });
  await qa.stop();
});

// ---------------------------------------------------------------- browser helpers
async function openAdmin({ width = 1440, height = 900, at = '' } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, timezoneId: 'Asia/Kolkata', acceptDownloads: true });
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('dialog', (d) => d.dismiss().catch(() => {}));
  // idle(): resolves once no API call (other than the live inbox stream) has run for 200 ms.
  const pending = new Set();
  page.on('request', (r) => { if (r.url().includes('/api/') && !r.url().includes('/api/inbox/stream')) pending.add(r); });
  page.on('requestfinished', (r) => pending.delete(r));
  page.on('requestfailed', (r) => pending.delete(r));
  page.idle = async (max = 10000) => {
    const start = Date.now();
    let quietSince = 0;
    while (Date.now() - start < max) {
      await page.waitForTimeout(50);
      if (pending.size) quietSince = 0;
      else if (!quietSince) quietSince = Date.now();
      else if (Date.now() - quietSince >= 200) return;
    }
  };
  await page.goto(`${base}/admin`);
  await page.fill('#adminUsername', 'admin');
  await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
  await page.click('#adminLoginBtn');
  await page.waitForSelector('#adminWorkspace:not(.hidden)');
  await page.idle();
  if (at) {
    await page.goto(base + at);
    await page.waitForSelector('#adminWorkspace:not(.hidden)');
    await page.idle();
  }
  return page;
}
async function withAdmin(opts, fn) {
  const page = await openAdmin(opts);
  try {
    await fn(page);
  } finally {
    await page.context().close();
  }
}

const isList = (r) => { const u = new URL(r.url()); return u.pathname === '/api/enquiries' && u.searchParams.has('page'); };
const isDash = (r) => new URL(r.url()).pathname === '/api/reports/dashboard';
const isAnalytics = (r) => new URL(r.url()).pathname === '/api/reports/analytics';
// Runs an action and waits for the data it loads (if it loads any) and for the page to settle.
async function after(page, isWanted, action, timeout = 8000) {
  const res = page.waitForResponse(isWanted, { timeout }).catch(() => null);
  await action();
  await res;
  await page.idle();
}
const listChange = (page, action) => after(page, isList, action);
const dashChange = (page, action) => after(page, isDash, action);
const reportChange = (page, action) => after(page, isAnalytics, action, 4000); // Reports reuse figures they already have

const FILTER_IDS = ['enqFilterSearch', 'enqFilterSalesperson', 'enqFilterProduct', 'enqFilterExhibition', 'enqFilterWelcome', 'enqFilterStatus', 'enqFilterScan', 'enqFilterFrom', 'enqFilterTo'];
const filtersOf = (page) => page.evaluate((ids) => Object.fromEntries(ids.map((id) => [id, document.getElementById(id).value]).filter(([, v]) => v)), FILTER_IDS);
const countOf = async (page) => num(await page.textContent('#enqResultCountBadge'));
const codesOf = (page) => page.$$eval('#enquiriesTableBody tr[data-row-id]', (rows) => rows.map((r) => r.cells[0].querySelector('strong').textContent.trim()));
const statusesOf = (page) => page.$$eval('#enquiriesTableBody tr[data-row-id]', (rows) => rows.map((r) => r.cells[7].innerText.trim().toLowerCase()));
const activeChip = (page) => page.$eval('#enqQuickChips .filter-chip.active', (e) => e.dataset.chip).catch(() => null);
const waitToast = (page, re) => page.waitForFunction((src) => new RegExp(src, 'i').test(document.getElementById('toastContainer')?.textContent || ''), re.source, { timeout: 10000 });
const drawerOpen = (page) => page.evaluate(() => Boolean(document.querySelector('#drawerBackdrop.open')));
// Closed, and the address no longer names the enquiry (closing steps back in the browser history).
const waitDrawerClosed = (page) => page.waitForFunction(() => !document.querySelector('#drawerBackdrop.open') && !location.search.includes('enquiry='), null, { timeout: 5000 });
const overflowX = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const leaveArmed = (page) => page.evaluate(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; });

async function dashReady(page) {
  await page.waitForSelector('#view-dashboard:not(.hidden) #dashCaptureChart .donut');
  await page.idle();
}
async function toEnquiries(page) {
  await listChange(page, () => page.click('.side-link[data-view="enquiries"]'));
  await page.waitForSelector('#view-enquiries:not(.hidden) #enquiriesTableBody tr');
}
async function search(page, q) {
  const want = q.trim();
  const res = page.waitForResponse((r) => isList(r) && (new URL(r.url()).searchParams.get('search') || '') === want, { timeout: 8000 }).catch(() => null);
  await page.fill('#enqFilterSearch', q);
  await res;
  await page.idle();
}
async function openDrawer(page, id) {
  await page.goto(`${base}/admin/enquiries?enquiry=${id}`);
  await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm');
  await page.idle();
}
async function openReports(page, tab) {
  await page.goto(`${base}/admin/reports/${tab}`);
  await page.waitForSelector(`#repPanel-${tab}:not(.hidden)`);
  await page.waitForSelector('#repEnqKpis .kpi-card', { state: 'attached' });
  await page.idle();
}
const tile = (page, box, i) => page.$eval(`${box} [data-kpi="${i}"]`, (e) => ({
  clickable: e.tagName === 'BUTTON',
  label: e.querySelector('.kpi-label').textContent.trim(),
  value: e.querySelector('.kpi-value').textContent.trim(),
  hint: e.querySelector('.kpi-hint').textContent.trim(),
}));
async function download(page, selector) {
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }), page.click(selector)]);
  const file = path.join(DOWNLOADS, `${Date.now()}-${dl.suggestedFilename()}`);
  await dl.saveAs(file);
  return { file, name: dl.suggestedFilename() };
}
async function readWorkbook(file) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  return wb.worksheets.map((ws) => {
    const values = ws.getSheetValues().filter(Boolean).map((r) => r.slice(1));
    return { name: ws.name, autoFilter: ws.autoFilter, header: values[0] || [], rows: values.slice(1) };
  });
}
// The guard that asks before unsaved edits are thrown away: answer "Keep editing".
async function keepEditing(page, how) {
  await page.waitForSelector('.unsaved-layer', { timeout: 4000 }).catch(() => { throw new Error(`${how}: no "Leave without saving?" prompt`); });
  assert.match(await page.textContent('.unsaved-layer'), /Leave without saving\?/, how);
  await page.click('.unsaved-layer [data-keep]');
  await page.waitForSelector('.unsaved-layer', { state: 'detached' });
  assert.ok(await drawerOpen(page), `${how}: the drawer stays open after "Keep editing"`);
}
// Clicks the middle of a donut slice (slices start at 12 o'clock and go clockwise).
async function clickFirstSlice(page, box, share) {
  const r = await page.$eval(`${box} svg.donut`, (s) => { const b = s.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width }; });
  const k = r.w / 140;
  const a = Math.PI * share;
  await page.mouse.click(r.x + (70 + 54 * Math.sin(a)) * k, r.y + (70 - 54 * Math.cos(a)) * k);
}

// =================================================================== DASHBOARD

uiTest('CRM01 Dashboard: tiles, capture donut, 14-day chart and Latest visitors match the records (1440, 1920 and 1180 wide)', async () => {
  const today = istDay(); // the dashboard's "today" is the India day (CRM32 covers 00:00-05:30)
  const want = {
    total: await apiTotal(),
    today: await apiTotal(`dateFrom=${today}&dateTo=${today}`),
    failed: await apiTotal('welcomeStatus=failed'),
    qr: await apiTotal('scanMethod=qr'),
    ocr: await apiTotal('scanMethod=ocr'),
    manual: await apiTotal('scanMethod=manual'),
  };
  const dash = (await c.api('GET', '/api/reports/dashboard', { token: tok.admin })).body;
  for (const [width, height] of [[1440, 900], [1920, 1080], [1180, 820]]) {
    await withAdmin({ width, height }, async (page) => {
      await dashReady(page);
      await page.waitForSelector('#dashRecentTableBody tr');
      const at = `${width} wide`;
      const text = (sel) => page.textContent(sel);
      assert.equal(num(await text('#kpiTotalEnquiries')), want.total, `${at}: Total enquiries`);
      assert.equal(num(await text('#kpiTodayEnquiries')), want.today, `${at}: Today`);
      assert.equal(num(await text('#kpiWelcomeFailed')), want.failed, `${at}: Needs attention (welcome not delivered)`);
      assert.equal(num(await text('#kpiOpenConversations')), dash.kpis.openConversations, `${at}: Open conversations`);
      assert.equal(num(await text('#dashCaptureChart .donut-total')), want.total, `${at}: donut total`);
      for (const k of ['qr', 'ocr', 'manual']) {
        assert.equal(num(await text(`#dashCaptureChart button[data-pick="${k}"] .donut-num`)), want[k], `${at}: donut ${k}`);
      }
      const cols = await page.$$eval('#dashDailyChart .col', (els) => els.map((e) => [e.dataset.day, Number(e.querySelector('.col-val').textContent || 0)]));
      assert.equal(cols.length, 14, '14 days');
      assert.equal(cols[13][0], today, 'the chart ends today');
      assert.equal(num(await text('#dashDailyChart .cols-summary strong')), cols.reduce((n, [, v]) => n + v, 0), 'the chart total');
      if (width === 1440) {
        for (const [day, n] of cols) assert.equal(n, await apiTotal(`dateFrom=${day}&dateTo=${day}`), `column ${day}`);
      }
      const recent = await page.$$eval('#dashRecentTableBody tr', (rows) => rows.map((r) => r.cells[0].innerText.trim()));
      assert.deepEqual(recent, dash.recentEnquiries.map((e) => e.enquiry_code), 'Latest visitors');
      const times = dash.recentEnquiries.map((e) => e.created_at);
      assert.deepEqual([...times].sort().reverse(), times, 'Latest visitors: newest first');
      assert.equal(await overflowX(page), 0, `${at}: no sideways scroll`);
      assert.deepEqual(page.errors, []);
    });
  }
});

uiTest('CRM02 Dashboard: each tile, donut slice and day column opens Enquiries filtered to the same number', async () => {
  await withAdmin({}, async (page) => {
    await dashReady(page);
    const today = istDay(); // the Today tile counts the India day
    const drill = async (label, click, filters) => {
      await page.click('.side-link[data-view="dashboard"]');
      await dashReady(page);
      const shown = await click.shown();
      await listChange(page, click.go);
      await page.waitForSelector('#view-enquiries:not(.hidden)');
      assert.equal(new URL(page.url()).pathname, '/admin/enquiries', `${label}: opens Enquiries`);
      assert.deepEqual(await filtersOf(page), filters, `${label}: filters`);
      assert.equal(await countOf(page), shown, `${label}: the list has the number the dashboard showed`);
    };
    const kpi = (card, value) => ({ go: () => page.click(card), shown: async () => num(await page.textContent(value)) });
    await drill('Total enquiries', kpi('#kpiCardTotal', '#kpiTotalEnquiries'), {});
    await drill('Today', kpi('#kpiCardToday', '#kpiTodayEnquiries'), { enqFilterFrom: today, enqFilterTo: today });
    await drill('Needs attention', kpi('#kpiCardWelcomeFailed', '#kpiWelcomeFailed'), { enqFilterWelcome: 'failed' });
    for (const k of ['qr', 'ocr', 'manual']) {
      await drill(`donut legend ${k}`, kpi(`#dashCaptureChart button[data-pick="${k}"]`, `#dashCaptureChart button[data-pick="${k}"] .donut-num`), { enqFilterScan: k });
    }
    await drill('donut slice (QR)', {
      shown: async () => num(await page.textContent('#dashCaptureChart button[data-pick="qr"] .donut-num')),
      go: async () => {
        const qr = num(await page.textContent('#dashCaptureChart button[data-pick="qr"] .donut-num'));
        const total = num(await page.textContent('#dashCaptureChart .donut-total'));
        await clickFirstSlice(page, '#dashCaptureChart', qr / total);
      },
    }, { enqFilterScan: 'qr' });
    // The busiest day in the 14-day chart.
    await page.click('.side-link[data-view="dashboard"]');
    await dashReady(page);
    const [day] = await page.$$eval('#dashDailyChart .col', (els) => els.map((e) => [e.dataset.day, Number(e.querySelector('.col-val').textContent || 0)]).sort((a, b) => b[1] - a[1])[0]);
    await drill(`day column ${day}`, kpi(`#dashDailyChart .col[data-day="${day}"]`, `#dashDailyChart .col[data-day="${day}"] .col-val`), { enqFilterFrom: day, enqFilterTo: day });
    // Open conversations opens the inbox.
    await page.click('.side-link[data-view="dashboard"]');
    await dashReady(page);
    await page.click('#kpiCardConversations');
    await page.waitForURL(/\/admin\/conversations\//);
    assert.deepEqual(page.errors, []);
  });
});

uiTest('CRM03 Dashboard: the exhibition and date filters narrow every tile, carry into Enquiries and survive Back; Clear resets', async () => {
  await withAdmin({}, async (page) => {
    await dashReady(page);
    const today = istDay(); // the Today tile and the date filters are India days
    const tiles = async () => ({ total: num(await page.textContent('#kpiTotalEnquiries')), today: num(await page.textContent('#kpiTodayEnquiries')), donut: num(await page.textContent('#dashCaptureChart .donut-total')) });
    await dashChange(page, () => page.selectOption('#dashExhibitionFilter', String(EX.auto)));
    const exOnly = `exhibitionId=${EX.auto}`;
    assert.deepEqual(await tiles(), { total: await apiTotal(exOnly), today: await apiTotal(`${exOnly}&dateFrom=${today}&dateTo=${today}`), donut: await apiTotal(exOnly) });
    await listChange(page, () => page.click('#kpiCardTotal'));
    assert.deepEqual(await filtersOf(page), { enqFilterExhibition: String(EX.auto) });
    assert.equal(await countOf(page), await apiTotal(exOnly));
    await page.goBack();
    await dashReady(page);
    assert.equal(await page.inputValue('#dashExhibitionFilter'), String(EX.auto), 'Back returns to the dashboard with its filter');

    const from = `${today.slice(0, 8)}01`;
    await dashChange(page, () => page.fill('#dashDateFrom', from));
    await dashChange(page, () => page.fill('#dashDateTo', today));
    const qs = `${exOnly}&dateFrom=${from}&dateTo=${today}`;
    assert.equal((await tiles()).total, await apiTotal(qs), 'exhibition + this month');
    await listChange(page, () => page.click('#kpiCardTotal'));
    assert.deepEqual(await filtersOf(page), { enqFilterExhibition: String(EX.auto), enqFilterFrom: from, enqFilterTo: today });
    assert.equal(await countOf(page), await apiTotal(qs));
    await page.goBack();
    await dashReady(page);

    await dashChange(page, () => page.click('#dashResetFilterBtn'));
    assert.deepEqual([await page.inputValue('#dashExhibitionFilter'), await page.inputValue('#dashDateFrom'), await page.inputValue('#dashDateTo')], ['', '', '']);
    assert.equal((await tiles()).total, await apiTotal());
  });
});

// Dashboard "Export Excel" sends the dashboard's exhibition and dates, so the file holds what the tiles count.
uiTest('CRM04 Dashboard: Export Excel exports what the dashboard is showing', async () => {
  await withAdmin({}, async (page) => {
    await dashReady(page);
    await dashChange(page, () => page.selectOption('#dashExhibitionFilter', String(EX.auto)));
    const shown = num(await page.textContent('#kpiTotalEnquiries'));
    const [sheet] = await readWorkbook((await download(page, '#qaExportExcelBtn')).file);
    assert.equal(sheet.rows.length, shown, `the Total tile says ${shown} for this exhibition, the file has ${sheet.rows.length} rows`);
  });
});

// A "Latest visitors" row on the dashboard opens that enquiry (by click, or Enter on the row).
uiTest('CRM05 Dashboard: a Latest visitors row opens that enquiry', async () => {
  await withAdmin({}, async (page) => {
    await dashReady(page);
    const code = (await page.textContent('#dashRecentTableBody tr:first-child td:first-child')).trim();
    await page.click('#dashRecentTableBody tr:first-child td:nth-child(2)');
    await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm', { timeout: 4000 }).catch(() => {});
    assert.ok(await drawerOpen(page), `clicking ${code} in Latest visitors does nothing`);
    assert.equal(await page.textContent('#drawerTitle'), `Enquiry ${code}`);
  });
});

// "All enquiries" on the dashboard (and the sidebar's Enquiries link) clear the filters an earlier
// tile set; a tile still sets its own.
uiTest('CRM06 Dashboard: "All enquiries" shows all enquiries even after a tile was clicked', async () => {
  await withAdmin({}, async (page) => {
    await dashReady(page);
    await listChange(page, () => page.click('#kpiCardWelcomeFailed'));
    assert.deepEqual(await filtersOf(page), { enqFilterWelcome: 'failed' });
    await page.click('.side-link[data-view="dashboard"]');
    await dashReady(page);
    await listChange(page, () => page.click('#view-dashboard button:has-text("All enquiries")'));
    assert.deepEqual(await filtersOf(page), {}, 'filters left over from the earlier tile');
    assert.equal(await countOf(page), await apiTotal());
  });
});

uiTest('CRM07 Dashboard: quick actions open their forms (Save off until typed, Escape closes, asks before dropping typing); "Full reports" opens Reports', async () => {
  await withAdmin({}, async (page) => {
    await dashReady(page);
    const save = '#modalBackdrop.open button[type="submit"]';
    for (const [btn, title] of [['#qaAddSalespersonBtn', /salesperson/i], ['#qaAddProductBtn', /product/i], ['#qaAddExhibitionBtn', /exhibition/i]]) {
      await page.click(btn);
      await page.waitForSelector('#modalBackdrop.open');
      await page.idle();
      assert.match(await page.textContent('#modalTitle'), title);
      assert.ok(await page.isDisabled(save), `${btn}: Save is off before anything is typed`);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('#modalBackdrop.open'));
      await page.click(btn);
      await page.waitForSelector('#modalBackdrop.open');
      await page.idle();
      await page.locator('#modalBackdrop.open input[type="text"]').first().fill('Quick QA typed');
      assert.ok(await page.isEnabled(save), `${btn}: Save turns on`);
      await page.keyboard.press('Escape');
      await page.waitForSelector('.unsaved-layer');
      await page.click('.unsaved-layer [data-leave]');
      await page.waitForFunction(() => !document.querySelector('#modalBackdrop.open'));
    }
    await page.click('#view-dashboard button:has-text("Full reports")');
    await page.waitForSelector('#view-reports:not(.hidden)');
    assert.equal(new URL(page.url()).pathname, '/admin/reports/sales');
    await page.goBack();
    await dashReady(page);
    assert.equal(new URL(page.url()).pathname, '/admin');
    assert.deepEqual(page.errors, []);
  });
});

// =================================================================== ENQUIRIES LIST

uiTest('CRM10 Enquiries: search finds a visitor by name, company, email, enquiry ID and phone in any format', async () => {
  await withAdmin({}, async (page) => {
    await toEnquiries(page);
    const total = await countOf(page);
    const m = S.A.mobile;
    const c2 = S.C.mobile;
    const cases = [
      [S.A.contact, S.A.code], [S.A.company.toLowerCase(), S.A.code], [S.A.email, S.A.code],
      [S.A.code, S.A.code], [S.A.code.toLowerCase(), S.A.code],
      [`${m.slice(0, 5)} ${m.slice(5)}`, S.A.code], [`+91 ${m}`, S.A.code], [m, S.A.code],
      [`+91-${m.slice(0, 5)}-${m.slice(5)}`, S.A.code], [`0${m}`, S.A.code],
      [`${c2.slice(0, 5)} ${c2.slice(5)}`, S.C.code], [`+91${c2}`, S.C.code],
    ];
    for (const [q, code] of cases) {
      await search(page, q);
      assert.deepEqual(await codesOf(page), [code], `search "${q}"`);
      assert.equal(await page.textContent('#enqResultCountBadge'), '1 result', `search "${q}": count`);
    }
    await search(page, m.slice(-5));
    assert.ok((await codesOf(page)).includes(S.A.code), 'the last five digits of the mobile');
    for (const row of (await apiList(`search=${m.slice(-5)}`)).rows) assert.ok(digits(`${row.mobile} ${row.whatsapp_number}`).includes(m.slice(-5)));

    await search(page, 'zzz no such visitor');
    assert.equal(await countOf(page), 0);
    assert.match(await page.textContent('#enquiriesTableBody'), /No enquiries match your active filters/);
    for (const q of ['%', '_']) {
      await search(page, q);
      assert.ok(await countOf(page) < total, `"${q}" is searched for literally, not as a wildcard`);
    }
    await search(page, '');
    assert.equal(await countOf(page), total, 'clearing the search shows everything again');
    assert.deepEqual(page.errors, []);
  });
});

uiTest('CRM11 Enquiries: every filter alone and combined matches the API; quick chips; Clear; empty state', async () => {
  await withAdmin({}, async (page) => {
    await toEnquiries(page);
    // The first page of the list, as the list asks for it (newest first, 15 a page).
    const check = async (label, qs) => {
      const want = await apiList(`${qs}&sortBy=created_at&sortDir=DESC&page=1`, 15);
      assert.equal(await countOf(page), want.total, `${label}: count`);
      assert.deepEqual(await codesOf(page), want.codes, `${label}: rows`);
      return want;
    };
    const single = [
      ['salesperson', 'enqFilterSalesperson', String(U.rahul), `salespersonId=${U.rahul}`],
      ['product', 'enqFilterProduct', String(PROD[0].id), `productId=${PROD[0].id}`],
      ['exhibition', 'enqFilterExhibition', String(EX.auto), `exhibitionId=${EX.auto}`],
      ['status', 'enqFilterStatus', 'qualified', 'status=qualified'],
      ['welcome not delivered', 'enqFilterWelcome', 'failed', 'welcomeStatus=failed'],
      ['welcome sent', 'enqFilterWelcome', 'sent,delivered,read', 'welcomeStatus=sent,delivered,read'],
      ['welcome read', 'enqFilterWelcome', 'read', 'welcomeStatus=read'],
      ['capture QR', 'enqFilterScan', 'qr', 'scanMethod=qr'],
      ['capture card photo', 'enqFilterScan', 'ocr', 'scanMethod=ocr'],
      ['capture typed', 'enqFilterScan', 'manual', 'scanMethod=manual'],
    ];
    const mustInclude = { 'welcome not delivered': S.A.code, 'welcome sent': S.B.code, 'welcome read': S.D.code };
    for (const [label, id, value, qs] of single) {
      await listChange(page, () => page.selectOption(`#${id}`, value));
      assert.deepEqual(await filtersOf(page), { [id]: value }, `${label}: only this filter is set`);
      const want = await check(label, qs);
      if (mustInclude[label]) assert.ok(want.codes.includes(mustInclude[label]), label);
      await listChange(page, () => page.selectOption(`#${id}`, ''));
    }
    // Dates: a range that holds F (captured 15 days ago).
    const from = utcDay(Date.now() - 20 * DAY);
    const to = utcDay(Date.now() - 10 * DAY);
    await listChange(page, () => page.fill('#enqFilterFrom', from));
    await listChange(page, () => page.fill('#enqFilterTo', to));
    assert.ok((await check('date range', `dateFrom=${from}&dateTo=${to}`)).codes.includes(S.F.code));
    await listChange(page, () => page.click('#resetEnqFiltersBtn'));

    // Combined.
    await listChange(page, () => page.selectOption('#enqFilterSalesperson', String(U.rahul)));
    await listChange(page, () => page.selectOption('#enqFilterExhibition', String(EX.indtech)));
    await listChange(page, () => page.selectOption('#enqFilterScan', 'qr'));
    const combo = await check('Rahul + IND-TECH + QR', `salespersonId=${U.rahul}&exhibitionId=${EX.indtech}&scanMethod=qr`);
    for (const k of ['A', 'G', 'K']) assert.ok(combo.codes.includes(S[k].code), `combined filters: ${k}`);
    await listChange(page, () => page.selectOption('#enqFilterStatus', 'qualified'));
    assert.ok((await check('… + Qualified', `salespersonId=${U.rahul}&exhibitionId=${EX.indtech}&scanMethod=qr&status=qualified`)).codes.includes(S.A.code));

    // Nothing matches: Priya does not work the Automation summit.
    await listChange(page, () => page.click('#resetEnqFiltersBtn'));
    await listChange(page, () => page.selectOption('#enqFilterSalesperson', String(U.priya)));
    await listChange(page, () => page.selectOption('#enqFilterExhibition', String(EX.auto)));
    assert.equal(await countOf(page), 0);
    assert.match(await page.textContent('#enquiriesTableBody'), /No enquiries match your active filters/);
    assert.match(await page.textContent('#enqPaginationInfo'), /\(0 total\)/);

    // Clear empties every filter and shows everything.
    await listChange(page, () => page.click('#resetEnqFiltersBtn'));
    assert.deepEqual(await filtersOf(page), {});
    assert.equal(await countOf(page), await apiTotal());
    assert.equal(await activeChip(page), 'all');

    // Quick chips.
    for (const chip of ['today', 'new', 'qualified', 'all']) {
      await listChange(page, () => page.click(`#enqQuickChips [data-chip="${chip}"]`));
      const qs = { today: `dateFrom=${istDay()}&dateTo=${istDay()}`, new: 'status=new', qualified: 'status=qualified', all: '' }[chip];
      assert.equal(await countOf(page), await apiTotal(qs), `chip ${chip}`);
      assert.equal(await activeChip(page), chip);
    }
    assert.deepEqual(page.errors, []);
  });
});

// The welcome filter goes by each visitor's best result across WhatsApp and email, so "Not sent"
// means neither channel got the welcome through.
uiTest('CRM12 Enquiries: the "Not sent" welcome filter leaves out visitors who got the welcome', async () => {
  await withAdmin({}, async (page) => {
    await toEnquiries(page);
    await listChange(page, () => page.selectOption('#enqFilterWelcome', 'skipped,not_sent'));
    const notSent = await countOf(page);
    const sent = await apiTotal('welcomeStatus=sent,delivered,read');
    const all = await apiTotal();
    await search(page, S.B.code);
    assert.equal(await countOf(page), 0, `${S.B.code} got the WhatsApp welcome but is listed under "Not sent"`);
    assert.ok(sent + notSent <= all, `"Sent" (${sent}) + "Not sent" (${notSent}) > all enquiries (${all})`);
  });
});

// The quick chips and the filters always agree: a chip sets the Status dropdown and dates, and the
// lit chip follows the filters ("Today" goes out once the From date is changed by hand).
uiTest('CRM13 Enquiries: a highlighted quick chip always describes the list', async () => {
  await withAdmin({}, async (page) => {
    await toEnquiries(page);
    await listChange(page, () => page.selectOption('#enqFilterStatus', 'qualified'));
    await listChange(page, () => page.click('#enqQuickChips [data-chip="new"]'));
    const shown = [...new Set(await statusesOf(page))];
    assert.equal(await activeChip(page), 'new');
    assert.deepEqual(shown, ['new'], `the "New" chip is highlighted but the list shows: ${shown.join(', ')}`);
    await listChange(page, () => page.click('#resetEnqFiltersBtn'));
    await listChange(page, () => page.click('#enqQuickChips [data-chip="today"]'));
    await listChange(page, () => page.fill('#enqFilterFrom', utcDay(Date.now() - 30 * DAY)));
    assert.notEqual(await activeChip(page), 'today', '"Today" stays highlighted for a 30-day range');
  });
});

uiTest('CRM14 Enquiries: every sortable column sorts both ways exactly like the API and says so (aria-sort)', async () => {
  await withAdmin({}, async (page) => {
    await toEnquiries(page);
    const cols = await page.$$eval('#enquiriesTable thead .sort-btn[data-sort]', (b) => b.map((x) => x.dataset.sort));
    assert.deepEqual([...cols].sort(), ['company_name', 'contact_name', 'enquiry_code', 'exhibition_name', 'products_count', 'salesperson_name', 'status', 'wa_status']);
    for (const col of cols) {
      for (const dir of ['ASC', 'DESC']) {
        await listChange(page, () => page.click(`#enquiriesTable thead .sort-btn[data-sort="${col}"]`));
        const want = await apiList(`sortBy=${col}&sortDir=${dir}&page=1`, 15);
        assert.deepEqual(await codesOf(page), want.codes, `${col} ${dir}`);
        const aria = await page.$eval(`#enquiriesTable thead .sort-btn[data-sort="${col}"]`, (b) => b.closest('th').getAttribute('aria-sort'));
        assert.equal(aria, dir === 'ASC' ? 'ascending' : 'descending', `${col} ${dir}: aria-sort`);
      }
    }
    await listChange(page, () => page.click('#enquiriesTable thead .sort-btn[data-sort="company_name"]'));
    const asc = await page.$$eval('#enquiriesTableBody tr[data-row-id]', (rows) => rows.map((r) => r.cells[1].querySelector('strong').textContent));
    assert.ok(asc.length > 0);
    assert.deepEqual(asc, [...asc].sort(), 'Company A to Z');
  });
});

uiTest('CRM15 Enquiries: 15 a page with Previous / Next, page size 30, result count; a new filter goes back to page 1', async () => {
  await withAdmin({}, async (page) => {
    await toEnquiries(page);
    const total = await apiTotal();
    assert.ok(total > 15 && total <= 30, `this check needs 16-30 enquiries (has ${total})`);
    const pages = (size) => Math.ceil(total / size);
    assert.equal(await page.textContent('#enqResultCountBadge'), `${total} results`);
    assert.equal(await page.textContent('#enqPaginationInfo'), `Page 1 of ${pages(15)} (${total} total)`);
    assert.equal((await codesOf(page)).length, 15);
    assert.ok(await page.isDisabled('#enqPrevPageBtn'));
    assert.ok(await page.isEnabled('#enqNextPageBtn'));
    const first = await codesOf(page);
    await listChange(page, () => page.click('#enqNextPageBtn'));
    assert.equal(await page.textContent('#enqPaginationInfo'), `Page 2 of ${pages(15)} (${total} total)`);
    const second = await codesOf(page);
    assert.equal(second.length, total - 15);
    assert.equal(new Set([...first, ...second]).size, total, 'pages 1 and 2 together list every enquiry once');
    assert.ok(await page.isEnabled('#enqPrevPageBtn'));
    assert.ok(await page.isDisabled('#enqNextPageBtn'));
    await listChange(page, () => page.click('#enqPrevPageBtn'));
    assert.deepEqual(await codesOf(page), first);
    await listChange(page, () => page.selectOption('#enqPageSizeSelect', '30'));
    assert.equal(await page.textContent('#enqPaginationInfo'), `Page 1 of 1 (${total} total)`);
    assert.equal((await codesOf(page)).length, total);
    await listChange(page, () => page.selectOption('#enqPageSizeSelect', '15'));
    await listChange(page, () => page.click('#enqNextPageBtn'));
    await listChange(page, () => page.selectOption('#enqFilterExhibition', String(EX.indtech)));
    assert.match(await page.textContent('#enqPaginationInfo'), /^Page 1 of /, 'a new filter starts again at page 1');
    assert.equal(await countOf(page), await apiTotal(`exhibitionId=${EX.indtech}`));
  });
});

uiTest('CRM16 Enquiries: Excel and CSV exports hold exactly the filtered visitors, with matching details', async () => {
  await withAdmin({}, async (page) => {
    await toEnquiries(page);
    await listChange(page, () => page.selectOption('#enqFilterExhibition', String(EX.indtech)));
    await listChange(page, () => page.selectOption('#enqFilterStatus', 'qualified'));
    const want = await apiList(`exhibitionId=${EX.indtech}&status=qualified`);
    assert.equal(await countOf(page), want.total);
    const xl = await download(page, '#exportEnquiriesExcelBtn');
    assert.match(xl.name, /^exhibition-enquiries-\d{4}-\d{2}-\d{2}\.xlsx$/);
    const [sheet] = await readWorkbook(xl.file);
    assert.deepEqual(sheet.header, ['Enquiry ID', 'Date & Time', 'Exhibition', 'Salesperson', 'Company Name', 'Contact Person', 'Designation', 'Mobile / WhatsApp', 'Email', 'Website', 'Address / Location', 'Selected Products', 'Scan Method', 'WhatsApp welcome', 'Email welcome', 'Lead Status', 'Notes']);
    assert.deepEqual(sheet.rows.map((r) => r[0]).sort(), [...want.codes].sort(), 'the same visitors as the list');
    const col = (name) => sheet.header.indexOf(name);
    for (const en of want.rows) {
      const row = sheet.rows.find((r) => r[0] === en.enquiry_code);
      assert.equal(row[col('Exhibition')], en.exhibition_name);
      assert.equal(row[col('Salesperson')], en.salesperson_name);
      assert.equal(row[col('Company Name')], en.company_name);
      assert.equal(row[col('Contact Person')], en.contact_name);
      // The cell holds the mobile, then the WhatsApp number when it is a different one.
      assert.ok(digits(row[col('Mobile / WhatsApp')]).startsWith(digits(en.mobile)), `${en.enquiry_code}: mobile in "${row[col('Mobile / WhatsApp')]}"`);
      assert.equal(String(row[col('Lead Status')]).toLowerCase(), en.status);
      // The capture method in words, as the Enquiries filter names it.
      assert.equal(row[col('Scan Method')], ({ qr: 'QR scan', ocr: 'Card photo (OCR)', manual: 'Typed by hand' })[en.scan_method]);
    }
    const csv = await download(page, '#exportEnquiriesCsvBtn');
    assert.match(csv.name, /\.csv$/);
    const lines = fs.readFileSync(csv.file, 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/);
    assert.equal(lines.length - 1, want.total, 'CSV rows');
    assert.deepEqual(lines.slice(1).map((l) => l.split(',')[0].replace(/"/g, '')).sort(), [...want.codes].sort());
  });
});

// Both exports send the list's sort (sortBy/sortDir, like GET /api/enquiries), so the file is in the
// order shown on screen; the filter arrows cover every column (A1:Q1).
uiTest('CRM16b Enquiries: the Excel file is in the order shown on screen and every column can be filtered', async () => {
  await withAdmin({}, async (page) => {
    await toEnquiries(page);
    await listChange(page, () => page.selectOption('#enqFilterExhibition', String(EX.indtech)));
    await listChange(page, () => page.click('#enquiriesTable thead .sort-btn[data-sort="company_name"]'));
    await listChange(page, () => page.selectOption('#enqPageSizeSelect', '30'));
    const onScreen = await codesOf(page);
    const [sheet] = await readWorkbook((await download(page, '#exportEnquiriesExcelBtn')).file);
    assert.deepEqual(sheet.rows.map((r) => r[0]), onScreen, 'sorted by company on screen, by date in the file');
    assert.equal(sheet.autoFilter, `A1:${String.fromCharCode(64 + sheet.header.length)}1`);
  });
});

// The Enquiries filters, search, sort and page live in the address (replaced as they change, as
// ?enquiry= is), so a refresh shows the same list.
uiTest('CRM17a Enquiries: refresh keeps the filters and the search', async () => {
  await withAdmin({}, async (page) => {
    await toEnquiries(page);
    await listChange(page, () => page.selectOption('#enqFilterExhibition', String(EX.auto)));
    await search(page, 'QAC');
    const before = await countOf(page);
    await page.reload();
    await page.waitForSelector('#view-enquiries:not(.hidden) #enquiriesTableBody tr');
    await page.idle();
    assert.deepEqual(await filtersOf(page), { enqFilterExhibition: String(EX.auto), enqFilterSearch: 'QAC' }, 'filters after refresh');
    assert.equal(await countOf(page), before);
  });
});

// Reports keep the tab in the path and the exhibition and period in the address (replaced, not added).
uiTest('CRM17b Reports: refresh keeps the exhibition and period', async () => {
  await withAdmin({ at: '/admin/reports/enquiries' }, async (page) => {
    await page.waitForSelector('#repEnqKpis .kpi-card');
    await reportChange(page, () => page.selectOption('#repExhibitionFilter', String(EX.indtech)));
    await reportChange(page, () => page.selectOption('#repPeriod', '30d'));
    const before = (await tile(page, '#repEnqKpis', 0)).value;
    await page.reload();
    await page.waitForSelector('#repEnqKpis .kpi-card');
    await page.idle();
    assert.deepEqual([await page.inputValue('#repExhibitionFilter'), await page.inputValue('#repPeriod')], [String(EX.indtech), '30d'], 'exhibition and period after refresh');
    assert.equal((await tile(page, '#repEnqKpis', 0)).value, before);
  });
});

// The dashboard keeps its exhibition and dates in the address (replaced, not added).
uiTest('CRM17c Dashboard: refresh keeps the exhibition filter', async () => {
  await withAdmin({}, async (page) => {
    await dashReady(page);
    await dashChange(page, () => page.selectOption('#dashExhibitionFilter', String(EX.auto)));
    await page.reload();
    await dashReady(page);
    assert.equal(await page.inputValue('#dashExhibitionFilter'), String(EX.auto), 'exhibition filter after refresh');
    assert.equal(num(await page.textContent('#kpiTotalEnquiries')), await apiTotal(`exhibitionId=${EX.auto}`));
  });
});

// =================================================================== ENQUIRY DRAWER

uiTest('CRM20 Drawer: opens from a row (click or Enter) and from a link; tabs; Escape, Back, Forward and refresh behave', async () => {
  await withAdmin({}, async (page) => {
    await toEnquiries(page);
    await search(page, S.C.code);
    const row = `#enquiriesTableBody tr[data-row-id="${S.C.id}"]`;
    await page.click(`${row} td:nth-child(2)`);
    await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm');
    await page.idle();
    assert.equal(new URL(page.url()).searchParams.get('enquiry'), String(S.C.id), 'the drawer has its own address');
    assert.equal(await page.textContent('#drawerTitle'), `Enquiry ${S.C.code}`);
    assert.match(await page.textContent('#drawerSubtitle'), new RegExp(`${S.C.company} . Captured by ${NAME.priya}`));
    assert.deepEqual(await page.$$eval('.drawer-tab', (t) => t.map((x) => x.dataset.dtab)), ['overview', 'crm', 'docs', 'history']);
    for (const tab of ['crm', 'docs', 'history', 'overview']) {
      await page.click(`.drawer-tab[data-dtab="${tab}"]`);
      const shown = await page.$$eval('[id^="dtab-"]', (els) => els.filter((e) => !e.classList.contains('hidden')).map((e) => e.id));
      assert.deepEqual(shown, [`dtab-${tab}`], `tab ${tab}`);
    }
    await page.keyboard.press('Escape');
    await waitDrawerClosed(page);
    assert.equal(new URL(page.url()).searchParams.get('enquiry'), null, 'Escape closes it');

    await page.focus(row);
    await page.keyboard.press('Enter');
    await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm');
    await page.idle();
    await page.keyboard.press('Escape');
    await waitDrawerClosed(page);
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.dataset.rowId), String(S.C.id), 'focus goes back to the row');

    await page.click(`${row} td:nth-child(2)`);
    await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm');
    await page.goBack();
    await waitDrawerClosed(page);
    assert.equal(new URL(page.url()).pathname, '/admin/enquiries');
    assert.equal(new URL(page.url()).searchParams.get('enquiry'), null, 'Back closes it');
    await page.goForward();
    await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm');
    await page.reload();
    await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm');
    assert.equal(await page.textContent('#drawerTitle'), `Enquiry ${S.C.code}`, 'refresh keeps it open');

    await page.goto(`${base}/admin/enquiries?enquiry=${S.E.id}`);
    await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm');
    assert.equal(await page.textContent('#drawerTitle'), `Enquiry ${S.E.code}`, 'a link opens it over the list');
    assert.ok(await page.isVisible('#view-enquiries'));

    await page.goto(`${base}/admin/enquiries?enquiry=999999`);
    await waitToast(page, /Enquiry not found/);
    assert.equal(await drawerOpen(page), false);
    assert.equal(new URL(page.url()).search, '');
    assert.deepEqual(page.errors, []);
  });
});

uiTest('CRM21 Drawer: Save stays off until something changes; leaving unsaved edits asks first (close, Escape, outside, Back, refresh)', async () => {
  await withAdmin({}, async (page) => {
    // Opened from the list, so Back is a step inside the page. (Back from an enquiry opened straight
    // from a link leaves the page, and the browser's own "Leave site?" prompt covers that.)
    await toEnquiries(page);
    await search(page, S.EDIT.code);
    await page.click(`#enquiriesTableBody tr[data-row-id="${S.EDIT.id}"] td:nth-child(2)`);
    await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm');
    await page.idle();
    const save = '#saveEnqDetailsBtn';
    assert.ok(await page.isDisabled(save), 'Save is off before any change');
    assert.ok(await page.isDisabled('#saveEnqStatusBtn'), 'status Save is off too');
    await page.fill('#edDesig', 'Purchase Head');
    assert.ok(await page.isEnabled(save));
    await page.fill('#edDesig', '');
    assert.ok(await page.isDisabled(save), 'back to the saved value: Save turns off again');

    // The browser stops an empty company name or a broken email before anything is sent.
    let sent = 0;
    const spy = (r) => { if (r.method() === 'PUT' && r.url().endsWith(`/api/enquiries/${S.EDIT.id}`)) sent += 1; };
    page.on('request', spy);
    await page.fill('#edCompany', '');
    await page.click(save);
    assert.notEqual(await page.$eval('#edCompany', (e) => e.validationMessage), '', 'company name is required');
    await page.fill('#edCompany', S.EDIT.company);
    await page.fill('#edEmail', 'meera@');
    await page.click(save);
    assert.notEqual(await page.$eval('#edEmail', (e) => e.validationMessage), '', 'email must be complete');
    await page.fill('#edEmail', S.EDIT.email);
    await page.waitForTimeout(300);
    assert.equal(sent, 0, 'nothing was sent');
    page.off('request', spy);

    await page.fill('#edDesig', 'Purchase Head');
    await page.click('#drawerCloseBtn');
    await keepEditing(page, 'close button');
    assert.equal(await page.inputValue('#edDesig'), 'Purchase Head', 'the edit is kept');
    await page.keyboard.press('Escape');
    await keepEditing(page, 'Escape');
    await page.mouse.click(100, 450);
    await keepEditing(page, 'click outside the drawer');
    await page.goBack();
    await keepEditing(page, 'browser Back');
    assert.equal(new URL(page.url()).searchParams.get('enquiry'), String(S.EDIT.id), 'still on the enquiry after "Keep editing"');
    assert.equal(await leaveArmed(page), true, 'refresh / closing the tab asks too (beforeunload)');

    await page.click(save);
    await waitToast(page, /Visitor details saved/);
    await page.idle();
    assert.equal((await getEnquiry(S.EDIT.id)).designation, 'Purchase Head');
    assert.ok(await page.isDisabled(save), 'Save is off again after saving');
    assert.equal(await leaveArmed(page), false, 'nothing unsaved after saving');

    // "Leave" throws the edit away.
    await page.fill('#edDesig', 'Temporary');
    await page.click('#drawerCloseBtn');
    await page.waitForSelector('.unsaved-layer');
    await page.click('.unsaved-layer [data-leave]');
    await waitDrawerClosed(page);
    assert.equal((await getEnquiry(S.EDIT.id)).designation, 'Purchase Head');
    assert.deepEqual(page.errors, []);
  });
});

// The drawer's error messages name the field the way the form does ("Company name can't be empty").
apiTest('CRM22 Drawer: validation messages name the field the way the form does', async () => {
  const cases = [{ company_name: '   ' }, { company_name: 'x'.repeat(200) }, { contact_name: '  ' }, { mobile: 'abc' }, { mobile: '12345' }, { email: 'meera@x' }];
  const before = await getEnquiry(S.EDIT.id);
  for (const body of cases) {
    const r = await c.api('PUT', `/api/enquiries/${S.EDIT.id}`, { token: tok.admin, body });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.doesNotMatch(r.body.error, /\b[a-z]+_[a-z_]+\b/, `"${r.body.error}" shows a database field name`);
  }
  const afterAll = await getEnquiry(S.EDIT.id);
  assert.deepEqual([afterAll.company_name, afterAll.contact_name, afterAll.mobile], [before.company_name, before.contact_name, before.mobile]);
});

// PUT /api/enquiries/:id moves the WhatsApp number along with the mobile when it was a copy of the
// old mobile and no WhatsApp number is sent. The drawer's WhatsApp number box follows the mobile
// while it is a copy, and the drawer sends it only when the admin typed in it.
uiTest('CRM23 Drawer: correcting the mobile also corrects the WhatsApp number copied from it', async () => {
  const before = await getEnquiry(S.MOBILE.id);
  assert.equal(digits(before.whatsapp_number), digits(before.mobile), 'captured without a separate WhatsApp number');
  const fixed = newMobile();
  await withAdmin({}, async (page) => {
    await openDrawer(page, S.MOBILE.id);
    await page.fill('#edMobile', fixed);
    await page.click('#saveEnqDetailsBtn');
    await waitToast(page, /Visitor details saved/);
    await page.idle();
  });
  const after = await getEnquiry(S.MOBILE.id);
  assert.equal(digits(after.mobile), fixed);
  assert.equal(digits(after.whatsapp_number), fixed, `WhatsApp still goes to ${after.whatsapp_number}`);
});

uiTest('CRM24 Drawer: a status change is saved, shows in the list and is logged', async () => {
  await withAdmin({}, async (page) => {
    await toEnquiries(page);
    await search(page, S.STATUS.code);
    await page.click(`#enquiriesTableBody tr[data-row-id="${S.STATUS.id}"] td:nth-child(2)`);
    await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm');
    await page.idle();
    assert.deepEqual(await page.$$eval('#detailStatusSelect option', (o) => o.map((x) => x.value)), ['new', 'contacted', 'qualified', 'closed']);
    await page.selectOption('#detailStatusSelect', 'contacted');
    assert.ok(await page.isEnabled('#saveEnqStatusBtn'));
    await listChange(page, () => page.click('#saveEnqStatusBtn'));
    await waitToast(page, /status updated/i);
    const en = await getEnquiry(S.STATUS.id);
    assert.equal(en.status, 'contacted');
    assert.ok(en.edit_history.some((h) => h.action === 'enquiry.status_change'), 'logged');
    if (await drawerOpen(page)) await page.click('#drawerCloseBtn');
    await waitDrawerClosed(page);
    assert.deepEqual(await statusesOf(page), ['contacted'], 'the list shows the new status');
  });
});

// Saving the status keeps the drawer open (redrawn in place), so the admin can go on to add a note
// or follow-up for the same visitor.
uiTest('CRM24b Drawer: the drawer stays open after the status is saved', async () => {
  await withAdmin({}, async (page) => {
    await openDrawer(page, S.STATUS.id);
    const next = (await getEnquiry(S.STATUS.id)).status === 'qualified' ? 'closed' : 'qualified';
    await page.selectOption('#detailStatusSelect', next);
    await page.click('#saveEnqStatusBtn');
    await waitToast(page, /status updated/i);
    await page.idle();
    assert.ok(await drawerOpen(page), 'the drawer closed after saving the status');
    assert.equal(await page.inputValue('#detailStatusSelect'), next);
    assert.ok(await page.isDisabled('#saveEnqStatusBtn'), 'Save is off again');
  });
});

uiTest('CRM25 Drawer: a note is added (Add stays off until there is text) and shows with its author', async () => {
  const notesBefore = (await getEnquiry(S.E.id)).notes_list.length;
  await withAdmin({}, async (page) => {
    await openDrawer(page, S.E.id);
    await page.click('.drawer-tab[data-dtab="crm"]');
    const add = '#addNoteForm button[type="submit"]';
    assert.ok(await page.isDisabled(add), 'Add is off with no text');
    const text = `Called, wants a demo next week ${Date.now()}`;
    await page.fill('#noteText', text);
    assert.ok(await page.isEnabled(add));
    await page.click(add);
    await waitToast(page, /Internal note added/);
    await page.waitForFunction((n) => (document.getElementById('drawerCrmTab')?.textContent || '').includes(`Notes (${n})`), notesBefore + 1);
    await page.click('.drawer-tab[data-dtab="crm"]');
    const crm = await page.textContent('#dtab-crm');
    assert.ok(crm.includes(text), 'the note is listed');
    assert.ok(crm.includes(NAME.admin), 'with its author');
    const en = await getEnquiry(S.E.id);
    assert.ok(en.notes_list.some((n) => n.note === text));
    assert.ok(en.edit_history.some((h) => h.action === 'enquiry.note_added'), 'logged');
  });
});

// After "Add", the Follow-ups & Notes tab stays open with the new note listed.
uiTest('CRM25b Drawer: after adding a note the Notes tab stays open', async () => {
  await withAdmin({}, async (page) => {
    await openDrawer(page, S.E.id);
    await page.click('.drawer-tab[data-dtab="crm"]');
    await page.fill('#noteText', `Second note ${Date.now()}`);
    await page.click('#addNoteForm button[type="submit"]');
    await waitToast(page, /Internal note added/);
    await page.idle();
    assert.equal(await page.$eval('.drawer-tab.active', (t) => t.dataset.dtab), 'crm', 'jumped back to Overview');
  });
});

uiTest('CRM26 Drawer: a follow-up is added for the visitor\'s salesperson, marked done, and shows on the Calendar', async () => {
  const day = istDay(Date.now() + 3 * DAY);
  const title = `Demo call with Gurpreet ${Date.now()}`;
  await withAdmin({}, async (page) => {
    await openDrawer(page, S.E.id);
    const pendingBefore = (await getEnquiry(S.E.id)).followups.filter((f) => f.status === 'pending').length;
    await page.click('.drawer-tab[data-dtab="crm"]');
    await page.click('#drawerFollowups [data-fu-add]');
    await page.waitForSelector('.fu-sheet');
    assert.ok(await page.isDisabled('.fu-sheet [data-act="save"]'), 'Save is off until it is filled in');
    await page.fill('.fu-sheet [data-k="title"]', title);
    await page.fill('.fu-sheet [data-k="date"]', day);
    await page.fill('.fu-sheet [data-k="time"]', '11:30');
    await page.click('.fu-sheet [data-act="save"]');
    await page.waitForSelector('.fu-sheet', { state: 'detached' });
    await page.waitForFunction((n) => document.getElementById('drawerCrmTab').textContent.includes(`Follow-ups (${n})`), pendingBefore + 1);
    let fu = (await getEnquiry(S.E.id)).followups.find((f) => f.title === title);
    assert.deepEqual([fu.status, fu.date, fu.time, fu.assigned_to], ['pending', day, '11:30', U.neha], 'saved for the visitor\'s salesperson');
    assert.ok((await getEnquiry(S.E.id)).edit_history.some((h) => h.action === 'followup.added'), 'logged');
    await page.click('.drawer-tab[data-dtab="overview"]');
    assert.ok((await page.textContent('#drawerNextFu')).includes(title), 'Overview shows it as the next follow-up');
    await page.click('.drawer-tab[data-dtab="crm"]');
    await page.locator('#drawerFollowups .fu-item', { hasText: title }).locator('[data-fu-toggle]').click();
    await page.waitForFunction((n) => document.getElementById('drawerCrmTab').textContent.includes(`Follow-ups (${n})`), pendingBefore);
    fu = (await getEnquiry(S.E.id)).followups.find((f) => f.title === title);
    assert.equal(fu.status, 'completed');

    await page.goto(`${base}/admin/calendar/${day.slice(0, 7)}`);
    await page.waitForSelector(`.cal-day[data-day="${day}"]`);
    await page.idle();
    const chip = page.locator(`.cal-day[data-day="${day}"] .cal-chip`, { hasText: title });
    assert.equal(await chip.count(), 1, 'on the Calendar');
    assert.match(await chip.getAttribute('class'), /is-done/, 'shown as done');
  });
});

uiTest('CRM27 Drawer: a quotation made from the enquiry downloads its PDF and is listed on the Quotes tab', async () => {
  const product = (await getEnquiry(S.E.id)).products.map((p) => p.product_name);
  await withAdmin({}, async (page) => {
    await openDrawer(page, S.E.id);
    await page.click('.drawer-tab[data-dtab="docs"]');
    await page.waitForSelector('#dtab-docs .docs-panel');
    await page.click('#dtab-docs [data-new="quotation"]');
    await page.waitForSelector('.docs-overlay .docs-foot');
    await page.idle();
    assert.deepEqual(await page.$$eval('.docs-overlay .docs-item [data-k="name"]', (els) => els.map((e) => e.value)), product, 'the lines come from the enquiry');
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }), page.click('.docs-overlay [data-act="save"]')]);
    assert.match(dl.suggestedFilename(), /^QT-[\d-]+\.pdf$/);
    await page.waitForSelector('.docs-overlay', { state: 'detached' });
    const docs = (await c.api('GET', `/api/documents?enquiryId=${S.E.id}&type=quotation`, { token: tok.admin })).body.documents;
    assert.equal(docs.length, 1);
    assert.equal(`${docs[0].number}.pdf`, dl.suggestedFilename());
    await page.waitForFunction((n) => document.getElementById('dtab-docs').textContent.includes(n), docs[0].number);
    assert.ok(await drawerOpen(page), 'still on the enquiry');
    assert.equal(new URL(page.url()).search, `?enquiry=${S.E.id}`);
  });
});

uiTest('CRM28 Drawer: product lines can be changed, added and removed; at least one product is required', async () => {
  await withAdmin({}, async (page) => {
    await openDrawer(page, S.LINES.id);
    await page.click('#editProductsBtn');
    await page.waitForSelector('#prodLinesForm');
    assert.ok(await page.isDisabled('#saveProdLinesBtn'), 'Save is off before any change');
    await page.fill('#prodQty0', '6');
    assert.ok(await page.isEnabled('#saveProdLinesBtn'));
    assert.match(await page.textContent('#prodLinesTotal'), /10 units/, 'the total follows the quantity');
    await page.click('#drawerCloseBtn');
    await keepEditing(page, 'closing with changed products');
    const added = await page.$eval('#prodAddSelect', (s) => Number(s.value));
    await page.fill('#prodAddQty', '2');
    await page.click('#prodAddBtn');
    assert.equal(await page.locator('#prodLinesList .prod-line').count(), 3);
    await page.click('#prodLinesList .prod-line-remove >> nth=1');
    assert.equal(await page.locator('#prodLinesList .prod-line').count(), 2);
    await page.click('#saveProdLinesBtn');
    await waitToast(page, /Products updated/);
    await page.idle();
    const lines = (await getEnquiry(S.LINES.id)).products.map((p) => [Number(p.product_id), Number(p.quantity)]).sort((a, b) => a[0] - b[0]);
    assert.deepEqual(lines, [[S.LINES.products[0].product_id, 6], [added, 2]].sort((a, b) => a[0] - b[0]));
    assert.ok((await getEnquiry(S.LINES.id)).edit_history.some((h) => /products/.test(h.action)), 'logged');

    await page.click('#editProductsBtn');
    await page.waitForSelector('#prodLinesForm');
    while (await page.locator('#prodLinesList .prod-line-remove').count()) await page.click('#prodLinesList .prod-line-remove >> nth=0');
    await page.click('#saveProdLinesBtn');
    assert.equal((await page.textContent('#prodLinesError')).trim(), 'An enquiry needs at least one product.');
    await page.click('#cancelProdLinesBtn');
    // The refused save kept the changes, so Cancel asks first (CRM28c); Leave drops them.
    await page.waitForSelector('.unsaved-layer', { timeout: 5000 });
    await page.click('.unsaved-layer [data-leave]');
    await page.waitForSelector('#editProductsBtn');
    assert.equal((await getEnquiry(S.LINES.id)).products.length, 2, 'Cancel keeps the saved products');
  });
});

// A quantity box holding 0 (or anything that is not a whole number from 1 to 100,000) shows a message
// by its line, and Save checks every box: nothing is saved and the error names the product.
uiTest('CRM28b Drawer: a quantity of 0 is refused, not saved as some other number', async () => {
  const firstId = S.QTY.products[0].product_id;
  const qtyOf = async () => Number((await getEnquiry(S.QTY.id)).products.find((p) => Number(p.product_id) === Number(firstId)).quantity);
  const before = await qtyOf();
  await withAdmin({}, async (page) => {
    await openDrawer(page, S.QTY.id);
    await page.click('#editProductsBtn');
    await page.waitForSelector('#prodLinesForm');
    await page.fill('#prodQty0', '5');
    await page.fill('#prodQty0', '0');
    if (await page.isEnabled('#saveProdLinesBtn')) { // (turning Save off for a bad quantity is a fine fix too)
      await page.click('#saveProdLinesBtn');
      await page.idle();
      assert.equal(await qtyOf(), before, 'the quantity box said 0, the enquiry now says 5');
      assert.match(await page.textContent('#prodLinesError'), /quantity/i, 'an error is shown');
    }
    assert.equal(await qtyOf(), before);
  });
});

// A product save refused on the page (here: no product left) keeps the edits: closing the drawer
// still asks before dropping them.
uiTest('CRM28c Drawer: after a refused product save, closing still asks before dropping the edits', async () => {
  await withAdmin({}, async (page) => {
    await openDrawer(page, S.SEVEN.id);
    await page.click('#editProductsBtn');
    await page.waitForSelector('#prodLinesForm');
    while (await page.locator('#prodLinesList .prod-line-remove').count()) await page.click('#prodLinesList .prod-line-remove >> nth=0');
    await page.click('#saveProdLinesBtn');
    assert.equal((await page.textContent('#prodLinesError')).trim(), 'An enquiry needs at least one product.');
    await page.click('#drawerCloseBtn');
    const asked = await page.waitForSelector('.unsaved-layer', { timeout: 3000 }).catch(() => null);
    if (asked) await page.click('.unsaved-layer [data-leave]');
    assert.ok(asked, 'the drawer closed without asking, and the product edits were lost');
  });
  assert.equal((await getEnquiry(S.SEVEN.id)).products.length, 7, 'nothing was saved');
});

uiTest('CRM29 Drawer: Send welcome asks first and explains that WhatsApp / email are not set up', async () => {
  await withAdmin({}, async (page) => {
    await openDrawer(page, S.E.id);
    const panel = await page.textContent('.conv-panel');
    assert.match(panel, /WhatsApp is not set up/);
    assert.match(panel, /Email is not set up/);
    for (const [ch, said] of [['whatsapp', /WhatsApp is not set up/], ['email', /Email is not set up/]]) {
      await page.click(`.conv-welcome-btn[data-channel="${ch}"]`);
      await page.waitForSelector('#modalBackdrop.open #confirmProceedBtn');
      assert.match(await page.textContent('#modalBody'), ch === 'whatsapp' ? /WhatsApp welcome/ : /email/i, 'it asks first');
      await page.click('#confirmProceedBtn');
      await waitToast(page, said);
      const toast = await page.textContent('#toastContainer');
      assert.doesNotMatch(toast, /error:|status \d{3}|undefined|\bat \w+ \(/i, 'a plain explanation, not a raw error');
      assert.ok(await drawerOpen(page));
    }
    await page.click('.conv-welcome-btn[data-channel="email"]');
    await page.waitForSelector('#modalBackdrop.open');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('#modalBackdrop.open'));
    assert.ok(await drawerOpen(page), 'Escape closes only the question');
  });
});

// A question asked from the drawer sits above it (.modal-backdrop 1100 over .drawer-backdrop 1000).
uiTest('CRM29b Drawer: the Send welcome question is on top of the drawer and can be clicked', async () => {
  await withAdmin({}, async (page) => {
    await openDrawer(page, S.E.id);
    await page.click('.conv-welcome-btn[data-channel="whatsapp"]');
    await page.waitForSelector('#modalBackdrop.open #confirmProceedBtn');
    const onTop = await page.evaluate(() => {
      const b = document.getElementById('confirmProceedBtn').getBoundingClientRect();
      const el = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
      return Boolean(el && el.closest('#modalBackdrop'));
    });
    assert.ok(onTop, 'the Send button is covered by the drawer');
  });
});

// Found broken during this QA pass: one Escape on a follow-up or new-quotation pop-up opened from the
// drawer closed the pop-up AND the drawer (admin.js registers its document-level Escape handler before
// the pop-ups do, so their stopPropagation() could not stop it). Fixed in the working tree while this
// file was being written (admin.js now ignores Escape while a .docs-overlay is open); this guards it.
uiTest('CRM29c Drawer: Escape on a follow-up or quotation pop-up closes only the pop-up', async () => {
  await withAdmin({}, async (page) => {
    const stillOnEnquiry = async (what) => {
      await page.idle();
      assert.ok(await drawerOpen(page), `${what}: the drawer stays open`);
      assert.equal(new URL(page.url()).search, `?enquiry=${S.E.id}`, `${what}: still on the enquiry`);
    };
    await openDrawer(page, S.E.id);
    await page.click('.drawer-tab[data-dtab="crm"]');
    await page.click('#drawerFollowups [data-fu-add]');
    await page.waitForSelector('.fu-sheet');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.fu-sheet', { state: 'detached' });
    await stillOnEnquiry('Escape on an empty follow-up');

    await page.click('#drawerFollowups [data-fu-add]');
    await page.waitForSelector('.fu-sheet');
    await page.fill('.fu-sheet [data-k="title"]', 'Call back about pricing');
    await page.keyboard.press('Escape');
    await keepEditing(page, 'Escape on a typed follow-up');
    assert.equal(await page.inputValue('.fu-sheet [data-k="title"]'), 'Call back about pricing', 'Keep editing keeps the typing');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.unsaved-layer [data-leave]');
    await page.click('.unsaved-layer [data-leave]');
    await page.waitForSelector('.fu-sheet', { state: 'detached' });
    await stillOnEnquiry('Leave on a typed follow-up');

    await page.click('.drawer-tab[data-dtab="docs"]');
    await page.waitForSelector('#dtab-docs .docs-panel');
    await page.click('#dtab-docs [data-new="quotation"]');
    await page.waitForSelector('.docs-overlay .docs-foot');
    await page.idle();
    await page.keyboard.press('Escape');
    await page.waitForSelector('.docs-overlay', { state: 'detached' });
    await stillOnEnquiry('Escape on a new quotation');

    await page.keyboard.press('Escape');
    await waitDrawerClosed(page);
  });
});

// History shows the server's sentence for each entry (e.g. "Status changed from New to Closed"), who
// did it and when in India time; quotations made for the visitor are listed with their number.
uiTest('CRM30 Drawer: History says in words what changed', async () => {
  await withAdmin({}, async (page) => {
    await openDrawer(page, S.C.id);
    await page.click('.drawer-tab[data-dtab="history"]');
    const text = await page.textContent('#dtab-history');
    assert.doesNotMatch(text, /\b[a-z]+\.[a-z_.]+\b/, `raw log codes: ${text.replace(/\s+/g, ' ').trim()}`);
    assert.match(text, /closed/i, 'the new status is named');
  });
});

// Capture times are shown in India time (LiscoTime.dateTime): the list's date line and the drawer's
// "Submitted" (notes and History too).
uiTest('CRM31 Enquiries: capture times are shown in India time', async () => {
  const en = await getEnquiry(S.A.id);
  const india = new Date(Date.parse(`${en.created_at.replace(' ', 'T')}Z`) + IST);
  const hh = india.getUTCHours();
  const mm = String(india.getUTCMinutes()).padStart(2, '0');
  const indiaTime = new RegExp(`(^|\\D)(${String(hh).padStart(2, '0')}|${hh % 12 || 12}):${mm}(\\D|$)`);
  await withAdmin({}, async (page) => {
    await toEnquiries(page);
    await search(page, S.A.code);
    const listed = await page.$eval(`#enquiriesTableBody tr[data-row-id="${S.A.id}"] td:first-child div`, (d) => d.textContent.trim());
    assert.match(listed, indiaTime, `list shows "${listed}" for a visitor captured at ${hh}:${mm} India time`);
    await page.click(`#enquiriesTableBody tr[data-row-id="${S.A.id}"] td:nth-child(2)`);
    await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm');
    const submitted = (await page.$eval('#dtab-overview', (e) => e.innerText)).match(/Submitted:\s*([^\n]+)/)[1].trim();
    assert.match(submitted, indiaTime, `drawer shows "Submitted: ${submitted}"`);
  });
});

// The Enquiries From/To filters and the "Today" chip use India days (the chip asks for
// LiscoTime.today(); the server reads dateFrom/dateTo as India days), so a visitor captured between
// 00:00 and 05:30 India time counts as today, as on the dashboard's Today tile.
uiTest('CRM32 Enquiries: a visitor captured at 01:00 India time today counts as today', async (t) => {
  if (istDay(S.K.at) !== istDay()) {
    t.skip('it is not yet 01:00 in India');
    return;
  }
  await withAdmin({}, async (page) => {
    await dashReady(page);
    const indiaToday = (await apiList()).rows.filter((e) => istDay(Date.parse(`${e.created_at.replace(' ', 'T')}Z`)) === istDay()).length;
    assert.equal(num(await page.textContent('#kpiTodayEnquiries')), indiaToday, 'the Today tile');
    await toEnquiries(page);
    await search(page, S.K.code);
    await listChange(page, () => page.click('#enqQuickChips [data-chip="today"]'));
    assert.deepEqual(await codesOf(page), [S.K.code], 'the Today chip');
  });
});

// "Start chat" takes one step in the browser history, straight to the chat on its own channel's
// page, so Back returns to the enquiry.
uiTest('CRM33 Drawer: Back from "Start chat" returns to the enquiry', async () => {
  await withAdmin({}, async (page) => {
    await openDrawer(page, S.D.id);
    await page.click('.conv-open-btn[data-channel="email"]');
    await page.waitForURL(/\/admin\/conversations\/email\/\d+/);
    await page.idle();
    await page.goBack();
    await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm', { timeout: 5000 }).catch(() => {});
    assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, `/admin/enquiries?enquiry=${S.D.id}`, 'Back from the new chat');
    assert.ok(await drawerOpen(page));
  });
});

uiTest('CRM34 Drawer: a repeat visitor shows the duplicate warning; more than six products fold behind "Show all"', async () => {
  await withAdmin({}, async (page) => {
    await openDrawer(page, S.DUP2.id);
    assert.match(await page.textContent('#drawerBackdrop'), new RegExp(`Possible duplicate visitor at this exhibition: .*${S.DUP1.code}`));
    await openDrawer(page, S.SEVEN.id);
    assert.equal((await page.textContent('#toggleProductsBtn')).trim(), 'Show all 7');
    assert.match(await page.getAttribute('#drawerProducts', 'class'), /is-collapsed/);
    await page.click('#toggleProductsBtn');
    assert.equal((await page.textContent('#toggleProductsBtn')).trim(), 'Show first 6');
    assert.doesNotMatch(await page.getAttribute('#drawerProducts', 'class'), /is-collapsed/);
  });
});

// The drawer shows what the salesperson typed at the stall ("What do they need, and by when?"), and
// the WhatsApp number, city, state and PIN code.
uiTest('CRM35 Drawer: shows the note the salesperson typed at the stall', async () => {
  await withAdmin({}, async (page) => {
    await openDrawer(page, S.EDIT.id);
    for (const tab of ['overview', 'crm']) {
      await page.click(`.drawer-tab[data-dtab="${tab}"]`);
      if ((await page.textContent(`#dtab-${tab}`)).includes(S.EDIT.notes)) return;
    }
    assert.fail(`"${S.EDIT.notes}" is nowhere in the drawer`);
  });
});

// =================================================================== REPORTS

// The Reports periods for a given day (YYYY-MM-DD; the page uses today in India). The arithmetic is
// plain calendar arithmetic, done in UTC only so the machine's own time zone can't shift a day.
function periodsFrom(today) {
  const t = Date.parse(`${today}T00:00:00Z`);
  const d = new Date(t);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const ymd = (yy, mm, dd) => utcDay(Date.UTC(yy, mm, dd));
  return {
    today: [today, today], '7d': [utcDay(t - 6 * DAY), today], '30d': [utcDay(t - 29 * DAY), today],
    month: [ymd(y, m, 1), today], lastmonth: [ymd(y, m - 1, 1), ymd(y, m, 0)], fy: [ymd(m >= 3 ? y : y - 1, 3, 1), today],
  };
}

uiTest('CRM40 Reports: every period, custom dates and the exhibition filter give the same totals as the enquiries list', async () => {
  await withAdmin({ at: '/admin/reports/enquiries' }, async (page) => {
    await page.waitForSelector('#repEnqKpis .kpi-card');
    const check = async (label) => {
      const ex = await page.inputValue('#repExhibitionFilter');
      const from = await page.inputValue('#repDateFrom');
      const to = await page.inputValue('#repDateTo');
      const qs = [ex && `exhibitionId=${ex}`, from && `dateFrom=${from}`, to && `dateTo=${to}`].filter(Boolean).join('&');
      const total = await apiTotal(qs);
      assert.equal(num((await tile(page, '#repEnqKpis', 0)).value), total, `${label}: Enquiries`);
      assert.equal(num((await tile(page, '#repEnqKpis', 1)).value), await apiTotal(`${qs}&status=qualified`), `${label}: Qualified leads`);
      const bars = await page.$$eval('#repStatusBars .bar-row', (rows) => rows.map((r) => Number((r.innerText.match(/(\d+)\s*\u00b7/) || [0, 0])[1])));
      if (total) assert.equal(bars.reduce((n, v) => n + v, 0), total, `${label}: status bars add up`);
      const capture = await page.$$eval('#repCaptureChart .donut-num', (els) => els.map((e) => Number(e.textContent)));
      if (total) assert.equal(capture.reduce((n, v) => n + v, 0), total, `${label}: capture methods add up`);
      return [from, to];
    };
    await check('All time');
    // The periods are India days (the UTC date is a day behind from midnight to 5:30 in India).
    const india = periodsFrom(istDay());
    for (const p of ['today', '7d', '30d', 'month', 'lastmonth', 'fy']) {
      await reportChange(page, () => page.selectOption('#repPeriod', p));
      const range = await check(p);
      assert.deepEqual(range, india[p], `${p}: dates ${range.join(' to ')}`);
    }
    const from = utcDay(Date.now() - 200 * DAY);
    const to = utcDay(Date.now() - 30 * DAY);
    await reportChange(page, () => page.fill('#repDateFrom', from));
    await reportChange(page, () => page.fill('#repDateTo', to));
    assert.equal(await page.inputValue('#repPeriod'), 'custom', 'typing dates makes the period Custom');
    await check('custom');
    await reportChange(page, () => page.selectOption('#repPeriod', 'month'));
    await reportChange(page, () => page.selectOption('#repExhibitionFilter', String(EX.indtech)));
    await check('IND-TECH this month');
    await listChange(page, () => page.click('#repEnqKpis [data-kpi="1"]'));
    const [mFrom, mTo] = [await page.inputValue('#enqFilterFrom'), await page.inputValue('#enqFilterTo')];
    assert.deepEqual(await filtersOf(page), { enqFilterExhibition: String(EX.indtech), enqFilterStatus: 'qualified', enqFilterFrom: mFrom, enqFilterTo: mTo }, 'a tile carries the report\'s filters');
    await page.goBack();
    await page.waitForSelector('#view-reports:not(.hidden) #repPanel-enquiries:not(.hidden)');
    assert.equal(await page.inputValue('#repExhibitionFilter'), String(EX.indtech), 'Back returns to the report with its filters');
    await reportChange(page, () => page.click('#repResetBtn'));
    assert.deepEqual([await page.inputValue('#repExhibitionFilter'), await page.inputValue('#repDateFrom'), await page.inputValue('#repPeriod')], ['', '', 'all']);
    await check('after Clear');
    assert.deepEqual(page.errors, []);
  });
});

uiTest('CRM41 Reports: tiles, status bars, capture donut, trend bars and table rows open Enquiries with the same number', async () => {
  await withAdmin({ at: '/admin/reports/enquiries' }, async (page) => {
    await page.waitForSelector('#repEnqKpis .kpi-card');
    await page.idle();
    const drill = async (label, go, filters, shown, tab) => {
      await listChange(page, go);
      await page.waitForSelector('#view-enquiries:not(.hidden)');
      assert.deepEqual(await filtersOf(page), filters, `${label}: filters`);
      assert.equal(await countOf(page), shown, `${label}: count`);
      await page.goBack();
      await page.waitForSelector(`#view-reports:not(.hidden) #repPanel-${tab}:not(.hidden)`);
      await page.idle();
    };
    for (const [i, filters] of [[0, {}], [1, { enqFilterStatus: 'qualified' }]]) {
      const t = await tile(page, '#repEnqKpis', i);
      await drill(t.label, () => page.click(`#repEnqKpis [data-kpi="${i}"]`), filters, num(t.value), 'enquiries');
    }
    const order = ['new', 'contacted', 'qualified', 'closed'];
    for (const status of order) {
      const row = page.locator('#repStatusBars .bar-row').nth(order.indexOf(status));
      const shown = Number((await row.innerText()).match(/(\d+)\s*\u00b7/)[1]);
      await drill(`status bar ${status}`, () => row.click(), { enqFilterStatus: status }, shown, 'enquiries');
    }
    for (const k of ['qr', 'ocr', 'manual']) {
      const shown = num(await page.textContent(`#repCaptureChart button[data-pick="${k}"] .donut-num`));
      await drill(`capture ${k}`, () => page.click(`#repCaptureChart button[data-pick="${k}"]`), { enqFilterScan: k }, shown, 'enquiries');
    }
    // Trend: this month's bar, then today's bar.
    await page.click('[data-rep-trend="month"]');
    let bar = page.locator('#repTrendChart .col').last();
    let shown = Number((await bar.getAttribute('title')).match(/: (\d+) enquir/)[1]);
    const today = istDay(); // the trend ends on today in India
    const [y, m] = today.split('-').map(Number);
    await drill('this month\'s bar', () => bar.click(), { enqFilterFrom: `${today.slice(0, 7)}-01`, enqFilterTo: utcDay(Date.UTC(y, m, 0)) }, shown, 'enquiries');
    await page.click('[data-rep-trend="day"]');
    bar = page.locator('#repTrendChart .col').last();
    shown = Number((await bar.getAttribute('title')).match(/: (\d+) enquir/)[1]);
    await drill('today\'s bar', () => bar.click(), { enqFilterFrom: today, enqFilterTo: today }, shown, 'enquiries');

    // Salespeople rows, the admin's too (it shows its count and opens the admin's enquiries).
    await page.click('[data-rep-tab="salespeople"]');
    await page.waitForSelector('#repPanel-salespeople:not(.hidden) #repSalesTableBody tr');
    const people = await page.$$eval('#repSalesTableBody tr[data-row-id]', (rows) => rows.map((r) => [r.dataset.rowId, r.cells[0].querySelector('strong').textContent, r.cells[1].innerText.trim()]));
    for (const [id, name, n] of people.filter(([, , v]) => /\d/.test(v))) {
      await drill(name, () => page.click(`#repSalesTableBody tr[data-row-id="${id}"]`), { enqFilterSalesperson: id }, num(n), 'salespeople');
    }
    // Exhibition rows.
    await page.click('[data-rep-tab="exhibitions"]');
    await page.waitForSelector('#repPanel-exhibitions:not(.hidden) #repExTableBody tr');
    const shows = await page.$$eval('#repExTableBody tr[data-row-id]', (rows) => rows.map((r) => [r.dataset.rowId, r.cells[0].querySelector('strong').textContent, r.cells[3].innerText.trim()]));
    for (const [id, name, n] of shows.filter(([, , v]) => num(v) > 0)) {
      await drill(name, () => page.click(`#repExTableBody tr[data-row-id="${id}"]`), { enqFilterExhibition: id }, num(n), 'exhibitions');
    }
    // Products: search, category, row.
    await page.click('[data-rep-tab="products"]');
    await page.waitForSelector('#repPanel-products:not(.hidden) #repProdTableBody tr');
    const word = PROD[0].name.split(/\s+/)[0];
    await page.fill('#repProdSearch', word);
    const found = await page.$$eval('#repProdTableBody tr[data-row-id]', (rows) => rows.map((r) => r.cells[0].innerText));
    assert.ok(found.length > 0 && found.every((t) => t.toLowerCase().includes(word.toLowerCase())), `product search "${word}"`);
    await page.fill('#repProdSearch', 'zzzz no product');
    assert.match(await page.textContent('#repProdTableBody'), /No product matches this search/);
    await page.fill('#repProdSearch', '');
    await page.selectOption('#repProdCategory', PROD[0].category);
    const cats = await page.$$eval('#repProdTableBody tr[data-row-id]', (rows) => rows.map((r) => r.cells[1].innerText.trim()));
    assert.ok(cats.length > 0 && cats.every((cat) => cat === PROD[0].category), 'category filter');
    await page.selectOption('#repProdCategory', '');
    const n = await page.$eval(`#repProdTableBody tr[data-row-id="${PROD[0].id}"]`, (r) => r.cells[2].innerText);
    await drill(PROD[0].name, () => page.click(`#repProdTableBody tr[data-row-id="${PROD[0].id}"]`), { enqFilterProduct: String(PROD[0].id) }, num(n), 'products');
    assert.deepEqual(page.errors, []);
  });
});

uiTest('CRM42 Reports: Sales tiles agree with the quotations, invoices and payments on record', async () => {
  const docs = (await c.api('GET', '/api/documents', { token: tok.admin })).body.documents;
  const payments = (await c.api('GET', '/api/payments', { token: tok.admin })).body;
  const sum = (xs, f) => round2(xs.reduce((n, d) => n + f(d), 0));
  const quotes = docs.filter((d) => d.type === 'quotation' && d.stage !== 'revised');
  const won = quotes.filter((d) => d.stage === 'accepted');
  const invoiced = sum(docs.filter((d) => d.type === 'invoice' && d.stage === 'issued'), (d) => d.totals.grandInr) - sum(docs.filter((d) => d.type === 'credit_note' && d.stage === 'issued'), (d) => d.totals.grandInr);
  const due = sum(docs.filter((d) => (d.type === 'proforma' && d.stage === 'open') || (d.type === 'invoice' && d.stage === 'issued')), (d) => Math.max(0, d.totals.grand - d.amountPaid) * d.exchangeRate);
  await withAdmin({ at: '/admin/reports/sales' }, async (page) => {
    await page.waitForSelector('#repSalesKpis .kpi-card');
    const t = [];
    for (let i = 0; i < 5; i += 1) t.push(await tile(page, '#repSalesKpis', i));
    assert.deepEqual(t.map((x) => x.label), ['Quoted', 'Won', 'Invoiced', 'Received', 'Due']);
    assert.equal(t[0].value, rupees(sum(quotes, (d) => d.totals.grandInr)), 'Quoted');
    assert.match(t[0].hint, new RegExp(`^${quotes.length} quotation`));
    assert.equal(t[1].value, rupees(sum(won, (d) => d.totals.grandInr)), 'Won');
    assert.equal(t[2].value, rupees(invoiced), 'Invoiced');
    assert.equal(t[3].value, rupees(payments.totalInr), 'Received');
    assert.equal(t[4].value, rupees(due), 'Due');
    assert.match(await page.textContent('#repRejectReasons'), /Price too high/);
    assert.match(await page.textContent('#repQuoteOutcome'), new RegExp(`${quotes.length}\\s*quotations`));
  });
});

// A payment in the period gets its Exhibitions and Salespeople rows even when the invoice was made
// before the period, so those tables add up to the Received tile.
uiTest('CRM43 Reports: for a period, the Exhibitions and Salespeople tables add up to the Received tile', async () => {
  const day = istDay(Date.now() - 2 * DAY); // the day G's proforma (made 40 days ago) was paid in full
  const money = (s) => (/\d/.test(s) ? num(s) : 0);
  await withAdmin({ at: '/admin/reports/sales' }, async (page) => {
    await page.waitForSelector('#repSalesKpis .kpi-card');
    await reportChange(page, () => page.fill('#repDateFrom', day));
    await reportChange(page, () => page.fill('#repDateTo', day));
    const received = num((await tile(page, '#repSalesKpis', 3)).value);
    assert.equal(received, Math.round(DOCS.pG.totals.grand), 'that day\'s payment is in the tile');
    await page.click('[data-rep-tab="exhibitions"]');
    await page.waitForSelector('#repPanel-exhibitions:not(.hidden) #repExTableBody tr');
    const byEx = await page.$$eval('#repExTableBody tr[data-row-id]', (rows) => rows.map((r) => r.cells[7].innerText.trim()));
    assert.equal(byEx.reduce((n, v) => n + money(v), 0), received, 'Exhibitions table, Received column');
    await page.click('[data-rep-tab="salespeople"]');
    await page.waitForSelector('#repPanel-salespeople:not(.hidden) #repSalesTableBody tr');
    const bySp = await page.$$eval('#repSalesTableBody tr[data-row-id]', (rows) => rows.map((r) => r.cells[7].innerText.trim()));
    assert.equal(bySp.reduce((n, v) => n + money(v), 0), received, 'Salespeople table, Received column');
  });
});

// Anyone who captured enquiries, the admin too, has a Salespeople row with their count (also in the
// Excel "Salesperson Report" sheet), so the rows add up to the Total row.
uiTest('CRM44 Reports: the Salespeople rows add up to the Total row', async () => {
  await withAdmin({ at: '/admin/reports/salespeople' }, async (page) => {
    await page.waitForSelector('#repSalesTableBody tr');
    const rows = await page.$$eval('#repSalesTableBody tr', (trs) => trs.map((tr) => tr.cells[1].innerText.trim()));
    const sum = rows.reduce((n, v) => n + (/\d/.test(v) ? num(v) : 0), 0);
    const total = num(await page.$eval('#repSalesTableFoot tr', (tr) => tr.cells[1].innerText));
    assert.equal(total, await apiTotal());
    assert.equal(sum, total, `the rows add up to ${sum}, the Total row says ${total}`);
  });
});

// The admin's row is tagged Admin, shows its count and opens only the admin's enquiries: the
// Enquiries Salesperson filter lists everyone from GET /api/reports/people, the admin too.
uiTest('CRM44b Reports: the admin\'s row opens only the enquiries the admin captured', async () => {
  await withAdmin({ at: '/admin/reports/salespeople' }, async (page) => {
    await page.waitForSelector(`#repSalesTableBody tr[data-row-id="${U.admin}"]`);
    await listChange(page, () => page.click(`#repSalesTableBody tr[data-row-id="${U.admin}"]`));
    const mine = await apiTotal(`salespersonId=${U.admin}`);
    assert.equal(await countOf(page), mine, `opens ${await countOf(page)} enquiries, the admin captured ${mine}`);
  });
});

// The Welcome tile's number is the number of enquiries it opens: "Welcome not delivered" (the
// failed ones) when any failed, otherwise "Welcome message sent".
uiTest('CRM45 Reports: the Welcome message tile opens as many enquiries as it shows', async () => {
  await withAdmin({ at: '/admin/reports/enquiries' }, async (page) => {
    await page.waitForSelector('#repEnqKpis .kpi-card');
    const t = await tile(page, '#repEnqKpis', 2);
    assert.match(t.label, /Welcome/);
    await listChange(page, () => page.click('#repEnqKpis [data-kpi="2"]'));
    assert.equal(await countOf(page), num(t.value), `the tile says ${t.value} (${t.hint}); the list opened has ${await countOf(page)}`);
  });
});

// The Sales tiles open their lists with the report's exhibition and dates in the address
// (/admin/quotations?exhibition=&from=&to=), and the list reads them.
uiTest('CRM46 Reports: the Quoted tile opens the quotations it counts', async () => {
  await withAdmin({ at: '/admin/reports/sales' }, async (page) => {
    await page.waitForSelector('#repSalesKpis .kpi-card');
    await reportChange(page, () => page.selectOption('#repExhibitionFilter', String(EX.auto)));
    const t = await tile(page, '#repSalesKpis', 0);
    const counted = num(t.hint);
    await page.click('#repSalesKpis [data-kpi="0"]');
    await page.waitForURL(/\/admin\/quotations/);
    await page.waitForSelector('#docsList tr[data-doc-row]');
    await page.idle();
    const listed = await page.locator('#docsList tr[data-doc-row]').count();
    assert.equal(listed, counted, `the tile counts ${counted} quotations for this exhibition; the page lists ${listed}`);
  });
});

uiTest('CRM47 Reports: Export Excel holds the salesperson and product figures shown on screen', async () => {
  await withAdmin({ at: '/admin/reports/salespeople' }, async (page) => {
    await page.waitForSelector('#repSalesTableBody tr');
    await reportChange(page, () => page.selectOption('#repExhibitionFilter', String(EX.indtech)));
    const people = Object.fromEntries(await page.$$eval('#repSalesTableBody tr', (rows) => rows.map((r) => [r.cells[0].querySelector('strong').textContent.trim(), r.cells[1].innerText.trim()])));
    await page.click('[data-rep-tab="products"]');
    await page.waitForSelector('#repPanel-products:not(.hidden) #repProdTableBody tr');
    const products = Object.fromEntries(await page.$$eval('#repProdTableBody tr[data-row-id]', (rows) => rows.map((r) => [r.cells[0].querySelector('strong').textContent.trim(), r.cells[2].innerText.trim()])));
    const { file, name } = await download(page, '#exportAnalyticsExcelBtn');
    assert.match(name, /^exhibition-analytics-\d{4}-\d{2}-\d{2}\.xlsx$/);
    const sheets = await readWorkbook(file);
    assert.deepEqual(sheets.map((s) => s.name), ['Salesperson Report', 'Product Interest Report', 'Exhibition Report', 'Sales Report']);
    for (const [who, , total] of sheets[0].rows) {
      if (people[who] !== undefined) assert.equal(Number(total), num(people[who]), `Salesperson sheet: ${who}`);
    }
    for (const [product, , , total] of sheets[1].rows) assert.equal(Number(total), num(products[product]), `Product sheet: ${product}`);
  });
});

// With the report filtered to one exhibition, the exported "Exhibition Report" sheet lists only that
// exhibition, as the on-screen table does. The workbook also has a "Sales Report" sheet with the
// Sales tab's figures.
uiTest('CRM47b Reports: the exported Exhibition sheet keeps to the chosen exhibition', async () => {
  await withAdmin({ at: '/admin/reports/exhibitions' }, async (page) => {
    await page.waitForSelector('#repExTableBody tr');
    await reportChange(page, () => page.selectOption('#repExhibitionFilter', String(EX.indtech)));
    const sheets = await readWorkbook((await download(page, '#exportAnalyticsExcelBtn')).file);
    const ex = sheets.find((s) => s.name === 'Exhibition Report');
    assert.deepEqual(ex.rows.map((r) => r[0]), [EX.names[EX.indtech]], 'exhibitions in the exported sheet');
  });
});

uiTest('CRM48 Phone (390 wide): Dashboard, Enquiries, the drawer and every Reports tab fit without sideways scroll', async () => {
  await withAdmin({ width: 390, height: 844 }, async (page) => {
    await dashReady(page);
    assert.equal(await overflowX(page), 0, 'dashboard');
    await page.goto(`${base}/admin/enquiries`);
    await page.waitForSelector('#enquiriesTableBody tr[data-row-id]');
    await page.idle();
    assert.equal(await overflowX(page), 0, 'enquiries');
    await openDrawer(page, S.A.id);
    assert.equal(await overflowX(page), 0, 'enquiry drawer');
    for (const tab of ['sales', 'enquiries', 'salespeople', 'exhibitions', 'products']) {
      await openReports(page, tab);
      assert.equal(await overflowX(page), 0, `reports: ${tab}`);
    }
    assert.deepEqual(page.errors, []);
  });
});

uiTest('CRM49 The same figure is the same everywhere: this month on Dashboard, Enquiries and Reports', async () => {
  await withAdmin({}, async (page) => {
    await dashReady(page);
    const today = istDay(); // "this month" is the India month
    const from = `${today.slice(0, 8)}01`;
    await dashChange(page, () => page.fill('#dashDateFrom', from));
    await dashChange(page, () => page.fill('#dashDateTo', today));
    const dash = num(await page.textContent('#kpiTotalEnquiries'));
    await listChange(page, () => page.click('#kpiCardTotal'));
    const list = await countOf(page);
    await listChange(page, () => page.selectOption('#enqFilterStatus', 'qualified'));
    const listQualified = await countOf(page);
    await openReports(page, 'enquiries');
    await reportChange(page, () => page.selectOption('#repPeriod', 'month'));
    const [rFrom, rTo] = [await page.inputValue('#repDateFrom'), await page.inputValue('#repDateTo')];
    assert.deepEqual([rFrom, rTo], [from, today], 'the same dates');
    const rep = num((await tile(page, '#repEnqKpis', 0)).value);
    const repQualified = num((await tile(page, '#repEnqKpis', 1)).value);
    await page.click('[data-rep-tab="exhibitions"]');
    await page.waitForSelector('#repPanel-exhibitions:not(.hidden) #repExTableFoot tr');
    const exFoot = num(await page.$eval('#repExTableFoot tr', (tr) => tr.cells[3].innerText));
    await page.click('[data-rep-tab="salespeople"]');
    await page.waitForSelector('#repPanel-salespeople:not(.hidden) #repSalesTableFoot tr');
    const spFoot = num(await page.$eval('#repSalesTableFoot tr', (tr) => tr.cells[1].innerText));
    assert.equal(dash, await apiTotal(`dateFrom=${from}&dateTo=${today}`), 'Dashboard, this month');
    assert.equal(list, dash, 'Enquiries count = Dashboard tile');
    assert.equal(rep, dash, 'Reports "Enquiries" = Dashboard tile');
    assert.equal(exFoot, dash, 'Reports > Exhibitions total = Dashboard tile');
    assert.equal(spFoot, dash, 'Reports > Salespeople total = Dashboard tile');
    assert.equal(repQualified, listQualified, 'qualified leads this month: Reports = Enquiries');
  });
});

// An archived exhibition stays in every Exhibition filter (loaded from
// /api/exhibitions?includeArchived=1, listed last and marked "(archived)"), so its enquiries can
// still be listed; Reports > Exhibitions keeps its row, so that table adds up to the total.
uiTest('CRM50 An archived exhibition\'s enquiries still add up in Reports and can still be filtered', async () => {
  const created = await c.api('POST', '/api/exhibitions', {
    token: tok.admin,
    body: { name: `Archive Check Expo ${Date.now()}`, venue: 'Hall 9', start_date: utcDay(Date.now() - 5 * DAY), end_date: utcDay(), status: 'active', salesperson_ids: [U.rahul] },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const exId = (created.body.exhibition || created.body).id;
  await capture('rahul', { exhibition_id: exId, company_name: 'Archived Expo Lead QAC', contact_name: 'Arch One QAC', mobile: newMobile(), scan_method: 'manual', products: [{ product_id: PROD[1].id, quantity: 1 }] });
  const archived = await c.api('PATCH', `/api/exhibitions/${exId}/archive`, { token: tok.admin });
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  await withAdmin({ at: '/admin/reports/exhibitions' }, async (page) => {
    await page.waitForSelector('#repExTableFoot tr');
    const foot = num(await page.$eval('#repExTableFoot tr', (tr) => tr.cells[3].innerText));
    const total = await apiTotal();
    assert.equal(foot, total, `the Exhibitions table adds up to ${foot}; there are ${total} enquiries`);
    await page.goto(`${base}/admin/enquiries`);
    await page.waitForSelector('#enquiriesTableBody tr');
    assert.equal(await page.locator(`#enqFilterExhibition option[value="${exId}"]`).count(), 1, 'the archived exhibition can be picked in the filter');
  });
});

// =================================================================== NOT IN THE APP YET

test('CRM90 Delete an enquiry (asks first; it then leaves the list, Dashboard and Reports)', { skip: NO_DB, todo: 'there is no way to delete an enquiry: no button in the drawer, no DELETE /api/enquiries/:id' }, async () => {
  const en = await capture('rahul', { exhibition_id: EX.auto, company_name: 'Delete Me QAC', contact_name: 'Gone Soon QAC', mobile: newMobile(), scan_method: 'manual', products: [{ product_id: PROD[0].id, quantity: 1 }] });
  const total = await apiTotal();
  const r = await c.api('DELETE', `/api/enquiries/${en.id}`, { token: tok.admin });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await c.api('GET', `/api/enquiries/${en.id}`, { token: tok.admin })).status, 404);
  assert.equal(await apiTotal(), total - 1);
});

test('CRM91 Reassign an enquiry to another salesperson', { skip: NO_DB, todo: 'no reassign control in the drawer; PUT /api/enquiries/:id does not take salesperson_id' }, async () => {
  const r = await c.api('PUT', `/api/enquiries/${S.H.id}`, { token: tok.admin, body: { salesperson_id: U.neha } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(Number((await getEnquiry(S.H.id)).salesperson_id), U.neha);
});

test('CRM92 Edit and delete an internal note', { skip: NO_DB, todo: 'notes can only be added: no edit / delete buttons, no PUT or DELETE note routes' }, async () => {
  const add = await c.api('POST', `/api/enquiries/${S.H.id}/notes`, { token: tok.admin, body: { note: 'Typo in this nite' } });
  assert.ok([200, 201].includes(add.status), JSON.stringify(add.body));
  const note = (await getEnquiry(S.H.id)).notes_list.find((n) => n.note === 'Typo in this nite');
  const edit = await c.api('PUT', `/api/enquiries/${S.H.id}/notes/${note.id}`, { token: tok.admin, body: { note: 'Typo in this note' } });
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  const del = await c.api('DELETE', `/api/enquiries/${S.H.id}/notes/${note.id}`, { token: tok.admin });
  assert.equal(del.status, 200, JSON.stringify(del.body));
});
