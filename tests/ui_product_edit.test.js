// Editing product lines from the UI: the admin drawer and the rep app both add, remove and
// change quantities through PUT /api/enquiries/:id/products.
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

const testDbPath = path.join(__dirname, '..', 'data', `ui-prodedit-${Date.now()}.db`);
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

const COMPANY = 'Line Edit Traders';
let server;
let baseUrl;
let browser;
let rahulToken;
let adminToken;
let enquiryId;
let catalog;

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

  const login = async (identifier, password) => {
    const r = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier, password }),
    });
    return r.json();
  };
  rahulToken = (await login('rahul', 'sales123')).token;
  adminToken = (await login('admin', 'admin123')).token;
  catalog = (await (await fetch(`${baseUrl}/api/products`, { headers: { Authorization: `Bearer ${rahulToken}` } })).json()).products.filter((p) => p.is_active);

  const created = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      exhibition_id: 1,
      company_name: COMPANY,
      contact_name: 'Vivek Shah',
      mobile: '+919898112233',
      products: [
        { product_id: catalog[0].id, quantity: 2 },
        { product_id: catalog[1].id, quantity: 3 },
      ],
    }),
  });
  assert.equal(created.status, 201);
  enquiryId = (await created.json()).enquiry.id;
});

test.after(async () => {
  if (browser) await browser.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.closeDb();
  if (fs.existsSync(testDbPath)) {
    try { fs.unlinkSync(testDbPath); } catch {}
  }
});

const fetchEnquiry = async () => (await (await fetch(`${baseUrl}/api/enquiries/${enquiryId}`, { headers: { Authorization: `Bearer ${adminToken}` } })).json()).enquiry;

test('UI PROD10: admin drawer adds, removes and re-quantifies product lines', async () => {
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(`${baseUrl}/admin`, { waitUntil: 'networkidle' });
  await page.fill('#adminUsername', 'admin');
  await page.fill('#adminPassword', 'admin123');
  await page.click('#adminLoginBtn');
  await page.waitForSelector('#adminWorkspace:not(.hidden)');
  await page.click('.side-link[data-view="enquiries"]');
  await page.waitForSelector('#enquiriesTableBody tr[data-row-id]');
  await page.fill('#enqFilterSearch', COMPANY);
  await page.waitForTimeout(400);
  await page.locator('#enquiriesTableBody tr[data-row-id] td').nth(1).click();
  await page.waitForSelector('#drawerBackdrop.open');
  await page.waitForSelector('#editProductsBtn');

  // Two lines to start with, and a total on screen.
  assert.match(await page.textContent('#drawerProductsTotal'), /5 units/);

  await page.click('#editProductsBtn');
  await page.waitForSelector('#prodLinesForm');
  assert.equal(await page.locator('.prod-line').count(), 2);

  // Change a quantity, remove the second line, add a third product.
  await page.fill('#prodQty0', '7');
  await page.locator('.prod-line-remove').nth(1).click();
  await page.waitForFunction(() => document.querySelectorAll('.prod-line').length === 1);
  const addable = catalog.find((p) => ![catalog[0].id, catalog[1].id].includes(p.id));
  await page.selectOption('#prodAddSelect', String(addable.id));
  await page.fill('#prodAddQty', '4');
  await page.click('#prodAddBtn');
  await page.waitForFunction(() => document.querySelectorAll('.prod-line').length === 2);
  assert.match(await page.textContent('#prodLinesTotal'), /2 products/);

  await page.click('#saveProdLinesBtn');
  await page.waitForSelector('#editProductsBtn');
  const drawerText = await page.textContent('#drawerProductsSection');
  assert.match(drawerText, /Selected Products \(2\)/);
  assert.match(await page.textContent('#drawerProductsTotal'), /11 units/);

  const stored = await fetchEnquiry();
  const byId = new Map(stored.products.map((p) => [Number(p.product_id), Number(p.quantity)]));
  assert.equal(stored.products.length, 2);
  assert.equal(byId.get(Number(catalog[0].id)), 7);
  assert.equal(byId.get(Number(addable.id)), 4);
  assert.equal(byId.has(Number(catalog[1].id)), false, 'the removed line is gone');
  assert.equal(stored.products_total_quantity, 11);
  assert.equal(stored.products_total_value, Number(catalog[0].unit_price) * 7 + Number(addable.unit_price) * 4);

  // The activity log records the change.
  const log = await db.get(
    "SELECT details_json FROM activity_logs WHERE entity_type = 'enquiry' AND entity_id = ? AND action = 'enquiry.products.update' ORDER BY id DESC LIMIT 1",
    [enquiryId],
  );
  assert.ok(log, 'product change is logged');
  assert.equal(JSON.parse(log.details_json).products.to.length, 2);

  // Empty state is refused rather than silently saving nothing.
  await page.click('#editProductsBtn');
  await page.waitForSelector('#prodLinesForm');
  await page.locator('.prod-line-remove').nth(0).click();
  await page.locator('.prod-line-remove').nth(0).click();
  await page.waitForFunction(() => document.querySelectorAll('.prod-line').length === 0);
  await page.click('#saveProdLinesBtn');
  await page.waitForSelector('#prodLinesError:not(.hidden)');
  assert.match(await page.textContent('#prodLinesError'), /at least one product/);
  assert.equal((await fetchEnquiry()).products.length, 2, 'nothing was saved');

  assert.deepEqual(pageErrors, []);
  await context.close();
});

test('UI PROD20: the rep app edits product lines on their own enquiry', async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(`${baseUrl}/app`, { waitUntil: 'networkidle' });
  await page.fill('#loginIdentifier', 'rahul');
  await page.fill('#loginPassword', 'sales123');
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
  await page.click('.pwa-nav-btn[data-tab="history"]');
  await page.waitForSelector('#historyScreenPane:not(.hidden)');
  await page.fill('#historySearchInput', COMPANY);
  await page.waitForSelector('.inspect-my-enq-btn');
  await page.locator('.inspect-my-enq-btn').first().click();
  await page.waitForSelector('#editMyEnqProductsBtn');
  await page.click('#editMyEnqProductsBtn');
  await page.waitForSelector('#repProdForm');
  assert.equal(await page.locator('.rep-prod-line').count(), 2);

  // Stepper, remove, add, save.
  await page.locator('.rep-qty-plus').first().click();
  assert.equal(await page.inputValue('.rep-prod-qty'), '8');
  await page.locator('.rep-prod-remove').nth(1).click();
  await page.waitForFunction(() => document.querySelectorAll('.rep-prod-line').length === 1);
  const addable = catalog.find((p) => ![catalog[0].id, catalog[1].id].includes(p.id));
  await page.selectOption('#repProdAddSelect', String(addable.id));
  await page.fill('#repProdAddQty', '2');
  await page.click('#repProdAddBtn');
  await page.waitForFunction(() => document.querySelectorAll('.rep-prod-line').length === 2);
  await page.click('#saveRepProdBtn');
  await page.waitForFunction(() => /Selected Products|Products on/.test(document.querySelector('#spDetailModalTitle')?.textContent || ''));
  await page.waitForFunction(() => /Products updated/.test(document.querySelector('#toastContainer')?.textContent || ''));

  const stored = await fetchEnquiry();
  const byId = new Map(stored.products.map((p) => [Number(p.product_id), Number(p.quantity)]));
  assert.equal(stored.products.length, 2);
  assert.equal(byId.get(Number(catalog[0].id)), 8);
  assert.equal(byId.get(Number(addable.id)), 2);
  assert.equal(stored.products_total_quantity, 10);

  // Cancel leaves the lines alone.
  await page.click('#editMyEnqProductsBtn');
  await page.waitForSelector('#repProdForm');
  assert.ok(await page.isDisabled('#saveRepProdBtn'), 'Save is off until something changes');
  await page.locator('.rep-qty-plus').first().click();
  await page.waitForFunction(() => !document.querySelector('#saveRepProdBtn').disabled);
  // A changed quantity is an unsaved edit: Cancel asks first.
  await page.click('#cancelRepProdBtn');
  await page.click('.unsaved-layer [data-leave]');
  await page.waitForSelector('#editMyEnqProductsBtn');
  assert.equal((await fetchEnquiry()).products_total_quantity, 10);

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert.equal(overflow, false, 'the editor fits the phone width');
  assert.deepEqual(pageErrors, []);
  await context.close();
});
