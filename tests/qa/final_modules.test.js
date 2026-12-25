// QA, admin modules (group M): the inbox list opened with given settings (LiscoInbox.showList) and
// its Exhibition filter with archived exhibitions; Payments' Exhibition filter on both tabs and one
// rupee figure for Due; the payments list at 1024-1365 px; no "Discard your reply?" for a notification
// about the chat on screen; Try again leaves the keyboard where the person put it; Follow-ups › To do
// with more due than it can hold; a follow-up from a chat starts with the chat's people, no request;
// a sign-in that has ended, seen first by Chats or Follow-ups, is passed on with the server's words;
// the "leave or keep" pop-up's neutral look and starting focus.
// Runs its own app on a throwaway SQLite database (helpers.js start()); the browser keeps the
// service worker out, so page.route sees every request.
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./helpers');

const UI = { timeout: 180000 };
let base; let c; let db; let inbox; let config; let browser = null;
let admin; let rahul; let priya;
const uid = {};
const EX = {};
const E = {};
const CONV = {};
const DOC = {};
const IST = 330 * 60000;
const TODAY = new Date(Date.now() + IST).toISOString().slice(0, 10);
const MONTH_START = `${TODAY.slice(0, 8)}01`;
const RUN = String(Date.now()).slice(-6);
let seq = 0;
const mobile = () => `9${RUN}${String(seq += 1).padStart(3, '0')}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rupees = (n) => `₹${Math.round(Number(n)).toLocaleString('en-IN')}`;

async function capture(token, body) {
  const r = await c.api('POST', '/api/enquiries', { token, body: { confirm_duplicate: true, scan_method: 'manual', products: [{ product_id: 1, quantity: 1 }], ...body } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.enquiry;
}
async function makeDoc(type, en, { usd = false, price = 10000 } = {}) {
  const body = {
    type, enquiryId: en.id,
    customer: usd ? { company: en.company_name, name: en.contact_name, country: 'United States', state: '' } : { company: en.company_name, name: en.contact_name, state: 'Maharashtra' },
    items: [{ name: 'Monoblock pump', quantity: 1, unit_price: price, discount_pct: 0, gst_rate: 18, hsn_code: '8413', unit_label: 'Nos' }],
    ...(usd ? { currency: 'USD', supplyType: 'export' } : {}),
  };
  const d = await c.api('POST', '/api/documents', { token: admin, body });
  assert.equal(d.status, 201, JSON.stringify(d.body));
  return d.body.document;
}
async function pay(docId, amount) {
  const r = await c.api('POST', '/api/payments', { token: admin, body: { documentId: docId, amount, mode: 'cash', paidOn: TODAY } });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
}

test.before(async () => {
  base = await qa.start();
  c = qa.client(base);
  db = require('../../server/db');
  inbox = require('../../server/utils/inbox');
  config = require('../../server/config');
  // Email chats get a reply box; the "json" transport records an email instead of sending it.
  Object.assign(config.email, { transport: 'json', fromAddress: 'sales@lisco.test', fromName: 'LISCO Sales' });
  admin = await c.admin();
  rahul = await c.rep('rahul');
  priya = await c.rep('priya');
  for (const [k, t] of Object.entries({ admin, rahul, priya })) uid[k] = (await c.api('GET', '/api/auth/me', { token: t })).body.user.id;
  const exs = (await c.api('GET', '/api/exhibitions', { token: admin })).body.exhibitions;
  EX.ind = exs.find((e) => /IND-TECH/i.test(e.name));
  EX.auto = exs.find((e) => /Automation/i.test(e.name));
  // Chats: two open and one resolved on Automation, one open on IND-TECH, one on an archived fair.
  E.a1 = await capture(rahul, { exhibition_id: EX.auto.id, company_name: 'FM Auto One', contact_name: 'Anil One', mobile: mobile() });
  E.a2 = await capture(rahul, { exhibition_id: EX.auto.id, company_name: 'FM Auto Two', contact_name: 'Anita Two', mobile: mobile() });
  E.a3 = await capture(rahul, { exhibition_id: EX.auto.id, company_name: 'FM Auto Three', contact_name: 'Arun Three', mobile: mobile() });
  E.i1 = await capture(rahul, { exhibition_id: EX.ind.id, company_name: 'FM Ind One', contact_name: 'Isha One', mobile: mobile() });
  E.p1 = await capture(priya, { exhibition_id: EX.ind.id, company_name: 'FM Patel Valves', contact_name: 'Suresh Patel', mobile: mobile(), email: `suresh.${RUN}@patel.test` });
  E.p2 = await capture(priya, { exhibition_id: EX.ind.id, company_name: 'FM Iyer Pumps', contact_name: 'Meena Iyer', mobile: mobile(), email: `meena.${RUN}@iyer.test` });
  E.usd = await capture(rahul, { exhibition_id: EX.ind.id, company_name: 'FM Overseas Pumps LLC', contact_name: 'Tom Hart', mobile: mobile(), country: 'United States', state: '' });
  for (const k of ['a1', 'a2', 'a3', 'i1']) CONV[k] = await inbox.conversationForEnquiry(E[k].id, 'whatsapp');
  await db.run("UPDATE conversations SET status = 'resolved' WHERE id = ?", [CONV.a3.id]);
  const old = await c.api('POST', '/api/exhibitions', { token: admin, body: { name: `FM Pune Pumps Expo ${RUN}`, venue: 'Hall 9', city: 'Pune', start_date: '2026-11-02', end_date: '2026-11-04', status: 'active', salesperson_ids: [uid.rahul] } });
  assert.equal(old.status, 201, JSON.stringify(old.body));
  EX.archived = old.body.exhibition || old.body;
  E.ar = await capture(rahul, { exhibition_id: EX.archived.id, company_name: 'FM Archived Lead', contact_name: 'Arjun Archive', mobile: mobile() });
  CONV.ar = await inbox.conversationForEnquiry(E.ar.id, 'whatsapp');
  assert.equal((await c.api('PATCH', `/api/exhibitions/${EX.archived.id}/archive`, { token: admin })).status, 200);
  // Email chats of Priya's visitors (for the bell and the follow-up editor).
  CONV.p1 = await inbox.conversationForEnquiry(E.p1.id, 'email');
  CONV.p2 = await inbox.conversationForEnquiry(E.p2.id, 'email');
  // Money: a proforma per exhibition and one in dollars, each part paid today.
  DOC.pa = await makeDoc('proforma', E.a1);
  DOC.pi = await makeDoc('proforma', E.i1, { price: 26976 });
  DOC.pu = await makeDoc('proforma', E.usd, { usd: true, price: 1200 });
  await pay(DOC.pa.id, 1000);
  await pay(DOC.pi.id, 500);
  await pay(DOC.pu.id, 100);
  if (qa.browserExe) browser = await qa.launchBrowser();
});

test.after(async () => {
  if (browser) await browser.close().catch(() => {});
  await qa.stop();
});

let adminState = null;
async function adminPage(path = '/admin', { width = 1440, height = 900, clockAt = null, route = null } = {}) {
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
  const ctx = await browser.newContext({ viewport: { width, height }, timezoneId: 'Asia/Kolkata', serviceWorkers: 'block', storageState: adminState });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  if (clockAt) await page.clock.setFixedTime(clockAt);
  if (route) await route(page);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => { errors.push(`browser dialog: ${d.message()}`); d.dismiss().catch(() => {}); });
  await page.goto(base + path);
  await page.waitForSelector('#adminWorkspace:not(.hidden)');
  return { ctx, page, errors };
}

async function phonePage(user, { clockAt = null } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Kolkata', isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  if (clockAt) await page.clock.setFixedTime(clockAt);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/app`);
  await page.fill('#loginIdentifier', user);
  await page.fill('#loginPassword', qa.SALES_PASSWORD);
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
  return { ctx, page, errors };
}

// Waits until no API request (other than the live stream) has been open for 250 ms.
async function idle(page, max = 8000) {
  const start = Date.now();
  await page.evaluate(() => {
    if (window.qaNet) return;
    window.qaNet = { open: 0 };
    const f = window.fetch;
    window.fetch = (...a) => {
      const url = String(a[0] && a[0].url ? a[0].url : a[0]);
      if (url.includes('/stream')) return f(...a);
      window.qaNet.open += 1;
      window.qaNet.last = Date.now();
      return f(...a).finally(() => { window.qaNet.open -= 1; window.qaNet.last = Date.now(); });
    };
  });
  while (Date.now() - start < max) {
    const quiet = await page.evaluate(() => window.qaNet.open === 0 && Date.now() - (window.qaNet.last || 0) > 250);
    if (quiet) return;
    await sleep(60);
  }
}

const listNames = (page) => page.$$eval('#lxItems .lx-item-name', (els) => els.map((e) => e.textContent.trim()).sort());
async function apiNames(query) {
  const qs = new URLSearchParams({ tab: 'all', limit: '100', ...query });
  const r = await c.api('GET', `/api/inbox/conversations?${qs}`, { token: admin });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.conversations.map((x) => x.contactName || x.companyName).sort();
}
const stateKey = (channel) => `lisco.inbox.list.${uid.admin}.admin.${channel}`;

// ---------------------------------------------------------------------------------------- M1
test('FM01 LiscoInbox.showList: the WhatsApp list left on Resolved with a chat open shows the open chats of the exhibition asked for, and saves that', UI, async () => {
  if (!browser) return;
  const { ctx, page, errors } = await adminPage('/admin/conversations/whatsapp');
  try {
    await page.waitForSelector('#lxItems .lx-item');
    await idle(page);
    // Left on Resolved, unread only, with a search and the resolved chat open.
    await page.selectOption('#lxStatus', 'resolved');
    await page.waitForSelector(`#lxItems .lx-item[data-id="${CONV.a3.id}"]`);
    await page.click(`#lxItems .lx-item[data-id="${CONV.a3.id}"]`);
    await page.waitForSelector('.lx-thread-head');
    await page.waitForURL((u) => u.pathname === `/admin/conversations/whatsapp/${CONV.a3.id}`);
    await idle(page);
    // The promise resolves once the list is drawn: read it straight away.
    const shown = await page.evaluate(async (ex) => {
      const p = window.LiscoInbox.showList({ channel: 'whatsapp', exhibition: ex });
      await p;
      return {
        names: [...document.querySelectorAll('#lxItems .lx-item-name')].map((e) => e.textContent.trim()).sort(),
        loading: Boolean(document.querySelector('#lxItems .lx-loading')),
        status: document.querySelector('#lxStatus').value,
        current: window.LiscoInbox.current,
        thread: Boolean(document.querySelector('.lx-thread-head')),
      };
    }, String(EX.auto.id));
    assert.deepEqual(shown.names, await apiNames({ status: 'open', channel: 'whatsapp', exhibition: String(EX.auto.id) }));
    assert.deepEqual(shown.names, ['Anil One', 'Anita Two'], 'the two open Automation chats, not the resolved one');
    assert.equal(shown.loading, false);
    assert.equal(shown.status, 'open');
    assert.equal(shown.current, null, 'the open chat was closed');
    assert.equal(shown.thread, false);
    assert.equal(new URL(page.url()).pathname, '/admin/conversations/whatsapp', 'the address is the list\'s again');
    assert.match(await page.innerText('#lxActiveFilters'), new RegExp(EX.auto.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(await page.getAttribute('.lx-tab[data-tab="all"]', 'class').then((x) => /active/.test(x)), true);
    const saved = JSON.parse(await page.evaluate((k) => sessionStorage.getItem(k), stateKey('whatsapp')));
    assert.deepEqual(saved, { tab: 'all', status: 'open', q: '', label: '', exhibition: String(EX.auto.id), unreadOnly: false, assignee: '' });
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('FM01b showList for a channel not on screen: saved for that channel, the list on screen stays; the Dashboard tile\'s list matches the tile', UI, async () => {
  if (!browser) return;
  const { ctx, page, errors } = await adminPage('/admin/conversations/email');
  try {
    await page.waitForSelector('#lxItems .lx-item, #lxItems .lx-empty-list');
    await idle(page);
    await page.selectOption('#lxStatus', 'all');
    await idle(page);
    const done = await page.evaluate(async (ex) => {
      const t = Date.now();
      await window.LiscoInbox.showList({ channel: 'whatsapp', exhibition: ex, status: 'open', tab: 'all' });
      return Date.now() - t;
    }, String(EX.ind.id));
    assert.ok(done < 200, 'nothing to load here: it resolves at once');
    assert.equal(await page.inputValue('#lxStatus'), 'all', 'the email list keeps its own settings');
    const saved = JSON.parse(await page.evaluate((k) => sessionStorage.getItem(k), stateKey('whatsapp')));
    assert.equal(saved.exhibition, String(EX.ind.id));
    assert.equal(saved.status, 'open');
    // The WhatsApp page now opens with it.
    await page.click('.side-link[data-view="inbox"][data-channel="whatsapp"]');
    await page.waitForURL((u) => u.pathname === '/admin/conversations/whatsapp');
    await idle(page);
    assert.deepEqual(await listNames(page), ['Isha One']);
    assert.equal(await page.inputValue('#lxStatus'), 'open');

    // The Dashboard tile, as admin.js will use it: the WhatsApp list was left on Resolved.
    await page.selectOption('#lxStatus', 'resolved');
    await idle(page);
    await page.click('.side-link[data-view="dashboard"]');
    await page.waitForSelector('#view-dashboard:not(.hidden)');
    await idle(page);
    await page.selectOption('#dashExhibitionFilter', String(EX.auto.id));
    await idle(page);
    const tile = Number((await page.textContent('#kpiOpenWa')).replace(/\D/g, ''));
    await page.evaluate(async (ex) => {
      await window.LiscoInbox.showList({ channel: 'whatsapp', status: 'open', tab: 'all', exhibition: ex });
      window.adminNav('inbox', 'whatsapp');
    }, String(EX.auto.id));
    await page.waitForURL((u) => u.pathname === '/admin/conversations/whatsapp');
    await idle(page);
    assert.equal(await page.inputValue('#lxStatus'), 'open');
    assert.equal((await listNames(page)).length, tile, `the tile said ${tile}`);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------------------- M2
test('FM02 an archived exhibition chosen as the inbox filter stays after a reload; the Filters list shows it last, marked Archived', UI, async () => {
  if (!browser) return;
  const { ctx, page, errors } = await adminPage('/admin');
  try {
    await page.evaluate(([k, ex]) => sessionStorage.setItem(k, JSON.stringify({ tab: 'all', status: 'open', exhibition: ex })), [stateKey('whatsapp'), String(EX.archived.id)]);
    await page.goto(`${base}/admin/conversations/whatsapp`);
    await page.waitForSelector('#lxItems .lx-item');
    await idle(page);
    await sleep(300);
    assert.deepEqual(await listNames(page), ['Arjun Archive'], 'only the archived fair\'s chat');
    assert.equal((await page.innerText('#lxActiveFilters')).trim(), `${EX.archived.name} (archived)`);
    const saved = JSON.parse(await page.evaluate((k) => sessionStorage.getItem(k), stateKey('whatsapp')));
    assert.equal(saved.exhibition, String(EX.archived.id), 'the filter was not dropped');
    await page.click('#lxFilterBtn');
    await page.click('[data-view-exhibitions]');
    await page.waitForSelector('.lx-fopt[data-ex]');
    const opts = await page.$$eval('.lx-fopt[data-ex]', (els) => els.map((e) => ({ ex: e.dataset.ex, on: e.getAttribute('aria-checked'), badge: e.querySelector('.lx-fopt-badge')?.textContent.trim() || '' })));
    const at = opts.findIndex((o) => o.ex === String(EX.archived.id));
    assert.ok(at > 0, 'the archived exhibition is listed');
    assert.deepEqual(opts[at], { ex: String(EX.archived.id), on: 'true', badge: 'Archived' });
    for (const id of [EX.auto.id, EX.ind.id]) assert.ok(opts.findIndex((o) => o.ex === String(id)) < at, 'after the exhibitions that are not archived');
    assert.equal(opts[opts.length - 1].ex, 'none');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------------------- M3, M4
test('FM03 GET /api/payments/due?exhibitionId= keeps that exhibition\'s documents and adds up to the Reports Due figure; a bad id matches nothing', async () => {
  const all = (await c.api('GET', '/api/payments/due', { token: admin })).body.documents;
  const r = await c.api('GET', `/api/payments/due?exhibitionId=${EX.ind.id}`, { token: admin });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ids = r.body.documents.map((d) => d.id).sort();
  assert.deepEqual(ids, [DOC.pi.id, DOC.pu.id].sort());
  assert.ok(all.some((d) => d.id === DOC.pa.id), 'the Automation proforma is due when no exhibition is asked for');
  const sales = (await c.api('GET', `/api/reports/sales?exhibitionId=${EX.ind.id}`, { token: admin })).body.totals;
  const sum = r.body.documents.reduce((s, d) => s + d.balanceInr, 0);
  assert.equal(Math.round(sum * 100) / 100, sales.outstanding);
  assert.deepEqual((await c.api('GET', `/api/payments/due?exhibitionId=${EX.archived.id}`, { token: admin })).body.documents, []);
  for (const bad of ['abc', '1.5', '-3', '99999999999999999999']) {
    const due = await c.api('GET', `/api/payments/due?exhibitionId=${bad}`, { token: admin });
    assert.equal(due.status, 200, `${bad}: ${JSON.stringify(due.body)}`);
    assert.deepEqual(due.body.documents, []);
    const paid = await c.api('GET', `/api/payments?exhibitionId=${bad}`, { token: admin });
    assert.equal(paid.status, 200, `${bad}: ${JSON.stringify(paid.body)}`);
    assert.deepEqual(paid.body.payments, []);
  }
  // A salesperson can't read it.
  assert.equal((await c.api('GET', `/api/payments/due?exhibitionId=${EX.ind.id}`, { token: rahul })).status, 403);
});

test('FM04 Payments: an Exhibition filter on Received and Due, kept in the address; the lists add up to the Reports tiles; Due is one rupee figure', UI, async () => {
  if (!browser) return;
  const sales = (await c.api('GET', `/api/reports/sales?exhibitionId=${EX.ind.id}&from=${MONTH_START}&to=${TODAY}`, { token: admin })).body.totals;
  const { ctx, page, errors } = await adminPage('/admin/payments');
  try {
    const P = page.locator('[data-mount="payments"]');
    await P.locator('tbody tr').first().waitFor();
    await idle(page);
    await P.locator('.fl-filter-btn').click();
    const options = await P.locator('[data-fl-filter="exhibition"] option').allInnerTexts();
    assert.deepEqual(options.slice(0, 1), ['All exhibitions']);
    assert.ok(options.includes(`${EX.archived.name} (archived)`), 'archived ones too, marked');
    assert.equal(options[options.length - 1], `${EX.archived.name} (archived)`, 'archived ones last');
    await P.locator('[data-fl-filter="from"]').fill(MONTH_START);
    await idle(page);
    await P.locator('[data-fl-filter="to"]').fill(TODAY);
    await idle(page);
    await P.locator('[data-fl-filter="exhibition"]').selectOption(String(EX.ind.id));
    await idle(page);
    await page.keyboard.press('Escape');
    const url = new URL(page.url());
    assert.equal(url.searchParams.get('exhibition'), String(EX.ind.id));
    assert.equal((await P.locator('.fl-chips').innerText()).includes(`Exhibition: ${EX.ind.name}`), true);
    const received = await P.locator('.fl-summary').innerText();
    assert.equal(received.replace(/\s+/g, ' ').trim(), `· ${rupees(sales.received)} received`);
    const rows = await P.locator('tbody tr').allInnerTexts();
    assert.equal(rows.length, 2);
    assert.ok(rows.every((t) => !t.includes(DOC.pa.number)), 'no Automation payment');

    await P.locator('[data-fl-tab="due"]').click();
    await page.waitForURL((u) => u.searchParams.get('tab') === 'due');
    await idle(page);
    const dueUrl = new URL(page.url());
    assert.equal(dueUrl.searchParams.get('exhibition'), String(EX.ind.id), 'the exhibition stays on the Due tab');
    assert.equal(dueUrl.searchParams.get('from'), null, 'dates are a Received filter');
    const due = (await P.locator('.fl-summary').innerText()).replace(/\s+/g, ' ').trim();
    assert.equal(due, `· ${rupees(sales.outstanding)} still due (incl. 1 in another currency, at its rate)`);
    const dueRows = await P.locator('tbody tr').allInnerTexts();
    assert.deepEqual(dueRows.map((t) => (t.includes(DOC.pi.number) ? 'pi' : t.includes(DOC.pu.number) ? 'pu' : 'other')).sort(), ['pi', 'pu']);

    // Every exhibition: the Due figure is all of them, the dollar proforma counted at its rate.
    await P.locator('.fl-chips [data-fl-unset="exhibition"]').click();
    await idle(page);
    assert.equal(new URL(page.url()).searchParams.get('exhibition'), null);
    const allDue = (await c.api('GET', '/api/payments/due', { token: admin })).body.documents;
    const total = allDue.reduce((s, d) => s + d.balanceInr, 0);
    assert.equal((await P.locator('.fl-summary').innerText()).replace(/\s+/g, ' ').trim(), `· ${rupees(total)} still due (incl. 1 in another currency, at its rate)`);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------------------- M9
test('FM05 Payments at 1024-1440 px: Amount and Due stay in view beside the pinned buttons, nothing scrolls sideways', UI, async () => {
  if (!browser) return;
  const bad = [];
  for (const width of [1024, 1100, 1180, 1280, 1365, 1440]) {
    const { ctx, page } = await adminPage('/admin/payments', { width, height: 850 });
    try {
      for (const [tab, want] of [['received', ['Receipt', 'Customer', 'Paid on', 'Amount']], ['due', ['Document', 'Customer', 'Total', 'Due']]]) {
        if (tab === 'due') await page.click('[data-mount="payments"] [data-fl-tab="due"]');
        await page.waitForFunction((t) => document.querySelector(`[data-mount="payments"] [data-fl-tab="${t}"]`).getAttribute('aria-selected') === 'true'
          && document.querySelectorAll('[data-mount="payments"] tbody tr').length >= 3 && !document.querySelector('[data-mount="payments"] tbody[aria-busy]'), tab);
        await sleep(200);
        const out = await page.evaluate((names) => {
          const table = document.querySelector('[data-mount="payments"] table');
          const heads = [...table.tHead.rows[0].cells];
          const covered = (el) => {
            const r = el.getBoundingClientRect();
            if (!r.width) return true;
            const y = r.top + Math.min(r.height / 2, 12);
            return [r.left + 3, r.left + r.width / 2, r.right - 3].some((x) => { const e = document.elementFromPoint(x, y); return !e || !el.contains(e); });
          };
          const hidden = [];
          for (const name of names) {
            const i = heads.findIndex((th) => th.textContent.trim() === name);
            if (i < 0) { hidden.push(`${name} (no column)`); continue; }
            if (covered(heads[i])) hidden.push(name);
            for (const row of table.tBodies[0].rows) if (covered(row.cells[i])) { hidden.push(`${name} cell`); break; }
          }
          const box = table.closest('.table-wrap');
          return { hidden, sideways: box.scrollWidth - box.clientWidth };
        }, want);
        if (out.hidden.length || out.sideways > 1) bad.push(`${width}px ${tab}: hidden ${JSON.stringify(out.hidden)}, scrolls ${out.sideways}px`);
      }
      // Narrower than 1366 px, what folded away is still on the row.
      if (width < 1366) {
        const row = await page.locator('[data-mount="payments"] tbody tr', { hasText: DOC.pi.number }).innerText();
        assert.match(row, /paid ₹500\.00/, `${width}px: the paid amount under the total`);
        await page.click('[data-mount="payments"] [data-fl-tab="received"]');
        await page.waitForFunction(() => document.querySelector('[data-mount="payments"] [data-fl-tab="received"]').getAttribute('aria-selected') === 'true' && !document.querySelector('[data-mount="payments"] tbody[aria-busy]'));
        await sleep(200);
        const paid = await page.locator('[data-mount="payments"] tbody tr', { hasText: '₹500.00' }).innerText();
        assert.match(paid, new RegExp(`${DOC.pi.number}[\\s\\S]*Proforma invoice`), `${width}px: the document under the customer`);
        assert.match(paid, /Cash/, `${width}px: the mode under the date`);
      }
    } finally {
      await ctx.close();
    }
  }
  assert.deepEqual(bad, []);
});

// ---------------------------------------------------------------------------------------- M5
test('FM06 a notification about the chat on screen opens it without "Discard your reply?" and keeps the reply; one about another chat still asks', UI, async () => {
  if (!browser) return;
  // admin.js's bell rows say which chat they are about (data-conv), as the admin group adds it.
  const withConv = (page) => page.route((u) => u.pathname === '/js/admin.js', async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    if (!body.includes('data-conv=')) body = body.replace('data-nid="${n.id}"', 'data-nid="${n.id}"${n.conversationId ? ` data-conv="${n.conversationId}"` : \'\'}');
    await route.fulfill({ response: res, body });
  });
  const { ctx, page, errors } = await adminPage(`/admin/conversations/email/${CONV.p1.id}`, { width: 1366, route: withConv });
  try {
    await page.waitForSelector('.lx-head-name:has-text("Suresh")');
    await page.waitForSelector('#lxText');
    await page.fill('#lxText', 'Reply typed for Suresh');
    for (const [conv, words] of [[CONV.p1.id, `same chat ${RUN}`], [CONV.p2.id, `other chat ${RUN}`]]) {
      const r = await c.api('POST', `/api/inbox/conversations/${conv}/messages`, { token: priya, body: { text: `@admin please look (${words})`, private: true } });
      assert.equal(r.status, 201, JSON.stringify(r.body));
    }
    await page.click('#notifBtn');
    const same = page.locator(`#notifList .notif-item:has-text("same chat ${RUN}")`).first();
    await same.waitFor();
    assert.equal(await same.getAttribute('data-conv'), String(CONV.p1.id));
    await same.click();
    const asked = await page.waitForSelector('.unsaved-layer', { timeout: 1500 }).then(() => true, () => false);
    assert.equal(asked, false, 'nothing is being left');
    await sleep(600);
    assert.equal(await page.inputValue('#lxText'), 'Reply typed for Suresh');
    assert.equal(await page.evaluate(() => window.LiscoUnsaved.isDirty()), true, 'the reply is still guarded');
    assert.equal(new URL(page.url()).pathname, `/admin/conversations/email/${CONV.p1.id}`);
    // A notification about another chat leaves this reply: it asks.
    await page.click('#notifBtn');
    const other = page.locator(`#notifList .notif-item:has-text("other chat ${RUN}")`).first();
    await other.waitFor();
    await other.click();
    await page.waitForSelector('.unsaved-layer');
    assert.equal((await page.textContent('.unsaved-layer h3')).trim(), 'Discard your reply?');
    await page.click('.unsaved-layer [data-keep]');
    assert.equal(await page.inputValue('#lxText'), 'Reply typed for Suresh');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------------------- M6
const isFollowupList = (url) => url.pathname === '/api/followups';
test('FM07 Try again with a slow answer: a person who moved on keeps the keyboard where they put it (calendar and Follow-ups list)', UI, async () => {
  if (!browser) return;
  const NOW = new Date('2027-03-17T10:00:00+05:30');
  const net = { fail: true, hold: null };
  const failing = async (page) => page.route(isFollowupList, async (route) => {
    if (net.hold) await net.hold;
    if (net.fail) await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Something went wrong"}' });
    else await route.continue();
  });
  // The admin calendar's notice.
  const a = await adminPage('/admin/calendar/2027-03', { clockAt: NOW, route: failing });
  try {
    const retry = a.page.locator('[data-el="notice"] [data-cal="retry"]');
    await retry.waitFor();
    await a.page.waitForFunction(() => !document.querySelector('[data-el="main"]').classList.contains('is-loading'));
    await retry.focus();
    let release;
    net.hold = new Promise((r) => { release = r; });
    await a.page.keyboard.press('Enter');
    await a.page.waitForFunction(() => document.querySelector('[data-el="notice"] [data-cal="retry"]')?.textContent === 'Trying again…');
    await a.page.focus('[data-cal="next"]'); // the person moves on while it is slow
    net.fail = false;
    net.hold = null;
    release();
    await a.page.waitForSelector('[data-el="notice"].hidden', { state: 'attached' });
    await a.page.waitForFunction(() => !document.querySelector('[data-el="main"]').classList.contains('is-loading'));
    await sleep(200);
    assert.equal(await a.page.evaluate(() => document.activeElement?.dataset.cal), 'next', 'the keyboard stays where the person put it');
    assert.deepEqual(a.errors, []);
  } finally {
    await a.ctx.close();
  }
  // The phone app's Follow-ups list.
  net.fail = true;
  const p = await phonePage('rahul');
  try {
    await failing(p.page);
    await p.page.click('#homeFollowupsAll');
    const again = p.page.locator('#followupsMount [data-fu-retry]');
    await again.waitFor();
    await again.focus();
    let release;
    net.hold = new Promise((r) => { release = r; });
    await p.page.keyboard.press('Enter');
    await p.page.waitForFunction(() => document.querySelector('#followupsMount [data-fu-retry]')?.textContent === 'Trying again…');
    await p.page.focus('#followupsMount [data-fu-new]');
    net.fail = false;
    net.hold = null;
    release();
    await p.page.waitForSelector('#followupsMount .fu-item, #followupsMount .fu-blank');
    await sleep(200);
    assert.equal(await p.page.evaluate(() => document.activeElement?.matches('#followupsMount [data-fu-new]')), true, 'still on Add');
    assert.deepEqual(p.errors, []);
  } finally {
    await p.ctx.close();
  }
});

// ---------------------------------------------------------------------------------------- M7
test('FM08 more than 1000 overdue: Follow-ups › To do shows the nearest, today\'s too, oldest first, and says the oldest are left out', UI, async () => {
  if (!browser) return;
  const NOW = new Date('2027-03-17T10:00:00+05:30');
  const now = '2027-03-01 08:00:00';
  const add = (title, at) => db.run(`INSERT INTO enquiry_followups (user_id, assigned_to, followup_type, title, scheduled_at, all_day, outcome, notes, status, created_at, updated_at)
    VALUES (?, ?, 'call', ?, ?, 0, '', '', 'pending', ?, ?)`, [uid.priya, uid.priya, title, at, now, now]);
  // 1001 overdue, one a minute back from 09:00 on the 16th, and one due at 18:00 today.
  for (let i = 0; i < 1001; i += 1) {
    const t = new Date(Date.UTC(2027, 2, 16, 9, 0) - i * 60000).toISOString().slice(0, 16).replace('T', ' ');
    await add(`FM bulk ${i}`, `${t}:00`);
  }
  await add('FM due this evening', '2027-03-17 18:00:00');
  const { ctx, page, errors } = await phonePage('priya', { clockAt: NOW });
  try {
    await page.locator('#homeFollowups .fu-item').first().waitFor();
    await page.click('#homeFollowupsAll');
    await page.waitForSelector('#followupsMount .fu-cut-note');
    const m = page.locator('#followupsMount');
    assert.equal((await m.locator('.fu-cut-note').innerText()).trim(),
      'Not all your follow-ups fit here: the oldest overdue are left out, and so are any after today. Tick some off to see the rest.');
    assert.equal((await m.locator('[data-el="count"]').innerText()).trim(), '1000+');
    assert.equal((await page.innerText('#homeFollowupsCount')).trim(), '1000+');
    const groups = await m.locator('.fu-group-title').allTextContents();
    assert.deepEqual(groups.map((g) => g.replace(/\s+/g, '')), ['Overdue999+', 'Today1']);
    assert.match(await m.locator('.fu-group').nth(1).innerText(), /FM due this evening/, 'today\'s is there');
    const late = await m.locator('.fu-group').first().locator('.fu-item').allInnerTexts();
    assert.match(late[0], /FM bulk 998\b/, 'the oldest of those loaded comes first');
    assert.match(late[late.length - 1], /FM bulk 0\b/);
    assert.ok(!late.some((t) => /FM bulk (999|1000)\b/.test(t)), 'the two oldest are left out');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await db.run("DELETE FROM enquiry_followups WHERE title LIKE 'FM bulk %' OR title = 'FM due this evening'");
  }
});

// ---------------------------------------------------------------------------------------- M8
test('FM09 a follow-up added from a chat starts with the chat\'s assignee without asking the server again, also after the chat is given to someone else', UI, async () => {
  if (!browser) return;
  const { ctx, page, errors } = await adminPage(`/admin/conversations/email/${CONV.p2.id}`);
  const asked = [];
  page.on('request', (r) => { if (r.method() === 'GET' && new URL(r.url()).pathname === `/api/inbox/conversations/${CONV.p2.id}`) asked.push(Date.now()); });
  const editorAssignee = async () => {
    if (await page.isHidden('#lxFollowups')) await page.click('#lxDetailsToggle');
    await page.waitForSelector('#lxFollowups [data-fu-add]');
    await idle(page);
    await sleep(500);
    asked.length = 0;
    await page.click('#lxFollowups [data-fu-add]');
    await page.waitForSelector('.fu-sheet [data-k="assigned_to"]');
    const id = Number(await page.inputValue('.fu-sheet [data-k="assigned_to"]'));
    const n = asked.length;
    await page.click('.fu-sheet [data-act="close"]');
    await page.waitForSelector('.fu-sheet', { state: 'detached' });
    return { id, asked: n };
  };
  try {
    await page.waitForSelector('.lx-head-name:has-text("Meena")');
    assert.deepEqual(await editorAssignee(), { id: uid.priya, asked: 0 });
    // Given to Rahul from the contact panel: the editor follows.
    await page.selectOption('#lxAssign', String(uid.rahul));
    await page.waitForFunction((id) => document.querySelector('#lxAssign')?.value === String(id), uid.rahul);
    await idle(page);
    assert.deepEqual(await editorAssignee(), { id: uid.rahul, asked: 0 });
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await c.api('PATCH', `/api/inbox/conversations/${CONV.p2.id}`, { token: admin, body: { assigneeId: uid.priya } });
  }
});

// --------------------------------------------------------------------------------------- M10
// What the server says to a sign-in that has ended (server/middleware/auth.js).
const TURNED_OFF_TEXT = 'Account is inactive or not found';
const ENDED_TEXT = 'Session has expired or been logged out';

test('FM10 an account turned off while in the app: the first chat request tells the page once, in the server\'s words, and Follow-ups pass the words on too', UI, async () => {
  if (!browser) return;
  const username = `fm.off.${RUN}`;
  const made = await c.api('POST', '/api/salespeople', { token: admin, body: { name: 'FM Off Rep', username, email: `${username}@example.com`, password: qa.SALES_PASSWORD, exhibition_ids: [EX.ind.id] } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const { ctx, page, errors } = await phonePage(username);
  try {
    // The app's own handlers are swapped for ones that only note each call.
    await page.evaluate(() => {
      window.qaEnded = { inbox: [], followups: [] };
      window.LiscoInbox.init({ onSessionEnded: (m) => window.qaEnded.inbox.push(m) });
      window.LiscoFollowups.init({ onSessionEnded: (m) => window.qaEnded.followups.push(m) });
    });
    assert.equal((await c.api('PUT', `/api/salespeople/${made.body.salesperson.id}`, { token: admin, body: { is_active: false } })).status, 200);
    // The first request after that comes from Chats.
    await page.click('#navChatsBtn');
    await page.waitForFunction(() => window.qaEnded.inbox.length > 0);
    // More chat requests with the same ended sign-in (the counts, a chat, the live stream) don't tell it again.
    await page.evaluate(async (enquiryId) => {
      await window.LiscoInbox.live.refreshSummary();
      await window.LiscoInbox.conversationForEnquiry(enquiryId, 'email').catch(() => {});
      window.LiscoInbox.live.connect();
    }, E.p1.id);
    await sleep(1500);
    assert.deepEqual(await page.evaluate(() => window.qaEnded.inbox), [TURNED_OFF_TEXT]);
    // Follow-ups: the request that finds it out, and then their "Sign in again" button.
    await page.evaluate(() => {
      const box = document.createElement('div');
      box.id = 'qaDue';
      document.body.appendChild(box);
      window.LiscoFollowups.renderDue(box, { limit: 1 });
    });
    await page.waitForSelector('#qaDue [data-fu-signin]', { state: 'attached' });
    assert.deepEqual(await page.evaluate(() => window.qaEnded.followups), [TURNED_OFF_TEXT]);
    await page.$eval('#qaDue [data-fu-signin]', (b) => b.click());
    assert.deepEqual(await page.evaluate(() => window.qaEnded.followups), [TURNED_OFF_TEXT, TURNED_OFF_TEXT]);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('FM10b a 401 to a chat\'s file or to the live stream tells the page too, once, in the server\'s words', UI, async () => {
  if (!browser) return;
  // A photo in a chat. Its file is never read: the answer to it is made a 401 below.
  await inbox.addMessage({ conversationId: CONV.a2.id, direction: 'in', kind: 'image', status: 'received', attachments: [{ fileName: 'fm-photo.png', mime: 'image/png', size: 10, storagePath: `fm-none-${RUN}.png` }] });
  const ended = (route) => route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: ENDED_TEXT }) });
  const stub = (page) => page.evaluate(() => {
    window.qaEnded = [];
    window.LiscoInbox.init({ onSessionEnded: (m) => window.qaEnded.push(m) });
  });
  // The file.
  let { ctx, page, errors } = await adminPage('/admin/conversations/whatsapp');
  try {
    await page.locator(`.lx-item[data-id="${CONV.a2.id}"]`).waitFor();
    await stub(page);
    await page.route('**/api/inbox/attachments/**', ended);
    await page.click(`.lx-item[data-id="${CONV.a2.id}"]`);
    await page.waitForFunction(() => window.qaEnded.length > 0);
    await page.waitForSelector('.lx-thread :text("(file not available)")');
    await sleep(500);
    assert.deepEqual(await page.evaluate(() => window.qaEnded), [ENDED_TEXT]);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
  // The live stream (asked again after a second: still told only once).
  ({ ctx, page, errors } = await adminPage('/admin'));
  try {
    await idle(page);
    await stub(page);
    await page.route('**/api/inbox/stream', ended);
    await page.evaluate(() => window.LiscoInbox.live.connect());
    await page.waitForFunction(() => window.qaEnded.length > 0);
    await sleep(2500);
    assert.deepEqual(await page.evaluate(() => window.qaEnded), [ENDED_TEXT]);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// --------------------------------------------------------------------------------------- M11
test('FM11 LiscoUnsaved.ask: tone "neutral" makes leaving the main button, not red; focus "leave" starts there; without them nothing changes', UI, async () => {
  if (!browser) return;
  const { ctx, page, errors } = await phonePage('rahul');
  const words = { title: 'Registered by another salesperson', text: 'A visitor with the same mobile is already registered. You can still save this visit as a new enquiry.', leave: 'Save as new enquiry', keep: 'Cancel' };
  const ask = async (copy) => {
    await page.mouse.move(1, 1); // not over a button (hover colours)
    await page.evaluate((cp) => { window.qaAnswer = window.LiscoUnsaved.ask(cp); }, copy);
    await page.waitForSelector('.unsaved-layer.open');
    return page.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--brand-600)';
      document.body.appendChild(probe);
      const brand = getComputedStyle(probe).color;
      probe.remove();
      const look = (el) => ({ bg: getComputedStyle(el).backgroundColor, color: getComputedStyle(el).color });
      const leave = document.querySelector('.unsaved-layer [data-leave]');
      const keep = document.querySelector('.unsaved-layer [data-keep]');
      const on = document.activeElement;
      return { brand, leave: look(leave), keep: look(keep), focus: on === leave ? 'leave' : on === keep ? 'keep' : 'other' };
    });
  };
  const answer = async (key) => {
    await page.keyboard.press(key);
    return page.evaluate(() => window.qaAnswer);
  };
  const WHITE = 'rgb(255, 255, 255)';
  const RED = 'rgb(180, 35, 24)';
  try {
    const both = await ask({ ...words, tone: 'neutral', focus: 'leave' });
    assert.deepEqual(both.leave, { bg: both.brand, color: WHITE }, 'leaving is the main button');
    assert.equal(both.keep.bg, WHITE, 'the keep button is a plain one');
    assert.notEqual(both.keep.color, RED);
    assert.equal(both.focus, 'leave');
    assert.equal(await answer('Enter'), true, 'Enter chooses the leave button');
    // Neither: as before, a red leave button and the keyboard on the keep button.
    const none = await ask(words);
    assert.deepEqual(none.leave, { bg: WHITE, color: RED });
    assert.deepEqual(none.keep, { bg: none.brand, color: WHITE });
    assert.equal(none.focus, 'keep');
    assert.equal(await answer('Enter'), 'keep');
    // Each alone.
    const tone = await ask({ ...words, tone: 'neutral' });
    assert.deepEqual([tone.leave.bg, tone.focus], [tone.brand, 'keep']);
    assert.equal(await answer('Escape'), false);
    const focus = await ask({ ...words, focus: 'leave' });
    assert.deepEqual([focus.leave.color, focus.focus], [RED, 'leave']);
    assert.equal(await answer('Escape'), false);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});
