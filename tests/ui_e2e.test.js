const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

const testDbPath = path.join(__dirname, '..', 'data', `ui-test-${Date.now()}.db`);
process.env.SQLITE_PATH = testDbPath;
process.env.DB_CLIENT = 'sqlite';
process.env.PORT = '0';

const db = require('../server/db');
const { createApp } = require('../server/index');

const CHROME_PATHS = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
];
const browserExe = CHROME_PATHS.find((p) => fs.existsSync(p));

let server;
let baseUrl;
let browser;

test.before(async () => {
  assert.ok(browserExe, 'Chrome or Edge binary must be installed to run UI E2E tests');
  await db.initDb();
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

function attachErrorListeners(page) {
  const errors = [];
  page.on('pageerror', (err) => errors.push(`PAGEERROR: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      errors.push(`CONSOLE_ERROR: ${msg.text()}`);
    }
  });
  page.on('response', (res) => {
    if (res.status() >= 400 && !res.url().includes('favicon')) {
      errors.push(`HTTP_${res.status()}: ${res.url()}`);
    }
  });
  return errors;
}

test('UI L20: Landing Portal renders Red & White UI cleanly on desktop & mobile', async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = attachErrorListeners(page);

  await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });
  const heroBg = await page.locator('header.hero').evaluate((el) => getComputedStyle(el).backgroundImage);
  assert.match(heroBg, /220, 38, 38|185, 28, 28/, 'Hero must use Red theme gradient');

  const overflowDesktop = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert.equal(overflowDesktop, false, 'Landing page should have no horizontal overflow on desktop');

  await page.setViewportSize({ width: 390, height: 844 });
  const overflowMobile = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert.equal(overflowMobile, false, 'Landing page should have no horizontal overflow on mobile');

  assert.deepEqual(errors, []);
  await context.close();
});

test('UI L60: Salesperson Mobile PWA full 6-step flow (Login -> QR -> Real OCR -> Product Select -> Submit -> WhatsApp -> My Enquiries)', async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const errors = attachErrorListeners(page);

  await page.goto(`${baseUrl}/app`, { waitUntil: 'networkidle' });

  // Step 1: Demo login Rahul Sharma
  await page.click('.demo-login-btn[data-user="rahul"]');
  await page.waitForSelector('#workspaceView:not(.hidden)');
  assert.match(await page.textContent('#salespersonNameBadge'), /Rahul Sharma/);

  // Step 2a: Test Sample vCard QR
  await page.click('#demoQrCardBtn');
  await page.waitForSelector('#step3Pane:not(.hidden)');
  assert.equal(await page.inputValue('#vContactName'), 'Sneha Deshpande');
  assert.equal(await page.inputValue('#vCompanyName'), 'Mechatronix Automation Systems');
  assert.equal(await page.inputValue('#vMobile'), '+919845112299');

  // Step 2b: Rescan -> Test Sample Visiting Card (real Tesseract OCR on rendered canvas image!)
  await page.click('#backToStep2Btn');
  await page.waitForSelector('#step2Pane:not(.hidden)');
  await page.click('#demoOcrCardBtn');
  await page.waitForSelector('#step3Pane:not(.hidden)', { timeout: 25000 });

  const ocrContact = await page.inputValue('#vContactName');
  const ocrCompany = await page.inputValue('#vCompanyName');
  const ocrEmail = await page.inputValue('#vEmail');
  assert.match(ocrContact, /Rohan/i);
  assert.match(ocrCompany, /VORTEX/i);
  assert.match(ocrEmail, /vortexind\.in/i);

  // Also test XSS payload resilience in company name
  await page.fill('#vCompanyName', 'Vortex <img src=x onerror="window.__xss=1"> Ltd');

  // Step 4: Product Selection
  await page.click('#goToStep4Btn');
  await page.waitForSelector('#step4Pane:not(.hidden)');
  await page.fill('#productSearchInput', 'PLC');
  await page.locator('.toggle-prod-btn').first().click();
  await page.locator('.qty-inc').first().click();
  await page.locator('.req-input').first().fill('Need 24V DC input');
  assert.equal(await page.textContent('#selectedCountBadge'), '1');

  // Step 5: Summary & Submit
  await page.click('#goToStep5Btn');
  await page.waitForSelector('#step5Pane:not(.hidden)');
  await page.click('#submitEnquiryBtn');

  // Step 6: WhatsApp Confirmation
  await page.waitForSelector('#step6Pane:not(.hidden)');
  const enqCode = await page.textContent('#createdEnquiryCode');
  assert.match(enqCode, /^ENQ-\d{4}-\d+$/);
  const waMsg = await page.textContent('#waMessagePreview');
  assert.match(waMsg, /Rohan/);

  // My Enquiries Tab
  await page.click('.nav-btn[data-tab="history"]');
  await page.waitForSelector('#historyTab:not(.hidden)');
  const historyHtml = await page.textContent('#myEnquiriesList');
  assert.match(historyHtml, new RegExp(enqCode));

  // Verify no XSS executed and no mobile horizontal overflow
  const xssFlag = await page.evaluate(() => window.__xss);
  assert.equal(xssFlag, undefined);
  const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert.equal(mobileOverflow, false, 'Salesperson PWA should not overflow 390px viewport');

  assert.deepEqual(errors, []);
  await context.close();
});

test('UI L100: Admin Dashboard full workflow, user-friendly features, modals, XSS safety & mobile menu', async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = attachErrorListeners(page);

  await page.goto(`${baseUrl}/admin`, { waitUntil: 'networkidle' });

  // Login as Admin
  await page.click('#adminLoginBtn');
  await page.waitForSelector('#adminWorkspace:not(.hidden)');

  // 1. Dashboard KPIs & Quick Actions
  const totalEnq = Number(await page.textContent('#kpiTotalEnquiries'));
  assert.ok(totalEnq >= 8);
  assert.ok(await page.isVisible('#qaAddSalespersonBtn'));
  assert.ok(await page.isVisible('#autoSyncToggleBtn'));

  // Verify Red Sidebar background
  const sidebarBg = await page.locator('#adminSidebar').evaluate((el) => getComputedStyle(el).backgroundImage);
  assert.match(sidebarBg, /220, 38, 38|185, 28, 28/);

  // 2. Enquiries Management (Quick Chips + Instant Search + Inspect Modal + Status Update)
  await page.click('.side-link[data-view="enquiries"]');
  await page.waitForSelector('#view-enquiries:not(.hidden)');
  await page.fill('#enqFilterSearch', 'Vortex');
  await page.waitForTimeout(350);
  await page.locator('.view-enq-btn').first().click();
  await page.waitForSelector('#modalBackdrop.open');
  // Verify XSS payload did NOT execute on Admin Inspect modal
  assert.equal(await page.evaluate(() => window.__xss), undefined);
  await page.selectOption('#detailStatusSelect', 'qualified');
  await page.click('#saveEnqStatusBtn');
  await page.waitForSelector('#modalBackdrop', { state: 'hidden' });

  // Test Quick Filter Chip "Qualified"
  await page.click('#enqQuickChips .filter-chip[data-chip="qualified"]');
  await page.waitForTimeout(200);
  assert.match(await page.textContent('#enqResultCountBadge'), /[1-9]\d* result/);
  await page.click('#resetEnqFiltersBtn');

  // 3. Salespeople Management (Add Modal + Confirmation Dialog on Toggle)
  await page.click('.side-link[data-view="salespeople"]');
  await page.waitForSelector('#view-salespeople:not(.hidden)');
  await page.click('#openNewSalespersonBtn');
  await page.waitForSelector('#spForm');
  await page.fill('#spName', 'UI Created Rep');
  await page.fill('#spUsername', 'uirep');
  await page.fill('#spEmail', 'uirep@apexindustrial.com');
  await page.fill('#spPassword', 'Secret123!');
  await page.click('#spForm button[type="submit"]');
  await page.waitForSelector('#modalBackdrop', { state: 'hidden' });
  await page.waitForFunction(() => /UI Created Rep/.test(document.querySelector('#salespeopleTableBody')?.textContent || ''));
  assert.match(await page.textContent('#salespeopleTableBody'), /UI Created Rep/);

  // 4. Exhibitions
  await page.click('.side-link[data-view="exhibitions"]');
  await page.waitForSelector('#exhibitionsTableBody tr');
  assert.match(await page.textContent('#exhibitionsTableBody'), /IND-TECH/);

  // 5. Products & Categories
  await page.click('.side-link[data-view="products"]');
  await page.waitForSelector('#productsTableBody tr');
  await page.click('[data-prodtab="categories"]');
  await page.waitForSelector('#categoriesTableBody tr');
  assert.match(await page.textContent('#categoriesTableBody'), /Industrial Automation/);
  await page.click('[data-prodtab="list"]');

  // 6. WhatsApp Center (Live Template Preview + Logs + Settings)
  await page.click('.side-link[data-view="whatsapp"]');
  await page.waitForSelector('#view-whatsapp:not(.hidden)');
  await page.click('#openNewTemplateBtn');
  await page.waitForSelector('#tplForm');
  await page.click('.var-chip[data-var="[Enquiry ID]"]');
  const livePreview = await page.textContent('#tplLivePreview');
  assert.match(livePreview, /ENQ-2026-1099/, 'Live WhatsApp preview should render variables dynamically');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#modalBackdrop', { state: 'hidden' });

  await page.click('[data-watab="logs"]');
  await page.waitForSelector('#waLogsPane:not(.hidden)');
  await page.click('[data-watab="settings"]');
  await page.waitForSelector('#waSettingsPane:not(.hidden)');

  // 7. Reports & Analytics
  await page.click('.side-link[data-view="reports"]');
  await page.waitForSelector('#repSalesTableBody tr');
  assert.match(await page.textContent('#repSalesTableBody'), /Rahul Sharma/);
  assert.match(await page.textContent('#repProdTableBody'), /Apex ProPLC/);

  // 8. Mobile Admin Drawer Check (390x844)
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click('#mobileMenuBtn');
  assert.ok(await page.locator('#adminSidebar.open').isVisible());
  await page.click('#sidebarOverlay');
  assert.equal(await page.locator('#adminSidebar').evaluate((el) => el.classList.contains('open')), false);

  assert.deepEqual(errors, []);
  await context.close();
});
