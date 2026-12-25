// QA SESSION: refreshing quickly, a dropped connection or a busy server must not sign anyone out.
// Only the server saying the session has ended does. Admin and phone app.
// Also: a refresh during the first sign-in's "set a new password" asks for it again; the phone app
// opens only once its products have loaded (a visitor saved on the phone is never lost); and an old
// sign-in check never undoes a sign-in made meanwhile, and gives up before boot.js's 15 s fallback.
// On a phone shared at the stall, the next person to sign in never sees the last one's unsaved visitor.
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./helpers');

let base;
let c;

test.before(async () => {
  base = await qa.start();
  c = qa.client(base);
});
test.after(() => qa.stop());

const KINDS = [
  { kind: 'admin', path: '/admin', key: 'leadpro_admin_token', login: '#adminLoginView', ws: '#adminWorkspace', notice: '#adminBootNotice', retry: '#adminBootRetryBtn', ready: '#adminWorkspace:not(.hidden)' },
  { kind: 'app', path: '/app', key: 'leadpro_sales_token', login: '#loginView', ws: '#workspaceView', notice: '#bootNotice', retry: '#bootRetryBtn', ready: '#homeScreenPane:not(.hidden)' },
];

async function signIn(page, k) {
  await page.goto(`${base}${k.path}`);
  if (k.kind === 'admin') {
    await page.fill('#adminUsername', 'admin');
    await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
    await page.click('#adminLoginBtn');
  } else {
    await page.fill('#loginIdentifier', 'rahul');
    await page.fill('#loginPassword', qa.SALES_PASSWORD);
    await page.click('#loginSubmitBtn');
  }
  await page.waitForSelector(k.ready);
}
const state = (page, k) => page.evaluate((x) => ({
  login: !document.querySelector(x.login).classList.contains('hidden') && getComputedStyle(document.querySelector(x.login)).display !== 'none',
  workspace: !document.querySelector(x.ws).classList.contains('hidden'),
  notice: !document.querySelector(x.notice).classList.contains('hidden'),
  token: Boolean(localStorage.getItem(x.key) || sessionStorage.getItem(x.key)),
}), k);

test('SES01 a cut-off or failed sign-in check keeps you signed in; an ended session does not', async () => {
  if (!qa.browserExe) return;
  const browser = await qa.launchBrowser();
  try {
    for (const k of KINDS) {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await signIn(page, k);

      // A refresh cuts the check off (aborted), the network drops (failed), the server is busy (503).
      for (const fault of ['aborted', 'failed', '503']) {
        let n = 0;
        await page.route('**/api/auth/me', (route) => {
          n += 1;
          if (n > 1) return route.continue();
          if (fault === '503') return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"busy"}' });
          return route.abort(fault);
        });
        await page.reload();
        await page.waitForSelector(k.ready, { timeout: 10000 });
        const s = await state(page, k);
        assert.deepEqual([s.login, s.workspace, s.token, n >= 2], [false, true, true, true], `${k.kind}, first check ${fault}`);
        await page.unroute('**/api/auth/me');
      }

      // A quick series of refreshes.
      for (let i = 0; i < 5; i += 1) {
        await page.reload({ waitUntil: 'commit' }).catch(() => {});
        await page.waitForTimeout(60);
      }
      await page.reload();
      await page.waitForSelector(k.ready, { timeout: 10000 });
      assert.equal((await state(page, k)).token, true, `${k.kind}: still signed in after quick refreshes`);

      // Signed out elsewhere: this is a real end of the session.
      const token = await page.evaluate((key) => localStorage.getItem(key) || sessionStorage.getItem(key), k.key);
      assert.equal((await c.api('POST', '/api/auth/logout', { token })).status, 200);
      await page.reload();
      await page.waitForFunction((sel) => !document.querySelector(sel).classList.contains('hidden') && !document.documentElement.classList.contains('auth-pending'), k.login);
      const s = await state(page, k);
      assert.deepEqual([s.login, s.token, s.notice], [true, false, false], `${k.kind}: an ended session shows the login`);
      assert.deepEqual(errors, []);
      await ctx.close();
    }
  } finally {
    await browser.close();
  }
});

test('SES02 LeadPro out of reach for a while: a notice, still signed in, and Try again works', async () => {
  if (!qa.browserExe) return;
  const browser = await qa.launchBrowser();
  try {
    for (const k of KINDS) {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      await signIn(page, k);
      await page.route('**/api/auth/me', (route) => route.abort('connectionrefused'));
      await page.reload();
      await page.waitForSelector(`${k.notice}:not(.hidden)`, { timeout: 30000 });
      let s = await state(page, k);
      assert.deepEqual([s.login, s.notice, s.token], [true, true, true], `${k.kind}: notice shown, sign-in kept`);
      assert.match(await page.textContent(k.notice), /Can't reach LeadPro right now\. You are still signed in/);
      await page.unroute('**/api/auth/me');
      await page.click(k.retry);
      await page.waitForSelector(k.ready, { timeout: 10000 });
      s = await state(page, k);
      assert.deepEqual([s.workspace, s.notice, s.login], [true, false, false]);

      // Phone app: products failing to load after the check passed is not a sign-out either.
      if (k.kind === 'app') {
        let n = 0;
        const products = (url) => url.pathname === '/api/products';
        await page.route(products, (route) => { n += 1; return n === 1 ? route.abort('aborted') : route.continue(); });
        await page.reload();
        await page.waitForSelector(k.ready, { timeout: 10000 });
        await page.waitForFunction(() => !document.documentElement.classList.contains('auth-pending'));
        s = await state(page, k);
        assert.deepEqual([s.token, s.workspace, s.login, n >= 1], [true, true, false, true], 'products failing to load is not a sign-out');
        await page.unroute(products);
      }
      await ctx.close();
    }
  } finally {
    await browser.close();
  }
});

test('SES03 the server answers 503, not 401, when it cannot check a session', async () => {
  // A broken database connection is simulated by a session check on a token whose database lookup
  // throws: the middleware is called directly with a db that fails.
  const path = require('node:path');
  const dbPath = path.join(__dirname, '../../server/db');
  const authPath = path.join(__dirname, '../../server/middleware/auth');
  const db = require(dbPath);
  const { requireAuth } = require(authPath);
  const jwt = require('jsonwebtoken');
  const config = require('../../server/config');
  const token = jwt.sign({ id: 1, jti: 'x-test' }, config.jwtSecret, { expiresIn: '1h' });
  const original = db.get;
  db.get = async () => { throw new Error('connection terminated'); };
  const quiet = console.error;
  console.error = () => {};
  try {
    const out = {};
    const res = { status(code) { out.code = code; return this; }, json(body) { out.body = body; return this; } };
    let nextCalled = false;
    await requireAuth({ headers: { authorization: `Bearer ${token}` }, originalUrl: '/api/auth/me' }, res, () => { nextCalled = true; });
    assert.equal(out.code, 503);
    assert.match(out.body.error, /try again/i);
    assert.equal(nextCalled, false);
    // A bad token is still a 401.
    const bad = {};
    await requireAuth({ headers: { authorization: 'Bearer not-a-token' }, originalUrl: '/api/auth/me' }, { status(code) { bad.code = code; return this; }, json() { return this; } }, () => {});
    assert.equal(bad.code, 401);
  } finally {
    db.get = original;
    console.error = quiet;
  }
});

test('SES04 a refresh during the first sign-in\'s "set a new password" asks for it again', async () => {
  if (!qa.browserExe || process.env.QA_BASE_URL) return; // makes accounts in the test database
  const db = require('../../server/db');
  const bcrypt = require('bcryptjs');
  const admin = await c.admin();
  const ex = await qa.firstActiveExhibitionFor(c, await c.rep('rahul'));
  const temp = 'TempPass2026x';
  const browser = await qa.launchBrowser();
  try {
    for (const k of KINDS) {
      const username = `qanewpw${k.kind}${String(Date.now()).slice(-6)}`;
      if (k.kind === 'admin') {
        await db.run(
          "INSERT INTO users (name, email, username, password_hash, role, is_active, must_change_password) VALUES (?, ?, ?, ?, 'admin', 1, 1)",
          [`QA ${username}`, `${username}@example.com`, username, bcrypt.hashSync(temp, 10)]
        );
      } else {
        const r = await c.api('POST', '/api/salespeople', { token: admin, body: { name: `QA ${username}`, email: `${username}@example.com`, username, password: temp, exhibition_ids: [ex] } });
        assert.equal(r.status, 201, JSON.stringify(r.body));
        await db.run('UPDATE users SET must_change_password = 1 WHERE username = ?', [username]);
      }
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      const errors = [];
      const refused = []; // "Set a new password before using the app"
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('response', (r) => { if (r.status() === 403) refused.push(new URL(r.url()).pathname); });
      await page.goto(`${base}${k.path}`);
      await page.fill(k.kind === 'admin' ? '#adminUsername' : '#loginIdentifier', username);
      await page.fill(k.kind === 'admin' ? '#adminPassword' : '#loginPassword', temp);
      await page.click(k.kind === 'admin' ? '#adminLoginBtn' : '#loginSubmitBtn');
      await page.waitForSelector('#forcePasswordOverlay.open');

      // Refreshed before setting it: the same form again, not a half-open app.
      await page.reload();
      await page.waitForSelector('#forcePasswordOverlay.open', { timeout: 10000 });
      await page.waitForFunction(() => !document.documentElement.classList.contains('auth-pending'));
      await page.waitForTimeout(500);
      let s = await state(page, k);
      assert.deepEqual([s.workspace, s.token], [false, true], `${k.kind}: the password form, still signed in`);
      assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'forcePwCurrent');
      assert.deepEqual(refused, [], `${k.kind}: nothing is asked of the server before the new password`);

      // A wrong current password is said so, and is not a sign-out.
      const submit = async (current) => {
        await page.fill('#forcePwCurrent', current);
        await page.fill('#forcePwNew', 'FreshPass2026x');
        await page.fill('#forcePwConfirm', 'FreshPass2026x');
        await page.click('#forcePwSubmit');
      };
      await submit('NotMyPassword1');
      await page.waitForSelector('#forcePwError:not(.hidden)');
      assert.match(await page.textContent('#forcePwError'), /current password is incorrect/i);
      s = await state(page, k);
      assert.deepEqual([s.token, await page.isVisible('#forcePasswordOverlay.open')], [true, true], `${k.kind}: still signed in, still asked`);

      await submit(temp);
      await page.waitForSelector(k.ready, { timeout: 15000 });
      await page.waitForFunction(() => /Password updated/.test(document.getElementById('toastContainer').textContent));
      await page.waitForFunction(() => !document.documentElement.classList.contains('auth-pending'));
      assert.equal(await page.locator('#forcePasswordOverlay.open').count(), 0);
      s = await state(page, k);
      assert.deepEqual([s.login, s.workspace, s.token], [false, true, true]);
      // A refresh now opens the app straight away.
      await page.reload();
      await page.waitForSelector(k.ready, { timeout: 10000 });
      assert.equal(await page.locator('#forcePasswordOverlay.open').count(), 0);
      assert.deepEqual(refused, []);
      assert.deepEqual(errors, []);
      await ctx.close();
    }
  } finally {
    await browser.close();
  }
});

test('SES05 phone app: the app opens only with its products, and a visitor kept on the phone is never lost', async () => {
  if (!qa.browserExe) return;
  const k = KINDS.find((x) => x.kind === 'app');
  const browser = await qa.launchBrowser();
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    // What is on screen the moment the app opens.
    await ctx.addInitScript(() => {
      window.__opened = null;
      new MutationObserver(() => {
        const ws = document.getElementById('workspaceView');
        if (window.__opened || !ws || ws.classList.contains('hidden')) return;
        window.__opened = {
          products: document.querySelectorAll('#productCatalogList .toggle-prod-btn').length,
          chosen: document.querySelectorAll('#productCatalogList .pwa-prod-card.selected').length,
          name: document.getElementById('vContactName').value,
        };
      }).observe(document, { subtree: true, attributes: true, attributeFilter: ['class'] });
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await signIn(page, k);
    const draft = async () => {
      const raw = await page.evaluate(() => {
        const key = Object.keys(sessionStorage).find((x) => x.startsWith('leadpro_sales_draft_v2_'));
        return key ? sessionStorage.getItem(key) : null;
      });
      const d = raw ? JSON.parse(raw) : null;
      return d && { name: d.visitor.contactName, company: d.visitor.companyName, products: d.products.map((p) => p.productId) };
    };

    // A visitor typed in, with one product chosen, not saved yet.
    await page.click('#homeTypeBtn');
    await page.waitForSelector('#stepReviewPane:not(.hidden)');
    await page.fill('#vContactName', 'Meera Iyer');
    await page.fill('#vCompanyName', 'Iyer Valves');
    await page.fill('#vMobile', qa.uniqueMobile());
    await page.click('#goToProductsBtn');
    await page.waitForSelector('#stepProductsPane:not(.hidden)');
    await page.locator('.toggle-prod-btn').first().click();
    await page.waitForFunction(() => document.querySelectorAll('#productCatalogList .pwa-prod-card.selected').length === 1);
    const kept = await draft();
    assert.equal(kept.name, 'Meera Iyer');
    assert.equal(kept.products.length, 1);

    // 1. The products fail to load twice, then load: the app opens with them and with the visitor.
    let n = 0;
    const products = (url) => url.pathname === '/api/products';
    await page.route(products, (route) => { n += 1; return n <= 2 ? route.abort('failed') : route.continue(); });
    await page.reload();
    await page.waitForSelector('#workspaceView:not(.hidden)', { timeout: 15000 });
    await page.waitForFunction(() => !document.documentElement.classList.contains('auth-pending'));
    const opened = await page.evaluate(() => window.__opened);
    assert.ok(n >= 3, `the products were asked for again (${n})`);
    assert.ok(opened.products > 0, 'the products are there as the app opens');
    assert.deepEqual([opened.chosen, opened.name], [1, 'Meera Iyer'], 'and so is the visitor, with the chosen product');
    assert.deepEqual(await draft(), kept);
    await page.unroute(products);

    // 2. The products can't be loaded at all: no half-open app, but a notice; still signed in, and
    //    the visitor kept on the phone is untouched.
    await page.route(products, (route) => route.abort('failed'));
    await page.reload();
    await page.waitForSelector('#bootNotice:not(.hidden)', { timeout: 20000 });
    const s = await state(page, k);
    assert.deepEqual([s.login, s.workspace, s.notice, s.token], [true, false, true, true]);
    assert.match(await page.textContent('#bootNotice'), /Can't reach LeadPro right now\. You are still signed in/);
    assert.equal(await page.evaluate(() => window.__opened), null, 'the app never opened');
    assert.deepEqual(await draft(), kept);

    // 3. Try again once they load: the visitor is back.
    await page.unroute(products);
    await page.click('#bootRetryBtn');
    await page.waitForSelector('#workspaceView:not(.hidden)', { timeout: 15000 });
    await page.waitForFunction(() => document.getElementById('vContactName').value === 'Meera Iyer');
    assert.equal(await page.locator('#productCatalogList .pwa-prod-card.selected').count(), 1);
    assert.deepEqual(await draft(), kept);
    assert.deepEqual(errors, []);
    await ctx.close();
  } finally {
    await browser.close();
  }
});

test('SES06 an old sign-in check never undoes a sign-in made meanwhile, and gives up before the 15 s fallback', async () => {
  if (!qa.browserExe) return;
  const browser = await qa.launchBrowser();
  try {
    for (const k of KINDS) {
      // 1. The saved sign-in's check is still on its way when the sign-in form shows (boot.js's
      //    fallback) and the person signs in by hand. The old check then answers.
      for (const answer of [401, 200]) {
        const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const page = await ctx.newPage();
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await signIn(page, k);
        let release;
        const held = new Promise((r) => { release = r; });
        let n = 0;
        await page.route('**/api/auth/me', async (route) => {
          n += 1;
          if (n > 1) return route.continue();
          await held;
          if (answer === 401) return route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"Session expired"}' });
          return route.continue();
        });
        const opened = []; // one request each time the app opens
        const mark = k.kind === 'admin' ? '/api/documents/settings/branding/logo' : '/api/categories?activeOnly=true';
        page.on('request', (r) => { if (r.url().includes(mark)) opened.push(r.url()); });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => document.documentElement.classList.contains('auth-pending'));
        await page.evaluate(() => document.documentElement.classList.remove('auth-pending'));
        if (k.kind === 'admin') {
          await page.fill('#adminUsername', 'admin');
          await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
          await page.click('#adminLoginBtn');
        } else {
          await page.fill('#loginIdentifier', 'rahul');
          await page.fill('#loginPassword', qa.SALES_PASSWORD);
          await page.click('#loginSubmitBtn');
        }
        await page.waitForSelector(k.ready);
        release();
        await page.waitForFunction(() => !document.documentElement.classList.contains('auth-pending'));
        await page.waitForTimeout(800);
        const s = await state(page, k);
        assert.deepEqual([s.login, s.workspace, s.token], [false, true, true], `${k.kind}: still signed in after the old check answered ${answer}`);
        assert.equal(opened.length, 1, `${k.kind}: the app opened once (old check answered ${answer})`);
        assert.deepEqual(errors, []);
        await ctx.close();
      }

      // 2. The check hangs, on a browser without AbortSignal.timeout (older iPhones), and the page's
      //    script was slow to arrive: it gives up and says so before boot.js's own 15 s fallback
      //    (counted from the page opening) would show the bare sign-in form.
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
      await ctx.addInitScript(() => {
        Object.defineProperty(AbortSignal, 'timeout', { value: undefined, configurable: true });
        window.__noticeAt = null;
        new MutationObserver(() => {
          const el = document.getElementById('bootNotice') || document.getElementById('adminBootNotice');
          if (window.__noticeAt === null && el && !el.classList.contains('hidden')) window.__noticeAt = performance.now();
        }).observe(document, { subtree: true, attributes: true, attributeFilter: ['class'] });
      });
      const page = await ctx.newPage();
      await signIn(page, k);
      await page.route('**/api/auth/me', () => {}); // never answers
      const script = `**/js/${k.kind === 'admin' ? 'admin' : 'app'}.js`;
      await page.route(script, async (route) => { await new Promise((r) => { setTimeout(r, 4000); }); return route.continue(); });
      await page.reload();
      await page.waitForSelector(`${k.notice}:not(.hidden)`, { timeout: 25000 });
      const at = await page.evaluate(() => window.__noticeAt);
      assert.ok(at < 14500, `${k.kind}: the notice shows before 15 s (${Math.round(at)} ms)`);
      const s = await state(page, k);
      assert.deepEqual([s.login, s.notice, s.token], [true, true, true], `${k.kind}: notice shown, sign-in kept`);
      await page.unroute('**/api/auth/me');
      await page.unroute(script);
      await page.click(k.retry);
      await page.waitForSelector(k.ready, { timeout: 10000 });
      await ctx.close();
    }
  } finally {
    await browser.close();
  }
});

test('SES07 phone app: the next person to sign in on the same phone does not see the last one\'s unsaved visitor', async () => {
  if (!qa.browserExe) return;
  const browser = await qa.launchBrowser();
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const signInAs = async (user) => {
      await page.fill('#loginIdentifier', user);
      await page.fill('#loginPassword', qa.SALES_PASSWORD);
      await page.click('#loginSubmitBtn');
      await page.waitForSelector('#workspaceView:not(.hidden)');
      await page.waitForFunction(() => !document.documentElement.classList.contains('auth-pending'));
    };
    const signOut = async () => {
      await page.click('.pwa-nav-btn[data-tab="account"]');
      await page.click('#logoutBtn');
      await page.click('.unsaved-layer [data-leave]');
      await page.waitForSelector('#loginView:not(.hidden)');
    };
    await page.goto(`${base}/app`);
    await signInAs('rahul');
    await page.click('#homeTypeBtn');
    await page.waitForSelector('#stepReviewPane:not(.hidden)');
    await page.fill('#vContactName', 'Kiran Desai');
    await page.fill('#vCompanyName', 'Desai Castings');
    await signOut();

    // Priya signs in on the same phone: an empty form, and New starts without asking about Rahul's visitor.
    await signInAs('priya');
    assert.equal(await page.inputValue('#vContactName'), '');
    assert.equal(await page.inputValue('#vCompanyName'), '');
    await page.click('.pwa-nav-btn[data-tab="home"]');
    await page.click('#homeTypeBtn');
    await page.waitForSelector('#stepReviewPane:not(.hidden)');
    assert.equal(await page.locator('.unsaved-layer').count(), 0, 'no question about someone else\'s visitor');
    assert.equal(await page.inputValue('#vContactName'), '');
    await signOut();

    // Rahul's visitor is still kept for him.
    await signInAs('rahul');
    assert.equal(await page.inputValue('#vContactName'), 'Kiran Desai');
    assert.equal(await page.inputValue('#vCompanyName'), 'Desai Castings');
    assert.deepEqual(errors, []);
    await ctx.close();
  } finally {
    await browser.close();
  }
});
