// QA NAV: every public route answers, links on the portal resolve, admin views open from the
// sidebar (desktop and the mobile menu), and the stall app's bottom tabs switch screens.
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./helpers');

let base;
let browser;

test.before(async () => {
  base = await qa.start();
  assert.ok(qa.browserExe, 'Chrome or Edge must be installed for browser tests');
  browser = await qa.launchBrowser();
});
test.after(async () => {
  if (browser) await browser.close();
  await qa.stop();
});

test('NAV01 page routes and static files respond', async () => {
  for (const [p, status, type] of [
    ['/', 200, 'text/html'], ['/admin', 200, 'text/html'], ['/app', 200, 'text/html'], ['/sales', 200, 'text/html'],
    ['/manifest.json', 200, 'application/json'], ['/sw.js', 200, 'javascript'], ['/robots.txt', 200, 'text/plain'],
    ['/favicon.ico', 200, 'svg'], ['/api/health', 200, 'application/json'],
  ]) {
    const res = await fetch(base + p);
    assert.equal(res.status, status, p);
    assert.match(res.headers.get('content-type') || '', new RegExp(type), p);
  }
});

test('NAV02 source, env and database files are not served', async () => {
  for (const p of ['/.env', '/server/config.js', '/package.json', '/data/exhibition.db', '/../server/index.js']) {
    const res = await fetch(base + p);
    assert.equal(res.status, 404, p);
  }
});

test('NAV03 unknown API paths answer 404 in JSON', async () => {
  const res = await fetch(`${base}/api/does-not-exist`);
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'Not found' });
});

test('NAV04 every link on the portal resolves', async () => {
  const page = await browser.newPage();
  await page.goto(`${base}/`, { waitUntil: 'networkidle' });
  const hrefs = await page.$$eval('a[href]', (as) => [...new Set(as.map((a) => a.getAttribute('href')))]);
  assert.ok(hrefs.length > 0);
  for (const href of hrefs) {
    if (href.startsWith('#')) {
      assert.ok(await page.$(href) || href === '#', `anchor target ${href} exists`);
      continue;
    }
    if (/^(mailto|tel|https?):/.test(href) && !href.startsWith(base)) continue;
    const res = await fetch(new URL(href, base));
    assert.equal(res.status, 200, href);
  }
  await page.close();
});

async function adminPage(width) {
  const ctx = await browser.newContext({ viewport: { width, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/admin`, { waitUntil: 'networkidle' });
  await page.fill('#adminUsername', 'admin');
  await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
  await page.click('#adminLoginBtn');
  await page.waitForSelector('#view-dashboard:not(.hidden)');
  return { ctx, page, errors };
}

const VIEWS = ['dashboard', 'enquiries', 'customers', 'documents', 'payments', 'salespeople', 'exhibitions', 'products', 'inbox', 'reports',
  'billing', 'doc-settings', 'taxes', 'currencies', 'print-templates', 'integrations', 'wa-templates', 'email-templates'];

// Links inside a folded sidebar group (Settings starts folded) need the group opened first.
async function clickSideLink(page, v) {
  const link = page.locator(`.side-link[data-view="${v}"]`).first();
  if (!(await link.isVisible())) {
    await link.evaluate((el) => el.closest('.nav-group').querySelector('.side-group-toggle').click());
  }
  await link.click();
}

test('NAV05 admin sidebar opens every view on desktop', async () => {
  const { ctx, page, errors } = await adminPage(1366);
  for (const v of VIEWS) {
    await clickSideLink(page, v);
    await page.waitForSelector(`#view-${v}:not(.hidden)`);
  }
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('NAV06 admin mobile menu opens every view and reports its state', async () => {
  const { ctx, page, errors } = await adminPage(375);
  for (const v of VIEWS) {
    await page.click('#mobileMenuBtn');
    assert.equal(await page.getAttribute('#mobileMenuBtn', 'aria-expanded'), 'true');
    await clickSideLink(page, v);
    await page.waitForSelector(`#view-${v}:not(.hidden)`);
    assert.equal(await page.getAttribute('#mobileMenuBtn', 'aria-expanded'), 'false', 'menu closes after choosing');
  }
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('NAV07 stall app bottom tabs switch screens', async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.goto(`${base}/app`, { waitUntil: 'networkidle' });
  await page.fill('#loginIdentifier', 'rahul');
  await page.fill('#loginPassword', qa.SALES_PASSWORD);
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
  await page.click('.pwa-nav-btn[data-tab="capture"]');
  await page.waitForSelector('#captureScreenPane:not(.hidden)');
  await page.click('.pwa-nav-btn[data-tab="history"]');
  await page.waitForSelector('#historyScreenPane:not(.hidden)');
  await page.click('.pwa-nav-btn[data-tab="home"]');
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
  await ctx.close();
});

test('NAV08 back and forward after logout never show signed-in screens', async () => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`${base}/`, { waitUntil: 'networkidle' });
  await page.goto(`${base}/app`, { waitUntil: 'networkidle' });
  await page.fill('#loginIdentifier', 'rahul');
  await page.fill('#loginPassword', qa.SALES_PASSWORD);
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
  await page.click('.pwa-nav-btn[data-tab="account"]'); // Sign out lives on the Account tab
  await page.click('#logoutBtn');
  await page.click('.unsaved-leave'); // confirm
  await page.waitForSelector('#loginForm');
  await page.goBack({ waitUntil: 'networkidle' });
  await page.goForward({ waitUntil: 'networkidle' });
  assert.ok(await page.locator('#loginForm').isVisible(), 'login form shown after forward');
  assert.equal(await page.locator('#homeScreenPane').isVisible(), false, 'signed-in home is not visible');
  await ctx.close();
});

test('NAV09 admin Back/Forward step through pages and details panels; refresh keeps the panel', async () => {
  const { ctx, page, errors } = await adminPage(1440);
  const where = () => page.evaluate(() => location.pathname + location.search);
  const drawerOpen = () => page.evaluate(() => document.getElementById('drawerBackdrop').classList.contains('open'));
  await clickSideLink(page, 'products');
  await page.waitForSelector('#view-products tbody tr[data-row-id]');
  await clickSideLink(page, 'exhibitions');
  await page.waitForSelector('#view-exhibitions tbody tr[data-row-id]');
  assert.equal(await where(), '/admin/exhibitions');

  await page.locator('#view-exhibitions tbody tr[data-row-id]').first().click();
  await page.waitForFunction(() => /\?exhibition=\d+$/.test(location.search));
  const panelUrl = await where();
  assert.ok(await drawerOpen(), 'exhibition panel open');

  await page.goBack();
  await page.waitForFunction(() => !document.getElementById('drawerBackdrop').classList.contains('open'));
  assert.equal(await where(), '/admin/exhibitions', 'Back closes the panel, same page');

  await page.goBack();
  await page.waitForSelector('#view-products:not(.hidden)');
  assert.equal(await where(), '/admin/products', 'Back again returns to the previous page');

  await page.goForward();
  await page.waitForSelector('#view-exhibitions:not(.hidden)');
  await page.goForward();
  await page.waitForFunction(() => document.getElementById('drawerBackdrop').classList.contains('open'));
  assert.equal(await where(), panelUrl, 'Forward reopens the panel');

  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => document.getElementById('drawerBackdrop').classList.contains('open'));
  assert.equal(await where(), panelUrl, 'refresh keeps the panel open');

  await page.click('#drawerCloseBtn');
  await page.waitForFunction(() => !/exhibition=/.test(location.search));
  assert.equal(await drawerOpen(), false);
  assert.equal(await where(), '/admin/exhibitions', 'closing with x clears the address');
  assert.deepEqual(errors, []);
  await ctx.close();
});
