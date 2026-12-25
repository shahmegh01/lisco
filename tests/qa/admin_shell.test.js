// QA admin shell: the sign-in, setup pages, lists and layout of the admin, used in a real browser.
//   - the sign-in form: errors by the form, a wrong password emptied, the wait after too many tries,
//     "Signed out", the admin-only sign-in (portal: 'admin'), the first sign-in password form
//   - Your account: the change-password message about other devices
//   - the profile menu (arrow keys, new tab, My profile), folded sidebar groups, an impossible
//     calendar month in the address, details panels and Back
//   - Salespeople and Exhibitions: the main exhibition, status filters, Show archived and Restore,
//     India time and plain words, errors by the field, sentence case, "1 rep" / "2 reps"
//   - Products and the document lists: search, filters and sort kept in the address (the links from
//     Reports), chips, "All revisions", Total sorted in rupees, the "first 500" note
//   - layout: no column hidden at 1180-1440 px, phone tables, Saved replies & labels, WhatsApp
//     templates and Channels at 1366 and 1440 px
//
// It starts its own app on a throwaway SQLite database (tests/qa/helpers.js) and changes data and
// the database directly, so it is skipped when QA_BASE_URL points at a running server.
//   NODE_ENV=test node --test tests/qa/admin_shell.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./helpers');

const SKIP = process.env.QA_BASE_URL ? 'changes data and the database: runs on its own throwaway app only'
  : (qa.browserExe ? false : 'no Chrome or Edge for the browser checks');
const T = { skip: SKIP, timeout: 180000 };

let base; let c; let db; let browser; let admin;
let seq = 0;
const uniq = () => `${Date.now().toString(36)}${(seq += 1)}`;
// Each page signs in from its own address, so the wrong passwords here never lock anyone out.
const fakeIp = () => { seq += 1; return `10.${(process.pid % 200) + 30}.${Math.floor(seq / 250) + 100}.${(seq % 250) + 1}`; };
const mobile = () => `9${String(Date.now()).slice(-6)}${String((seq += 1) % 1000).padStart(3, '0')}`;
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const istToday = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);

test.before(async () => {
  if (SKIP) return;
  base = await qa.start();
  c = qa.client(base);
  db = require('../../server/db');
  browser = await qa.launchBrowser();
  admin = await c.admin();
});
test.after(async () => {
  if (browser) await browser.close().catch(() => {});
  if (!SKIP) await qa.stop();
});

// ---- helpers ------------------------------------------------------------------------------------
async function newPage({ width = 1440, height = 900, timezoneId, mobile: phone = false, token } = {}) {
  const ctx = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: 1, isMobile: phone, hasTouch: phone, timezoneId,
    serviceWorkers: 'block', extraHTTPHeaders: { 'X-Forwarded-For': fakeIp() },
  });
  // Signed in already (once: a sign-out in the test stays signed out).
  if (token) await ctx.addInitScript((t) => { if (!sessionStorage.getItem('ash_signed_in')) { localStorage.setItem('leadpro_admin_token', t); sessionStorage.setItem('ash_signed_in', '1'); } }, token);
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return { ctx, page, errors };
}

const settled = (page) => page.waitForFunction(() => !document.documentElement.classList.contains('auth-pending'));

async function signIn(page, user = 'admin', password = qa.ADMIN_PASSWORD) {
  await page.fill('#adminUsername', user);
  await page.fill('#adminPassword', password);
  await page.click('#adminLoginBtn');
  await page.waitForSelector('#adminWorkspace:not(.hidden)');
  await settled(page);
}

// The admin at `path`, signed in with the shared admin session.
async function openAdmin(path, opts = {}) {
  const p = await newPage({ ...opts, token: admin });
  await p.page.goto(base + path);
  await p.page.waitForSelector('#adminWorkspace:not(.hidden)');
  await settled(p.page);
  return p;
}

// The text of the first toast that matches `re`, waiting for it.
async function toastMatching(page, re) {
  const h = await page.waitForFunction((src) => [...document.querySelectorAll('#toastContainer .toast')]
    .map((t) => t.textContent.trim()).find((t) => new RegExp(src).test(t)) || false, re.source);
  return h.jsonValue();
}

// Leaves a pop-up form with Cancel (and "Leave" when it asks about the typing).
async function cancelModal(page) {
  await page.click('#modalBody [data-modal-cancel], #modalBody [data-guard-close]');
  if (await page.waitForSelector('.unsaved-layer', { timeout: 1500 }).then(() => true, () => false)) await page.click('.unsaved-leave');
  await page.waitForFunction(() => !document.getElementById('modalBackdrop').classList.contains('open'));
}

async function makeAdmin({ mustChange = false, password = 'TempAdmin2026x' } = {}) {
  const bcrypt = require('bcryptjs');
  const username = `ash${uniq()}`;
  await db.run(
    "INSERT INTO users (name, email, username, password_hash, role, is_active, must_change_password) VALUES (?, ?, ?, ?, 'admin', 1, ?)",
    [`QA ${username}`, `${username}@example.com`, username, bcrypt.hashSync(password, 10), mustChange ? 1 : 0]
  );
  return { username, password };
}
async function makeSalesperson({ exhibitionIds = [], main, name } = {}) {
  const username = `ashsp${uniq()}`;
  const body = { name: name || `ASH Rep ${username}`, username, email: `${username}@example.com`, phone: '98250 10000', password: qa.SALES_PASSWORD, exhibition_ids: exhibitionIds };
  if (main !== undefined) body.assigned_exhibition_id = main;
  const r = await c.api('POST', '/api/salespeople', { token: admin, body });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.salesperson;
}
const salespersonRow = async (username) => (await c.api('GET', '/api/salespeople', { token: admin })).body.salespeople.find((s) => s.username === username);
async function makeExhibition(fields) {
  const body = { venue: 'Bombay Exhibition Centre', city: 'Mumbai', start_date: '2027-02-10', end_date: '2027-02-12', status: 'upcoming', ...fields };
  const r = await c.api('POST', '/api/exhibitions', { token: admin, body });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.exhibition || r.body;
}
// A quotation for a new visitor; `usd` makes it an export quotation in dollars.
async function makeQuotation({ company, unitPrice, usd = false }) {
  const rep = await c.rep('rahul');
  const exId = await qa.firstActiveExhibitionFor(c, rep);
  const en = await c.api('POST', '/api/enquiries', { token: rep, body: { exhibition_id: exId, company_name: company, contact_name: 'Asha Menon', mobile: mobile(), state: 'Maharashtra', products: [{ product_id: 1, quantity: 1 }] } });
  assert.equal(en.status, 201, JSON.stringify(en.body));
  const body = {
    type: 'quotation', enquiryId: en.body.enquiry.id,
    customer: usd ? { company, name: 'Asha Menon', country: 'United States', state: '' } : { company, name: 'Asha Menon', state: 'Maharashtra' },
    items: [{ name: 'Monoblock pump', quantity: 1, unit_price: unitPrice, discount_pct: 0, gst_rate: 18, hsn_code: '8413', unit_label: 'Nos' }],
    ...(usd ? { currency: 'USD', supplyType: 'export' } : {}),
  };
  const d = await c.api('POST', '/api/documents', { token: admin, body });
  assert.equal(d.status, 201, JSON.stringify(d.body));
  return d.body.document;
}

// Headers that can't be seen where they are: under a pinned column, or outside the table's box.
// A header counts as seen when its left, middle and right are on top at their place.
function hiddenHeaders(page, tableSel, names) {
  return page.evaluate(([sel, want]) => {
    const table = document.querySelector(sel);
    const ths = [...table.tHead.rows[0].cells].filter((th) => !want || want.includes(th.textContent.trim()));
    return ths.filter((th) => {
      const r = th.getBoundingClientRect();
      const y = r.top + r.height / 2;
      return [r.left + 3, r.left + r.width / 2, r.right - 3].some((x) => {
        const el = document.elementFromPoint(x, y);
        return !el || el.closest('th') !== th;
      });
    }).map((th) => th.textContent.trim() || '(buttons)');
  }, [tableSel, names || null]);
}
// How far the table's scroll box can be scrolled sideways.
function sideways(page, tableSel) {
  return page.evaluate((sel) => {
    let box = document.querySelector(sel).parentElement;
    while (box && box !== document.body && !/(auto|scroll)/.test(getComputedStyle(box).overflowX)) box = box.parentElement;
    return box && box !== document.body ? box.scrollWidth - box.clientWidth : 0;
  }, tableSel);
}

// ==================================================================================================
// Sign-in and the session
// ==================================================================================================

test('ASH01 sign-in errors show by the form: a wrong password is emptied, too many tries say until when, no connection says so', T, async () => {
  const { ctx, page, errors } = await newPage();
  try {
    await page.goto(`${base}/admin`);
    await page.fill('#adminUsername', 'admin');
    await page.fill('#adminPassword', 'wrong-password-1');
    await page.click('#adminLoginBtn');
    await page.waitForSelector('#adminLoginError:not(.hidden)');
    assert.match(await page.textContent('#adminLoginError'), /Invalid login credentials/);
    assert.equal(await page.inputValue('#adminPassword'), '', 'the wrong password is emptied');
    assert.equal(await page.inputValue('#adminUsername'), 'admin', 'the username stays');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'adminPassword', 'the cursor is back in the password');
    assert.equal(await page.getAttribute('#adminPassword', 'aria-describedby'), 'adminLoginError', 'the message is read with the field');

    // Too many tries: how long to wait, and until what time.
    await page.route('**/api/auth/login', (route) => route.fulfill({
      status: 429, contentType: 'application/json',
      body: JSON.stringify({ error: 'Too many wrong passwords. Try again in 14 minutes.', retry_after_seconds: 830 }),
    }));
    await page.fill('#adminPassword', 'wrong-password-2');
    await page.click('#adminLoginBtn');
    await page.waitForFunction(() => /^Too many wrong passwords\. Try again in 14 minutes, at \d{1,2}:\d{2}\s?(am|pm)\.$/i.test(document.getElementById('adminLoginError').textContent.trim()));
    assert.equal(await page.inputValue('#adminPassword'), '');

    // No answer at all.
    await page.unroute('**/api/auth/login');
    await page.route('**/api/auth/login', (route) => route.abort());
    await page.fill('#adminPassword', 'wrong-password-3');
    await page.click('#adminLoginBtn');
    // The product name the sign-in page shows (LeadPro).
    await page.waitForFunction(() => /Could not reach LeadPro/.test(document.getElementById('adminLoginError').textContent));
    await page.unroute('**/api/auth/login');

    // A good password: the message goes and nothing typed stays in the form behind the workspace.
    await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
    await page.click('#adminLoginBtn');
    await page.waitForSelector('#adminWorkspace:not(.hidden)');
    assert.ok(await page.isHidden('#adminLoginError'));
    assert.deepEqual([await page.inputValue('#adminUsername'), await page.inputValue('#adminPassword')], ['', '']);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('ASH02 the admin sign-in asks for an Admin account: a salesperson gets the reason by the form and no token', T, async () => {
  const { ctx, page, errors } = await newPage();
  try {
    await page.goto(`${base}/admin`);
    await page.fill('#adminUsername', 'priya');
    await page.fill('#adminPassword', qa.SALES_PASSWORD);
    const [req, resp] = await Promise.all([
      page.waitForRequest((r) => r.url().endsWith('/api/auth/login')),
      page.waitForResponse((r) => r.url().endsWith('/api/auth/login')),
      page.click('#adminLoginBtn'),
    ]);
    assert.equal(JSON.parse(req.postData()).portal, 'admin', 'the sign-in says it is for the admin');
    assert.equal(resp.status(), 403);
    assert.equal((await resp.json()).token, undefined, 'no token is handed out');
    await page.waitForSelector('#adminLoginError:not(.hidden)');
    assert.match(await page.textContent('#adminLoginError'), /requires an Admin account/);
    assert.equal(await page.evaluate(() => localStorage.getItem('leadpro_admin_token')), null);
    assert.equal(await page.inputValue('#adminPassword'), '');
    assert.ok(await page.isHidden('#adminWorkspace'));
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('ASH03 Sign out empties the form, hides the password again and says "Signed out"', T, async () => {
  const { ctx, page, errors } = await newPage();
  try {
    await page.goto(`${base}/admin`);
    await page.fill('#adminUsername', 'admin');
    await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
    await page.click('#adminPwToggle');
    assert.equal(await page.getAttribute('#adminPassword', 'type'), 'text', 'Show shows the password');
    assert.equal(await page.getAttribute('#adminPwToggle', 'aria-pressed'), 'true');
    await page.click('#adminLoginBtn');
    await page.waitForSelector('#adminWorkspace:not(.hidden)');
    await settled(page);
    await page.click('#profileBtn');
    await page.click('#adminLogoutBtn');
    await page.waitForSelector('#adminLoginView:not(.hidden)');
    assert.ok(await page.isVisible('#adminLoginNote'));
    assert.match(await page.textContent('#adminLoginNote'), /^Signed out\.?$/);
    assert.deepEqual([await page.inputValue('#adminUsername'), await page.inputValue('#adminPassword')], ['', '']);
    assert.equal(await page.getAttribute('#adminPassword', 'type'), 'password', 'the password is hidden again');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'adminUsername');
    await signIn(page);
    assert.ok(await page.isHidden('#adminLoginNote'), 'the note goes with the next sign-in');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('ASH04 the first sign-in password form has Sign out, empties itself, and says how many other devices were signed out', T, async () => {
  const who = await makeAdmin({ mustChange: true });
  const other = await c.login(who.username, who.password); // the same account on another device
  const { ctx, page, errors } = await newPage();
  try {
    await page.goto(`${base}/admin`);
    await page.fill('#adminUsername', who.username);
    await page.fill('#adminPassword', who.password);
    const login = page.waitForResponse((r) => r.url().endsWith('/api/auth/login'));
    await page.click('#adminLoginBtn');
    const { token } = await (await login).json();
    await page.waitForSelector('#forcePasswordOverlay.open');
    await page.fill('#forcePwCurrent', who.password);
    await page.click('#forcePwSignOut');
    await page.waitForFunction(() => /Signed out/.test(document.getElementById('adminLoginNote').textContent));
    assert.ok(await page.isVisible('#adminLoginView'));
    assert.equal(await page.$('#forcePasswordOverlay.open'), null, 'the password form is gone');
    assert.equal(await page.inputValue('#forcePwCurrent'), '', 'nothing stays typed in it');
    assert.equal(await page.evaluate(() => localStorage.getItem('leadpro_admin_token')), null);
    await wait(300);
    assert.equal((await c.api('GET', '/api/auth/me', { token })).status, 401, 'Sign out ended that session');

    // Next time: the new password, and the other device is signed out.
    await page.fill('#adminUsername', who.username);
    await page.fill('#adminPassword', who.password);
    await page.click('#adminLoginBtn');
    await page.waitForSelector('#forcePasswordOverlay.open');
    await page.fill('#forcePwCurrent', who.password);
    await page.fill('#forcePwNew', 'BrandNewAdmin2026x');
    await page.fill('#forcePwConfirm', 'BrandNewAdmin2026x');
    await page.click('#forcePwSubmit');
    const said = await toastMatching(page, /Password updated/);
    assert.match(said, /You were signed out on 1 other device\.$/);
    await page.waitForSelector('#adminWorkspace:not(.hidden)');
    assert.deepEqual(await page.$$eval('#forcePwCurrent, #forcePwNew, #forcePwConfirm', (els) => els.map((e) => e.value)), ['', '', ''], 'the form is emptied');
    assert.equal((await c.api('GET', '/api/auth/me', { token: other })).status, 401, 'the other device is signed out');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('ASH05 Your account: a wrong current password is explained by the form and keeps you signed in; a change says how many other devices were signed out', T, async () => {
  const who = await makeAdmin();
  const others = [await c.login(who.username, who.password), await c.login(who.username, who.password)];
  const { ctx, page, errors } = await newPage();
  try {
    await page.goto(`${base}/admin/settings/company`);
    await signIn(page, who.username, who.password);
    await page.waitForSelector('#pwForm');
    await page.fill('#pwCurrent', 'not-my-password-1');
    await page.fill('#pwNew', 'AnotherAdmin2026x');
    await page.fill('#pwConfirm', 'AnotherAdmin2026x');
    await page.click('#pwBtn');
    await page.waitForFunction(() => { const e = document.querySelector('#pwForm [data-el="error"]'); return e && !e.classList.contains('hidden') && e.textContent.trim(); });
    assert.match(await page.textContent('#pwForm [data-el="error"]'), /current password is incorrect/i);
    assert.ok(await page.isVisible('#adminWorkspace'), 'still signed in');
    assert.ok(await page.evaluate(() => localStorage.getItem('leadpro_admin_token')));

    await page.fill('#pwCurrent', who.password);
    await page.click('#pwBtn');
    assert.equal(await toastMatching(page, /^Password changed/), 'Password changed. You were signed out on 2 other devices.');
    await page.waitForFunction(() => /You were signed out on 2 other devices\.$/.test(document.getElementById('pwSub').textContent));
    for (const t of others) assert.equal((await c.api('GET', '/api/auth/me', { token: t })).status, 401);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// ==================================================================================================
// Top bar, sidebar, addresses and panels
// ==================================================================================================

test('ASH06 profile menu: arrow keys move through it, "Open stall app" opens a new tab, "My profile" goes to Your account', T, async () => {
  const { ctx, page, errors } = await openAdmin('/admin/salespeople');
  try {
    await page.click('#profileBtn');
    await page.waitForSelector('#profileMenu:not(.hidden)');
    const name = (el) => el.id || el.dataset.pm || el.getAttribute('href');
    const items = await page.$$eval('#profileMenu [role="menuitem"]', (els) => els.map((el) => el.id || el.dataset.pm || el.getAttribute('href')));
    const focused = () => page.evaluate(`(${name.toString()})(document.activeElement)`);
    assert.equal(await focused(), items[0], 'the first item has the focus');
    await page.keyboard.press('ArrowDown');
    assert.equal(await focused(), items[1]);
    await page.keyboard.press('End');
    assert.equal(await focused(), items[items.length - 1]);
    await page.keyboard.press('ArrowDown');
    assert.equal(await focused(), items[0], 'down from the last item goes round to the first');
    await page.keyboard.press('ArrowUp');
    assert.equal(await focused(), items[items.length - 1]);
    await page.keyboard.press('Home');
    assert.equal(await focused(), items[0]);
    assert.equal(await page.getAttribute('#profileMenu a[href="/app"]', 'target'), '_blank', 'the stall app opens in a new tab');

    await page.click('#profileMenu [data-pm="profile"]');
    await page.waitForFunction(() => location.pathname === '/admin/settings/company' && document.activeElement && document.activeElement.id === 'acctName');
    assert.ok(await page.isHidden('#profileMenu'));
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('ASH07 a folded sidebar group stays folded when a page inside it opens; /admin/calendar/2027-13 becomes this month', T, async () => {
  const { ctx, page, errors } = await openAdmin('/admin/salespeople');
  try {
    const salesOpen = () => page.evaluate(() => document.getElementById('navSalesGroup').classList.contains('nav-group-open'));
    if (await salesOpen()) await page.click('#navSalesGroup .side-group-toggle');
    assert.equal(await salesOpen(), false);
    await page.goto(`${base}/admin/quotations`);
    await page.waitForSelector('#view-documents:not(.hidden)');
    await settled(page);
    assert.equal(await salesOpen(), false, 'it stays folded on a page inside it');
    assert.ok(await page.$eval('#navSalesGroup .side-group-toggle', (b) => b.classList.contains('has-active')), 'its heading is lit instead');
    await page.click('.side-link[data-view="exhibitions"]');
    await page.waitForSelector('#view-exhibitions:not(.hidden)');
    await page.goBack();
    await page.waitForSelector('#view-documents:not(.hidden)');
    assert.equal(await salesOpen(), false, 'also after Back');
    await page.click('#navSalesGroup .side-group-toggle');
    assert.equal(await salesOpen(), true, 'it opens when asked');

    await page.goto(`${base}/admin/calendar/2027-13`);
    await page.waitForFunction((m) => location.pathname === `/admin/calendar/${m}`, istToday().slice(0, 7));
    assert.equal(await page.textContent('#pageTitle'), 'Calendar');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('ASH08 Back while a details panel is still loading closes it for good (salesperson, product, quotation)', T, async () => {
  if (!(await c.api('GET', '/api/documents?type=quotation', { token: admin })).body.documents.length) await makeQuotation({ company: `ASH Panel ${uniq()}`, unitPrice: 5000 });
  const { ctx, page, errors } = await openAdmin('/admin');
  try {
    const slow = (re) => page.route(re, async (route) => { await wait(1500); await route.continue().catch(() => {}); });
    const cases = [
      { link: '.side-link[data-view="salespeople"]', path: '/admin/salespeople', row: '#salespeopleTableBody tr[data-row-id] td:first-child', key: 'salesperson', api: /\/api\/salespeople\/\d+$/, panel: '#drawerBackdrop.open' },
      { link: '.side-link[data-view="products"]', path: '/admin/products', row: '#productsTableBody tr[data-row-id] td:nth-child(2)', key: 'product', api: /\/api\/products\/\d+$/, panel: '#drawerBackdrop.open' },
      { link: '.side-link[data-channel="quotation"]', path: '/admin/quotations', row: '#docsList tbody tr[data-doc-row] td:nth-child(3)', key: 'doc', api: /\/api\/documents\/\d+$/, panel: '.docs-overlay-side' },
    ];
    for (const k of cases) {
      await page.click(k.link);
      await page.waitForSelector(k.row);
      await slow(k.api);
      await page.click(k.row);
      await page.waitForFunction((key) => new URLSearchParams(location.search).has(key), k.key);
      await page.goBack(); // while it is still loading
      await page.waitForFunction((key) => !new URLSearchParams(location.search).has(key), k.key);
      await wait(2500); // the data arrives
      assert.equal(await page.evaluate(() => location.pathname + location.search), k.path, `${k.key}: the address stays without the panel`);
      assert.equal(await page.$(k.panel), null, `${k.key}: the panel did not come back`);
      await page.unroute(k.api);
      // Forward still opens it.
      await page.goForward();
      await page.waitForSelector(k.panel);
      await page.goBack();
      await page.waitForFunction((sel) => !document.querySelector(sel), k.panel);
    }
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// ==================================================================================================
// Products and the document lists
// ==================================================================================================

test('ASH09 Products keep the search, filters and sort in the address; a refresh shows the same list', T, async () => {
  const { ctx, page, errors } = await openAdmin('/admin/products');
  try {
    const L = page.locator('#productsList');
    await L.locator('tbody tr[data-row-id]').first().waitFor();
    await L.locator('.fl-filter-wrap button').first().click();
    const sel = L.locator('.fl-pop [data-fl-filter="category"]');
    const [catId, catName] = await sel.evaluate((s) => { const o = [...s.options].find((x) => /^\d+$/.test(x.value)); return [o.value, o.textContent.trim()]; });
    await sel.selectOption(catId);
    await page.keyboard.press('Escape');
    await L.locator('.fl-search input').fill('a');
    await L.locator('thead [data-fl-sort]', { hasText: 'Price' }).click();
    await page.waitForFunction((id) => { const p = new URLSearchParams(location.search); return p.get('category') === id && p.get('q') === 'a' && p.get('sort') === 'price-unit'; }, catId);
    const shown = () => L.locator('tbody tr[data-row-id]').evaluateAll((rs) => rs.map((r) => r.dataset.rowId));
    const before = await shown();

    await page.reload();
    await L.locator('tbody tr[data-row-id], tbody .empty-state').first().waitFor();
    await L.locator('.fl-chip', { hasText: `Category: ${catName}` }).waitFor();
    assert.equal(await L.locator('.fl-search input').inputValue(), 'a');
    assert.equal(await L.locator('thead th[aria-sort="ascending"]').innerText(), 'Price / Unit');
    assert.deepEqual(await shown(), before, 'the same rows in the same order');
    // A plain visit from the sidebar is the whole list again.
    await page.click('.side-link[data-view="exhibitions"]');
    await page.click('.side-link[data-view="products"]');
    await page.waitForFunction(() => location.pathname === '/admin/products' && !location.search);
    await page.waitForFunction(() => !document.querySelector('#productsList .fl-chip'));
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('ASH10 document lists read exhibition, dates, stage, status, salesperson and search from the address (links from Reports), show each as a chip and send them to the server', T, async () => {
  const ex = (await c.api('GET', '/api/exhibitions', { token: admin })).body.exhibitions.find((e) => e.status === 'active');
  const rahul = await salespersonRow('rahul');
  const { ctx, page, errors } = await openAdmin('/admin');
  try {
    const qs = `exhibition=${ex.id}&from=2026-01-01&to=2026-12-31&stage=open&status=sent&salesperson=${rahul.id}&q=Kaveri`;
    const req = page.waitForRequest((r) => /\/api\/documents\?/.test(r.url()) && r.url().includes('exhibitionId='));
    await page.goto(`${base}/admin/quotations?${qs}`);
    const sent = new URL((await req).url()).searchParams;
    assert.deepEqual(
      Object.fromEntries(['type', 'exhibitionId', 'from', 'to', 'stage', 'status', 'salespersonId', 'search'].map((k) => [k, sent.get(k)])),
      { type: 'quotation', exhibitionId: String(ex.id), from: '2026-01-01', to: '2026-12-31', stage: 'open', status: 'sent', salespersonId: String(rahul.id), search: 'Kaveri' }
    );
    const L = page.locator('#docsList');
    await L.locator('.fl-chip').first().waitFor();
    await wait(300);
    assert.equal(await page.evaluate(() => document.getElementById('drawerBackdrop').classList.contains('open')), false,
      'here ?salesperson= and ?exhibition= are filters, not the Salesperson or Exhibition panel');
    const chips = (await L.locator('.fl-chip').allInnerTexts()).map((t) => t.trim());
    for (const want of [`Exhibition: ${ex.name}`, 'From 1 Jan 2026', 'To 31 Dec 2026', 'Stage: Open', 'Delivery: Sent', `Salesperson: ${rahul.name}`, 'Search: \u201cKaveri\u201d']) {
      assert.ok(chips.includes(want), `chip "${want}" in ${JSON.stringify(chips)}`);
    }
    // Removing a chip takes it out of the address too; the others stay.
    await L.locator('.fl-chip', { hasText: 'Stage: Open' }).locator('button').click();
    await page.waitForFunction(() => !new URLSearchParams(location.search).has('stage'));
    const left = new URLSearchParams(await page.evaluate(() => location.search));
    assert.deepEqual([left.get('exhibition'), left.get('from'), left.get('salesperson'), left.get('q')], [String(ex.id), '2026-01-01', String(rahul.id), 'Kaveri']);

    // "Latest revisions only" turned off reads "All revisions".
    await page.goto(`${base}/admin/quotations?current=0`);
    await L.locator('.fl-chip').first().waitFor();
    assert.deepEqual((await L.locator('.fl-chip').allInnerTexts()).map((t) => t.trim()), ['All revisions']);
    // A day that can't be right is left out instead of reaching the server.
    const bad = page.waitForRequest((r) => /\/api\/documents\?type=proforma/.test(r.url()));
    await page.goto(`${base}/admin/proforma-invoices?from=2026-02-30`);
    assert.equal(new URL((await bad).url()).searchParams.get('from'), null);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('ASH11 document lists sort Total in rupees, keep the sort in the address, and say when only the first 500 are shown', T, async () => {
  const tag = uniq();
  const docs = [
    await makeQuotation({ company: `ASH Rupee Low ${tag}`, unitPrice: 10000 }),
    await makeQuotation({ company: `ASH Dollar ${tag}`, unitPrice: 1000, usd: true }),
    await makeQuotation({ company: `ASH Rupee High ${tag}`, unitPrice: 50000 }),
  ];
  const listed = (await c.api('GET', `/api/documents?type=quotation&search=${encodeURIComponent(tag)}`, { token: admin })).body.documents;
  const inr = new Map(listed.map((d) => [d.number, Number(d.totals.grandInr)]));
  const own = new Map(listed.map((d) => [d.number, Number(d.totals.grand)]));
  const want = docs.map((d) => d.number).sort((a, b) => inr.get(a) - inr.get(b));
  assert.ok(inr.get(docs[1].number) > inr.get(docs[2].number), `the dollar quotation is the largest in rupees: ${JSON.stringify([...inr])}`);
  assert.ok(own.get(docs[1].number) < own.get(docs[0].number), 'and the smallest in its own money');
  const { ctx, page, errors } = await openAdmin(`/admin/quotations?q=${encodeURIComponent(tag)}`);
  try {
    const L = page.locator('#docsList');
    const numbers = () => L.locator('tbody tr[data-doc-row]').evaluateAll((rs) => rs.map((r) => r.cells[1].innerText.trim()));
    await page.waitForFunction(() => document.querySelectorAll('#docsList tbody tr[data-doc-row]').length === 3);
    await L.locator('thead [data-fl-sort]', { hasText: 'Total' }).click();
    assert.deepEqual(await numbers(), want, 'smallest to largest in rupees');
    await page.waitForFunction(() => new URLSearchParams(location.search).get('sort') === 'total');
    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll('#docsList tbody tr[data-doc-row]').length === 3);
    assert.deepEqual(await numbers(), want, 'a refresh keeps the sort');
    assert.equal(await L.locator('thead th[aria-sort="ascending"]').innerText(), 'Total');

    // The server sent only its first 500.
    await page.route(/\/api\/documents\?type=quotation/, async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      await route.fulfill({ response: res, body: JSON.stringify({ ...body, truncated: true }) });
    });
    await page.reload();
    await page.waitForFunction(() => /Showing the first 500\. Search or filter to see the rest\./.test(document.querySelector('#docsList .fl-summary')?.textContent || ''));
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// ==================================================================================================
// Salespeople and Exhibitions
// ==================================================================================================

test('ASH12 Salespeople: a Main exhibition among the ticked ones, a status filter, sentence-case statuses, India time and plain words in the Activity panel', T, async () => {
  const [a, b] = (await c.api('GET', '/api/exhibitions', { token: admin })).body.exhibitions.filter((e) => e.status === 'active');
  assert.ok(a && b, 'two active exhibitions are seeded');
  const sp = await makeSalesperson({ exhibitionIds: [a.id, b.id], main: b.id });
  await c.login(sp.username, qa.SALES_PASSWORD); // "Signed in" in the Activity panel
  await db.run("UPDATE activity_logs SET created_at = ? WHERE actor_user_id = ? AND action = 'auth.login'", ['2026-01-15 07:13:00', sp.id]);
  await db.run('UPDATE users SET last_login_at = ? WHERE id = ?', ['2026-01-15 07:13:00', sp.id]);
  const off = await makeSalesperson();
  assert.equal((await c.api('PATCH', `/api/salespeople/${off.id}/toggle`, { token: admin })).status, 200);

  const { ctx, page, errors } = await openAdmin('/admin/salespeople', { timezoneId: 'America/New_York' });
  try {
    const row = page.locator('#salespeopleTableBody tr', { hasText: sp.username });
    await row.waitFor();
    const login = (await row.locator('td').nth(4).innerText()).trim();
    assert.match(login, /^15 Jan 2026, 12:43\s?pm$/i, `Last login in India time: "${login}"`);
    assert.equal((await row.locator('td').nth(5).innerText()).trim(), 'Active');

    await page.selectOption('#spStatusFilter', 'inactive');
    await page.waitForFunction(() => [...document.querySelectorAll('#salespeopleTableBody tr[data-row-id]')].every((r) => r.cells[5].innerText.trim() === 'Inactive'));
    const inactive = await page.locator('#salespeopleTableBody tr[data-row-id]').allInnerTexts();
    assert.ok(inactive.some((t) => t.includes(off.username)) && !inactive.some((t) => t.includes(sp.username)));
    await page.selectOption('#spStatusFilter', '');
    await row.waitFor();

    // The Activity panel, in words and India time.
    await row.locator('.perf-sp-btn').click();
    await page.waitForSelector('#drawerBackdrop.open .sp-activity-row');
    const acts = await page.$$eval('#drawerBody .sp-activity-row', (rs) => rs.map((r) => r.innerText.replace(/\s+/g, ' ').trim()));
    assert.ok(acts.some((t) => /^Signed in 15 Jan 2026, 12:43\s?pm$/i.test(t)), JSON.stringify(acts));
    assert.ok(!acts.some((t) => /auth\.|[a-z]_[a-z]/.test(t)), `no log codes: ${JSON.stringify(acts)}`);
    assert.match(await page.textContent('#drawerBody'), /Last sign-in:\s*15 Jan 2026, 12:43\s?pm/i);
    await page.click('#drawerCloseBtn');
    await page.waitForFunction(() => !document.getElementById('drawerBackdrop').classList.contains('open'));

    // Main exhibition: one of the ticked ones, kept while it stays ticked.
    await row.locator('.edit-sp-btn').click();
    await page.waitForSelector('#spForm');
    assert.equal(await page.inputValue('#spMain'), String(b.id), 'their own main exhibition is chosen');
    assert.deepEqual((await page.$$eval('#spMain option', (os) => os.map((o) => Number(o.value)))).sort((x, y) => x - y), [a.id, b.id].sort((x, y) => x - y));
    await page.uncheck(`.sp-ex-cb[value="${b.id}"]`);
    assert.equal(await page.inputValue('#spMain'), String(a.id), 'unticked: the main moves to a ticked one');
    await page.check(`.sp-ex-cb[value="${b.id}"]`);
    assert.equal(await page.inputValue('#spMain'), String(b.id), 'ticked again: back to their main');
    await page.selectOption('#spMain', String(a.id));
    await page.click('#spSubmitBtn');
    await toastMatching(page, /Salesperson updated/);
    assert.equal((await salespersonRow(sp.username)).assigned_exhibition_id, a.id, 'the chosen main is saved');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('ASH13 Exhibitions: search and status filter, "1 rep" / "2 reps", sentence-case statuses, Show archived with Restore, and the dates of a new one', T, async () => {
  const tag = uniq();
  const rahul = await salespersonRow('rahul');
  const priya = await salespersonRow('priya');
  await makeExhibition({ name: `ASH One ${tag}`, status: 'upcoming', salesperson_ids: [rahul.id] });
  await makeExhibition({ name: `ASH Two ${tag}`, status: 'completed', salesperson_ids: [rahul.id, priya.id] });
  const gone = await makeExhibition({ name: `ASH Gone ${tag}`, status: 'cancelled' });
  assert.equal((await c.api('PATCH', `/api/exhibitions/${gone.id}/archive`, { token: admin })).status, 200);

  const { ctx, page, errors } = await openAdmin('/admin/exhibitions');
  try {
    await page.waitForSelector('#exhibitionsTableBody tr[data-row-id]');
    const rowOf = (name) => page.locator('#exhibitionsTableBody tr', { hasText: name });
    const cell = async (name, i) => (await rowOf(name).locator('td').nth(i).innerText()).trim();
    await page.fill('#exSearchInput', tag);
    await page.waitForFunction(() => document.querySelectorAll('#exhibitionsTableBody tr[data-row-id]').length === 2);
    assert.equal(await cell(`ASH One ${tag}`, 3), '1 rep');
    assert.equal(await cell(`ASH Two ${tag}`, 3), '2 reps');
    assert.equal(await cell(`ASH One ${tag}`, 5), 'Upcoming');
    assert.equal(await cell(`ASH Two ${tag}`, 5), 'Completed');
    await page.selectOption('#exStatusFilter', 'completed');
    await page.waitForFunction(() => document.querySelectorAll('#exhibitionsTableBody tr[data-row-id]').length === 1);
    assert.equal(await rowOf(`ASH Two ${tag}`).count(), 1);
    await page.selectOption('#exStatusFilter', '');

    // Archived ones: their own status, the day they were archived, and Restore.
    await page.click('#exShowArchived');
    assert.equal(await page.getAttribute('#exShowArchived', 'aria-checked'), 'true');
    await rowOf(`ASH Gone ${tag}`).waitFor();
    const status = await cell(`ASH Gone ${tag}`, 5);
    assert.match(status, /^Cancelled\s+Archived \d{1,2} [A-Z][a-z]{2} \d{4}$/, status);
    await rowOf(`ASH Gone ${tag}`).locator('.restore-ex-btn').click();
    assert.equal(await toastMatching(page, /Exhibition restored/), `Exhibition restored: ASH Gone ${tag}`);
    await rowOf(`ASH Gone ${tag}`).waitFor({ state: 'detached' });
    await page.click('#exShowArchived');
    await rowOf(`ASH Gone ${tag}`).waitFor();
    assert.equal(await cell(`ASH Gone ${tag}`, 5), 'Cancelled', 'back in the list, still cancelled');
    const back = (await c.api('GET', '/api/exhibitions', { token: admin })).body.exhibitions.find((e) => e.id === gone.id);
    assert.ok(back && !back.archived_at, 'restored');

    // A new one: today in India, statuses in sentence case, End never before Start.
    await page.click('#openNewExhibitionBtn');
    await page.waitForSelector('#exForm');
    assert.deepEqual([await page.inputValue('#exStart'), await page.inputValue('#exEnd')], [istToday(), istToday()]);
    assert.equal(await page.getAttribute('#exEnd', 'min'), istToday());
    assert.deepEqual(await page.$$eval('#exStatus option', (os) => os.map((o) => o.textContent.trim())), ['Active', 'Upcoming', 'Completed', 'Cancelled']);
    for (const id of ['exName', 'exCode', 'exVenue', 'exHall', 'exCity', 'exCountry', 'exStart', 'exEnd', 'exStatus']) assert.ok(await page.$(`label[for="${id}"]`), `${id} has its label`);
    await page.fill('#exStart', '2027-03-12');
    await page.fill('#exEnd', '2027-03-10');
    assert.equal(await page.getAttribute('#exEnd', 'min'), '2027-03-12');
    assert.equal((await page.textContent('#exEndError')).trim(), 'Start date must be on or before end date.');
    assert.equal(await page.getAttribute('#exEnd', 'aria-invalid'), 'true');
    await page.fill('#exEnd', '2027-03-14');
    await page.waitForSelector('#exEndError', { state: 'detached' });
    await cancelModal(page);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('ASH14 pop-up forms put a server error by its field (salesperson, exhibition, product, category); typing there clears it', T, async () => {
  const tag = uniq();
  const code = `ASH${tag}`.toUpperCase().slice(0, 18);
  await makeExhibition({ name: `ASH Code ${tag}`, code });
  const sku = (await c.api('GET', '/api/products', { token: admin })).body.products.find((p) => p.sku).sku;
  const catName = (await c.api('GET', '/api/categories', { token: admin })).body.categories[0].name;
  const { ctx, page, errors } = await openAdmin('/admin/salespeople');
  try {
    const fieldError = async (id, re) => {
      await page.waitForSelector(`#${id}Error`);
      assert.match((await page.textContent(`#${id}Error`)).trim(), re);
      assert.equal(await page.getAttribute(`#${id}`, 'aria-invalid'), 'true');
      assert.match(await page.getAttribute(`#${id}`, 'aria-describedby'), new RegExp(`${id}Error`));
      assert.equal(await page.evaluate(() => document.activeElement.id), id, 'the cursor is in that field');
    };

    await page.click('#openNewSalespersonBtn');
    await page.waitForSelector('#spForm');
    for (const id of ['spName', 'spUsername', 'spEmail', 'spPhone', 'spPassword', 'spMain']) assert.ok(await page.$(`label[for="${id}"]`), `${id} has its label`);
    await page.fill('#spName', 'Field Error Test');
    await page.fill('#spUsername', 'rahul');
    await page.fill('#spEmail', `ash${tag}@example.com`);
    await page.fill('#spPassword', 'GoodPass2026x');
    await page.click('#spSubmitBtn');
    await fieldError('spUsername', /^Another user already has this username\.$/);
    await page.fill('#spUsername', `ash${tag}`);
    await page.waitForSelector('#spUsernameError', { state: 'detached' });
    assert.equal(await page.getAttribute('#spUsername', 'aria-invalid'), null);
    await cancelModal(page);

    await page.click('.side-link[data-view="exhibitions"]');
    await page.click('#openNewExhibitionBtn');
    await page.waitForSelector('#exForm');
    await page.fill('#exName', `ASH Second ${tag}`);
    await page.fill('#exVenue', 'Hall 2');
    await page.fill('#exCode', code);
    await page.click('#exSubmitBtn');
    await fieldError('exCode', /An exhibition with this code already exists/);
    await cancelModal(page);

    await page.click('.side-link[data-view="products"]');
    await page.click('#openNewProductBtn');
    await page.waitForSelector('#prodForm');
    for (const id of ['pName', 'pSku', 'pCat', 'pPrice', 'pDesc', 'pImageFile']) assert.ok(await page.$(`label[for="${id}"]`), `${id} has its label`);
    await page.fill('#pName', `ASH Product ${tag}`);
    await page.fill('#pSku', sku);
    await page.click('#prodSubmitBtn');
    await fieldError('pSku', /A product with this SKU already exists/);
    await cancelModal(page);

    await page.click('[data-prodtab="categories"]');
    await page.click('#openNewCategoryBtn');
    await page.waitForSelector('#catForm');
    await page.fill('#catName', catName);
    await page.click('#catSubmitBtn');
    await fieldError('catName', /already exists/);
    await cancelModal(page);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// ==================================================================================================
// Layout
// ==================================================================================================

test('ASH15 no column is hidden: Exhibitions and Salespeople at 1180-1440 px, the document lists at 1024-1366 px, and phones show names and statuses whole', T, async () => {
  if ((await c.api('GET', '/api/documents?type=quotation', { token: admin })).body.documents.length < 2) {
    await makeQuotation({ company: 'ASH Sharma Industrial Automation & Controls Private Limited', unitPrice: 125000 });
    await makeQuotation({ company: `ASH Wide ${uniq()}`, unitPrice: 8000 });
  }
  const bad = [];
  for (const width of [1180, 1280, 1366, 1440]) {
    const { ctx, page } = await openAdmin('/admin/exhibitions', { width, height: 850 });
    try {
      for (const [path, body] of [['/admin/exhibitions', '#exhibitionsTableBody'], ['/admin/salespeople', '#salespeopleTableBody']]) {
        if (path !== '/admin/exhibitions') await page.goto(base + path);
        await page.waitForSelector(`${body} tr[data-row-id]`);
        await wait(300);
        const hidden = await hiddenHeaders(page, `#${(await page.$eval(body, (b) => b.closest('section').id))} table`);
        const scroll = await sideways(page, `${body}`);
        if (hidden.length || scroll > 1) bad.push(`${width}px ${path}: hidden ${JSON.stringify(hidden)}, scrolls sideways ${scroll}px`);
      }
    } finally {
      await ctx.close();
    }
  }
  for (const width of [1024, 1180, 1280, 1366]) {
    const { ctx, page } = await openAdmin('/admin/quotations', { width, height: 850 });
    try {
      await page.waitForSelector('#docsList tbody tr[data-doc-row]');
      await wait(300);
      const hidden = await hiddenHeaders(page, '#docsList table', ['Number', 'Customer', 'Total', 'Stage', 'Delivery', 'Date']);
      if (hidden.length) bad.push(`${width}px quotations: hidden ${JSON.stringify(hidden)}`);
    } finally {
      await ctx.close();
    }
  }
  for (const width of [390]) {
    const { ctx, page } = await openAdmin('/admin/exhibitions', { width, height: 844, mobile: true });
    try {
      for (const [path, body, nameTh, statusTh] of [['/admin/exhibitions', '#exhibitionsTableBody', 'Exhibition & code', 'Status'], ['/admin/salespeople', '#salespeopleTableBody', 'Salesperson', 'Status']]) {
        if (path !== '/admin/exhibitions') await page.goto(base + path);
        await page.waitForSelector(`${body} tr[data-row-id]`);
        await wait(300);
        const table = `#${(await page.$eval(body, (b) => b.closest('section').id))} table`;
        const hidden = await hiddenHeaders(page, table, [nameTh, statusTh]);
        // Names wrap inside their cell instead of being cut or running off the screen.
        const cut = await page.$$eval(`${body} tr[data-row-id] td:first-child`, (tds) => tds.filter((td) => {
          const name = td.querySelector('strong').getBoundingClientRect();
          return td.scrollWidth > td.clientWidth + 1 || name.right > Math.min(window.innerWidth, td.getBoundingClientRect().right) + 1;
        }).map((td) => td.querySelector('strong').textContent));
        const pageSideways = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        if (hidden.length || cut.length || pageSideways > 1) bad.push(`${width}px ${path}: hidden ${JSON.stringify(hidden)}, cut ${JSON.stringify(cut)}, page scrolls ${pageSideways}px`);
      }
    } finally {
      await ctx.close();
    }
  }
  assert.deepEqual(bad, []);
});

test('ASH16 Saved replies & labels, WhatsApp templates and Channels at 1366 and 1440 px: nothing cut, no sideways scroll, and disabled buttons say why', T, async () => {
  for (const [name, color] of [['Hot lead', '#B3261E'], ['Price sent to purchase department', '#1565C0']]) {
    await c.api('POST', '/api/inbox/labels', { token: admin, body: { name, color } });
  }
  const onPostgres = require('../../server/config').dbClient === 'postgres';
  const cols = (await db.query(onPostgres
    ? "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'whatsapp_message_templates'"
    : "SELECT name FROM pragma_table_info('whatsapp_message_templates')")).map((x) => x.name);
  const tpls = [
    ['ash_followup', 'en', 'APPROVED', 'UTILITY', 'Hello {{1}}, following up from {{2}} about your visit. Regards, {{3}}.', ''],
    ['ash_very_long_template_name_for_expo_followups_2026', 'en_US', 'APPROVED', 'MARKETING', 'Dear {{1}}, thank you for visiting {{2}} at the exhibition. We have noted your interest in our products and our sales engineer will call you within two working days with prices and delivery details.', ''],
    ['ash_quote_doc', 'en', 'APPROVED', 'UTILITY', 'Your quotation {{1}} is attached.', 'DOCUMENT'],
  ];
  for (const t of tpls) {
    const row = { name: t[0], language: t[1], status: t[2], category: t[3], body: t[4], header_format: t[5] };
    const keys = Object.keys(row).filter((k) => cols.includes(k));
    if (!(await db.get('SELECT id FROM whatsapp_message_templates WHERE name = ?', [t[0]]))) {
      await db.run(`INSERT INTO whatsapp_message_templates (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, keys.map((k) => row[k]));
    }
  }
  const bad = [];
  for (const width of [1366, 1440]) {
    const { ctx, page, errors } = await openAdmin('/admin/settings/saved-replies', { width, height: 900 });
    try {
      await page.waitForSelector('#labelTableBody tr .label-pill');
      const usedHidden = await hiddenHeaders(page, '#labelsSection table', ['Label', 'Used on']);
      const usedCut = await page.$$eval('#labelTableBody td:nth-child(2)', (tds) => tds.filter((td) => {
        const r = td.getBoundingClientRect();
        const el = document.elementFromPoint(r.right - 3, r.top + r.height / 2);
        return !el || el.closest('td') !== td || td.scrollWidth > td.clientWidth + 1;
      }).map((td) => td.textContent.trim()));
      if (usedHidden.length || usedCut.length) bad.push(`${width}px labels: hidden ${JSON.stringify(usedHidden)}, cut ${JSON.stringify(usedCut)}`);

      await page.goto(`${base}/admin/templates/whatsapp`);
      await page.waitForSelector('#waAllTemplatesBody tr:has-text("ash_followup")');
      const scroll = await sideways(page, '#waAllTemplatesBody');
      if (scroll > 1) bad.push(`${width}px WhatsApp templates: scrolls sideways ${scroll}px`);

      await page.goto(`${base}/admin/settings/channels`);
      await page.waitForFunction(() => { const b = document.getElementById('waStatusBadge'); return b && b.textContent.trim() && !/Checking/.test(b.textContent); });
      await page.waitForFunction(() => document.getElementById('emailTestBtn').disabled);
      for (const [btn, hint, re] of [['#waSyncTemplatesBtn', '#waSyncWhy', /WhatsApp isn't set up yet/], ['#emailTestBtn', '#emailWhy', /Email isn't set up yet/], ['#emailPollBtn', '#emailWhy', /Email isn't set up yet/]]) {
        assert.ok(await page.isDisabled(btn), `${btn} is off`);
        assert.match(await page.getAttribute(btn, 'title'), re, `${btn} says why on hover`);
        assert.ok(await page.isVisible(hint), `${hint} is shown`);
        assert.match(await page.textContent(hint), re);
        assert.equal(await page.getAttribute(btn, 'aria-describedby'), hint.slice(1));
      }
      const box = await page.$eval('#emailTestTo', (i) => {
        const r = i.getBoundingClientRect();
        const card = i.closest('.card').getBoundingClientRect();
        return { left: r.left, right: r.right, width: r.width, cardLeft: card.left, cardRight: card.right };
      });
      if (box.right > box.cardRight + 1 || box.left < box.cardLeft - 1 || box.width < 170) bad.push(`${width}px test address box: ${JSON.stringify(box)}`);
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  }
  assert.deepEqual(bad, []);
});

test('ASH17 the label form shows the name as it will be saved; the saved-reply form has Cancel and a normal Save; an inserted field gets a space before it', T, async () => {
  const label = `ASH email ${uniq()}`;
  const tpl = await c.api('POST', '/api/channels/email-templates', { token: admin, body: { label, subject: 'Thanks for visiting', body: 'Hello, thank you for visiting our stall.' } });
  assert.equal(tpl.status, 201, JSON.stringify(tpl.body));
  const { ctx, page, errors } = await openAdmin('/admin/settings/saved-replies');
  try {
    await page.click('#labelAddBtn');
    await page.waitForSelector('#labelForm');
    await page.fill('#labelName', '  Follow   up  call ');
    assert.equal(await page.textContent('#labelPreview'), 'Follow up call', 'spaces tidied, the case kept');
    await page.fill('#labelName', 'Hot! lead');
    await page.waitForSelector('#labelNameError');
    assert.match(await page.textContent('#labelNameError'), /letters, numbers, spaces, - and _/);
    await page.fill('#labelName', 'Visit booked');
    await page.waitForSelector('#labelNameError', { state: 'detached' });
    await cancelModal(page);

    await page.click('#cannedAddBtn');
    await page.waitForSelector('#cannedForm');
    assert.ok(await page.isVisible('#cannedForm [data-modal-cancel]'), 'a Cancel button');
    assert.equal(await page.$eval('#cannedSaveBtn', (b) => b.classList.contains('btn-block')), false, 'Save is a normal button, not the full width');
    await page.fill('#cannedCode', '/Price-List');
    assert.match(await page.textContent('#cannedCodeHint'), /^Type \/price-list in a reply/);
    await cancelModal(page);

    await page.goto(`${base}/admin/templates/email`);
    await page.click(`#etTableBody tr:has-text("${label}")`);
    await page.waitForSelector('#etForm');
    await page.fill('#etSubject', 'Thank you');
    await page.click('#etSubject');
    await page.keyboard.press('End');
    await page.click('.et-insert[data-field="enquiry_code"]');
    assert.equal(await page.inputValue('#etSubject'), 'Thank you {{enquiry_code}}');
    // Right after "(" no space is added.
    await page.fill('#etSubject', 'Ref ()');
    await page.click('#etSubject');
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowLeft');
    await page.click('.et-insert[data-field="enquiry_code"]');
    assert.equal(await page.inputValue('#etSubject'), 'Ref ({{enquiry_code}})');
    await page.keyboard.press('Escape');
    if (await page.waitForSelector('.unsaved-layer', { timeout: 1500 }).then(() => true, () => false)) await page.click('.unsaved-leave');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});
