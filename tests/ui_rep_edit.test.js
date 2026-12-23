// Rep-side enquiry edit flow: a salesperson can correct their own enquiry from the phone app,
// with the same validation the API enforces, and the list reflects the change afterwards.
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

const testDbPath = path.join(__dirname, '..', 'data', `ui-repedit-${Date.now()}.db`);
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
let token;
let enquiryId;
let enquiryCode;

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

  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: 'rahul', password: 'sales123' }),
  });
  ({ token } = await login.json());
  const created = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      exhibition_id: 1,
      company_name: 'Typo Metalworks',
      contact_name: 'Sunil Rao',
      mobile: '+919811223344',
      email: 'sunil@typo.example',
      address: 'Plot 12, Peenya Industrial Area, Bengaluru 560058',
      products: [{ product_id: 1, quantity: 3 }],
    }),
  });
  assert.equal(created.status, 201);
  const body = await created.json();
  enquiryId = body.enquiry.id;
  enquiryCode = body.enquiry.enquiry_code;
});

test.after(async () => {
  if (browser) await browser.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.closeDb();
  if (fs.existsSync(testDbPath)) {
    try { fs.unlinkSync(testDbPath); } catch {}
  }
});

test('UI REP10: a rep can correct their own enquiry from the phone app', async () => {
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
  await page.fill('#historySearchInput', enquiryCode);
  await page.waitForSelector('.inspect-my-enq-btn');
  await page.locator('.inspect-my-enq-btn').first().click();
  await page.waitForSelector('#spDetailModalBackdrop.open');
  await page.waitForSelector('#editMyEnqBtn');

  // The form opens with the saved values.
  await page.click('#editMyEnqBtn');
  await page.waitForSelector('#editEnqForm');
  assert.equal(await page.inputValue('#ed_company_name'), 'Typo Metalworks');
  assert.equal(await page.inputValue('#ed_mobile'), '+919811223344');
  // The address is one field now; the old city box is gone from the edit sheet too.
  assert.match(await page.inputValue('#ed_address'), /Pune|Peenya|Plot/i);
  assert.equal(await page.$('#ed_city'), null);

  // Required field cleared: blocked with an inline message and aria-invalid, nothing sent.
  await page.fill('#ed_company_name', '   ');
  await page.click('#saveEnqEditsBtn');
  await page.waitForSelector('#err_company_name:not(.hidden)');
  assert.match(await page.textContent('#err_company_name'), /required/i);
  assert.equal(await page.getAttribute('#ed_company_name', 'aria-invalid'), 'true');
  assert.equal(await page.locator('#editEnqForm').count(), 1, 'stays on the form when validation fails');

  // Bad phone and bad email are caught before the request.
  await page.fill('#ed_company_name', 'Typo Metalworks Pvt Ltd');
  await page.fill('#ed_mobile', '12');
  await page.fill('#ed_email', 'not-an-email');
  await page.click('#saveEnqEditsBtn');
  await page.waitForSelector('#err_mobile:not(.hidden)');
  await page.waitForSelector('#err_email:not(.hidden)');
  assert.match(await page.textContent('#err_mobile'), /7 to 15/);

  // Correct values save, the sheet shows the new data and the list updates.
  await page.fill('#ed_mobile', '+919811223355');
  await page.fill('#ed_email', 'sunil.rao@typometal.example');
  await page.fill('#ed_notes', 'Correction from the rep: gate pass issued.');
  await page.click('#saveEnqEditsBtn');
  await page.waitForFunction(() => /Typo Metalworks Pvt Ltd/.test(document.querySelector('#spDetailModalBody')?.textContent || ''));
  assert.match(await page.textContent('#spDetailModalTitle'), new RegExp(enquiryCode));
  assert.match(await page.textContent('#spDetailModalBody'), /Correction from the rep/);
  assert.match(await page.textContent('#toastContainer'), /Enquiry updated/);

  await page.click('#spDetailModalClose');
  await page.waitForSelector('#spDetailModalBackdrop', { state: 'hidden' });
  await page.fill('#historySearchInput', enquiryCode);
  await page.waitForFunction(() => /Typo Metalworks Pvt Ltd/.test(document.querySelector('#myEnquiriesList')?.textContent || ''));

  // The change is really stored, and the edit is logged.
  const stored = await (await fetch(`${baseUrl}/api/enquiries/${enquiryId}`, { headers: { Authorization: `Bearer ${token}` } })).json();
  assert.equal(stored.enquiry.company_name, 'Typo Metalworks Pvt Ltd');
  assert.equal(stored.enquiry.mobile, '+919811223355');
  assert.equal(stored.enquiry.email, 'sunil.rao@typometal.example');
  assert.match(stored.enquiry.notes, /Correction from the rep/);

  const log = await db.get(
    "SELECT details_json FROM activity_logs WHERE entity_type = 'enquiry' AND entity_id = ? AND action = 'enquiry.update' ORDER BY id DESC LIMIT 1",
    [enquiryId],
  );
  assert.ok(log, 'edit is written to the activity log');
  const details = JSON.parse(log.details_json);
  assert.equal(details.company_name.to, 'Typo Metalworks Pvt Ltd');

  // Cancel leaves the record untouched.
  await page.locator('.inspect-my-enq-btn').first().click();
  await page.waitForSelector('#editMyEnqBtn');
  await page.click('#editMyEnqBtn');
  await page.waitForSelector('#editEnqForm');
  await page.fill('#ed_company_name', 'Should Not Persist');
  await page.click('#cancelEnqEditsBtn');
  // Throwing away typed changes asks first; Leave discards them.
  await page.waitForSelector('.unsaved-card');
  await page.click('.unsaved-card [data-leave]');
  await page.waitForFunction(() => /Typo Metalworks Pvt Ltd/.test(document.querySelector('#spDetailModalBody')?.textContent || ''));
  const afterCancel = await (await fetch(`${baseUrl}/api/enquiries/${enquiryId}`, { headers: { Authorization: `Bearer ${token}` } })).json();
  assert.equal(afterCancel.enquiry.company_name, 'Typo Metalworks Pvt Ltd');

  assert.deepEqual(pageErrors, []);
  await context.close();
});
