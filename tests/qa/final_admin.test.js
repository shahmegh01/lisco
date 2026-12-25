'use strict';
// QA FINAL-A: the admin shell and pages, last round (items A1-A25 of the group A brief), used the
// way an admin uses them in a real browser (Chrome through playwright-core, the service worker
// blocked, a UTC browser with day-month-year dates), on its own app and throwaway SQLite database.
//   - typing a date with the keyboard on the Dashboard and Reports (A1), a reversed address (A6)
//   - the Today tile and the list it opens (A8), Latest visitors on a phone (A7)
//   - the bell (A2, A5), the Open conversations tile (A3), the Received and Due tiles (A4, A25a)
//   - the focus after a save in the enquiry panel (A10), "View its enquiries" (A14)
//   - a sign-in that ended, said by the chats or the follow-ups (A16)
//   - Company profile (A12b, A17), welcome messages (A19), labels (A25d, A25g), inserting a field (A25h)
//   - the documents and payments lists from 360 to 1440 px with real-size totals (A20, A25c, A29),
//     address ids (A25b)
//   - sign-in when the server does not answer (A25f), table sorting (A25i), Enquiries columns (A11)
//   NODE_ENV=test node --test tests/qa/final_admin.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const qa = require('./helpers');

const REPO = path.join(__dirname, '..', '..');
const T = { timeout: 180000 };
const DAY = 86400000;
const IST = 330 * 60000;
const istDay = (ms = Date.now()) => new Date(ms + IST).toISOString().slice(0, 10);
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const num = (s) => Number(String(s ?? '').replace(/[^\d]/g, '')) || 0;
const TODAY = istDay();
const RUN = String(Date.now()).slice(-6);
const NOT_RESPONDING = 'LeadPro is not responding right now. Try again in a minute.';

let base; let c; let browser; let inbox; let db;
const tok = {}; const U = {}; const EX = {}; const E = {}; const CONV = {};
let seq = 0;
const newMobile = () => `9${RUN}${String(seq += 1).padStart(3, '0')}`;
const fakeIp = () => { seq += 1; return `10.${(process.pid % 200) + 20}.${Math.floor(seq / 250) + 30}.${(seq % 250) + 1}`; };

async function capture(who, body) {
  const r = await c.api('POST', '/api/enquiries', { token: tok[who], body: { confirm_duplicate: true, scan_method: 'manual', ...body } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.enquiry;
}
// A document with a real-size total: 3 pumps at ₹12.5 lakh (₹44,25,000 with GST), a USD one (with
// its ≈ ₹ line), or 3 at ₹9,87,654.32 (₹34,96,296).
async function makeDoc(type, { company, unitPrice, usd = false }) {
  const en = await capture('rahul', { exhibition_id: EX.indtech, company_name: company, contact_name: 'Venkataraman Subramanian', mobile: newMobile(), state: 'Maharashtra', products: [{ product_id: 1, quantity: 1 }] });
  const r = await c.api('POST', '/api/documents', {
    token: tok.admin,
    body: {
      type, enquiryId: en.id,
      customer: usd ? { company, name: 'Venkataraman Subramanian', country: 'United States', state: '' } : { company, name: 'Venkataraman Subramanian', state: 'Maharashtra' },
      items: [{ name: 'Monoblock pump', quantity: 3, unit_price: unitPrice, discount_pct: 0, gst_rate: 18, hsn_code: '8413', unit_label: 'Nos' }],
      ...(usd ? { currency: 'USD', supplyType: 'export' } : {}),
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.document;
}
async function pay(documentId, amount) {
  const r = await c.api('POST', '/api/payments', { token: tok.admin, body: { documentId, amount, mode: 'cash', paidOn: TODAY } });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
}

test.before(async () => {
  base = await qa.start();
  c = qa.client(base);
  db = require(path.join(REPO, 'server/db'));
  inbox = require(path.join(REPO, 'server/utils/inbox'));
  tok.admin = await c.admin();
  for (const u of ['rahul', 'priya']) tok[u] = await c.rep(u);
  for (const k of Object.keys(tok)) U[k] = (await c.api('GET', '/api/auth/me', { token: tok[k] })).body.user.id;
  const exs = (await c.api('GET', '/api/exhibitions', { token: tok.admin })).body.exhibitions;
  EX.indtech = exs.find((e) => /IND-TECH/i.test(e.name)).id;
  EX.auto = exs.find((e) => /Automation/i.test(e.name)).id;
  const products = (await c.api('GET', '/api/products', { token: tok.admin })).body.products.filter((p) => p.is_active);
  const defs = {
    A1: { who: 'rahul', ex: 'auto', company: `Final Auto One ${RUN}` },
    A2: { who: 'rahul', ex: 'auto', company: `Final Auto Two ${RUN}` },
    I1: { who: 'rahul', ex: 'indtech', company: `Final Ind One ${RUN}` },
    I2: { who: 'priya', ex: 'indtech', company: `Final Ind Two ${RUN}`, email: `final-ind2-${RUN}@example.in` },
  };
  for (const [key, d] of Object.entries(defs)) {
    const en = await capture(d.who, { exhibition_id: EX[d.ex], company_name: d.company, contact_name: `${key} Person`, mobile: newMobile(), email: d.email || '', products: [{ product_id: products[0].id, quantity: 1 }] });
    E[key] = { ...d, id: en.id, code: en.enquiry_code };
  }
  CONV.a1 = await inbox.conversationForEnquiry(E.A1.id, 'whatsapp');
  CONV.a2 = await inbox.conversationForEnquiry(E.A2.id, 'whatsapp');
  CONV.i1 = await inbox.conversationForEnquiry(E.I1.id, 'whatsapp');
  CONV.i2mail = await inbox.conversationForEnquiry(E.I2.id, 'email');
  await db.run("UPDATE conversations SET status = 'resolved' WHERE id = ?", [CONV.a2.id]);
  // The documents lists: a ₹44 lakh quotation, a USD one, a small one, two part-paid ₹35 lakh
  // proformas and a part-paid USD proforma.
  await makeDoc('quotation', { company: `Sharma Industrial Automation & Controls Private Limited ${RUN}`, unitPrice: 1250000 });
  await makeDoc('quotation', { company: `Dollar Exports LLC ${RUN}`, unitPrice: 12345.67, usd: true });
  await makeDoc('quotation', { company: `Small Co ${RUN}`, unitPrice: 500 });
  for (let i = 0; i < 2; i += 1) await pay((await makeDoc('proforma', { company: `Krishna Precision Engineering Works ${i} ${RUN}`, unitPrice: 987654.32 })).id, 1000);
  await pay((await makeDoc('proforma', { company: `Dollar Exports LLC ${RUN}`, unitPrice: 12345.67, usd: true })).id, 100);
  browser = await qa.launchBrowser();
});

test.after(async () => {
  if (browser) await browser.close().catch(() => {});
  await qa.stop();
});

// A signed-in admin page (the sign-in is put in once, so a sign-out stays signed out).
async function openAdmin(at = '/admin', { width = 1440, height = 900, signedIn = true, setup = null } = {}) {
  const phone = width < 700;
  const ctx = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: 1, isMobile: phone, hasTouch: phone,
    locale: 'en-GB', timezoneId: 'UTC', serviceWorkers: 'block', extraHTTPHeaders: { 'X-Forwarded-For': fakeIp() },
  });
  if (signedIn) {
    await ctx.addInitScript((t) => {
      if (!sessionStorage.getItem('qa_signed_in')) { localStorage.setItem('leadpro_admin_token', t); sessionStorage.setItem('qa_signed_in', '1'); }
    }, tok.admin);
  }
  if (setup) await setup(ctx);
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  const pending = new Set();
  page.on('request', (r) => { if (r.url().includes('/api/') && !r.url().includes('/stream')) pending.add(r); });
  page.on('requestfinished', (r) => pending.delete(r));
  page.on('requestfailed', (r) => pending.delete(r));
  // Waits until no request has been on its way for 250 ms.
  page.idle = async (max = 10000) => {
    const start = Date.now(); let quiet = 0;
    while (Date.now() - start < max) {
      await page.waitForTimeout(50);
      if (pending.size) quiet = 0; else if (!quiet) quiet = Date.now(); else if (Date.now() - quiet >= 250) return;
    }
  };
  await page.goto(base + at);
  if (signedIn) {
    await page.waitForSelector('#adminWorkspace:not(.hidden)');
    await page.waitForFunction(() => !document.documentElement.classList.contains('auth-pending'));
  }
  await page.idle();
  return { ctx, page };
}
async function withAdmin(at, opts, fn) {
  const { ctx, page } = await openAdmin(at, opts);
  try { await fn(page, ctx); } finally { await ctx.close(); }
}
const dashReady = async (page) => { await page.waitForSelector('#view-dashboard:not(.hidden) #dashCaptureChart .donut'); await page.idle(); };
const drawerOpen = (page) => page.evaluate(() => Boolean(document.querySelector('#drawerBackdrop.open')));
// Every toast shown from now on.
async function watchToasts(page) {
  const seen = [];
  await page.exposeFunction('__qaToast', (t) => seen.push(t));
  await page.evaluate(() => new MutationObserver(() => {
    document.querySelectorAll('#toastContainer .toast').forEach((t) => { if (!t.dataset.qaSeen) { t.dataset.qaSeen = '1'; window.__qaToast(t.textContent.trim()); } });
  }).observe(document.getElementById('toastContainer'), { childList: true, subtree: true }));
  return seen;
}
async function toastMatching(page, re, timeout = 8000) {
  const h = await page.waitForFunction((src) => {
    const r = new RegExp(src);
    return [...document.querySelectorAll('#toastContainer .toast')].map((t) => t.textContent.trim()).find((t) => r.test(t)) || false;
  }, re.source, { timeout });
  return h.jsonValue();
}

// ---------------------------------------------------------------------------------------------- A1
// Chrome hands the value over while the year is typed ('0002-12-15', '0020-12-15', '0202-12-15'):
// the field must keep it (no load, no message) until the year is whole.
async function typeDateByKeyboard(page, sel, digits) {
  await page.click(sel, { position: { x: 14, y: 12 } }); // the day part (day-month-year in en-GB)
  const trail = [];
  for (const ch of digits) { await page.keyboard.type(ch); await page.waitForTimeout(220); trail.push(await page.inputValue(sel)); }
  return trail;
}
async function changeYearByKeyboard(page, sel, year) {
  await page.click(sel, { position: { x: 14, y: 12 } });
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  const trail = [];
  for (const ch of year) { await page.keyboard.type(ch); await page.waitForTimeout(220); trail.push(await page.inputValue(sel)); }
  return trail;
}
function watchFigures(page, re) {
  const seen = { bad: [], early: [] };
  page.on('response', (r) => {
    const u = new URL(r.url());
    if (!re.test(u.pathname)) return;
    if (r.status() >= 400) seen.bad.push(`${r.status()} ${u.pathname}${u.search}`);
    for (const k of ['from', 'to', 'dateFrom', 'dateTo']) if (/^0/.test(u.searchParams.get(k) || '')) seen.early.push(`${u.pathname}${u.search}`);
  });
  return seen;
}
const TYPED = ['', '', '', '', '0002-12-15', '0020-12-15', '0202-12-15', '2026-12-15'];
const YEAR_TYPED = ['0002-12-15', '0020-12-15', '0202-12-15', '2025-12-15'];

for (const [name, at, from, to, errorId, figures] of [
  ['Dashboard', '/admin', '#dashDateFrom', '#dashDateTo', '#dashRangeError', /^\/api\/reports\/dashboard$/],
  ['Reports', '/admin/reports/enquiries', '#repDateFrom', '#repDateTo', '#repRangeError', /^\/api\/reports\/(analytics|sales)$/],
]) {
  test(`FA01 ${name}: a From or To date typed with the keyboard stays, and so does a date whose year alone is changed (A1)`, T, async () => {
    await withAdmin(at, {}, async (page) => {
      await page.waitForSelector(from);
      const seen = watchFigures(page, figures);
      const toasts = await watchToasts(page);
      assert.deepEqual(await typeDateByKeyboard(page, from, '15122026'), TYPED, 'From keeps each step of the date being typed');
      await page.idle();
      assert.deepEqual(await typeDateByKeyboard(page, to, '15122026'), TYPED, 'To keeps each step of the date being typed');
      await page.idle();
      await page.waitForFunction(([f, t]) => { const p = new URLSearchParams(location.search); return p.get('from') === f && p.get('to') === t; }, ['2026-12-15', '2026-12-15']);
      assert.deepEqual(await changeYearByKeyboard(page, from, '2025'), YEAR_TYPED, 'changing only the year keeps the date');
      await page.idle();
      assert.equal(await page.inputValue(from), '2025-12-15');
      assert.equal(await page.inputValue(to), '2026-12-15');
      await page.waitForFunction(() => new URLSearchParams(location.search).get('from') === '2025-12-15');
      assert.ok(await page.isHidden(errorId), 'no message about the dates');
      assert.deepEqual(seen.early, [], 'no figures are asked for a year still being typed');
      assert.deepEqual(seen.bad, [], 'nothing is refused');
      assert.deepEqual(toasts, []);
      assert.deepEqual(page.errors, []);
    });
  });
}

// ---------------------------------------------------------------------------------------------- A6
test('FA02 a reversed Dashboard or Reports address opened fresh says to fix the dates, not that the figures are from before (A6)', T, async () => {
  const later = TODAY;
  const earlier = addDays(TODAY, -5);
  for (const [at, errorId, fromSel] of [[`/admin?from=${later}&to=${earlier}`, '#dashRangeError', '#dashDateFrom'], [`/admin/reports/enquiries?from=${later}&to=${earlier}`, '#repRangeError', '#repDateFrom']]) {
    await withAdmin(at, {}, async (page) => {
      await page.waitForSelector(`${errorId}:not(.hidden)`);
      const text = (await page.textContent(errorId)).trim();
      assert.equal(text, 'The From date is after the To date. Fix the dates to see the figures.', at);
      assert.equal(await page.inputValue(fromSel), later, 'the dates from the address are shown');
      assert.deepEqual(page.errors, []);
    });
  }
});

// ---------------------------------------------------------------------------------------------- A8
test('FA03 Dashboard: with dates that leave today out, the Today tile counts the enquiries it opens (A8)', T, async () => {
  await withAdmin('/admin', {}, async (page) => {
    await dashReady(page);
    await page.fill('#dashDateFrom', addDays(TODAY, -40));
    await page.idle();
    await page.fill('#dashDateTo', addDays(TODAY, -30));
    await page.idle();
    await page.waitForFunction(() => /^\d+$/.test(document.getElementById('kpiTodayEnquiries').textContent.trim()));
    const tile = num(await page.textContent('#kpiTodayEnquiries'));
    assert.ok(tile >= 4, `today's enquiries are counted (${tile})`);
    await page.click('#kpiCardToday');
    await page.waitForSelector('#view-enquiries:not(.hidden)');
    await page.idle();
    assert.equal(num(await page.textContent('#enqResultCountBadge')), tile, 'the list it opens has as many');
    assert.equal(await page.inputValue('#enqFilterFrom'), TODAY);
    assert.equal(await page.inputValue('#enqFilterTo'), TODAY);
    assert.deepEqual(page.errors, []);
  });
});

// ---------------------------------------------------------------------------------------------- A7
test('FA04 Latest visitors at 390 px: the pinned date is two short lines and the company is in full view (A7)', T, async () => {
  await withAdmin('/admin', { width: 390, height: 844 }, async (page) => {
    await page.waitForSelector('#dashRecentTableBody tr[data-row-id]');
    await page.$eval('#dashRecentTableBody', (b) => b.scrollIntoView());
    const m = await page.$eval('#dashRecentTableBody tr[data-row-id]', (tr) => {
      const when = tr.querySelector('td.dash-when') || tr.cells[tr.cells.length - 1]; // the date is the last cell
      const company = tr.cells[1].querySelector('strong');
      const r = company.getBoundingClientRect();
      const hit = document.elementFromPoint(r.right - 4, r.top + Math.min(r.height / 2, 8));
      return { width: Math.round(when.getBoundingClientRect().width), lines: when.innerText.trim().split('\n').length, text: when.innerText.trim(), companyShown: Boolean(hit && company.contains(hit)), full: when.title };
    });
    assert.ok(m.width <= 90, `the date column is narrow (${m.width} px: ${JSON.stringify(m.text)})`);
    assert.equal(m.lines, 2, 'day and time on two lines');
    assert.ok(!/\d{4}/.test(m.text), 'no year for a date this year');
    assert.ok(m.companyShown, 'the company is not under the date');
    assert.match(m.full, /\d{4}, \d{1,2}:\d{2} [ap]m$/, 'the full date and time are in its title');
  });
  await withAdmin('/admin', { width: 1440 }, async (page) => {
    await page.waitForSelector('#dashRecentTableBody tr[data-row-id]');
    const text = await page.$eval('#dashRecentTableBody tr[data-row-id]', (tr) => (tr.querySelector('td.dash-when') || tr.cells[tr.cells.length - 1]).innerText.trim());
    assert.match(text, /^\d{1,2} [A-Z][a-z]{2} \d{4}, \d{1,2}:\d{2} [ap]m$/, 'the full date and time on a wide screen');
  });
});

// ---------------------------------------------------------------------------------------- A2, A5
test('FA05 bell: a chat notification names its chat, and opening an email chat from it while a WhatsApp chat was open adds one history step (A2, A5)', T, async () => {
  await withAdmin(`/admin/conversations/whatsapp/${CONV.a1.id}`, {}, async (page) => {
    await page.waitForSelector('.lx-head-name');
    await page.idle();
    await page.click('.side-link[data-view="dashboard"]');
    await dashReady(page);
    const steps = await page.evaluate(() => history.length);
    await inbox.notify([U.admin], 'mention', CONV.i2mail, null, `FA05 please look ${RUN}`);
    await page.click('#notifBtn');
    const item = page.locator(`#notifPanel .notif-item:has-text("FA05 please look ${RUN}")`);
    await item.waitFor();
    assert.equal(await item.getAttribute('data-conv'), String(CONV.i2mail.id), 'data-conv: the chat it is about');
    assert.equal(await item.getAttribute('data-channel'), 'email');
    await item.click();
    await page.waitForFunction((id) => location.pathname === `/admin/conversations/email/${id}`, CONV.i2mail.id);
    await page.waitForSelector('.lx-head-name');
    await page.idle();
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => history.length) - steps, 1, 'one history step');
    await page.goBack();
    await page.waitForFunction(() => location.pathname === '/admin');
    await page.waitForSelector('#view-dashboard:not(.hidden)');
    assert.deepEqual(page.errors, []);
  });
});

// ---------------------------------------------------------------------------------------------- A3
test('FA06 Dashboard: Open conversations opens the open chats of the exhibition, also when the inbox was left on Resolved (A3)', T, async () => {
  await withAdmin('/admin/conversations/whatsapp', {}, async (page) => {
    await page.waitForSelector('#lxStatus');
    await page.idle();
    await page.selectOption('#lxStatus', 'resolved');
    await page.idle();
    await page.click('.side-link[data-view="dashboard"]');
    await dashReady(page);
    await page.selectOption('#dashExhibitionFilter', String(EX.auto));
    await page.idle();
    const tile = num(await page.textContent('#kpiOpenWa'));
    assert.ok(tile >= 1, `open WhatsApp chats at the exhibition (${tile})`);
    await page.click('#kpiCardConversations [data-conv-channel="whatsapp"]');
    await page.waitForFunction(() => location.pathname === '/admin/conversations/whatsapp');
    await page.waitForFunction((n) => document.getElementById('lxStatus').value === 'open'
      && document.querySelectorAll('#lxItems .lx-item').length === n, tile, { timeout: 10000 }).catch(() => {});
    await page.idle();
    assert.equal(await page.inputValue('#lxStatus'), 'open', 'the list shows open chats');
    const names = await page.$$eval('#lxItems .lx-item-name', (els) => els.map((e) => e.textContent.trim()));
    assert.equal(names.length, tile, `as many chats as the tile said: ${JSON.stringify(names)}`);
    assert.ok(names.some((n) => n.includes('A1 Person')), 'its open chat is there');
    assert.ok(!names.some((n) => n.includes('A2 Person')), 'its resolved chat is not');
    assert.deepEqual(page.errors, []);
  });
});

// ---------------------------------------------------------------------------------------- A4, A25a
test('FA07 Reports: Received and Due open Payments for the chosen exhibition; ?exhibition= on Payments is a filter, not the exhibition panel (A4, A25a)', T, async () => {
  await withAdmin('/admin/reports/sales', {}, async (page) => {
    await page.waitForSelector('#repSalesKpis .kpi-card');
    await page.selectOption('#repExhibitionFilter', String(EX.indtech));
    await page.idle();
    await page.click('#repSalesKpis [data-kpi="3"]'); // Received
    await page.waitForFunction(() => location.pathname === '/admin/payments');
    await page.idle();
    assert.equal(new URL(page.url()).searchParams.get('exhibition'), String(EX.indtech), 'Received: the exhibition goes with it');
    assert.ok(!(await drawerOpen(page)), 'no exhibition panel on top');
    await page.goBack();
    await page.waitForSelector('#repSalesKpis .kpi-card');
    await page.idle();
    await page.click('#repSalesKpis [data-kpi="4"]'); // Due
    await page.waitForFunction(() => location.pathname === '/admin/payments');
    await page.idle();
    const due = new URL(page.url()).searchParams;
    assert.equal(due.get('exhibition'), String(EX.indtech), 'Due: the exhibition goes with it');
    assert.equal(due.get('tab'), 'due');
    assert.ok(!(await drawerOpen(page)));
    assert.deepEqual(page.errors, []);
  });
  await withAdmin(`/admin/payments?exhibition=${EX.indtech}`, {}, async (page) => {
    await page.waitForSelector('#view-payments:not(.hidden)');
    await page.idle();
    await page.waitForTimeout(300);
    assert.ok(!(await drawerOpen(page)), `no panel on top of Payments (${await page.textContent('#drawerTitle').catch(() => '')})`);
    assert.equal(new URL(page.url()).searchParams.get('exhibition'), String(EX.indtech), 'the filter stays in the address');
    assert.deepEqual(page.errors, []);
  });
});

// ---------------------------------------------------------------------------------------- A10, A12c
test('FA08 enquiry panel: after Save (status), Save visitor details and Add (note) the focus is back where the person was (A10)', T, async () => {
  await withAdmin('/admin/enquiries', {}, async (page) => {
    await page.waitForSelector(`#enquiriesTableBody tr[data-row-id="${E.I1.id}"]`);
    await page.click(`#enquiriesTableBody tr[data-row-id="${E.I1.id}"] td:nth-child(2)`);
    await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm');
    await page.idle();
    // A12c: the tab row is styled by admin.css, not inline.
    assert.deepEqual(await page.evaluate(() => [document.querySelector('.drawer-tabs').getAttribute('style'), [...document.querySelectorAll('.drawer-tab')].filter((b) => b.getAttribute('style')).length]), [null, 0]);

    const other = await page.$eval('#detailStatusSelect', (s) => [...s.options].map((o) => o.value).find((v) => v && v !== s.value));
    await page.selectOption('#detailStatusSelect', other);
    await page.click('#saveEnqStatusBtn');
    await toastMatching(page, /Enquiry status updated/);
    await page.idle();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'detailStatusSelect', 'Save (status): back on the status');

    await page.fill('#edCompany', `${E.I1.company} Ltd`);
    await page.click('#saveEnqDetailsBtn');
    await toastMatching(page, /Visitor details saved/);
    await page.idle();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'edCompany', 'Save visitor details: back on the field typed in');

    await page.click('.drawer-tab[data-dtab="crm"]');
    await page.fill('#noteText', 'FA08 called, will visit the plant');
    await page.click('#addNoteForm button[type="submit"]');
    await toastMatching(page, /Internal note added/);
    await page.idle();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'noteText', 'Add: back in the note box, for the next note');
    assert.deepEqual(page.errors, []);
  });
});

// ---------------------------------------------------------------------------------------------- A14
test('FA09 Exhibitions: "View its enquiries" shows all of that exhibition\'s enquiries, whatever was set before, in one load (A14)', T, async () => {
  await withAdmin('/admin/enquiries', {}, async (page) => {
    await page.waitForSelector('#enquiriesTableBody tr[data-row-id]');
    await page.selectOption('#enqFilterStatus', 'qualified');
    await page.idle();
    await page.fill('#enqFilterSearch', 'nothing like this');
    await page.idle();
    await page.click('.side-link[data-view="exhibitions"]');
    await page.waitForSelector(`#exhibitionsTableBody tr[data-row-id="${EX.auto}"]`);
    await page.idle();
    await page.click(`#exhibitionsTableBody tr[data-row-id="${EX.auto}"] td:first-child`);
    await page.waitForSelector('#drawerBackdrop.open #exDrawerEnqBtn');
    const loads = [];
    page.on('request', (r) => { const u = new URL(r.url()); if (u.pathname === '/api/enquiries' && u.searchParams.has('page')) loads.push(u.search); });
    await page.click('#exDrawerEnqBtn');
    await page.waitForSelector('#view-enquiries:not(.hidden)');
    await page.idle();
    assert.ok(!(await drawerOpen(page)), 'the panel is closed');
    assert.deepEqual([await page.inputValue('#enqFilterExhibition'), await page.inputValue('#enqFilterStatus'), await page.inputValue('#enqFilterSearch'), await page.inputValue('#enqFilterFrom'), await page.inputValue('#enqFilterTo')],
      [String(EX.auto), '', '', '', ''], 'only the exhibition is chosen');
    assert.equal(loads.length, 1, `the list loads once: ${JSON.stringify(loads)}`);
    const expected = (await c.api('GET', `/api/enquiries?exhibitionId=${EX.auto}&limit=1`, { token: tok.admin })).body.pagination.total;
    assert.equal(num(await page.textContent('#enqResultCountBadge')), expected);
    assert.deepEqual(page.errors, []);
  });
});

// ---------------------------------------------------------------------------------------------- A16
test('FA10 a sign-in that ended, said by the follow-ups or the chats, shows the sign-in form (A16)', T, async () => {
  const ended = { status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'Account is inactive or not found' }) };
  for (const [at, prefix] of [['/admin/calendar', '/api/followups'], ['/admin/conversations/whatsapp', '/api/inbox/conversations']]) {
    await withAdmin('/admin', {
      setup: (ctx) => ctx.route((u) => new URL(u).pathname.startsWith(prefix), (r) => r.fulfill(ended)),
    }, async (page) => {
      await dashReady(page);
      await page.goto(base + at);
      await page.waitForSelector('#adminLoginView:not(.hidden)', { timeout: 10000 });
      assert.ok(await page.isHidden('#adminWorkspace'), `${at}: the workspace is gone`);
      assert.equal(await page.evaluate(() => localStorage.getItem('leadpro_admin_token')), null, `${at}: the sign-in is forgotten`);
      assert.match(await toastMatching(page, /inactive or not found/), /Account is inactive or not found/, `${at}: says why`);
      assert.deepEqual(page.errors, []);
    });
  }
});

// ---------------------------------------------------------------------------------------- A12b, A17
test('FA11 Company profile: the GSTIN example is a real GSTIN, and a field\'s error is in the danger colour (A12b, A17)', T, async () => {
  await withAdmin('/admin/settings/company', {}, async (page) => {
    await page.waitForFunction(() => document.getElementById('cpName').value !== '');
    assert.equal(await page.getAttribute('#cpGstin', 'placeholder'), 'e.g. 24ABCDE1234F1Z6');
    await page.fill('#cpGstin', '24ABCDE1234F1Z6');
    await page.fill('#cpState', 'Gujarat');
    await page.click('#cpSaveBtn');
    await toastMatching(page, /Company profile saved/); // the example passes the server's check
    await page.waitForFunction(() => document.getElementById('cpSaveBtn').disabled);
    await page.fill('#cpGstin', 'NOTAGSTIN');
    await page.click('#cpSaveBtn');
    await page.waitForSelector('#cpGstinError');
    const colours = await page.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--status-danger-text)';
      document.body.appendChild(probe);
      const danger = getComputedStyle(probe).color;
      probe.remove();
      return [getComputedStyle(document.getElementById('cpGstinError')).color, danger];
    });
    assert.equal(colours[0], colours[1], 'red like every error, not the blue of a link');
    assert.deepEqual(page.errors, []);
  });
});

// ---------------------------------------------------------------------------------------------- A19
test('FA12 welcome message: a save the server could not check with Meta says so, not just "Saved" (A19)', T, async () => {
  const listed = await c.api('GET', '/api/inbox/templates?all=1', { token: tok.admin });
  assert.deepEqual(listed.body.templates || [], [], 'no copy of Meta\'s templates on this server: the save cannot be checked');
  const template = { name: `qa_hello_${RUN}`, language: 'en', status: 'APPROVED', category: 'MARKETING', variableCount: 0, body: 'Hello from the stall' };
  let made = null;
  try {
    await withAdmin('/admin/templates/whatsapp', {
      setup: (ctx) => ctx.route((u) => { const x = new URL(u); return x.pathname === '/api/inbox/templates' && x.searchParams.get('all') === '1'; },
        (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ templates: [template] }) })),
    }, async (page) => {
      await page.click('#wtAddBtn');
      await page.waitForSelector('#wtForm');
      await page.fill('#wtLabel', `FA12 welcome ${RUN}`);
      await page.selectOption('#wtTemplate', `${template.name}|en`);
      const saved = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/welcome-templates' && r.request().method() === 'POST');
      await page.click('#wtSubmitBtn');
      const res = await (await saved).json();
      made = res.id;
      assert.match(res.warning || '', /could not be checked with Meta/, 'the server saved it with a warning');
      assert.equal(await toastMatching(page, /could not be checked with Meta/), res.warning, 'the warning is what the admin sees');
      assert.deepEqual(page.errors, []);
    });
  } finally {
    if (made) await c.api('DELETE', `/api/welcome-templates/${made}`, { token: tok.admin });
  }
});

// ---------------------------------------------------------------------------------------- A20, A25c, A29
// A column heading is covered when the middle or an edge of it is under another cell (the pinned
// Date and buttons); a list scrolls sideways when its box is wider than the screen gives it.
const coveredHeads = (page, tableSel, names) => page.evaluate(([sel, want]) => {
  const table = document.querySelector(sel);
  return [...table.tHead.rows[0].cells].filter((th) => want.includes(th.textContent.trim())).filter((th) => {
    const r = th.getBoundingClientRect();
    if (!r.width) return false; // folded away at this width (shown inside another cell)
    const y = r.top + r.height / 2;
    return [r.left + 3, r.left + r.width / 2, r.right - 3].some((x) => { const el = document.elementFromPoint(x, y); return !el || el.closest('th') !== th; });
  }).map((th) => th.textContent.trim());
}, [tableSel, names]);
const sideways = (page, bodySel) => page.evaluate((sel) => {
  let box = document.querySelector(sel).parentElement;
  while (box && box !== document.body && !/(auto|scroll)/.test(getComputedStyle(box).overflowX)) box = box.parentElement;
  const inner = box && box !== document.body ? box.scrollWidth - box.clientWidth : 0;
  return Math.max(inner, document.documentElement.scrollWidth - window.innerWidth);
}, bodySel);
// Headings and cells that reach under the pinned columns (Date and the buttons), even by half a pixel.
const underPinned = (page) => page.evaluate(() => {
  const table = document.querySelector('#docsList table');
  const ths = [...table.tHead.rows[0].cells];
  const pinned = ths.filter((th) => getComputedStyle(th).position === 'sticky');
  const left = Math.min(...pinned.map((th) => th.getBoundingClientRect().left));
  const cells = [...ths, ...table.tBodies[0].querySelectorAll('td')].filter((el) => getComputedStyle(el).position !== 'sticky' && el.getBoundingClientRect().width);
  return [...new Set(cells.filter((el) => el.getBoundingClientRect().right - left > 0.1).map((el) => (el.tagName === 'TH' ? el.textContent.trim() : `td.${el.className.split(' ').pop()}`)))];
});
const WIDTHS = [360, 390, 961, 1024, 1050, 1080, 1100, 1180, 1280, 1366, 1440];
test('FA13 documents lists, 360 to 1440 px, with real-size totals: nothing scrolls sideways and no column is under the pinned Date (A20, A25c)', T, async () => {
  const problems = [];
  for (const p of ['/admin/quotations', '/admin/proforma-invoices']) {
    for (const width of WIDTHS) {
      await withAdmin(p, { width, height: 900 }, async (page) => {
        await page.waitForSelector('#docsList tbody tr[data-doc-row]');
        await page.waitForTimeout(250);
        const scroll = await sideways(page, '#docsList tbody');
        if (scroll > 0) problems.push(`${p} ${width}: scrolls ${scroll} px sideways`);
        if (width > 600) {
          const covered = await coveredHeads(page, '#docsList table', ['Number', 'Customer', 'Total', 'Stage', 'Delivery', 'Date']);
          if (covered.length) problems.push(`${p} ${width}: ${covered.join(', ')} under another column`);
          const under = await underPinned(page);
          if (under.length) problems.push(`${p} ${width}: ${under.join(', ')} reach under the pinned Date`);
          // What a folded column showed is still there, under the cell it folded into.
          const shown = await page.$eval('#docsList tbody tr[data-doc-row]', (tr) => {
            const vis = (sel) => { const el = tr.querySelector(sel); return Boolean(el && el.getClientRects().length); };
            return { delivery: vis('td.docs-c-delivery') || vis('.docs-fold-delivery'), salesperson: vis('td.docs-col-fold') || vis('.docs-fold') };
          });
          if (!shown.delivery || !shown.salesperson) problems.push(`${p} ${width}: lost ${JSON.stringify(shown)}`);
          // From 1024 px (the admin-shell check ASH15) Number to Date each keep a column of their own.
          if (width >= 1024) {
            const gone = await page.$$eval('#docsList thead th', (ths) => ['Number', 'Customer', 'Total', 'Stage', 'Delivery', 'Date']
              .filter((name) => !ths.some((th) => th.textContent.trim() === name && th.getBoundingClientRect().width > 0)));
            if (gone.length) problems.push(`${p} ${width}: no ${gone.join(', ')} column`);
          }
        } else {
          // A phone: every card's number, total, stage and buttons are on the screen.
          const off = await page.$$eval('#docsList tbody tr[data-doc-row]', (trs) => trs.flatMap((tr) => ['td.docs-c-number', 'td.docs-c-total', 'td.docs-c-stage', 'td.docs-c-actions'].filter((s) => {
            const el = tr.querySelector(s);
            if (!el) return true; // not there at all
            const r = el.getBoundingClientRect();
            return !r.width || r.left < 0 || r.right > window.innerWidth;
          })));
          if (off.length) problems.push(`${p} ${width}: off the screen or missing ${JSON.stringify([...new Set(off)])}`);
        }
        if (page.errors.length) problems.push(`${p} ${width}: ${page.errors.join('; ')}`);
      });
    }
  }
  assert.deepEqual(problems, []);
});

test('FA22 Payments, 360 to 1440 px: nothing scrolls sideways under the pinned buttons, on Received and on Due (A29)', T, async () => {
  const problems = [];
  for (const width of WIDTHS) {
    await withAdmin('/admin/payments', { width, height: 900 }, async (page) => {
      for (const tab of ['received', 'due']) {
        if (tab === 'due') await page.click('[data-mount="payments"] [data-fl-tab="due"]');
        await page.waitForFunction((t) => document.querySelector(`[data-mount="payments"] [data-fl-tab="${t}"]`).getAttribute('aria-selected') === 'true'
          && document.querySelectorAll('[data-mount="payments"] tbody tr').length >= 2 && !document.querySelector('[data-mount="payments"] tbody[aria-busy]'), tab);
        await page.waitForTimeout(200);
        const scroll = await sideways(page, '[data-mount="payments"] tbody');
        if (scroll > 0) problems.push(`${tab} ${width}: scrolls ${scroll} px sideways`);
        if (width <= 600) {
          const off = await page.$$eval('[data-mount="payments"] tbody tr', (trs) => trs.flatMap((tr) => [...tr.cells].filter((td) => {
            const r = td.getBoundingClientRect();
            return r.width && (r.left < 0 || r.right > window.innerWidth);
          }).map((td) => td.className || td.textContent.trim().slice(0, 20))));
          if (off.length) problems.push(`${tab} ${width}: off the screen ${JSON.stringify(off)}`);
        }
      }
      if (page.errors.length) problems.push(`${width}: ${page.errors.join('; ')}`);
    });
  }
  assert.deepEqual(problems, []);
});

// ---------------------------------------------------------------------------------------------- A25b
test('FA14 documents: an exhibition or salesperson id in the address that is not a whole number is ignored, and an unknown choice gets no chip (A25b)', T, async () => {
  for (const q of ['exhibitionId=abc&salespersonId=abc', 'exhibitionId=1.5', 'salespersonId=-3', 'exhibitionId=1e3&customerId=x&enquiryId=NaN']) {
    const r = await c.api('GET', `/api/documents?type=quotation&${q}`, { token: tok.admin });
    assert.equal(r.status, 200, `${q}: ${JSON.stringify(r.body).slice(0, 200)}`);
  }
  const all = (await c.api('GET', '/api/documents?type=quotation', { token: tok.admin })).body.documents.length;
  assert.equal((await c.api('GET', '/api/documents?type=quotation&exhibitionId=abc&salespersonId=abc', { token: tok.admin })).body.documents.length, all, 'the same list as without them');
  const other = (await c.api('GET', `/api/documents?type=quotation&exhibitionId=${EX.auto}`, { token: tok.admin })).body.documents.length;
  assert.equal(other, 0, 'a real id still filters (these quotations are all at IND-TECH)');

  await withAdmin('/admin/quotations?exhibition=abc&salesperson=999999&stage=bogus&status=nope', {}, async (page) => {
    const asked = [];
    page.on('request', (r) => { const u = new URL(r.url()); if (u.pathname === '/api/documents') asked.push(u.search); });
    await page.reload();
    await page.waitForSelector('#docsList tbody tr[data-doc-row]');
    await page.idle();
    assert.equal(await page.locator('#docsList .fl-chip').count(), 0, `no chips: ${await page.textContent('#docsList .fl-chips')}`);
    assert.equal(await page.locator('#docsList tbody tr[data-doc-row]').count(), all, 'the whole list');
    assert.ok(asked.length && asked.every((s) => !/exhibitionId|salespersonId|stage=|status=/.test(s)), `nothing unknown is sent: ${JSON.stringify(asked)}`);
    assert.deepEqual(page.errors, []);
  });
  // A real exhibition in the address is still a filter, with its chip.
  await withAdmin(`/admin/quotations?exhibition=${EX.indtech}`, {}, async (page) => {
    await page.waitForSelector('#docsList tbody tr[data-doc-row]');
    await page.idle();
    assert.match(await page.textContent('#docsList .fl-chips'), /IND-TECH/i);
    assert.ok(!(await drawerOpen(page)));
  });
});

// ---------------------------------------------------------------------------------------------- A25d
test('FA15 Saved replies & labels at 390 and 360 px: each label row\'s buttons are on the screen (A25d)', T, async () => {
  for (const name of [`order-confirmed-${RUN}`, `very long label name ${RUN}`]) {
    const r = await c.api('POST', '/api/inbox/labels', { token: tok.admin, body: { name, color: '#2563EB' } });
    assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
  }
  for (const width of [360, 390]) {
    await withAdmin('/admin/settings/saved-replies', { width, height: 844 }, async (page) => {
      await page.waitForSelector('#labelTableBody tr td:last-child button');
      await page.idle();
      const m = await page.evaluate(() => {
        const wrap = document.querySelector('#labelsSection .table-wrap');
        const card = document.getElementById('labelsSection').getBoundingClientRect();
        const cut = [...document.querySelectorAll('#labelTableBody tr td:last-child button')]
          .map((b) => b.getBoundingClientRect()).filter((r) => r.right > card.right - 1 || r.right > window.innerWidth).length;
        return { scroll: wrap.scrollWidth - wrap.clientWidth, cut };
      });
      assert.deepEqual(m, { scroll: 0, cut: 0 }, `${width} px`);
      assert.deepEqual(page.errors, []);
    });
  }
});

// ---------------------------------------------------------------------------------------------- A25f
test('FA16 sign-in: a proxy error page or no answer at all is said in plain words (A25f)', T, async () => {
  const { ctx, page } = await openAdmin('/admin', { signedIn: false });
  try {
    await page.waitForSelector('#adminLoginView:not(.hidden)');
    await page.route('**/api/auth/login', (r) => r.fulfill({ status: 502, contentType: 'text/html', body: '<html><body><h1>502 Bad Gateway</h1></body></html>' }));
    await page.fill('#adminUsername', 'admin');
    await page.fill('#adminPassword', 'any-password-1');
    await page.click('#adminLoginBtn');
    await page.waitForSelector('#adminLoginError:not(.hidden)');
    assert.equal((await page.textContent('#adminLoginError')).trim(), NOT_RESPONDING);
    await page.unroute('**/api/auth/login');
    await page.route('**/api/auth/login', (r) => r.abort('connectionrefused'));
    await page.fill('#adminPassword', 'any-password-1');
    await page.click('#adminLoginBtn');
    await page.waitForFunction(() => /Could not reach/.test(document.getElementById('adminLoginError').textContent));
    assert.equal((await page.textContent('#adminLoginError')).trim(), 'Could not reach LeadPro. Check the connection and try again.');
    assert.match(await page.textContent('#adminLoginView'), /LeadPro/, 'the page says LeadPro too');
    assert.deepEqual(page.errors, []);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------------------------- A25g
test('FA17 labels: Hindi and Malayalam names written with a zero-width joiner or non-joiner are accepted (A25g)', T, async () => {
  // 'क्‌षेत्र' (a ZWNJ after the virama) and 'എന്‍റെ ലീഡ്' (the older chillu: virama + ZWJ inside the word).
  const names = ['\u0915\u094D\u200C\u0937\u0947\u0924\u094D\u0930', '\u0D0E\u0D28\u0D4D\u200D\u0D31\u0D46 \u0D32\u0D40\u0D21\u0D4D'];
  await withAdmin('/admin/settings/saved-replies', {}, async (page) => {
    for (const name of names) {
      await page.click('#labelAddBtn');
      await page.waitForSelector('#labelForm');
      await page.fill('#labelName', name);
      assert.equal(await page.locator('#labelNameError').count(), 0, `no error while typing ${JSON.stringify(name)}`);
      await page.click('#labelSaveBtn');
      await toastMatching(page, /Label saved/);
      await page.waitForSelector('#labelForm', { state: 'detached' });
    }
    await page.idle();
    const listed = await page.$$eval('#labelTableBody tr', (trs) => trs.map((t) => t.textContent));
    for (const name of names) assert.ok(listed.some((t) => t.includes(name.normalize('NFC'))), `${JSON.stringify(name)} is in the list`);
    assert.deepEqual(page.errors, []);
  });
});

// ---------------------------------------------------------------------------------------------- A25h
test('FA18 templates: a field put in right after "/", "=" or ":" gets no space before it, so a link stays whole (A25h)', T, async () => {
  await withAdmin('/admin/templates/email', {}, async (page) => {
    await page.click('#etAddBtn');
    await page.waitForSelector('#etForm .et-insert');
    const field = await page.getAttribute('#etForm .et-insert', 'data-field');
    for (const [typed, want] of [
      ['Chat with us: https://wa.me/', `Chat with us: https://wa.me/{{${field}}}`],
      ['Track it at https://example.in/?ref=', `Track it at https://example.in/?ref={{${field}}}`],
      ['Ref:', `Ref:{{${field}}}`],
      ['Dear', `Dear {{${field}}}`],
    ]) {
      await page.fill('#etBody', typed);
      await page.focus('#etBody');
      await page.keyboard.press('End');
      await page.click('#etForm .et-insert');
      assert.equal(await page.inputValue('#etBody'), want);
    }
    assert.deepEqual(page.errors, []);
  });
});

// ---------------------------------------------------------------------------------------------- A25i
test('FA19 table sort: rows with the same leading number are put in natural order of their whole text (A25i)', T, async () => {
  await withAdmin('/admin', {}, async (page) => {
    await dashReady(page);
    await page.evaluate(() => {
      const t = document.createElement('table');
      t.className = 'table';
      t.id = 'qaSortTable';
      t.innerHTML = '<thead><tr><th>Product</th></tr></thead><tbody>'
        + ['3 Phase Motor 2HP', '12 MG Road', 'item 10', '3 phase motor 1HP', 'Item 2', '3 Phase Motor 10HP'].map((x) => `<tr><td>${x}</td></tr>`).join('') + '</tbody>';
      document.getElementById('view-dashboard').appendChild(t);
    });
    await page.waitForSelector('#qaSortTable .sort-btn');
    const order = () => page.$$eval('#qaSortTable tbody td', (tds) => tds.map((td) => td.textContent));
    await page.click('#qaSortTable .sort-btn');
    const asc = ['3 phase motor 1HP', '3 Phase Motor 2HP', '3 Phase Motor 10HP', '12 MG Road', 'Item 2', 'item 10'];
    assert.deepEqual(await order(), asc);
    await page.click('#qaSortTable .sort-btn');
    assert.deepEqual(await order(), asc.slice().reverse());
  });
});

// ---------------------------------------------------------------------------------------- A11, A12a
test('FA20 Enquiries at 1024 to 1440 px: the enquiry ID is whole on one line; the search box spans two columns from 1280 px (A11, A12a)', T, async () => {
  for (const width of [1024, 1180, 1280, 1366, 1440]) {
    await withAdmin('/admin/enquiries', { width }, async (page) => {
      await page.waitForSelector('#enquiriesTableBody tr[data-row-id]');
      const m = await page.$$eval('#enquiriesTableBody tr[data-row-id]', (trs) => {
        const td = trs[0].cells[0];
        const cs = getComputedStyle(td);
        const room = td.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
        const probe = td.querySelector('strong').cloneNode(true);
        probe.textContent = 'ENQ-2026-10234'; // the widest IDs: five digits after the year
        td.appendChild(probe);
        const out = { need: Math.ceil(probe.getBoundingClientRect().width), room: Math.floor(room), lines: probe.getClientRects().length };
        probe.remove();
        const wrap = document.getElementById('enquiriesTable').parentElement;
        out.sideways = wrap.scrollWidth - wrap.clientWidth;
        const search = document.getElementById('enqFilterSearch');
        const ss = getComputedStyle(search);
        const g = document.createElement('canvas').getContext('2d');
        g.font = `${ss.fontSize} ${ss.fontFamily}`;
        out.placeholderFits = g.measureText(search.placeholder).width <= search.clientWidth - parseFloat(ss.paddingLeft) - parseFloat(ss.paddingRight);
        out.searchSpan = ss.gridColumnStart; // grid-column: span 2
        return out;
      });
      assert.ok(m.need <= m.room, `${width} px: the ID needs ${m.need} px, has ${m.room}`);
      assert.equal(m.lines, 1, `${width} px: one line`);
      assert.equal(m.sideways, 0, `${width} px: the table fits its card`);
      assert.ok(m.placeholderFits, `${width} px: the search placeholder fits`);
      if (width >= 1280) assert.equal(m.searchSpan, 'span 2', `${width} px: the search spans two columns`);
      assert.deepEqual(page.errors, []);
    });
  }
});

// ---------------------------------------------------------------------------------------------- A18
test('FA21 the add and edit forms have sentence-case titles (A18)', T, async () => {
  await withAdmin('/admin/exhibitions', {}, async (page) => {
    await page.waitForSelector('#exhibitionsTableBody tr[data-row-id]');
    await page.click('#openNewExhibitionBtn');
    await page.waitForSelector('#exForm');
    assert.equal((await page.textContent('#modalTitle')).trim(), 'New exhibition');
  });
});
