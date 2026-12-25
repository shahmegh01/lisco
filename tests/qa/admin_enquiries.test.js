'use strict';
// QA ADMIN ENQUIRIES: the admin's Enquiries page and enquiry drawer, driven in a real browser and
// checked against what the API says about the same records: India time and India days, the
// quantity checks, the Salesperson and Exhibition filters, the list kept in the address, the quick
// chips, the exports' order, the drawer staying open (status, notes), History in words, the stall
// note and contact fields, and Start chat (asks first, one step, its own channel).
//
// The file starts its own app on a throwaway SQLite database (tests/qa/helpers.js start()) and
// back-dates records in it, so it is skipped when QA_BASE_URL points at a running site.
//
//   NODE_ENV=test node --test tests/qa/admin_enquiries.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const qa = require('./helpers');

const EXTERNAL = Boolean(process.env.QA_BASE_URL);
const SKIP = EXTERNAL ? 'needs its own throwaway database (it back-dates records)' : (qa.browserExe ? false : 'no Chrome or Edge to drive');
const uiTest = (name, fn) => test(name, { skip: SKIP }, fn);

let base;
let c;
let db;
let browser;
const tok = {};
const U = {}; // user ids
const NAME = {}; // user names
const EX = {}; // exhibitions
let PROD = []; // active products
const V = {}; // this file's visitors
const DOWNLOADS = fs.mkdtempSync(path.join(os.tmpdir(), 'lisco-aeq-'));

// ---------------------------------------------------------------- time, numbers
const DAY = 86400000;
const IST = 5.5 * 3600000;
const istDay = (ms = Date.now()) => new Date(ms + IST).toISOString().slice(0, 10);
const stamp = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const digits = (s) => String(s ?? '').replace(/\D/g, '');
const num = (s) => Number(digits(s)) || 0;
// A stored UTC time as a person in India reads it ('11 Mar 2026, 1:45 am').
const istText = (utc) => new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit',
}).format(new Date(`${String(utc).replace(' ', 'T')}Z`));
const squash = (s) => String(s ?? '').replace(/[\s\u00a0\u202f]+/g, ' ').trim().toLowerCase();

const MOBILE_BASE = Number(qa.uniqueMobile().slice(1));
let mobileCount = 0;
const newMobile = () => {
  mobileCount += 1;
  return `9${String((MOBILE_BASE + mobileCount * 7919) % 1e9).padStart(9, '0')}`;
};

// ---------------------------------------------------------------- API helpers
async function capture(who, body) {
  const r = await c.api('POST', '/api/enquiries', {
    token: tok[who],
    body: { confirm_duplicate: true, scan_method: 'manual', exhibition_id: EX.a, mobile: newMobile(), products: [{ product_id: PROD[0].id, quantity: 1 }], ...body },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.enquiry;
}
async function getEnquiry(id) {
  const r = await c.api('GET', `/api/enquiries/${id}`, { token: tok.admin });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.enquiry;
}
async function apiTotal(qs = '') {
  const r = await c.api('GET', `/api/enquiries?limit=1${qs ? `&${qs}` : ''}`, { token: tok.admin });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.pagination.total;
}
async function setStatus(id, status) {
  const r = await c.api('PATCH', `/api/enquiries/${id}/status`, { token: tok.admin, body: { status } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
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

// ---------------------------------------------------------------- test data
async function seed() {
  const keep = (key, en, extra = {}) => { V[key] = { id: en.id, code: en.enquiry_code, ...extra }; };

  // Captured at 20:15 UTC on 10 March: 01:45 on 11 March in India. A note at 01:50, history at 01:55.
  keep('time', await capture('rahul', { company_name: 'Time Zone QAE', contact_name: 'Night Shift QAE', scan_method: 'qr' }));
  const note = await c.api('POST', `/api/enquiries/${V.time.id}/notes`, { token: tok.admin, body: { note: 'Night note QAE' } });
  assert.equal(note.status, 201, JSON.stringify(note.body));

  // 00:10 in India today (still yesterday in UTC).
  keep('early', await capture('rahul', { exhibition_id: EX.b, company_name: 'Early Bird QAE', contact_name: 'Dawn Visitor QAE' }));
  keep('qty', await capture('rahul', { exhibition_id: EX.b, company_name: 'Quantity Check QAE', contact_name: 'Count Me QAE', products: [{ product_id: PROD[1].id, quantity: 1 }, { product_id: PROD[2].id, quantity: 4 }] }));
  keep('status', await capture('rahul', { company_name: 'Status Keep QAE', contact_name: 'Stay Open QAE' }));
  keep('note', await capture('rahul', { exhibition_id: EX.b, company_name: 'Notes Tab QAE', contact_name: 'Note Taker QAE' }));
  keep('hist', await capture('rahul', { company_name: 'History Words QAE', contact_name: 'Plain Words QAE' }));
  V.stall = { notes: 'Needs 20 units by March; call after 4 pm', whatsapp: newMobile(), mobile: newMobile() };
  keep('stall', await capture('rahul', {
    company_name: 'Stall Note QAE', contact_name: 'Stall Visitor QAE', mobile: V.stall.mobile, whatsapp_number: V.stall.whatsapp,
    city: 'Pune', state: 'Maharashtra', pincode: '411001', notes: V.stall.notes, email: 'stall@qae-visitor.in',
  }), V.stall);
  keep('mobile', await capture('rahul', { exhibition_id: EX.b, company_name: 'Mobile Typo QAE', contact_name: 'Typo Fix QAE' }));
  keep('chat', await capture('rahul', { exhibition_id: EX.b, company_name: 'Chat Start QAE', contact_name: 'Chat Person QAE', email: 'chat@qae-visitor.in' }));
  keep('other', await capture('rahul', { exhibition_id: EX.b, company_name: 'Second Chat QAE', contact_name: 'Other Person QAE', email: 'other@qae-visitor.in' }));
  keep('admin', await capture('admin', { company_name: 'Owner Captured QAE', contact_name: 'Admin Visitor QAE' }));
  keep('failed', await capture('rahul', { exhibition_id: EX.b, company_name: 'Welcome Failed QAE', contact_name: 'No Welcome QAE' }));
  for (let i = 1; i <= 16; i += 1) {
    keep(`fill${i}`, await capture(i % 2 ? 'rahul' : 'priya', { company_name: `Filler QAE ${String(i).padStart(2, '0')}`, contact_name: `Filler Person ${i}` }));
  }

  // An exhibition with one visitor, then archived.
  const created = await c.api('POST', '/api/exhibitions', {
    token: tok.admin,
    body: { name: `Archived Expo QAE ${Date.now()}`, venue: 'Hall 9', start_date: istDay(Date.now() - 5 * DAY), end_date: istDay(), status: 'active', salesperson_ids: [U.rahul] },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const ex = created.body.exhibition || created.body;
  EX.archived = ex.id;
  EX.archivedName = ex.name;
  keep('arch', await capture('rahul', { exhibition_id: ex.id, company_name: 'Archived Lead QAE', contact_name: 'Old Show QAE' }));
  const archived = await c.api('PATCH', `/api/exhibitions/${ex.id}/archive`, { token: tok.admin });
  assert.equal(archived.status, 200, JSON.stringify(archived.body));

  // The History visitor: closed, a note and a quotation.
  await setStatus(V.hist.id, 'closed');
  const histNote = await c.api('POST', `/api/enquiries/${V.hist.id}/notes`, { token: tok.admin, body: { note: 'Asked for a site visit QAE' } });
  assert.equal(histNote.status, 201, JSON.stringify(histNote.body));
  await makeQuotation(V.hist.id);

  // Let the queued welcomes settle (WhatsApp and email are off in tests), then set the times above
  // and one failed welcome.
  const ids = Object.values(V).map((v) => v.id);
  for (let i = 0; i < 100; i += 1) {
    const rows = await db.query(`SELECT wa_status, email_status FROM enquiries WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    if (rows.every((r) => r.wa_status && r.wa_status !== 'pending' && r.email_status && r.email_status !== 'pending')) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  await db.run('UPDATE enquiries SET created_at = ? WHERE id = ?', ['2026-03-10 20:15:00', V.time.id]);
  await db.run('UPDATE enquiry_notes SET created_at = ? WHERE enquiry_id = ?', ['2026-03-10 20:20:00', V.time.id]);
  await db.run("UPDATE activity_logs SET created_at = ? WHERE entity_type = 'enquiry' AND entity_id = ?", ['2026-03-10 20:25:00', V.time.id]);
  await db.run('UPDATE enquiries SET created_at = ? WHERE id = ?', [stamp(Date.parse(`${istDay()}T00:10:00+05:30`)), V.early.id]);
  await db.run("UPDATE enquiries SET wa_status = 'failed', wa_error = '(#131026) Message undeliverable' WHERE id = ?", [V.failed.id]);
}

test.before(async () => {
  if (SKIP) return;
  base = await qa.start();
  c = qa.client(base);
  db = require('../../server/db'); // the throwaway database the app above is using
  tok.admin = await c.admin();
  for (const u of ['rahul', 'priya']) tok[u] = await c.rep(u);
  for (const k of Object.keys(tok)) {
    const me = (await c.api('GET', '/api/auth/me', { token: tok[k] })).body.user;
    U[k] = me.id;
    NAME[k] = me.name;
  }
  const exs = (await c.api('GET', '/api/exhibitions', { token: tok.admin })).body.exhibitions;
  EX.a = exs.find((e) => /IND-TECH/i.test(e.name)).id;
  EX.b = exs.find((e) => /Automation/i.test(e.name)).id;
  PROD = (await c.api('GET', '/api/products', { token: tok.admin })).body.products.filter((p) => p.is_active);
  assert.ok(PROD.length >= 4, 'the demo catalog has products');
  await seed();
  browser = await qa.launchBrowser();
});
test.after(async () => {
  if (browser) await browser.close();
  fs.rmSync(DOWNLOADS, { recursive: true, force: true });
  await qa.stop();
});

// ---------------------------------------------------------------- browser helpers
// Signed in as the admin (the token is put where the page keeps it), on `at`.
async function openAdmin({ width = 1440, height = 900, at = '/admin/enquiries', tz = 'Asia/Kolkata', before } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, timezoneId: tz, serviceWorkers: 'block', acceptDownloads: true });
  ctx.setDefaultTimeout(10000);
  await ctx.addInitScript(([k, t]) => {
    try { if (!localStorage.getItem(k)) localStorage.setItem(k, t); } catch (_) { /* no storage */ }
  }, ['leadpro_admin_token', tok.admin]);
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
  if (before) await before(page);
  await page.goto(base + at);
  await page.waitForSelector('#adminWorkspace:not(.hidden)');
  await page.idle();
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
// Runs an action that reloads the list and waits for it to settle.
async function listChange(page, action) {
  const res = page.waitForResponse(isList, { timeout: 8000 }).catch(() => null);
  await action();
  await res;
  await page.idle();
}
async function search(page, q) {
  const res = page.waitForResponse((r) => isList(r) && (new URL(r.url()).searchParams.get('search') || '') === q.trim(), { timeout: 8000 }).catch(() => null);
  await page.fill('#enqFilterSearch', q);
  await res;
  await page.idle();
}
async function openDrawer(page, id, list = '') {
  await page.goto(`${base}/admin/enquiries?${list ? `${list}&` : ''}enquiry=${id}`);
  await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm');
  await page.idle();
}
const FILTER_IDS = ['enqFilterSearch', 'enqFilterSalesperson', 'enqFilterProduct', 'enqFilterExhibition', 'enqFilterWelcome', 'enqFilterStatus', 'enqFilterScan', 'enqFilterFrom', 'enqFilterTo'];
const filtersOf = (page) => page.evaluate((ids) => Object.fromEntries(ids.map((id) => [id, document.getElementById(id).value]).filter(([, v]) => v)), FILTER_IDS);
const countOf = async (page) => num(await page.textContent('#enqResultCountBadge'));
const codesOf = (page) => page.$$eval('#enquiriesTableBody tr[data-row-id]', (rows) => rows.map((r) => r.cells[0].querySelector('strong').textContent.trim()));
const statusesOf = (page) => page.$$eval('#enquiriesTableBody tr[data-row-id]', (rows) => rows.map((r) => r.cells[7].innerText.trim().toLowerCase()));
const activeChips = (page) => page.$$eval('#enqQuickChips .filter-chip.active', (els) => els.map((e) => e.dataset.chip));
const drawerOpen = (page) => page.evaluate(() => document.getElementById('drawerBackdrop').classList.contains('open'));
const overflowX = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const steps = (page) => page.evaluate(() => window.history.length);
const waitToast = (page, re) => page.waitForFunction((src) => new RegExp(src, 'i').test(document.getElementById('toastContainer')?.textContent || ''), re.source, { timeout: 10000 });
const putTo = (pattern) => (r) => r.request().method() === 'PUT' && pattern.test(new URL(r.url()).pathname);
// A download, the address it was asked for at, and the file.
async function download(page, selector, apiPath) {
  const asked = page.waitForRequest((r) => new URL(r.url()).pathname === apiPath, { timeout: 15000 });
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }), page.click(selector)]);
  const file = path.join(DOWNLOADS, `${Date.now()}-${dl.suggestedFilename()}`);
  await dl.saveAs(file);
  return { file, name: dl.suggestedFilename(), url: (await asked).url() };
}
async function firstSheet(file) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const values = wb.worksheets[0].getSheetValues().filter(Boolean).map((r) => r.slice(1));
  return { header: values[0] || [], rows: values.slice(1) };
}

// =================================================================== THE LIST

uiTest('AEQ01 CRM-B3: the list, "Submitted", notes and History show India time, whatever the computer\'s time zone', async () => {
  await withAdmin({ tz: 'America/New_York' }, async (page) => {
    await search(page, V.time.code);
    const row = `#enquiriesTableBody tr[data-row-id="${V.time.id}"]`;
    const listed = await page.$eval(`${row} td:first-child div`, (d) => d.textContent);
    assert.match(squash(listed), /^11 mar 2026,? 1:45 am$/, `the list says "${listed}" for 01:45 India time`);
    await page.click(`${row} td:nth-child(2)`);
    await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm');
    await page.idle();
    const submitted = (await page.$eval('#dtab-overview', (e) => e.innerText)).match(/Submitted:\s*([^\n]+)/)[1];
    assert.match(squash(submitted), /^11 mar 2026,? 1:45 am$/, `"Submitted: ${submitted}"`);
    await page.click('#drawerBody .drawer-tab[data-dtab="crm"]');
    assert.match(squash(await page.textContent('#drawerNotesList')), /11 mar 2026,? 1:50 am/, 'the note\'s time');
    await page.click('#drawerBody .drawer-tab[data-dtab="history"]');
    assert.match(squash(await page.textContent('#dtab-history')), /11 mar 2026,? 1:55 am/, 'History');
    assert.deepEqual(page.errors, []);
  });
});

uiTest('AEQ02 CRM-B4: at 00:30 in India, "Today" and the export file names use the India day', async () => {
  const today = istDay();
  const at = Date.parse(`${today}T00:30:00+05:30`);
  assert.notEqual(new Date(at).toISOString().slice(0, 10), today, 'still the day before in UTC');
  await withAdmin({ before: (p) => p.clock.setFixedTime(at) }, async (page) => {
    await search(page, V.early.code);
    await listChange(page, () => page.click('#enqQuickChips [data-chip="today"]'));
    assert.deepEqual([await page.inputValue('#enqFilterFrom'), await page.inputValue('#enqFilterTo')], [today, today], '"Today" is the India day');
    assert.deepEqual(await activeChips(page), ['today']);
    assert.deepEqual(await codesOf(page), [V.early.code], 'a visitor from 00:10 India time today is listed under Today');
    const xl = await download(page, '#exportEnquiriesExcelBtn', '/api/enquiries/export/excel');
    assert.equal(xl.name, `exhibition-enquiries-${today}.xlsx`);
    const csv = await download(page, '#exportEnquiriesCsvBtn', '/api/enquiries/export/csv');
    assert.equal(csv.name, `exhibition-enquiries-${today}.csv`);
    assert.deepEqual(page.errors, []);
  });
});

uiTest('AEQ04 CRM-B8: the Salesperson filter lists an admin who captured enquiries as "<name> (admin)" and picks out theirs', async () => {
  await withAdmin({}, async (page) => {
    const options = await page.$$eval('#enqFilterSalesperson option', (o) => o.map((x) => [x.value, x.textContent.trim()]));
    assert.ok(options.some(([v, t]) => v === String(U.admin) && t === `${NAME.admin} (admin)`), `options: ${JSON.stringify(options)}`);
    assert.ok(options.some(([v, t]) => v === String(U.rahul) && t === NAME.rahul), 'a salesperson by name');
    await listChange(page, () => page.selectOption('#enqFilterSalesperson', String(U.admin)));
    const want = await apiTotal(`salespersonId=${U.admin}`);
    assert.ok(want >= 1);
    assert.equal(await countOf(page), want);
    assert.ok((await codesOf(page)).includes(V.admin.code));
    // The Reports admin row's link lands on the same choice.
    await page.goto(`${base}/admin/enquiries?salespersonId=${U.admin}`);
    await page.waitForSelector('#view-enquiries:not(.hidden) #enquiriesTableBody tr[data-row-id]');
    await page.idle();
    assert.equal(await page.inputValue('#enqFilterSalesperson'), String(U.admin));
    assert.equal(await countOf(page), want);
  });
});

uiTest('AEQ05 CRM-B13: "All enquiries" and the sidebar\'s Enquiries clear what a tile set; a tile still sets its own', async () => {
  await withAdmin({ at: '/admin' }, async (page) => {
    const dashboard = async () => {
      await page.click('.side-link[data-view="dashboard"]');
      await page.waitForSelector('#view-dashboard:not(.hidden) #kpiCardWelcomeFailed');
      await page.idle();
    };
    await page.waitForSelector('#view-dashboard:not(.hidden) #kpiCardWelcomeFailed');
    await listChange(page, () => page.click('#kpiCardWelcomeFailed'));
    assert.deepEqual(await filtersOf(page), { enqFilterWelcome: 'failed' }, 'the tile sets its filter');
    await dashboard();
    await listChange(page, () => page.click('#view-dashboard button:has-text("All enquiries")'));
    assert.deepEqual(await filtersOf(page), {}, '"All enquiries" shows them all');
    assert.equal(await countOf(page), await apiTotal());
    assert.equal(new URL(page.url()).search, '', 'and so does the address');
    await dashboard();
    await listChange(page, () => page.click('#kpiCardWelcomeFailed'));
    assert.deepEqual(await filtersOf(page), { enqFilterWelcome: 'failed' }, 'the tile still sets its filter');
    await dashboard();
    await listChange(page, () => page.click('.side-link[data-view="enquiries"]'));
    assert.deepEqual(await filtersOf(page), {}, 'the sidebar\'s Enquiries shows them all');
    assert.equal(await countOf(page), await apiTotal());
    assert.deepEqual(page.errors, []);
  });
});

uiTest('AEQ11 CRM-B21: filters, search, sort and page stay in the address: refresh, Back and a link show the same list; typing adds no steps', async () => {
  await withAdmin({}, async (page) => {
    await listChange(page, () => page.selectOption('#enqFilterExhibition', String(EX.a)));
    await listChange(page, () => page.selectOption('#enqFilterStatus', 'new'));
    const before = await steps(page);
    const typed = page.waitForResponse((r) => isList(r) && new URL(r.url()).searchParams.get('search') === 'Filler QAE', { timeout: 8000 });
    await page.type('#enqFilterSearch', 'Filler QAE', { delay: 20 });
    await typed;
    await page.idle();
    assert.equal(await steps(page), before, 'typing in the search adds no history steps');
    await listChange(page, () => page.click('#enquiriesTable thead .sort-btn[data-sort="company_name"]'));
    await listChange(page, () => page.click('#enquiriesTable thead .sort-btn[data-sort="company_name"]'));
    await listChange(page, () => page.click('#enqNextPageBtn'));
    assert.deepEqual(Object.fromEntries(new URL(page.url()).searchParams), { q: 'Filler QAE', exhibitionId: String(EX.a), status: 'new', sort: 'company_name-desc', page: '2' });
    const shown = { filters: await filtersOf(page), codes: await codesOf(page), info: await page.textContent('#enqPaginationInfo') };
    assert.equal(shown.info, 'Page 2 of 2 (16 total)');
    assert.deepEqual(shown.codes, [V.fill1.code], 'company Z to A: Filler QAE 01 is last');

    await page.reload();
    await page.waitForSelector('#view-enquiries:not(.hidden) #enquiriesTableBody tr[data-row-id]');
    await page.idle();
    assert.deepEqual(await filtersOf(page), shown.filters, 'filters and search after a refresh');
    assert.equal(await page.textContent('#enqPaginationInfo'), shown.info, 'the same page');
    assert.deepEqual(await codesOf(page), shown.codes);
    assert.equal(await page.$eval('#enquiriesTable thead .sort-btn[data-sort="company_name"]', (b) => b.closest('th').getAttribute('aria-sort')), 'descending', 'the same order');

    await page.click('.side-link[data-view="dashboard"]');
    await page.waitForSelector('#view-dashboard:not(.hidden)');
    await page.idle();
    await page.goBack();
    await page.waitForSelector('#view-enquiries:not(.hidden) #enquiriesTableBody tr[data-row-id]');
    await page.idle();
    assert.deepEqual(await filtersOf(page), shown.filters, 'Back to the list');
    assert.deepEqual(await codesOf(page), shown.codes);

    await page.goto(`${base}/admin/enquiries?status=qualified&q=QAE`);
    await page.waitForSelector('#view-enquiries:not(.hidden)');
    await page.idle();
    assert.deepEqual(await filtersOf(page), { enqFilterStatus: 'qualified', enqFilterSearch: 'QAE' }, 'a link with filters');
    assert.equal(await countOf(page), await apiTotal('status=qualified&search=QAE'));
    assert.deepEqual(page.errors, []);
  });
});

uiTest('AEQ12 CRM-B22: an archived exhibition stays in every Exhibition filter, last and marked "(archived)", and picks out its enquiries', async () => {
  await withAdmin({}, async (page) => {
    for (const sel of ['#enqFilterExhibition', '#dashExhibitionFilter', '#repExhibitionFilter']) {
      const options = await page.$$eval(`${sel} option`, (o) => o.map((x) => [x.value, x.textContent.trim()]));
      assert.deepEqual(options[options.length - 1], [String(EX.archived), `${EX.archivedName} (archived)`], `${sel}: ${JSON.stringify(options)}`);
      assert.equal(options.filter(([, t]) => t.endsWith('(archived)')).length, 1, `${sel}: only the archived one is marked`);
    }
    await listChange(page, () => page.selectOption('#enqFilterExhibition', String(EX.archived)));
    assert.deepEqual(await codesOf(page), [V.arch.code]);
    const listed = (await c.api('GET', '/api/exhibitions', { token: tok.admin })).body.exhibitions.length;
    assert.equal(num(await page.textContent('#navCountExhibitions')), listed, 'the sidebar count leaves archived exhibitions out');
  });
});

uiTest('AEQ13 CRM-B24: the quick chips and the Status filter always agree; "Today" goes out once the dates are changed by hand', async () => {
  await withAdmin({}, async (page) => {
    const today = istDay();
    assert.deepEqual(await activeChips(page), ['all']);
    await listChange(page, () => page.selectOption('#enqFilterStatus', 'qualified'));
    assert.deepEqual(await activeChips(page), ['qualified'], 'Status Qualified lights "Qualified"');
    await listChange(page, () => page.click('#enqQuickChips [data-chip="new"]'));
    assert.equal(await page.inputValue('#enqFilterStatus'), 'new', 'the "New" chip sets the Status filter');
    assert.deepEqual(await activeChips(page), ['new']);
    assert.deepEqual([...new Set(await statusesOf(page))], ['new']);
    await listChange(page, () => page.selectOption('#enqFilterStatus', 'contacted'));
    assert.deepEqual(await activeChips(page), [], 'no chip is lit for Contacted');
    await listChange(page, () => page.click('#enqQuickChips [data-chip="today"]'));
    assert.deepEqual([await page.inputValue('#enqFilterStatus'), await page.inputValue('#enqFilterFrom'), await page.inputValue('#enqFilterTo')], ['', today, today]);
    assert.deepEqual(await activeChips(page), ['today']);
    assert.equal(await page.getAttribute('#enqQuickChips [data-chip="today"]', 'aria-pressed'), 'true');
    await listChange(page, () => page.fill('#enqFilterFrom', istDay(Date.now() - 30 * DAY)));
    assert.deepEqual(await activeChips(page), [], '"Today" goes out for a 30-day range');
    await listChange(page, () => page.click('#enqQuickChips [data-chip="all"]'));
    assert.deepEqual(await filtersOf(page), {});
    assert.deepEqual(await activeChips(page), ['all']);
  });
});

uiTest('AEQ14 CRM-B25: both exports are in the order shown on screen', async () => {
  await withAdmin({}, async (page) => {
    await listChange(page, () => page.selectOption('#enqFilterExhibition', String(EX.a)));
    await listChange(page, () => page.selectOption('#enqPageSizeSelect', '50'));
    await listChange(page, () => page.click('#enquiriesTable thead .sort-btn[data-sort="company_name"]'));
    const onScreen = await codesOf(page);
    assert.equal(onScreen.length, await countOf(page), 'every visitor on one page');
    const xl = await download(page, '#exportEnquiriesExcelBtn', '/api/enquiries/export/excel');
    const asked = new URL(xl.url).searchParams;
    assert.deepEqual([asked.get('sortBy'), asked.get('sortDir'), asked.get('exhibitionId'), asked.get('page')], ['company_name', 'ASC', String(EX.a), null]);
    assert.deepEqual((await firstSheet(xl.file)).rows.map((r) => r[0]), onScreen, 'Excel');
    const csv = await download(page, '#exportEnquiriesCsvBtn', '/api/enquiries/export/csv');
    assert.equal(new URL(csv.url).searchParams.get('sortBy'), 'company_name');
    const lines = fs.readFileSync(csv.file, 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/);
    assert.deepEqual(lines.slice(1).map((l) => l.split(',')[0].replace(/"/g, '')), onScreen, 'CSV');
  });
});

uiTest('AEQ15 CRM-B30: lead statuses read New, Contacted, Qualified and Closed in the list and the drawer; the capture method in words', async () => {
  await withAdmin({}, async (page) => {
    await search(page, 'QAE');
    const badges = await page.$$eval('#enquiriesTableBody tr[data-row-id] td:nth-child(8) .badge', (b) => b.map((x) => x.innerText.trim()));
    assert.ok(badges.length > 0);
    for (const b of badges) assert.ok(['New', 'Contacted', 'Qualified', 'Closed'].includes(b), `status badge "${b}"`);
    await openDrawer(page, V.time.id);
    assert.deepEqual(await page.$$eval('#detailStatusSelect option', (o) => o.map((x) => x.textContent.trim())), ['New', 'Contacted', 'Qualified', 'Closed']);
    assert.equal((await page.textContent('label[for="detailStatusSelect"]')).trim(), 'Lead status');
    assert.match(await page.$eval('#dtab-overview', (e) => e.innerText), /Source:\s*QR scan/);
  });
});

uiTest('AEQ16 at 390 px: no Apply button (filters apply as they change, Enter searches), the search box fits, the drawer tabs stay in one row', async () => {
  await withAdmin({ width: 390, height: 844 }, async (page) => {
    assert.equal(await page.locator('#applyEnqFiltersBtn, #view-enquiries button:has-text("Apply")').count(), 0, 'no Apply button');
    // The box names everything it searches, email included (the words are shortened to fit a phone).
    for (const what of ['ID', 'name', 'company', 'phone', 'email']) {
      assert.match(await page.getAttribute('#enqFilterSearch', 'placeholder'), new RegExp(`\\b${what}\\b`), `the placeholder mentions ${what}`);
      assert.match(await page.getAttribute('#enqFilterSearch', 'aria-label'), new RegExp(`^Search enquiries by .*\\b${what}\\b`), `the label mentions ${what}`);
    }
    const box = await page.$eval('#enqFilterSearch', (el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const g = document.createElement('canvas').getContext('2d');
      g.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      return { left: r.left, right: r.right, screen: document.documentElement.clientWidth, text: g.measureText(el.placeholder).width, room: el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) };
    });
    assert.ok(box.left >= 0 && box.right <= box.screen, `the search box is on screen: ${JSON.stringify(box)}`);
    assert.ok(box.text <= box.room, `its placeholder is not cut off: ${JSON.stringify(box)}`);
    assert.equal(await overflowX(page), 0, 'no sideways scroll');
    const res = page.waitForResponse((r) => isList(r) && new URL(r.url()).searchParams.get('search') === V.time.code, { timeout: 8000 });
    await page.fill('#enqFilterSearch', V.time.code);
    await page.press('#enqFilterSearch', 'Enter');
    await res;
    await page.idle();
    assert.deepEqual(await codesOf(page), [V.time.code], 'Enter searches');

    await page.click(`#enquiriesTableBody tr[data-row-id="${V.time.id}"] td:nth-child(2)`);
    await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm');
    await page.idle();
    const tabs = await page.$$eval('#drawerBody .drawer-tab', (els) => els.map((t) => {
      const range = document.createRange();
      range.selectNodeContents(t);
      return { tab: t.dataset.dtab, top: Math.round(t.getBoundingClientRect().top), lines: new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size };
    }));
    assert.equal(tabs.length, 4);
    assert.equal(new Set(tabs.map((t) => t.top)).size, 1, `the tabs are in one row: ${JSON.stringify(tabs)}`);
    for (const t of tabs) assert.equal(t.lines, 1, `"${t.tab}" fits on one line`);
    assert.equal(await overflowX(page), 0, 'the drawer fits the screen');
    await page.click('#drawerBody .drawer-tab[data-dtab="history"]');
    assert.ok(await page.isVisible('#dtab-history'), 'the last tab can be reached');
    assert.deepEqual(page.errors, []);
  });
});

// =================================================================== THE DRAWER

uiTest('AEQ03 CRM-B5: a quantity of 0, blank, negative, fractional or over 100,000 shows a message by its line and is never saved', async () => {
  const firstId = Number((await getEnquiry(V.qty.id)).products[0].product_id);
  await withAdmin({}, async (page) => {
    await openDrawer(page, V.qty.id);
    const sent = [];
    page.on('request', (r) => { if (r.method() === 'PUT' && /^\/api\/enquiries\/\d+\/products$/.test(new URL(r.url()).pathname)) sent.push(JSON.parse(r.postData() || '{}')); });
    await page.click('#editProductsBtn');
    await page.waitForSelector('#prodLinesForm');
    const cases = [['0', /at least 1/i], ['', /enter a quantity/i], ['-1', /at least 1/i], ['1.5', /whole number/i], ['100001', /100,000 at most/i]];
    for (const [typed, message] of cases) {
      await page.fill('#prodQty0', typed);
      assert.ok(await page.isVisible('#prodQtyError0'), `"${typed}": a message by the line`);
      assert.match(await page.textContent('#prodQtyError0'), message, `"${typed}"`);
      assert.equal(await page.getAttribute('#prodQty0', 'aria-invalid'), 'true');
      if (await page.isEnabled('#saveProdLinesBtn')) {
        await page.click('#saveProdLinesBtn');
        await page.waitForTimeout(300);
        assert.match(await page.textContent('#prodLinesError'), /check the quantity/i, `"${typed}": Save says why`);
        assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'prodQty0', `"${typed}": the box gets the focus`);
      }
      assert.equal(sent.length, 0, `"${typed}" was saved`);
      assert.equal(await page.inputValue('#prodQty0'), typed, `"${typed}" stays as typed`);
    }
    // The Add row checks its quantity too.
    await page.fill('#prodAddQty', '0');
    await page.click('#prodAddBtn');
    assert.ok(await page.isVisible('#prodAddError'), 'a message by the Add row');
    assert.match(await page.textContent('#prodAddError'), /at least 1/i);
    assert.equal(await page.locator('#prodLinesList .prod-line').count(), 2, 'nothing was added');

    await page.fill('#prodQty0', '7');
    assert.equal(await page.isVisible('#prodQtyError0'), false, 'a good quantity clears the message');
    const saved = page.waitForResponse(putTo(/^\/api\/enquiries\/\d+\/products$/));
    await page.click('#saveProdLinesBtn');
    await saved;
    await waitToast(page, /Products updated/);
    await page.waitForSelector('#editProductsBtn');
    await page.idle();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].products.find((p) => Number(p.product_id) === firstId).quantity, 7);
    const en = await getEnquiry(V.qty.id);
    assert.deepEqual(en.products.map((p) => Number(p.quantity)).sort((a, b) => a - b), [4, 7]);
    assert.ok(await drawerOpen(page), 'the drawer stays open');
    assert.match(await page.textContent('#drawerProductsTotal'), /^11 units/);
  });
});

uiTest('AEQ06 CRM-B14: saving the status keeps the drawer open, redraws it in place and keeps typing elsewhere', async () => {
  await withAdmin({}, async (page) => {
    await openDrawer(page, V.status.id, `q=${V.status.code}`);
    await page.fill('#edDesig', 'Head of buying');
    await page.selectOption('#detailStatusSelect', 'qualified');
    await listChange(page, () => page.click('#saveEnqStatusBtn'));
    await waitToast(page, /Enquiry status updated/);
    await page.idle();
    assert.ok(await drawerOpen(page), 'the drawer stays open');
    assert.equal(new URL(page.url()).searchParams.get('enquiry'), String(V.status.id));
    assert.equal(await page.inputValue('#detailStatusSelect'), 'qualified');
    assert.ok(await page.isDisabled('#saveEnqStatusBtn'), 'Save is off again');
    assert.equal(await page.inputValue('#edDesig'), 'Head of buying', 'an unsaved edit elsewhere is kept');
    assert.equal((await getEnquiry(V.status.id)).status, 'qualified');
    assert.equal((await page.textContent(`#enquiriesTableBody tr[data-row-id="${V.status.id}"] td:nth-child(8)`)).trim(), 'Qualified', 'the list behind shows it');
    await page.click('#drawerBody .drawer-tab[data-dtab="history"]');
    assert.match(await page.textContent('#dtab-history'), /Status changed from New to Qualified/);
    assert.deepEqual(page.errors, []);
  });
});

uiTest('AEQ07 CRM-B15, CRM-B28: notes: Add stays off for spaces, 2,000 characters with a count near the limit, the tab stays open, a refusal shows by the box', async () => {
  await withAdmin({}, async (page) => {
    await openDrawer(page, V.note.id);
    await page.click('#drawerBody .drawer-tab[data-dtab="crm"]');
    const add = '#addNoteForm button[type="submit"]';
    assert.ok(await page.isDisabled(add), 'Add is off with no text');
    await page.fill('#noteText', '     ');
    assert.ok(await page.isDisabled(add), 'spaces alone are not a note');
    assert.equal(await page.getAttribute('#noteText', 'maxlength'), '2000');
    await page.fill('#noteText', 'x'.repeat(1850));
    assert.match(await page.textContent('#noteCount'), /1,850 of 2,000 characters/);
    const text = `Called back, sending a quote QAE ${Date.now()}`;
    await page.fill('#noteText', text);
    assert.equal((await page.textContent('#noteCount')).trim(), '', 'no count far from the limit');
    assert.ok(await page.isEnabled(add));
    await page.click(add);
    await waitToast(page, /Internal note added/);
    await page.waitForFunction((t) => (document.getElementById('drawerNotesList')?.textContent || '').includes(t), text);
    await page.idle();
    assert.equal(await page.$eval('#drawerBody .drawer-tab.active', (t) => t.dataset.dtab), 'crm', 'the Notes tab stays open');
    assert.ok(await page.isVisible('#dtab-crm'));
    assert.equal(await page.inputValue('#noteText'), '');
    assert.ok(await page.isDisabled(add), 'Add is off again');
    assert.match(await page.textContent('#drawerCrmTab'), /Notes \(1\)/);
    assert.ok(squash(await page.textContent('#drawerNotesList')).includes(squash(NAME.admin)), 'with its author');

    // A note the server refuses: the reason shows under the box, and the text stays.
    await page.route('**/api/enquiries/*/notes', (route) => (route.request().method() === 'POST'
      ? route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'Note is too long (2000 characters at most)' }) })
      : route.continue()));
    await page.fill('#noteText', 'This one is refused');
    await page.click(add);
    await page.waitForSelector('#noteError:not([hidden])');
    assert.match(await page.textContent('#noteError'), /Note is too long/);
    assert.equal(await page.getAttribute('#noteText', 'aria-invalid'), 'true');
    assert.equal(await page.inputValue('#noteText'), 'This one is refused', 'the text is kept');
    await page.fill('#noteText', 'This one is refused, shorter');
    assert.equal(await page.isVisible('#noteError'), false, 'typing clears the message');
    await page.unroute('**/api/enquiries/*/notes');
  });
});

uiTest('AEQ08 CRM-B16: History says what happened, who did it and when (India time); a quotation\'s number opens it', async () => {
  const en = await getEnquiry(V.hist.id);
  const doc = en.edit_history.find((h) => h.document_id && h.document_number);
  assert.ok(doc, 'the quotation is in the history');
  await withAdmin({}, async (page) => {
    await openDrawer(page, V.hist.id);
    await page.click('#drawerBody .drawer-tab[data-dtab="history"]');
    const text = await page.$eval('#dtab-history', (e) => e.innerText);
    assert.doesNotMatch(text, /\b[a-z]+\.[a-z_]+\b/, `no log codes: ${text}`);
    assert.match(text, /Status changed from New to Closed/);
    assert.match(text, /Note added: Asked for a site visit QAE/);
    assert.ok(text.includes(NAME.admin), 'who did it');
    for (const h of en.edit_history) assert.ok(squash(text).includes(squash(istText(h.created_at))), `${h.created_at} UTC is shown as ${istText(h.created_at)}`);
    const link = page.locator(`#dtab-history [data-open-doc="${doc.document_id}"]`).first();
    assert.equal((await link.textContent()).trim(), doc.document_number);
    await link.click();
    await page.waitForURL((u) => new URL(u).searchParams.get('doc') === String(doc.document_id));
    await page.waitForSelector('.docs-overlay');
    await page.idle();
    await page.goBack();
    await page.waitForURL((u) => new URL(u).searchParams.get('enquiry') === String(V.hist.id));
    await page.waitForFunction(() => ![...document.querySelectorAll('.docs-overlay')].some((o) => o.getClientRects().length > 0), null, { timeout: 5000 });
    assert.ok(await drawerOpen(page), 'Back returns to the enquiry');
    assert.ok(await page.isVisible('#dtab-history'), 'on its History tab');
    assert.deepEqual(page.errors, []);
  });
});

uiTest('AEQ09 CRM-B18: the drawer shows the stall note, WhatsApp number, city, state and PIN code; WhatsApp is sent only when typed in', async () => {
  await withAdmin({}, async (page) => {
    const sent = [];
    page.on('request', (r) => { if (r.method() === 'PUT' && /^\/api\/enquiries\/\d+$/.test(new URL(r.url()).pathname)) sent.push(JSON.parse(r.postData() || '{}')); });
    const save = async () => {
      const done = page.waitForResponse(putTo(/^\/api\/enquiries\/\d+$/));
      await page.click('#saveEnqDetailsBtn');
      const res = await done;
      assert.equal(res.status(), 200, await res.text());
      await page.idle();
    };
    await openDrawer(page, V.stall.id);
    const note = await page.textContent('#drawerStallNote');
    assert.ok(note.includes(V.stall.notes), `the stall note: ${note}`);
    assert.ok(note.includes(NAME.rahul), 'with who typed it');
    for (const [id, label] of [['edWhatsapp', 'WhatsApp number'], ['edCity', 'City'], ['edState', 'State'], ['edPincode', 'PIN code']]) {
      assert.equal((await page.textContent(`label[for="${id}"]`)).trim(), label);
    }
    assert.equal(digits(await page.inputValue('#edWhatsapp')), V.stall.whatsapp);
    assert.deepEqual([await page.inputValue('#edCity'), await page.inputValue('#edState'), await page.inputValue('#edPincode')], ['Pune', 'Maharashtra', '411001']);
    await page.fill('#edDesig', 'Plant head');
    await save();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].designation, 'Plant head');
    assert.equal('whatsapp_number' in sent[0], false, 'an unchanged WhatsApp number is not sent');
    assert.equal(digits((await getEnquiry(V.stall.id)).whatsapp_number), V.stall.whatsapp);
    assert.ok(await drawerOpen(page), 'the drawer stays open');

    // A WhatsApp number copied from the mobile follows a corrected mobile; the server moves it.
    await openDrawer(page, V.mobile.id);
    const fixed = newMobile();
    await page.fill('#edMobile', fixed);
    assert.equal(await page.inputValue('#edWhatsapp'), fixed, 'the copy follows as the mobile is typed');
    await save();
    assert.equal(sent[1].mobile, fixed);
    assert.equal('whatsapp_number' in sent[1], false);
    let en = await getEnquiry(V.mobile.id);
    assert.deepEqual([digits(en.mobile), digits(en.whatsapp_number)], [fixed, fixed]);
    // A number typed in the WhatsApp box is sent and kept.
    const own = newMobile();
    await page.fill('#edWhatsapp', own);
    await save();
    assert.equal(sent[2].whatsapp_number, own);
    en = await getEnquiry(V.mobile.id);
    assert.deepEqual([digits(en.mobile), digits(en.whatsapp_number)], [fixed, own]);
    assert.deepEqual(page.errors, []);
  });
});

uiTest('AEQ10 CRM-B20, SHELL-M4: Start chat asks before dropping typing, takes one step to its own channel\'s page, and Back returns to the enquiry', async () => {
  await withAdmin({}, async (page) => {
    await openDrawer(page, V.chat.id);
    await page.fill('#edDesig', 'Typed, not saved');
    const email = '#drawerBody .conv-open-btn[data-channel="email"]';
    await page.click(email);
    await page.waitForSelector('.unsaved-layer', { timeout: 4000 });
    await page.click('.unsaved-layer [data-keep]');
    await page.waitForSelector('.unsaved-layer', { state: 'detached' });
    assert.ok(await drawerOpen(page), '"Keep editing" stays on the enquiry');
    assert.equal(await page.inputValue('#edDesig'), 'Typed, not saved');
    assert.equal(new URL(page.url()).pathname, '/admin/enquiries');

    const before = await steps(page);
    await page.click(email);
    await page.waitForSelector('.unsaved-layer', { timeout: 4000 });
    await page.click('.unsaved-layer [data-leave]');
    await page.waitForURL(/\/admin\/conversations\/email\/\d+$/);
    await page.idle();
    assert.equal(await steps(page), before + 1, 'one step in the history');
    assert.equal(await drawerOpen(page), false);
    await page.goBack();
    await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm');
    assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, `/admin/enquiries?enquiry=${V.chat.id}`, 'Back returns to the enquiry');
    await page.idle();

    await page.click('#drawerBody .conv-open-btn[data-channel="whatsapp"]');
    await page.waitForURL(/\/admin\/conversations\/whatsapp\/\d+$/);
    const firstChat = new URL(page.url()).pathname;
    await page.idle();

    // With that chat still open in the inbox, a chat started from another enquiry is one step too.
    await listChange(page, () => page.click('.side-link[data-view="enquiries"]'));
    await search(page, V.other.code);
    await page.click(`#enquiriesTableBody tr[data-row-id="${V.other.id}"] td:nth-child(2)`);
    await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm');
    await page.idle();
    const at = await steps(page);
    await page.click('#drawerBody .conv-open-btn[data-channel="whatsapp"]');
    await page.waitForURL((u) => /\/admin\/conversations\/whatsapp\/\d+$/.test(new URL(u).pathname) && new URL(u).pathname !== firstChat);
    await page.idle();
    assert.equal(await steps(page), at + 1, 'one step');
    await page.goBack();
    await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm');
    assert.equal(new URL(page.url()).searchParams.get('enquiry'), String(V.other.id), 'Back returns to that enquiry');
    assert.deepEqual(page.errors, []);
  });
});
