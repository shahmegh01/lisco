const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

const testDbPath = path.join(__dirname, '..', 'data', `ui-destr-${Date.now()}.db`);
process.env.SQLITE_PATH = testDbPath;
process.env.DB_CLIENT = 'sqlite';
// Tests choose the first password; a real first run generates a random one.
process.env.INITIAL_ADMIN_PASSWORD = 'admin123';
process.env.INITIAL_SALES_PASSWORD = 'sales123';
process.env.PORT = '0';

const db = require('../server/db');
const { createApp } = require('../server/index');

const CHROME_PATHS = [
  process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
];
const browserExe = CHROME_PATHS.find((p) => p && fs.existsSync(p));

let server;
let baseUrl;
let browser;

test.before(async () => {
  assert.ok(browserExe, 'Chrome or Edge binary must be installed to run UI E2E tests');
  await db.initDb({ seed: true });
  const app = createApp();
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
  browser = await chromium.launch({
    executablePath: browserExe,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu'],
  });
});

test.after(async () => {
  if (browser) await browser.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.closeDb();
  if (fs.existsSync(testDbPath)) {
    try { fs.unlinkSync(testDbPath); } catch {}
  }
});


async function adminPage() {
  const context = await browser.newContext({ viewport: { width: 1366, height: 850 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('response', (r) => { if (r.status() >= 500) errors.push(`HTTP_${r.status()} ${r.url()}`); });
  await page.goto(`${baseUrl}/admin`, { waitUntil: 'networkidle' });
  await page.fill('#adminUsername', 'admin');
  await page.fill('#adminPassword', 'admin123');
  await page.click('#adminLoginBtn, #adminLoginForm button[type=submit]');
  await page.waitForSelector('.side-link[data-view=dashboard]', { state: 'visible' });
  return { page, context, errors };
}

async function openView(page, view) {
  await page.click(`.side-link[data-view=${view}]`);
  await page.waitForTimeout(400);
}

// Cancel keeps the item, Escape keeps the item, confirm removes it.
async function destructiveFlow(page, { view, rowBtn, expectModalText, afterTab }) {
  await openView(page, view);
  if (afterTab) { await page.click(afterTab); await page.waitForTimeout(300); }
  const before = await page.locator(rowBtn).count();
  assert.ok(before > 0, `${view}: needs at least one ${rowBtn}`);

  await page.locator(rowBtn).first().click();
  await page.waitForSelector('#modalBackdrop.open');
  if (expectModalText) assert.match(await page.textContent('#modalBody'), expectModalText);
  await page.click('#confirmCancelBtn');
  await page.waitForSelector('#modalBackdrop:not(.open)', { state: 'attached' });
  assert.equal(await page.locator(rowBtn).count(), before, `${view}: Cancel must not change anything`);

  await page.locator(rowBtn).first().click();
  await page.waitForSelector('#modalBackdrop.open');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  assert.equal(await page.locator('#modalBackdrop.open').count(), 0, `${view}: Escape closes the confirm dialog`);
  assert.equal(await page.locator(rowBtn).count(), before, `${view}: Escape must not change anything`);

  await page.locator(rowBtn).first().click();
  await page.waitForSelector('#modalBackdrop.open');
  await page.click('#confirmProceedBtn');
  await page.waitForSelector('#modalBackdrop:not(.open)', { state: 'attached' });
  await page.waitForTimeout(600);
  return { before, after: await page.locator(rowBtn).count() };
}

test('Destructive buttons: Archive exhibition, Delete category, Remove product - cancel, Escape and confirm paths', async () => {
  const { page, context, errors } = await adminPage();

  let r = await destructiveFlow(page, { view: 'exhibitions', rowBtn: '.arch-ex-btn', expectModalText: /Archive/ });
  assert.equal(r.after, r.before - 1, 'archived exhibition leaves the active list');

  r = await destructiveFlow(page, { view: 'products', rowBtn: '.del-cat-btn', expectModalText: /Delete category/, afterTab: '[data-prodtab=categories]' });
  assert.equal(r.after, r.before - 1, 'category deleted');

  r = await destructiveFlow(page, { view: 'products', rowBtn: '.del-prod-btn', afterTab: '[data-prodtab=list]' });
  assert.equal(r.after, r.before - 1, 'product removed');

  assert.deepEqual(errors, []);
  await context.close();
});

test('Salesperson Deactivate: cancel keeps active, confirm flips to Activate, and Activate restores', async () => {
  const { page, context, errors } = await adminPage();
  await openView(page, 'salespeople');
  const btn = page.locator('.toggle-sp-btn').first();
  assert.equal((await btn.textContent()).trim(), 'Deactivate');
  await btn.click();
  if (await page.locator('#modalBackdrop.open').count()) {
    await page.click('#confirmCancelBtn');
    await page.waitForTimeout(300);
    assert.equal((await page.locator('.toggle-sp-btn').first().textContent()).trim(), 'Deactivate', 'Cancel keeps user active');
    await page.locator('.toggle-sp-btn').first().click();
    await page.waitForSelector('#modalBackdrop.open');
    await page.click('#confirmProceedBtn');
  }
  await page.waitForTimeout(700);
  assert.equal((await page.locator('.toggle-sp-btn').first().textContent()).trim(), 'Activate');
  await page.locator('.toggle-sp-btn').first().click();
  if (await page.locator('#modalBackdrop.open').count()) await page.click('#confirmProceedBtn');
  await page.waitForTimeout(700);
  assert.equal((await page.locator('.toggle-sp-btn').first().textContent()).trim(), 'Deactivate');
  assert.deepEqual(errors, []);
  await context.close();
});

test('Inverted date ranges are refused with a message in Reports, Enquiries and Dashboard', async () => {
  const { page, context, errors } = await adminPage();
  // Every page applies a date as soon as it changes. Reports and the Dashboard say so beside the
  // dates (and keep the figures they had); Enquiries says so in a toast.
  for (const [view, from, to, inline] of [
    ['reports', '#repDateFrom', '#repDateTo', '#repRangeError'],
    ['dashboard', '#dashDateFrom', '#dashDateTo', '#dashRangeError'],
    ['enquiries', '#enqFilterFrom', '#enqFilterTo', null],
  ]) {
    await openView(page, view);
    await page.fill(from, '2026-12-31');
    await page.fill(to, '2026-12-01');
    if (inline) {
      await page.waitForSelector(`${inline}:not(.hidden)`);
      assert.match(await page.textContent(inline), /From date is after the To date/);
    } else {
      await page.waitForSelector('.toast.error');
      assert.match(await page.textContent('.toast.error'), /after the "to" date/);
    }
    assert.equal(await page.getAttribute(from, 'aria-invalid'), 'true');
  }
  assert.deepEqual(errors, []);
  await context.close();
});
