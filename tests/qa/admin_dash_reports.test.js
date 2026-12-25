'use strict';
// QA ADMIN DASHBOARD, REPORTS AND BELL: the admin's Dashboard (tiles, 14-day chart, Latest visitors,
// filters, Export Excel), the Reports page (periods, tabs, Sales tiles, tables, trend chart, Export
// Excel), the notifications bell, and the documents list filters the Sales tiles lead to.
//
// The business runs on India time (IST, UTC+5:30). Most browser checks freeze the browser's clock at
// 02:00 India time (or use the real time when it is already between 00:00 and 05:30 in India), when
// the UTC date is still yesterday, and set the browser to the UTC time zone: a screen that works out
// "today" or shows a time from the UTC date gets it wrong then.
//
// It runs its own app on a throwaway SQLite database, so it is skipped when QA_BASE_URL points at a
// running site:
//   NODE_ENV=test node --test tests/qa/admin_dash_reports.test.js
// The API checks also run on PostgreSQL with TEST_DATABASE_URL set to a throwaway database whose name
// contains "test" (it is wiped first):
//   TEST_DATABASE_URL=postgres://user:password@127.0.0.1:5432/lisco_x_test NODE_ENV=test node --test --test-name-pattern=ADR12 tests/qa/admin_dash_reports.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const qa = require('./helpers');

const PG_URL = process.env.TEST_DATABASE_URL || '';
let NO_DB = false;
if (process.env.QA_BASE_URL) NO_DB = 'needs its own throwaway database (it back-dates records)';
else if (PG_URL && !/test/i.test(new URL(PG_URL).pathname)) NO_DB = 'TEST_DATABASE_URL must name a database with "test" in it, because the test wipes it';
const NO_UI = NO_DB || (qa.browserExe ? false : 'no Chrome or Edge to drive');
const apiTest = (name, fn) => test(name, { skip: NO_DB, timeout: 60000 }, fn);
const uiTest = (name, fn) => test(name, { skip: NO_UI, timeout: 180000 }, fn);

let base;
let c;
let db;
let inbox;
let browser = null;
let adminState = null;
let pgServer = null;
let pgBranding = null;
const tok = {};
const U = {}; // user ids: admin, rahul, priya
const EX = {}; // exhibition ids
let PROD = [];
const E = {}; // this file's visitors, by key
const DOC = {}; // this file's documents, by key
const CONV = {}; // this file's conversations, by key
const DOWNLOADS = fs.mkdtempSync(path.join(os.tmpdir(), 'lisco-adr-'));

// ---------------------------------------------------------------- India days
const DAY = 86400000;
const IST = 330 * 60000;
const istDay = (ms = Date.now()) => new Date(ms + IST).toISOString().slice(0, 10);
const utcDay = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);
const stamp = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const dayStart = (day) => Date.parse(`${day}T00:00:00Z`) - IST; // the moment an India day begins
const addDays = (day, n) => utcDay(Date.parse(`${day}T00:00:00Z`) + n * DAY);
const monthStart = (day) => `${day.slice(0, 8)}01`;
const num = (s) => Number(String(s ?? '').replace(/\D/g, '')) || 0;

const TODAY = istDay(); // India's today when the run starts
const YESTERDAY = addDays(TODAY, -1);
// The browser's frozen clock: 02:00 India time today (19:30 UTC... the UTC date is yesterday), or
// the real time if it is already between 00:00 and 05:30 in India (when the UTC date is yesterday too).
const BROWSER_NOW = utcDay() === TODAY ? dayStart(TODAY) + 2 * 3600000 : Date.now();

// ---------------------------------------------------------------- setup
let mobileSeq = 0;
const RUN = String(Date.now()).slice(-6);
const newMobile = () => `9${RUN}${String(mobileSeq += 1).padStart(3, '0')}`;

async function capture(who, body) {
  const r = await c.api('POST', '/api/enquiries', { token: tok[who], body: { confirm_duplicate: true, ...body } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.enquiry;
}
async function makeQuotation(enquiryId) {
  const d = await c.api('GET', `/api/documents/draft?type=quotation&enquiryId=${enquiryId}`, { token: tok.admin });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  const draft = d.body.data || d.body;
  const r = await c.api('POST', '/api/documents', {
    token: tok.admin,
    body: { type: 'quotation', enquiryId, items: draft.items, customer: draft.customer, supplyType: 'auto', currency: 'INR', validUntil: draft.validUntil, notes: '', terms: draft.terms || '' },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return (r.body.data || r.body).document;
}
async function apiTotal(qs = '') {
  const r = await c.api('GET', `/api/enquiries?limit=1${qs ? `&${qs}` : ''}`, { token: tok.admin });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.pagination.total;
}
async function dashApi(qs = '') {
  const r = await c.api('GET', `/api/reports/dashboard${qs ? `?${qs}` : ''}`, { token: tok.admin });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}
async function docIds(qs) {
  const r = await c.api('GET', `/api/documents?${qs}`, { token: tok.admin });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.documents.map((d) => d.id);
}

async function startPg() {
  const { Client } = require('pg');
  const pg = new Client({ connectionString: PG_URL });
  await pg.connect();
  try { await pg.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;'); } finally { await pg.end(); }
  process.env.DB_CLIENT = 'postgres';
  process.env.DATABASE_URL = PG_URL;
  process.env.INITIAL_ADMIN_PASSWORD = qa.ADMIN_PASSWORD;
  process.env.INITIAL_SALES_PASSWORD = qa.SALES_PASSWORD;
  pgBranding = fs.mkdtempSync(path.join(os.tmpdir(), `lisco-adr-branding-${process.pid}-`));
  process.env.BRANDING_DIR = pgBranding;
  require('../../server/config').brandingDir = pgBranding;
  await require('../../server/db').initDb({ seed: true });
  const app = require('../../server/index').createApp();
  await new Promise((resolve) => { pgServer = app.listen(0, resolve); });
  return `http://127.0.0.1:${pgServer.address().port}`;
}

test.before(async () => {
  if (NO_DB) return;
  base = PG_URL ? await startPg() : await qa.start();
  c = qa.client(base);
  db = require('../../server/db');
  inbox = require('../../server/utils/inbox');
  tok.admin = await c.admin();
  for (const u of ['rahul', 'priya']) tok[u] = await c.rep(u);
  for (const k of Object.keys(tok)) U[k] = (await c.api('GET', '/api/auth/me', { token: tok[k] })).body.user.id;
  const exs = (await c.api('GET', '/api/exhibitions', { token: tok.admin })).body.exhibitions;
  EX.indtech = exs.find((e) => /IND-TECH/i.test(e.name)).id;
  EX.auto = exs.find((e) => /Automation/i.test(e.name)).id;
  PROD = (await c.api('GET', '/api/products', { token: tok.admin })).body.products.filter((p) => p.is_active);

  // Visitors. LATE was captured at 01:00 India time today, which is 19:30 UTC yesterday.
  const now = Date.now();
  const defs = {
    LATE: { who: 'rahul', ex: 'auto', company: 'Late Night Lathes ADR', email: 'late@lathes-adr.in', at: dayStart(TODAY) + 3600000 },
    TODAY: { who: 'priya', ex: 'indtech', company: 'Morning Motors ADR', email: 'morning@motors-adr.in' },
    FAILED: { who: 'rahul', ex: 'indtech', company: 'Failed Welcome Foundry ADR' },
    SENT: { who: 'rahul', ex: 'auto', company: 'Sent Welcome Steels ADR', email: 'sent@steels-adr.in' },
    ADMIN: { who: 'admin', ex: 'indtech', company: 'Owner Captured Pumps ADR', at: now - 3 * DAY },
    OLD: { who: 'rahul', ex: 'indtech', company: 'Twenty Days Valves ADR', at: now - 20 * DAY },
    OLDER: { who: 'priya', ex: 'indtech', company: 'Forty Five Days Gears ADR', at: now - 45 * DAY },
  };
  for (const [key, d] of Object.entries(defs)) {
    const en = await capture(d.who, {
      exhibition_id: EX[d.ex], company_name: d.company, contact_name: `${key[0]}${key.slice(1).toLowerCase()} Person ADR`,
      mobile: newMobile(), email: d.email || '', scan_method: 'manual', products: [{ product_id: PROD[0].id, quantity: 1 }],
    });
    if (d.at) await db.run('UPDATE enquiries SET created_at = ? WHERE id = ?', [stamp(d.at), en.id]);
    E[key] = { ...d, id: en.id, code: en.enquiry_code, createdAt: d.at ? stamp(d.at) : null };
  }
  // Welcome messages are off in tests: let those jobs finish, then give FAILED and SENT their results.
  const ids = Object.values(E).map((e) => e.id);
  for (let i = 0; i < 100; i += 1) {
    const rows = await db.query(`SELECT wa_status, email_status FROM enquiries WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    if (rows.every((r) => r.wa_status && r.wa_status !== 'pending' && r.email_status && r.email_status !== 'pending')) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  await db.run("UPDATE enquiries SET wa_status = 'failed', wa_error = 'Message undeliverable' WHERE id = ?", [E.FAILED.id]);
  await db.run("UPDATE enquiries SET wa_status = 'sent', wa_error = '' WHERE id = ?", [E.SENT.id]);

  // Open chats: WhatsApp with LATE (Automation), TODAY and OLD (IND-TECH), email with SENT
  // (Automation); a resolved WhatsApp chat with OLDER is not open.
  CONV.late = await inbox.conversationForEnquiry(E.LATE.id, 'whatsapp');
  CONV.today = await inbox.conversationForEnquiry(E.TODAY.id, 'whatsapp');
  CONV.old = await inbox.conversationForEnquiry(E.OLD.id, 'whatsapp');
  CONV.sentMail = await inbox.conversationForEnquiry(E.SENT.id, 'email');
  CONV.older = await inbox.conversationForEnquiry(E.OLDER.id, 'whatsapp');
  await db.run("UPDATE conversations SET status = 'resolved' WHERE id = ?", [CONV.older.id]);
  await db.run("UPDATE conversations SET last_message_direction = 'in' WHERE id = ?", [CONV.late.id]);

  // Quotations: TODAY's is accepted, OLD's is open (both IND-TECH), SENT's is open (Automation).
  DOC.today = await makeQuotation(E.TODAY.id);
  const accepted = await c.api('POST', `/api/documents/${DOC.today.id}/stage`, { token: tok.admin, body: { action: 'accept' } });
  assert.ok([200, 201].includes(accepted.status), JSON.stringify(accepted.body));
  DOC.old = await makeQuotation(E.OLD.id);
  DOC.sent = await makeQuotation(E.SENT.id);

  // Exhibitions for the Reports table: one cancelled, one archived that still has an enquiry.
  const cancelled = await c.api('POST', '/api/exhibitions', {
    token: tok.admin,
    body: { name: `Called Off Expo ADR ${RUN}`, venue: 'Hall 1', start_date: addDays(TODAY, 10), end_date: addDays(TODAY, 12), status: 'cancelled', salesperson_ids: [] },
  });
  assert.equal(cancelled.status, 201, JSON.stringify(cancelled.body));
  EX.cancelled = (cancelled.body.exhibition || cancelled.body).id;
  const old = await c.api('POST', '/api/exhibitions', {
    token: tok.admin,
    body: { name: `Put Away Expo ADR ${RUN}`, venue: 'Hall 2', start_date: addDays(TODAY, -5), end_date: TODAY, status: 'active', salesperson_ids: [U.rahul] },
  });
  assert.equal(old.status, 201, JSON.stringify(old.body));
  EX.archived = (old.body.exhibition || old.body).id;
  E.ARCHIVED = await capture('rahul', { exhibition_id: EX.archived, company_name: 'Archived Fair Lead ADR', contact_name: 'Arch Person ADR', mobile: newMobile(), scan_method: 'manual', products: [{ product_id: PROD[1].id, quantity: 1 }] });
  const archived = await c.api('PATCH', `/api/exhibitions/${EX.archived}/archive`, { token: tok.admin });
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
});

test.after(async () => {
  if (browser) await browser.close();
  fs.rmSync(DOWNLOADS, { recursive: true, force: true });
  if (pgServer) {
    await new Promise((resolve) => pgServer.close(resolve));
    await require('../../server/db').closeDb().catch(() => {});
    if (pgBranding) fs.rmSync(pgBranding, { recursive: true, force: true });
  } else {
    await qa.stop();
  }
});

// ---------------------------------------------------------------- browser helpers
// A signed-in admin page in its own context. clock: freeze the browser clock at BROWSER_NOW.
// The browser runs in UTC unless timezoneId says otherwise; the service worker is kept out.
async function newAdminContext({ width = 1440, height = 900, clock = false, timezoneId = 'UTC' } = {}) {
  if (!browser) browser = await qa.launchBrowser();
  if (!adminState) {
    const ctx = await browser.newContext({ serviceWorkers: 'block' });
    const page = await ctx.newPage();
    await page.goto(`${base}/admin`);
    await page.fill('#adminUsername', 'admin');
    await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
    await page.click('#adminLoginBtn');
    await page.waitForSelector('#adminWorkspace:not(.hidden)');
    adminState = await ctx.storageState();
    await ctx.close();
  }
  const ctx = await browser.newContext({ viewport: { width, height }, timezoneId, acceptDownloads: true, serviceWorkers: 'block', storageState: adminState });
  if (clock) await ctx.clock.setFixedTime(new Date(BROWSER_NOW));
  return ctx;
}
async function openAdmin(at = '/admin', opts = {}) {
  const ctx = await newAdminContext(opts);
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('dialog', (d) => d.dismiss().catch(() => {}));
  // idle(): no API call (other than the live inbox stream) has been running for 200 ms.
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
  await page.goto(base + at);
  await page.waitForSelector('#adminWorkspace:not(.hidden)');
  await page.idle();
  return page;
}
async function withAdmin(at, opts, fn) {
  const page = await openAdmin(at, opts);
  try {
    await fn(page);
  } finally {
    await page.context().close();
  }
}

const isPath = (p) => (r) => new URL(r.url()).pathname === p;
async function after(page, isWanted, action, timeout = 8000) {
  const res = page.waitForResponse(isWanted, { timeout }).catch(() => null);
  await action();
  await res;
  await page.idle();
}
const dashChange = (page, action) => after(page, isPath('/api/reports/dashboard'), action);
const reportChange = (page, action) => after(page, isPath('/api/reports/analytics'), action, 4000);
const listChange = (page, action) => after(page, (r) => isPath('/api/enquiries')(r) && new URL(r.url()).searchParams.has('page'), action);
async function dashReady(page) {
  await page.waitForSelector('#view-dashboard:not(.hidden) #dashCaptureChart .donut');
  await page.idle();
}
const query = (page) => Object.fromEntries(new URL(page.url()).searchParams);
const drawerOpen = (page) => page.evaluate(() => Boolean(document.querySelector('#drawerBackdrop.open')));
const visible = (page, sel) => page.evaluate((s) => { const el = document.querySelector(s); return Boolean(el && el.offsetParent !== null && !el.classList.contains('hidden')); }, sel);
async function download(page, selector) {
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }), page.click(selector)]);
  const file = path.join(DOWNLOADS, `${Date.now()}-${dl.suggestedFilename()}`);
  await dl.saveAs(file);
  return { file, name: dl.suggestedFilename() };
}
async function sheetRows(file) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  return wb.worksheets[0].getSheetValues().filter(Boolean).length - 1;
}
// The same words the screens use for a stored UTC time, worked out by the browser itself.
const indiaDateTime = (page, utc) => page.evaluate((s) => new Intl.DateTimeFormat('en-IN', {
  day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata',
}).format(new Date(`${s.replace(' ', 'T')}Z`)), utc);
const tile = (page, box, i) => page.$eval(`${box} [data-kpi="${i}"]`, (e) => ({
  clickable: e.tagName === 'BUTTON',
  label: e.querySelector('.kpi-label').textContent.trim(),
  value: e.querySelector('.kpi-value').textContent.trim(),
  hint: e.querySelector('.kpi-hint').textContent.trim(),
}));
// Left and right edges of the visible labels under a column chart, left to right.
const chartLabels = (page, box) => page.$$eval(`${box} .col-day`, (els) => els
  .filter((s) => s.textContent.replace(/\u00a0/g, '').trim())
  .map((s) => { const r = document.createRange(); r.selectNodeContents(s); const b = r.getBoundingClientRect(); return { text: s.textContent.trim(), left: b.left, right: b.right }; }));

// =================================================================== DASHBOARD

uiTest('ADR01 Dashboard: the Today tile, the 14-day chart and Latest visitors go by India days and times', async () => {
  const dash = await dashApi();
  assert.equal(dash.today, TODAY, 'the server says what today is in India');
  await withAdmin('/admin', { clock: true }, async (page) => {
    await dashReady(page);
    // The chart is the server's 14 India days, ending today.
    const cols = await page.$$eval('#dashDailyChart .col', (els) => els.map((e) => [e.dataset.day, Number(e.querySelector('.col-val').textContent || 0)]));
    assert.equal(cols.length, 14);
    assert.equal(cols[13][0], TODAY, `the chart ends on ${cols[13][0]}, today in India is ${TODAY}`);
    assert.deepEqual(cols, dash.last14Days.map((d) => [d.day, d.enquiry_count]), 'every column has the server\'s figure');
    // Latest visitors: newest first, each with its capture time in India time (a visitor captured at
    // 01:00 India time shows 1:00 am, not 19:30 the day before).
    const rows = await page.$$eval('#dashRecentTableBody tr', (trs) => trs.map((r) => [r.cells[0].innerText.trim(), r.cells[r.cells.length - 1].innerText.trim()]));
    const want = [];
    for (const e of dash.recentEnquiries) want.push([e.enquiry_code, await indiaDateTime(page, e.created_at)]);
    assert.deepEqual(rows, want, 'Latest visitors: capture times in India time');
    // The Today tile opens today's India date.
    const n = num(await page.textContent('#kpiTodayEnquiries'));
    assert.equal(n, dash.kpis.todayEnquiries);
    await listChange(page, () => page.click('#kpiCardToday'));
    assert.deepEqual([await page.inputValue('#enqFilterFrom'), await page.inputValue('#enqFilterTo')], [TODAY, TODAY], 'the Today tile opens today (India)');
    assert.equal(num(await page.textContent('#enqResultCountBadge')), n, 'the list has as many as the tile');
    assert.deepEqual(page.errors, []);
  });
});

uiTest('ADR02 Dashboard: the filters are kept in the address without adding Back steps, survive a refresh, and go with Export Excel (named with the India date)', async () => {
  await withAdmin('/admin', { clock: true }, async (page) => {
    await dashReady(page);
    const steps = await page.evaluate(() => history.length);
    const from = addDays(TODAY, -30);
    await dashChange(page, () => page.selectOption('#dashExhibitionFilter', String(EX.auto)));
    await dashChange(page, () => page.fill('#dashDateFrom', from));
    await dashChange(page, () => page.fill('#dashDateTo', TODAY));
    assert.deepEqual(query(page), { exhibitionId: String(EX.auto), from, to: TODAY }, 'the address holds the filters');
    assert.equal(await page.evaluate(() => history.length), steps, 'changing a filter adds no Back step');
    const qs = `exhibitionId=${EX.auto}&dateFrom=${from}&dateTo=${TODAY}`;
    const total = await apiTotal(qs);
    assert.equal(num(await page.textContent('#kpiTotalEnquiries')), total);

    await page.reload();
    await dashReady(page);
    assert.deepEqual([await page.inputValue('#dashExhibitionFilter'), await page.inputValue('#dashDateFrom'), await page.inputValue('#dashDateTo')], [String(EX.auto), from, TODAY], 'after a refresh');
    assert.equal(num(await page.textContent('#kpiTotalEnquiries')), total, 'the same figure after a refresh');

    const asked = page.waitForRequest((r) => isPath('/api/enquiries/export/excel')(r));
    const { file, name } = await download(page, '#qaExportExcelBtn');
    const sent = Object.fromEntries(new URL((await asked).url()).searchParams);
    assert.deepEqual(sent, { exhibitionId: String(EX.auto), dateFrom: from, dateTo: TODAY }, 'the export asks for what the dashboard shows');
    assert.equal(name, `exhibition-enquiries-${TODAY}.xlsx`, 'the file is named with the India date');
    assert.equal(await sheetRows(file), total, 'the file has as many visitors as the Total tile');

    // Leaving and coming back by the menu keeps the filters too.
    await page.click('.side-link[data-view="enquiries"]');
    await page.waitForSelector('#view-enquiries:not(.hidden)');
    await dashChange(page, () => page.click('.side-link[data-view="dashboard"]'));
    assert.deepEqual(query(page), { exhibitionId: String(EX.auto), from, to: TODAY }, 'back on the dashboard by the menu');
    await dashChange(page, () => page.click('#dashResetFilterBtn'));
    assert.deepEqual(query(page), {}, 'Clear empties the address');
    assert.deepEqual(page.errors, []);
  });
});

uiTest('ADR03 Dashboard: a Latest visitors row opens its enquiry by click and by keyboard', async () => {
  await withAdmin('/admin', {}, async (page) => {
    await dashReady(page);
    const rows = page.locator('#dashRecentTableBody tr[data-row-id]');
    assert.ok(await rows.count() >= 2, 'Latest visitors has rows that open');
    const code0 = (await rows.nth(0).locator('td').first().innerText()).trim();
    await rows.nth(0).focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm');
    assert.equal(await page.textContent('#drawerTitle'), `Enquiry ${code0}`, 'Enter opens the focused visitor');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('#drawerBackdrop.open'));
    const code1 = (await rows.nth(1).locator('td').first().innerText()).trim();
    await rows.nth(1).locator('td').nth(1).click();
    await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm');
    assert.equal(await page.textContent('#drawerTitle'), `Enquiry ${code1}`, 'a click opens that visitor');
    assert.deepEqual(page.errors, []);
  });
});

uiTest('ADR04 Dashboard: a From date after the To date says so by the dates and greys out the old figures until it is fixed', async () => {
  await withAdmin('/admin', {}, async (page) => {
    await dashReady(page);
    const reversed = [];
    page.on('request', (r) => {
      const u = new URL(r.url());
      if (u.pathname === '/api/reports/dashboard' && u.searchParams.get('dateFrom') > (u.searchParams.get('dateTo') || '9')) reversed.push(u.search);
    });
    await dashChange(page, () => page.fill('#dashDateTo', addDays(TODAY, -5)));
    await page.fill('#dashDateFrom', TODAY);
    await page.idle();
    assert.ok(await visible(page, '#dashRangeError'), 'a message shows by the dates');
    assert.match(await page.textContent('#dashRangeError'), /From date is after the To date/);
    assert.equal(await page.getAttribute('#dashDateFrom', 'aria-invalid'), 'true');
    const stale = await page.$$eval('#view-dashboard [data-dash-figures]', (els) => els.map((e) => e.inert && Number(getComputedStyle(e).opacity) < 1));
    assert.ok(stale.length >= 3 && stale.every(Boolean), 'the tiles, charts and Latest visitors are greyed out and cannot be clicked');
    assert.deepEqual(reversed, [], 'no figures are asked for with the dates the wrong way round');

    await dashChange(page, () => page.fill('#dashDateFrom', addDays(TODAY, -10)));
    assert.ok(!(await visible(page, '#dashRangeError')), 'the message goes once the dates are in order');
    const fresh = await page.$$eval('#view-dashboard [data-dash-figures]', (els) => els.map((e) => !e.inert && getComputedStyle(e).opacity === '1'));
    assert.ok(fresh.every(Boolean), 'the figures are back');
    assert.equal(num(await page.textContent('#kpiTotalEnquiries')), await apiTotal(`dateFrom=${addDays(TODAY, -10)}&dateTo=${addDays(TODAY, -5)}`));
    assert.deepEqual(page.errors, []);
  });
});

uiTest('ADR05 Dashboard: Open conversations shows WhatsApp, Email and the total for the filters, and opens the chosen channel with the exhibition', async () => {
  const all = (await dashApi()).kpis.openConversationsByChannel;
  const auto = (await dashApi(`exhibitionId=${EX.auto}`)).kpis.openConversationsByChannel;
  assert.deepEqual([auto.whatsapp, auto.email], [1, 1], 'Automation has one open WhatsApp chat and one open email');
  await withAdmin('/admin', {}, async (page) => {
    await dashReady(page);
    const shown = async () => [num(await page.textContent('#kpiOpenWa')), num(await page.textContent('#kpiOpenEmail')), num(await page.textContent('#kpiOpenConversations'))];
    assert.deepEqual(await shown(), [all.whatsapp, all.email, all.total], 'all exhibitions');
    await dashChange(page, () => page.selectOption('#dashExhibitionFilter', String(EX.auto)));
    assert.deepEqual(await shown(), [auto.whatsapp, auto.email, auto.total], 'Automation only');

    // The chats listed, once the list has loaded.
    const listed = async (want, label) => {
      const ok = await page.waitForFunction((w) => [...document.querySelectorAll('#lxItems .lx-item-name')].map((e) => e.textContent.trim()).join('|') === w, want.join('|'), { timeout: 8000 }).then(() => true, () => false);
      if (!ok) assert.deepEqual(await page.$$eval('#lxItems .lx-item-name', (els) => els.map((e) => e.textContent.trim())), want, label);
    };

    // Email: the email page, open chats of this exhibition.
    await page.click('#kpiCardConversations [data-conv-channel="email"]');
    await page.waitForFunction(() => location.pathname === '/admin/conversations/email');
    await listed(['Sent Person ADR'], 'the open email chats of Automation');
    assert.equal(await page.inputValue('#lxStatus'), 'open');

    // The tile itself: the channel that has open chats (WhatsApp first).
    await page.goBack();
    await dashReady(page);
    assert.equal(await page.inputValue('#dashExhibitionFilter'), String(EX.auto));
    await page.click('#kpiCardConversations .kpi-label');
    await page.waitForFunction(() => location.pathname === '/admin/conversations/whatsapp');
    await listed(['Late Person ADR'], 'the open WhatsApp chats of Automation');
    assert.deepEqual(page.errors, []);
  });
});

// =================================================================== REPORTS

uiTest('ADR06 Reports: periods are India days; the tab, exhibition and period stay in the address and survive a refresh; Export Excel is named with the India date', async () => {
  await withAdmin('/admin/reports/enquiries', { clock: true }, async (page) => {
    await page.waitForSelector('#repEnqKpis .kpi-card');
    await page.idle();
    const steps = await page.evaluate(() => history.length);
    const dates = async () => [await page.inputValue('#repDateFrom'), await page.inputValue('#repDateTo')];
    await reportChange(page, () => page.selectOption('#repPeriod', 'today'));
    assert.deepEqual(await dates(), [TODAY, TODAY], 'Today is the India date');
    assert.equal(num((await tile(page, '#repEnqKpis', 0)).value), await apiTotal(`dateFrom=${TODAY}&dateTo=${TODAY}`));
    await reportChange(page, () => page.selectOption('#repPeriod', '7d'));
    assert.deepEqual(await dates(), [addDays(TODAY, -6), TODAY], 'Last 7 days end today (India)');
    await reportChange(page, () => page.selectOption('#repPeriod', 'month'));
    assert.deepEqual(await dates(), [monthStart(TODAY), TODAY], 'This month (India)');
    await reportChange(page, () => page.selectOption('#repExhibitionFilter', String(EX.indtech)));
    assert.deepEqual(query(page), { exhibitionId: String(EX.indtech), period: 'month' }, 'the address holds the exhibition and period');
    assert.equal(await page.evaluate(() => history.length), steps, 'changing a filter adds no Back step');

    await page.click('[data-rep-tab="salespeople"]');
    await page.waitForSelector('#repPanel-salespeople:not(.hidden) #repSalesTableBody tr');
    assert.equal(new URL(page.url()).pathname, '/admin/reports/salespeople');
    assert.deepEqual(query(page), { exhibitionId: String(EX.indtech), period: 'month' }, 'another tab keeps the filters in its address');
    await page.reload();
    await page.waitForSelector('#repPanel-salespeople:not(.hidden) #repSalesTableBody tr');
    await page.idle();
    assert.deepEqual([await page.inputValue('#repExhibitionFilter'), await page.inputValue('#repPeriod'), ...(await dates())], [String(EX.indtech), 'month', monthStart(TODAY), TODAY], 'after a refresh');
    await page.goBack();
    await page.waitForSelector('#repPanel-enquiries:not(.hidden)');
    assert.equal(await page.inputValue('#repExhibitionFilter'), String(EX.indtech), 'Back to the previous tab keeps the filters');

    // Custom dates are kept as dates.
    const from = addDays(TODAY, -40);
    await reportChange(page, () => page.fill('#repDateFrom', from));
    assert.equal(await page.inputValue('#repPeriod'), 'custom');
    assert.deepEqual(query(page), { exhibitionId: String(EX.indtech), from, to: TODAY });

    // With no end date the trend ends today (India).
    await reportChange(page, () => page.selectOption('#repPeriod', 'all'));
    await page.click('[data-rep-trend="day"]');
    const last = await page.locator('#repTrendChart .col').last().getAttribute('title');
    const todayWords = await page.evaluate((d) => new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`)), TODAY);
    assert.ok(last.startsWith(`${todayWords}:`), `the last bar is "${last}", today in India is ${todayWords}`);

    await reportChange(page, () => page.selectOption('#repPeriod', '30d'));
    const asked = page.waitForRequest((r) => isPath('/api/reports/export/excel')(r));
    const { name } = await download(page, '#exportAnalyticsExcelBtn');
    assert.deepEqual(Object.fromEntries(new URL((await asked).url()).searchParams), { exhibitionId: String(EX.indtech), dateFrom: addDays(TODAY, -29), dateTo: TODAY });
    assert.equal(name, `exhibition-analytics-${TODAY}.xlsx`, 'the file is named with the India date');
    assert.deepEqual(page.errors, []);
  });
});

uiTest('ADR07 Reports: each Sales tile opens its list with the report\'s exhibition and dates; Won opens the accepted quotations', async () => {
  await withAdmin('/admin/reports/sales', {}, async (page) => {
    await page.waitForSelector('#repSalesKpis .kpi-card');
    await reportChange(page, () => page.selectOption('#repExhibitionFilter', String(EX.indtech)));
    await reportChange(page, () => page.selectOption('#repPeriod', 'month'));
    const from = await page.inputValue('#repDateFrom');
    const to = await page.inputValue('#repDateTo');
    const sales = (await c.api('GET', `/api/reports/sales?exhibitionId=${EX.indtech}&from=${from}&to=${to}`, { token: tok.admin })).body.totals;
    const opens = async (i, pathname, want, rows = null) => {
      const t = await tile(page, '#repSalesKpis', i);
      assert.ok(t.clickable, `${t.label} can be clicked`);
      await page.click(`#repSalesKpis [data-kpi="${i}"]`);
      await page.waitForFunction((p) => location.pathname === p, pathname);
      await page.idle();
      // The address carries the filters (the list may add its own settings to it).
      const got = query(page);
      assert.deepEqual(Object.fromEntries(Object.keys(want).map((k) => [k, got[k]])), want, `${t.label} opens ${pathname} with the report's filters`);
      for (const k of ['exhibition', 'from', 'to', 'stage']) if (!(k in want)) assert.ok(!(k in got), `${t.label}: no ${k} in the address`);
      assert.ok(!(await drawerOpen(page)), `${t.label}: no panel opens on top of the list`);
      if (rows !== null) {
        // The documents list reads those filters from the address and shows what the tile counts.
        const listed = await page.locator('#docsList tr[data-doc-row]').count();
        assert.equal(listed, rows, `${t.label}: the list shows ${listed}, the tile counts ${rows}`);
      }
      await page.goBack();
      await page.waitForSelector('#view-reports:not(.hidden) #repPanel-sales:not(.hidden) #repSalesKpis .kpi-card');
      await page.idle();
      assert.equal(await page.inputValue('#repExhibitionFilter'), String(EX.indtech), `Back from ${t.label} keeps the report's filters`);
      return t;
    };
    const ex = String(EX.indtech);
    const quoted = await opens(0, '/admin/quotations', { exhibition: ex, from, to }, sales.quotations);
    // The documents list answers those filters with the quotations the tile counts.
    assert.equal(num(quoted.hint), sales.quotations);
    assert.equal((await docIds(`type=quotation&current=1&exhibitionId=${ex}&from=${from}&to=${to}`)).length, sales.quotations, 'the quotations list for the same filters');
    const won = await opens(1, '/admin/quotations', { exhibition: ex, from, to, stage: 'accepted' }, sales.accepted);
    assert.match(won.hint, new RegExp(`^${sales.accepted} accepted`));
    assert.equal((await docIds(`type=quotation&stage=accepted&exhibitionId=${ex}&from=${from}&to=${to}`)).length, sales.accepted, 'the accepted quotations for the same filters');
    await opens(2, '/admin/tax-invoices', { exhibition: ex, from, to, stage: 'issued' });
    // Received and Due keep the report's exhibition too (the payments list filters by it).
    await opens(3, '/admin/payments', { exhibition: ex, from, to });
    await opens(4, '/admin/payments', { exhibition: ex, tab: 'due' });
    assert.deepEqual(page.errors, []);
  });
});

// A documents list keeps its Exhibition filter in the address as ?exhibition=<id> (the address the
// Sales tiles open, and what the list writes when the filter is picked there). The same key is the
// address of the Exhibition panel on other pages, so on the documents pages it must stay a filter:
// a refresh, or Back and then Forward, shows the same list with no panel on top (?salesperson= too).
uiTest('ADR14 Reports: a list opened from a Sales tile is the same list after a refresh, with no panel on top', async () => {
  await withAdmin('/admin/reports/sales', {}, async (page) => {
    await page.waitForSelector('#repSalesKpis .kpi-card');
    await reportChange(page, () => page.selectOption('#repExhibitionFilter', String(EX.indtech)));
    await page.click('#repSalesKpis [data-kpi="0"]');
    await page.waitForFunction(() => location.pathname === '/admin/quotations');
    await page.idle();
    const address = page.url();
    const listed = await page.locator('#docsList tr[data-doc-row]').count();
    await page.reload();
    await page.waitForSelector('#view-documents:not(.hidden) #docsList');
    await page.idle();
    await page.waitForTimeout(300);
    assert.equal(page.url(), address, 'the same address after the refresh');
    assert.ok(!(await drawerOpen(page)), `no panel on top of the list (${await page.textContent('#drawerTitle')} opened)`);
    assert.equal(await page.locator('#docsList tr[data-doc-row]').count(), listed, 'the same list after the refresh');
    assert.deepEqual(page.errors, []);
  });
});

uiTest('ADR08 Reports: the admin\'s Salespeople row is tagged and counted; archived and cancelled exhibitions say so; the Welcome tile opens as many as it shows', async () => {
  await withAdmin('/admin/reports/salespeople', {}, async (page) => {
    await page.waitForSelector(`#repSalesTableBody tr[data-row-id="${U.admin}"]`);
    const [who, count] = await page.$eval(`#repSalesTableBody tr[data-row-id="${U.admin}"]`, (r) => [r.cells[0].innerText.trim(), r.cells[1].innerText.trim()]);
    assert.match(who, /\bAdmin\b/, 'the admin\'s row is tagged Admin');
    assert.equal(num(count), await apiTotal(`salespersonId=${U.admin}`), 'the admin\'s row counts the enquiries the admin captured');
    const others = await page.$$eval('#repSalesTableBody tr[data-row-id]', (rows) => rows.filter((r) => /\bAdmin\b/.test(r.cells[0].innerText)).length);
    assert.equal(others, 1, 'only the admin is tagged Admin');

    await page.click('[data-rep-tab="exhibitions"]');
    await page.waitForSelector('#repPanel-exhibitions:not(.hidden) #repExTableBody tr');
    const row = (id) => page.$eval(`#repExTableBody tr[data-row-id="${id}"]`, (r) => [r.cells[0].innerText.trim(), r.cells[1].innerText.trim()]);
    const [archivedName] = await row(EX.archived);
    assert.match(archivedName, /\bArchived\b/, 'the archived exhibition is marked Archived');
    const [, cancelledStatus] = await row(EX.cancelled);
    assert.equal(cancelledStatus, 'Cancelled');
    assert.doesNotMatch((await row(EX.indtech))[0], /\bArchived\b/);

    await page.click('[data-rep-tab="enquiries"]');
    await page.waitForSelector('#repPanel-enquiries:not(.hidden) #repEnqKpis .kpi-card');
    const t = await tile(page, '#repEnqKpis', 2);
    assert.match(t.label, /Welcome/);
    const failed = await apiTotal('welcomeStatus=failed');
    assert.ok(failed > 0);
    assert.equal(num(t.value), failed, `the tile shows the ${failed} not delivered, the ones it opens`);
    await listChange(page, () => page.click('#repEnqKpis [data-kpi="2"]'));
    assert.equal(await page.inputValue('#enqFilterWelcome'), 'failed');
    assert.equal(num(await page.textContent('#enqResultCountBadge')), failed);
    assert.deepEqual(page.errors, []);
  });
});

uiTest('ADR11 Phone (390 wide): the trend chart\'s month labels and the dashboard\'s day labels do not run into each other', async () => {
  await withAdmin('/admin', { width: 390, height: 844 }, async (page) => {
    await dashReady(page);
    const dayLabels = await chartLabels(page, '#dashDailyChart');
    assert.ok(dayLabels.length >= 2, 'the 14-day chart has labels');
    for (let i = 1; i < dayLabels.length; i += 1) assert.ok(dayLabels[i].left >= dayLabels[i - 1].right + 2, `dashboard: "${dayLabels[i - 1].text}" runs into "${dayLabels[i].text}"`);
    await page.goto(`${base}/admin/reports/enquiries`);
    await page.waitForSelector('#repPanel-enquiries:not(.hidden) #repEnqKpis .kpi-card');
    await page.idle();
    await reportChange(page, () => page.fill('#repDateFrom', addDays(TODAY, -700)));
    await page.waitForSelector('#repTrendChart .col');
    assert.ok(await page.$eval('[data-rep-trend="month"]', (b) => b.classList.contains('active')), 'a long period is shown by month');
    const labels = await chartLabels(page, '#repTrendChart');
    assert.ok(labels.length >= 2, 'the trend chart has labels');
    for (let i = 1; i < labels.length; i += 1) assert.ok(labels[i].left >= labels[i - 1].right + 2, `trend: "${labels[i - 1].text}" runs into "${labels[i].text}"`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0, 'no sideways scroll');
    assert.deepEqual(page.errors, []);
  });
});

uiTest('ADR13 Reports: a From date after the To date says so by the dates and greys out the old figures until it is fixed', async () => {
  await withAdmin('/admin/reports/enquiries', {}, async (page) => {
    await page.waitForSelector('#repEnqKpis .kpi-card');
    await page.idle();
    await reportChange(page, () => page.fill('#repDateTo', addDays(TODAY, -5)));
    await page.fill('#repDateFrom', TODAY);
    await page.idle();
    assert.ok(await visible(page, '#repRangeError'), 'a message shows by the dates');
    assert.match(await page.textContent('#repRangeError'), /From date is after the To date/);
    assert.ok(await page.$eval('#repPanel-enquiries', (e) => e.inert && Number(getComputedStyle(e).opacity) < 1), 'the figures are greyed out and cannot be clicked');
    await reportChange(page, () => page.fill('#repDateFrom', addDays(TODAY, -10)));
    assert.ok(!(await visible(page, '#repRangeError')), 'the message goes once the dates are in order');
    assert.ok(await page.$eval('#repPanel-enquiries', (e) => !e.inert && getComputedStyle(e).opacity === '1'), 'the figures are back');
    assert.equal(num((await tile(page, '#repEnqKpis', 0)).value), await apiTotal(`dateFrom=${addDays(TODAY, -10)}&dateTo=${addDays(TODAY, -5)}`));
    assert.deepEqual(page.errors, []);
  });
});

// =================================================================== BELL

uiTest('ADR09 Bell: a new notification shows up and the count changes without a click or a reload; an older one is dated in India time', async () => {
  // Ten days ago at 20:00 UTC: 01:30 the next day in India.
  const oldAt = Date.parse(`${addDays(TODAY, -10)}T20:00:00Z`);
  await db.run('INSERT INTO notifications (user_id, type, body, link, created_at, read_at) VALUES (?, ?, ?, ?, ?, ?)', [U.admin, 'enquiry', 'ADR older note', '/admin/enquiries', stamp(oldAt), stamp(oldAt)]);
  await c.api('POST', '/api/inbox/notifications/read', { token: tok.admin, body: {} });
  await withAdmin('/admin', {}, async (page) => {
    await page.waitForFunction(() => document.getElementById('notifBadge').classList.contains('hidden'));
    await page.waitForTimeout(800); // the live stream connects
    await inbox.notifyAdmins('enquiry', 'ADR live bell one', '/admin/enquiries');
    await page.waitForFunction(() => document.getElementById('notifBadge').textContent.trim() === '1' && !document.getElementById('notifBadge').classList.contains('hidden'), null, { timeout: 5000 })
      .catch(() => assert.fail('the badge does not show 1 without a click'));
    await page.click('#notifBtn');
    await page.waitForSelector('#notifPanel .notif-item:has-text("ADR live bell one")');
    await inbox.notifyAdmins('enquiry', 'ADR live bell two', '/admin/enquiries');
    await page.waitForSelector('#notifPanel .notif-item:has-text("ADR live bell two")', { timeout: 5000 })
      .catch(() => assert.fail('the open list does not show the new notification'));
    await page.waitForFunction(() => document.getElementById('notifBadge').textContent.trim() === '2');
    const when = (await page.textContent('#notifPanel .notif-item:has-text("ADR older note") .notif-time')).trim();
    const india = await page.evaluate((ms) => new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }).format(new Date(ms)), oldAt);
    assert.equal(when, india, 'a notification from ten days ago shows its India date');
    assert.deepEqual(page.errors, []);
  });
});

uiTest('ADR10 Bell: a chat opened from the bell is one step; Back returns to the page you were on', async () => {
  await inbox.notify([U.admin], 'mention', CONV.sentMail, null, 'ADR please look at this email chat');
  await withAdmin('/admin', {}, async (page) => {
    await dashReady(page);
    const steps = await page.evaluate(() => history.length);
    await page.click('#notifBtn');
    await page.click('#notifPanel .notif-item:has-text("ADR please look at this email chat")');
    await page.waitForFunction((id) => location.pathname === `/admin/conversations/email/${id}`, CONV.sentMail.id);
    await page.waitForSelector('.lx-head-name');
    await page.idle();
    assert.equal(await page.evaluate(() => history.length), steps + 1, 'one step in the history');
    await page.evaluate(() => history.back());
    await page.waitForFunction(() => location.pathname === '/admin');
    await dashReady(page);
    assert.ok(await page.isVisible('#view-dashboard'), 'Back shows the dashboard again');
    assert.deepEqual(page.errors, []);
  });
});

// =================================================================== DOCUMENTS LIST FILTERS (API)

apiTest('ADR12 Documents list: From and To are India days, and a search matches % _ and ! as typed', async () => {
  // A quotation made at 01:00 India time today (19:30 UTC yesterday), one at 23:30 India time
  // yesterday (18:00 UTC yesterday).
  const early = await makeQuotation(E.FAILED.id);
  const late = await makeQuotation(E.OLDER.id);
  await db.run('UPDATE sales_documents SET created_at = ? WHERE id = ?', [stamp(dayStart(TODAY) + 3600000), early.id]);
  await db.run('UPDATE sales_documents SET created_at = ? WHERE id = ?', [stamp(dayStart(TODAY) - 1800000), late.id]);
  const today = await docIds(`from=${TODAY}&to=${TODAY}`);
  assert.ok(today.includes(early.id), 'made at 01:00 India time today: listed for today');
  assert.ok(!today.includes(late.id), 'made at 23:30 India time yesterday: not listed for today');
  const yesterday = await docIds(`from=${YESTERDAY}&to=${YESTERDAY}`);
  assert.ok(yesterday.includes(late.id) && !yesterday.includes(early.id), 'yesterday (India) has only the 23:30 one');
  const both = await docIds(`from=${YESTERDAY}&to=${TODAY}`);
  assert.ok(both.includes(early.id) && both.includes(late.id));
  assert.ok((await docIds(`from=${TODAY}`)).includes(early.id), 'From alone');
  assert.ok(!(await docIds(`to=${YESTERDAY}`)).includes(early.id), 'To alone');
  const odd = await c.api('GET', '/api/documents?from=2026-02-30&to=not-a-day', { token: tok.admin });
  assert.equal(odd.status, 200, 'a date that is not real is left out, not an error');

  // Search: what is typed is what is found.
  const names = { pct: 'Hundred 100% Pure ADR', pct2: 'Hundred 1000 Pure ADR', under: 'A_B Traders ADR', under2: 'AxB Traders ADR', bang: 'Bang! Works ADR' };
  const made = {};
  for (const [k, company] of Object.entries(names)) {
    made[k] = await makeQuotation(E.TODAY.id);
    await db.run('UPDATE sales_documents SET customer_company = ? WHERE id = ?', [company, made[k].id]);
  }
  const find = (q) => docIds(`search=${encodeURIComponent(q)}`);
  assert.deepEqual(await find('100%'), [made.pct.id], '"100%" finds only "100%"');
  assert.deepEqual(await find('A_B'), [made.under.id], '"A_B" finds only "A_B"');
  assert.deepEqual(await find('Bang!'), [made.bang.id], '"Bang!" finds "Bang!"');
  assert.deepEqual((await find('Hundred')).sort((a, b) => a - b), [made.pct.id, made.pct2.id], 'a plain word still finds both');
  assert.deepEqual(await find('%'), [made.pct.id], 'a lone % is a percent sign, not "anything"');
});
