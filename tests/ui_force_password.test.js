// First sign-in on a fresh install: the app asks for a new password before letting anyone in.
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

const testDbPath = path.join(__dirname, '..', 'data', `ui-forcepw-${Date.now()}.db`);
process.env.SQLITE_PATH = testDbPath;
process.env.DB_CLIENT = 'sqlite';
process.env.PORT = '0';
// No INITIAL_*_PASSWORD here: this file exercises a real first run.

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
let credentials;

test.before(async () => {
  assert.ok(browserExe, 'Chrome or Edge binary must be installed to run UI tests');
  const seeded = await db.initDb({ seed: true });
  credentials = seeded.credentials;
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

test('UI PW10: admin is asked for a new password on the first sign-in and gets in afterwards', async () => {
  const admin = credentials.find((c) => c.username === 'admin');
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(`${baseUrl}/admin`, { waitUntil: 'networkidle' });
  await page.fill('#adminUsername', 'admin');
  await page.fill('#adminPassword', admin.password);
  await page.click('#adminLoginBtn');
  await page.waitForSelector('#forcePasswordOverlay.open');
  assert.equal(await page.isVisible('#adminWorkspace'), false, 'the dashboard stays closed until the password is set');

  // Mismatch and short passwords are caught before the request.
  await page.fill('#forcePwCurrent', admin.password);
  await page.fill('#forcePwNew', 'short');
  await page.fill('#forcePwConfirm', 'short');
  await page.click('#forcePwSubmit');
  await page.waitForSelector('#forcePwError:not(.hidden)');
  assert.match(await page.textContent('#forcePwError'), /at least 10 characters/);

  await page.fill('#forcePwNew', 'StallPass2026x');
  await page.fill('#forcePwConfirm', 'StallPass2026y');
  await page.click('#forcePwSubmit');
  await page.waitForSelector('#forcePwError:not(.hidden)');
  assert.match(await page.textContent('#forcePwError'), /do not match/);

  await page.fill('#forcePwConfirm', 'StallPass2026x');
  await page.click('#forcePwSubmit');
  await page.waitForSelector('#adminWorkspace:not(.hidden)', { timeout: 10000 });
  assert.equal(await page.locator('#forcePasswordOverlay.open').count(), 0);
  assert.match(await page.textContent('#toastContainer'), /Password updated/);

  // The new password is the one that works from now on.
  const relogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: 'admin', password: admin.password }),
  });
  assert.equal(relogin.status, 401, 'the generated password stops working');

  assert.deepEqual(pageErrors, []);
  await context.close();
});

test('UI PW20: a rep sees the same prompt in the phone app', async () => {
  const rep = credentials.find((c) => c.username === 'rahul');
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(`${baseUrl}/app`, { waitUntil: 'networkidle' });
  await page.fill('#loginIdentifier', 'rahul');
  await page.fill('#loginPassword', rep.password);
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#forcePasswordOverlay.open');
  assert.equal(await page.isVisible('#homeScreenPane'), false);

  await page.fill('#forcePwCurrent', rep.password);
  await page.fill('#forcePwNew', 'RepPass2026zz');
  await page.fill('#forcePwConfirm', 'RepPass2026zz');
  await page.click('#forcePwSubmit');
  await page.waitForSelector('#homeScreenPane:not(.hidden)', { timeout: 10000 });
  assert.match(await page.textContent('#salespersonNameBadge'), /Rahul Sharma/);

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert.equal(overflow, false, 'the prompt fits a phone');
  assert.deepEqual(pageErrors, []);
  await context.close();
});
