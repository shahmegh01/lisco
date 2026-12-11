// Admin tables: a cell holding a long list must stay short ("+N more"), the row must open its record
// on click and on Enter, and the action buttons inside the row must keep working without fighting
// the row click. Covers enquiries (products), salespeople (exhibitions) and the products table.
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

const testDbPath = path.join(__dirname, '..', 'data', `ui-tables-${Date.now()}.db`);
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

const BIG_COMPANY = 'Volume Test Industries';
let PRODUCT_COUNT = 9;

let server;
let baseUrl;
let browser;

test.before(async () => {
  assert.ok(browserExe, 'Chrome or Edge binary must be installed to run UI tests');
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

  // An enquiry carrying a realistic long product list.
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: 'rahul', password: 'sales123' }),
  });
  const { token } = await login.json();
  const productsRes = await fetch(`${baseUrl}/api/products`, { headers: { Authorization: `Bearer ${token}` } });
  const { products } = await productsRes.json();
  PRODUCT_COUNT = Math.min(9, products.length);
  assert.ok(PRODUCT_COUNT >= 7, `seed catalog needs at least 7 products, found ${products.length}`);
  const picked = products.slice(0, PRODUCT_COUNT).map((p, i) => ({ product_id: p.id, quantity: i + 1 }));
  const created = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      exhibition_id: 1,
      company_name: BIG_COMPANY,
      contact_name: 'Kavita Raman',
      mobile: '+919800112233',
      products: picked,
    }),
  });
  assert.equal(created.status, 201);
});

test.after(async () => {
  if (browser) await browser.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.closeDb();
  if (fs.existsSync(testDbPath)) {
    try { fs.unlinkSync(testDbPath); } catch {}
  }
});

async function adminLogin(page) {
  await page.goto(`${baseUrl}/admin`, { waitUntil: 'networkidle' });
  await page.fill('#adminUsername', 'admin');
  await page.fill('#adminPassword', 'admin123');
  await page.click('#adminLoginBtn');
  await page.waitForSelector('#adminWorkspace:not(.hidden)');
}

test('UI TBL10: long product lists stay short in the enquiries table and open the full list in the drawer', async () => {
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await adminLogin(page);

  await page.click('.side-link[data-view="enquiries"]');
  await page.waitForSelector('#view-enquiries:not(.hidden)');
  await page.fill('#enqFilterSearch', 'Volume Test');
  await page.waitForTimeout(400);
  await page.waitForSelector('#enquiriesTableBody tr[data-row-id]');

  const row = page.locator('#enquiriesTableBody tr[data-row-id]').first();
  const rowInfo = await row.evaluate((tr) => ({
    height: Math.round(tr.getBoundingClientRect().height),
    text: tr.textContent,
    chips: tr.querySelectorAll('.cell-chip').length,
    more: tr.querySelector('.cell-more')?.textContent || '',
  }));
  assert.match(rowInfo.text, /Volume Test Industries/);
  assert.ok(rowInfo.height <= 130, `row stays compact with ${PRODUCT_COUNT} products (was ${rowInfo.height}px)`);
  assert.ok(rowInfo.chips <= 2, `row shows at most 2 product chips, got ${rowInfo.chips}`);
  assert.match(rowInfo.more, new RegExp(`\\+${PRODUCT_COUNT - rowInfo.chips} more`), 'row summarises the hidden products');

  // Every row in the table keeps a similar height, so a long cell cannot stretch one row.
  const heights = await page.$$eval('#enquiriesTableBody tr[data-row-id]', (rows) => rows.map((r) => Math.round(r.getBoundingClientRect().height)));
  assert.ok(Math.max(...heights) - Math.min(...heights) <= 40, `row heights stay even: ${heights.join(',')}`);

  // Clicking anywhere in the row opens the drawer.
  await row.locator('td').nth(1).click();
  await page.waitForSelector('#drawerBackdrop.open');
  const drawerText = await page.textContent('#drawerBody');
  assert.match(drawerText, new RegExp(`Selected Products \\(${PRODUCT_COUNT}\\)`), 'drawer names the full product count');
  for (let i = 1; i <= PRODUCT_COUNT; i += 1) {
    assert.match(drawerText, new RegExp(`Qty: ${i}\\b`), `drawer lists product with quantity ${i}`);
  }
  await page.click('#drawerCloseBtn');
  await page.waitForSelector('#drawerBackdrop', { state: 'hidden' });

  // Keyboard: focus the row and press Enter.
  await row.focus();
  await page.keyboard.press('Enter');
  await page.waitForSelector('#drawerBackdrop.open');
  await page.click('#drawerCloseBtn');
  await page.waitForSelector('#drawerBackdrop', { state: 'hidden' });

  // The Inspect button inside the row still works and does not double-open the drawer.
  await row.locator('.view-enq-btn').click();
  await page.waitForSelector('#drawerBackdrop.open');
  await page.waitForTimeout(200);
  assert.equal(await page.locator('#drawerBackdrop.open').count(), 1, 'drawer opens once');
  await page.click('#drawerCloseBtn');
  await page.waitForSelector('#drawerBackdrop', { state: 'hidden' });

  assert.deepEqual(pageErrors, []);
  await context.close();
});

test('UI TBL20: salespeople and products tables open records from the row and keep long cells short', async () => {
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await adminLogin(page);

  // Salespeople: click the row, then close and open the same record with the keyboard.
  await page.click('.side-link[data-view="salespeople"]');
  await page.waitForSelector('#salespeopleTableBody tr[data-row-id]');
  const spRow = page.locator('#salespeopleTableBody tr[data-row-id]').first();
  await spRow.locator('td').nth(0).click();
  await page.waitForSelector('#drawerBackdrop.open');
  assert.match(await page.textContent('#drawerBody'), /Assigned Exhibitions/i);
  await page.click('#drawerCloseBtn');
  await page.waitForSelector('#drawerBackdrop', { state: 'hidden' });
  await spRow.focus();
  await page.keyboard.press('Enter');
  await page.waitForSelector('#drawerBackdrop.open');
  await page.click('#drawerCloseBtn');
  await page.waitForSelector('#drawerBackdrop', { state: 'hidden' });

  // Products: the row opens a read-only drawer; the Edit button inside the row still opens the form.
  await page.click('.side-link[data-view="products"]');
  await page.waitForSelector('#productsTableBody tr[data-row-id]');
  const prodRow = page.locator('#productsTableBody tr[data-row-id]').first();
  await prodRow.locator('td').nth(0).click();
  await page.waitForSelector('#drawerBackdrop.open');
  assert.match(await page.textContent('#drawerBody'), /SKU/i);
  await page.click('#drawerCloseBtn');
  await page.waitForSelector('#drawerBackdrop', { state: 'hidden' });
  await prodRow.locator('button').first().click();
  await page.waitForSelector('#prodForm', { timeout: 5000 });
  assert.equal(await page.locator('#drawerBackdrop.open').count(), 0, 'row click does not fire when a button in the row is used');

  assert.deepEqual(pageErrors, []);
  await context.close();
});

test('UI TBL30: enquiries table stays usable on a phone viewport', async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await adminLogin(page);

  await page.evaluate(() => {
    document.querySelector('.side-link[data-view="enquiries"]').click();
  });
  await page.waitForSelector('#view-enquiries:not(.hidden)');
  await page.waitForSelector('#enquiriesTableBody tr[data-row-id]');

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert.equal(overflow, false, 'page itself does not scroll sideways; only the table wrapper does');

  const row = page.locator('#enquiriesTableBody tr[data-row-id]').first();
  await row.locator('td').nth(1).click();
  await page.waitForSelector('#drawerBackdrop.open');
  const box = await page.locator('#drawerBackdrop.open').evaluate((el) => {
    const rect = el.querySelector('.drawer, .drawer-panel, aside, section')?.getBoundingClientRect();
    return rect ? { width: Math.round(rect.width), height: Math.round(rect.height) } : null;
  });
  if (box) assert.ok(box.width <= 390, `drawer fits the phone width (${box.width}px)`);
  assert.match(await page.textContent('#drawerBody'), /Selected Products/);

  assert.deepEqual(pageErrors, []);
  await context.close();
});
