const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

const testDbPath = path.join(__dirname, '..', 'data', `ui-test-${Date.now()}.db`);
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

const SCANS = path.join(__dirname, 'qa', 'scan-benchmark', 'fixtures');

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
  assert.equal(await page.locator('header.hero h1').count(), 1, 'Landing has one h1');
  assert.equal(await page.locator('text=admin123').count(), 0, 'Landing must not publish demo credentials');
  assert.ok(await page.locator('a[href="/app"]').count() >= 1 && await page.locator('a[href="/admin"]').count() >= 1);

  const overflowDesktop = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert.equal(overflowDesktop, false, 'Landing page should have no horizontal overflow on desktop');

  await page.setViewportSize({ width: 390, height: 844 });
  const overflowMobile = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert.equal(overflowMobile, false, 'Landing page should have no horizontal overflow on mobile');

  assert.deepEqual(errors, []);
  await context.close();
});

test('UI L60: Salesperson Mobile PWA 7-screen workflow, provenance badges, draft preservation & multi-viewport responsiveness', async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const errors = attachErrorListeners(page);

  await page.goto(`${baseUrl}/app`, { waitUntil: 'networkidle' });

  // Screen 1: Sign in as Rahul Sharma (demo quick buttons removed)
  assert.equal(await page.locator('.demo-login-btn').count(), 0, 'Demo quick-login buttons must be removed in production hardening');
  await page.fill('#loginIdentifier', 'rahul');
  await page.fill('#loginPassword', 'sales123');
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#workspaceView:not(.hidden)');
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
  assert.match(await page.textContent('#salespersonNameBadge'), /Rahul Sharma/);
  assert.ok(await page.locator('#activeExhibitionSelect option').count() >= 1, 'an exhibition to work at');

  // Screen 2 (Home) -> Screen 3 (Scan)
  await page.click('#startNewEnquiryBtn');
  await page.waitForSelector('#captureScreenPane:not(.hidden)');
  await page.waitForSelector('#stepScanPane:not(.hidden)');

  // Screen 3a: a photo of a vCard QR code -> Screen 4 (Visitor Review)
  await page.click('.scan-mode-btn[data-mode="qr"]');
  await page.setInputFiles('#cardFileInput', path.join(SCANS, 'qr', 'qr-vcard-clean-eccL-p8.png'));
  await page.waitForSelector('#stepReviewPane:not(.hidden)');
  assert.equal(await page.inputValue('#vContactName'), 'Imran Shaikh');
  assert.equal(await page.inputValue('#vCompanyName'), 'Crescent Pumps Corporation');
  assert.equal(await page.inputValue('#vMobile'), '+919920318476');
  // One address box holds the whole address now, including city and pincode.
  const addr = await page.inputValue('#vAddress');
  assert.match(addr, /Mumbai/);
  assert.match(addr, /400093/);
  assert.equal(await page.$('#vCity'), null, 'the separate city box is gone');
  assert.equal(await page.$('#vPincode'), null, 'the separate pincode box is gone');
  // Extracted data must show EXTRACTED badge, never silently VERIFIED
  assert.match(await page.textContent('.prov-group[data-prov-for="contactName"]'), /Extracted/i);

  // Screen 3b: Rescan -> a photo of a visiting card (real Tesseract OCR)
  await page.click('#backToScanBtn');
  await page.waitForSelector('#stepScanPane:not(.hidden)');
  await page.click('.scan-mode-btn[data-mode="ocr"]');
  await page.setInputFiles('#cardFileInput', path.join(SCANS, 'ocr', 'ocr-classic-scan-p0.png'));
  await page.waitForSelector('#stepReviewPane:not(.hidden)', { timeout: 25000 });
  // A rescan keeps what is on the form and lists this card's details: take them all.
  await page.click('#scanDiffResult [data-scan-use-all]');

  const ocrContact = await page.inputValue('#vContactName');
  const ocrCompany = await page.inputValue('#vCompanyName');
  const ocrEmail = await page.inputValue('#vEmail');
  assert.match(ocrContact, /Rohan/i);
  assert.match(ocrCompany, /Sunrise/i);
  assert.match(ocrEmail, /sunrisepolymers\.in/i);
  assert.match(await page.textContent('.prov-group[data-prov-for="contactName"]'), /Extracted/i);

  // Manual edit switches provenance to MANUAL; tapping Verify marks VERIFIED
  await page.fill('#vCompanyName', 'Vortex <img src=x onerror="window.__xss=1"> Ltd');
  assert.match(await page.textContent('.prov-group[data-prov-for="companyName"]'), /Manual/i);
  await page.click('.prov-group[data-prov-for="contactName"] .prov-verify-btn');
  assert.match(await page.textContent('.prov-group[data-prov-for="contactName"]'), /Verified/i);

  // Screen 5: Product Selection
  await page.click('#goToProductsBtn');
  await page.waitForSelector('#stepProductsPane:not(.hidden)');
  await page.fill('#productSearchInput', 'PLC');
  await page.locator('.toggle-prod-btn').first().click();
  await page.locator('.qty-inc').first().click();
  await page.locator('.req-input').first().fill('Need 24V DC input');
  assert.equal(await page.textContent('#selectedCountBadge'), '1');

  // Test Draft Preservation: navigate Back to Visitor Review -> Home -> Resume Draft
  await page.click('#backToReviewBtn');
  await page.waitForSelector('#stepReviewPane:not(.hidden)');
  assert.match(await page.inputValue('#vCompanyName'), /Vortex/);
  await page.click('.pwa-nav-btn[data-tab="home"]');
  await page.waitForSelector('#resumeDraftCard:not(.hidden)');
  await page.click('#resumeDraftBtn');
  await page.waitForSelector('#stepReviewPane:not(.hidden)');
  await page.click('#goToProductsBtn');
  await page.waitForSelector('#stepProductsPane:not(.hidden)');
  assert.equal(await page.textContent('#selectedCountBadge'), '1');

  // Screen 6: Final Review & Idempotent Submit
  await page.click('#goToConfirmBtn');
  await page.waitForSelector('#stepConfirmPane:not(.hidden)');
  assert.match(await page.textContent('#summaryProvenanceBadge'), /1 Verified/);
  await page.click('#submitEnquiryBtn');

  // Success confirmation & welcome status (no channels set up in tests, so never "sent")
  await page.waitForSelector('#stepSuccessPane:not(.hidden)');
  const enqCode = await page.textContent('#createdEnquiryCode');
  assert.match(enqCode, /^ENQ-\d{4}-\d+$/);
  const welcomeText = await page.textContent('#welcomeResult');
  assert.match(welcomeText, /WhatsApp/);
  assert.doesNotMatch(welcomeText, /\bsent to\b/i, 'Never claims a welcome went out');
  assert.ok(await page.isVisible('#navChatsBtn'), 'Chats button in the bottom navigation');
  // Chats opens the built-in inbox, showing only this salesperson's conversations
  await page.click('#navChatsBtn');
  await page.waitForSelector('#chatsScreenPane:not(.hidden) .lx-list');
  assert.equal(await page.locator('#chatsMount .lx-tab').count(), 0, 'Salespeople get no Mine/Unassigned/All tabs');
  await page.click('.pwa-nav-btn[data-tab="history"]');
  await page.waitForSelector('#historyScreenPane:not(.hidden)');
  // New always starts the next visitor at Scan, never back on the last screen.
  await page.click('.pwa-nav-btn[data-tab="capture"]');
  await page.waitForSelector('#stepScanPane:not(.hidden)');

  // Screen 7: My Enquiries Search + Detail Modal
  await page.click('.pwa-nav-btn[data-tab="history"]');
  await page.waitForSelector('#historyScreenPane:not(.hidden)');
  await page.fill('#historySearchInput', enqCode);
  await page.waitForSelector('.inspect-my-enq-btn');
  const historyHtml = await page.textContent('#myEnquiriesList');
  assert.match(historyHtml, new RegExp(enqCode));
  await page.locator('.inspect-my-enq-btn').first().click();
  await page.waitForSelector('#spDetailModalBackdrop.open');
  assert.match(await page.textContent('#spDetailModalTitle'), new RegExp(enqCode));
  await page.click('#spDetailModalClose');

  // Verify no XSS executed and zero horizontal overflow across Android (360px), iPhone (390px), Tablet (768px)
  const xssFlag = await page.evaluate(() => window.__xss);
  assert.equal(xssFlag, undefined);
  for (const [w, h] of [[360, 740], [390, 844], [768, 1024]]) {
    await page.setViewportSize({ width: w, height: h });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(overflow, false, `Salesperson PWA should not overflow ${w}x${h} viewport`);
  }

  assert.deepEqual(errors, []);
  await context.close();
});

test('UI L100: Admin Dashboard full workflow, user-friendly features, modals, XSS safety & mobile menu', async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = attachErrorListeners(page);

  await page.goto(`${baseUrl}/admin`, { waitUntil: 'networkidle' });

  // Login as Admin
  await page.fill('#adminUsername', 'admin');
  await page.fill('#adminPassword', 'admin123');
  await page.click('#adminLoginBtn');
  await page.waitForSelector('#adminWorkspace:not(.hidden)');

  // 1. Dashboard KPIs & Quick Actions (wait for the figures to load, not the placeholder)
  await page.waitForFunction(() => Number(document.querySelector('#kpiTotalEnquiries')?.textContent) > 0);
  const totalEnq = Number(await page.textContent('#kpiTotalEnquiries'));
  assert.ok(totalEnq >= 8);
  assert.ok(await page.isVisible('#qaAddSalespersonBtn'));
  assert.equal(await page.locator('#autoSyncToggleBtn, #refreshCurrentViewBtn').count(), 0);
  assert.ok(await page.isVisible('#kpiCardWelcomeFailed'));
  assert.ok(await page.isVisible('#kpiCardConversations'));

  // The redesigned sidebar is light, with the Conversations group
  const sidebarBg = await page.locator('#adminSidebar').evaluate((el) => getComputedStyle(el).backgroundColor);
  assert.equal(sidebarBg, 'rgb(255, 255, 255)');
  assert.equal(await page.locator('.side-link[data-view="whatsapp"]').count(), 0, 'Old WhatsApp center is gone');

  // 2. Enquiries Management (Quick Chips + Instant Search + Slide-Over Drawer + Follow-up/Note + Status Update)
  await page.click('.side-link[data-view="enquiries"]');
  await page.waitForSelector('#view-enquiries:not(.hidden)');
  await page.fill('#enqFilterSearch', 'Vortex');
  await page.waitForTimeout(350);
  await page.locator('.view-enq-btn').first().click();
  await page.waitForSelector('#drawerBackdrop.open');
  // Verify XSS payload did NOT execute on Admin Drawer
  assert.equal(await page.evaluate(() => window.__xss), undefined);
  // Add a follow-up inside CRM tab of drawer
  await page.click('.drawer-tab[data-dtab="crm"]');
  await page.click('#drawerFollowups [data-fu-add]');
  await page.waitForSelector('.fu-sheet');
  await page.fill('.fu-sheet [data-k="title"]', 'E2E automated follow-up');
  await page.click('.fu-sheet [data-act="save"]');
  await page.waitForSelector('.fu-sheet', { state: 'detached' });
  await page.waitForFunction(() => /E2E automated follow-up/.test(document.querySelector('#drawerBody')?.textContent || ''));
  await page.click('.drawer-tab[data-dtab="overview"]');
  await page.selectOption('#detailStatusSelect', 'qualified');
  await page.click('#saveEnqStatusBtn');
  // The drawer stays open after a status save (with a toast), so it is closed by hand.
  await page.waitForFunction(() => /status updated/i.test(document.getElementById('toastContainer')?.textContent || ''));
  await page.click('#drawerCloseBtn');
  await page.waitForSelector('#drawerBackdrop', { state: 'hidden' });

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

  // 6. Sidebar: Sales and Conversations groups open by default; Settings is one link with its own menu
  assert.equal(await page.locator('#navConvGroup .side-group-toggle').getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('#navSalesGroup .side-group-toggle').getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('.sidebar .side-link[data-view="integrations"]').count(), 0, 'Channels lives inside Settings');
  await page.click('.side-link[data-view="settings"]');
  await page.click('[data-subnav-view="integrations"]');
  await page.waitForSelector('#view-integrations:not(.hidden)');
  assert.equal(new URL(page.url()).pathname, '/admin/settings/channels');
  await page.waitForFunction(() => (document.querySelector('#waStatusBadge')?.textContent || '') === 'Not set up');
  assert.equal(await page.textContent('#emailStatusBadge'), 'Not set up');
  await page.click('.side-link[data-view="inbox"][data-channel="whatsapp"]');
  await page.waitForSelector('#view-inbox:not(.hidden) .lx-list');
  assert.equal(await page.textContent('#pageTitle'), 'WhatsApp');
  assert.equal(await page.locator('#inboxMount .lx-tab').count(), 3, 'Admin gets Mine / Unassigned / All');
  assert.ok(await page.locator('.side-link[data-view="inbox"][data-channel="whatsapp"].active').count());
  // Templates: one sidebar link, then the page's own menu.
  assert.equal(await page.locator('.sidebar .side-link[data-view="email-templates"]').count(), 0, 'Email templates live under Templates');
  await page.click('.side-link[data-view="templates"]');
  await page.click('[data-subnav-view="email-templates"]');
  await page.waitForFunction(() => /Standard welcome email/.test(document.querySelector('#etTableBody').textContent));
  assert.equal(await page.locator('.side-link[data-view="canned"]').count(), 0, 'Saved replies live inside Settings');
  await page.click('.side-link[data-view="settings"]');
  await page.click('[data-subnav-view="canned"]');
  await page.waitForFunction(() => /hot/.test(document.querySelector('#labelTableBody').textContent));
  assert.ok(await page.isVisible('#savedRepliesSection'));
  assert.equal(await page.locator('#setWaAutoSend').count(), 0, 'No company-wide welcome switch');
  assert.equal(await page.locator('.side-link[data-view="notifications"]').count(), 0, 'No Notifications page in the admin');
  // Collapsing a group hides its links; the open page keeps the group marked
  await page.click('#navConvGroup .side-group-toggle');
  assert.equal(await page.isVisible('.side-link[data-view="inbox"][data-channel="email"]'), false);
  assert.ok(await page.isVisible('.side-link[data-view="settings"]'), 'Settings stays reachable with Conversations folded');
  await page.click('#navConvGroup .side-group-toggle');
  // Old addresses still land on the right page
  await page.goto(`${baseUrl}/admin/billing`);
  await page.waitForSelector('#view-billing:not(.hidden)');
  await page.click('.side-link[data-view="dashboard"]');

  // 7. Reports & Analytics
  await page.click('.side-link[data-view="reports"]');
  await page.waitForSelector('#repSalesKpis .kpi-card');
  await page.click('[data-rep-tab="salespeople"]');
  await page.waitForSelector('#repSalesTableBody tr');
  assert.match(await page.textContent('#repSalesTableBody'), /Rahul Sharma/);
  await page.click('[data-rep-tab="products"]');
  await page.waitForSelector('#repProdTableBody tr');
  assert.match(await page.textContent('#repProdTableBody'), /Apex ProPLC/);

  // 8. Mobile Admin Drawer Check (390x844)
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click('#mobileMenuBtn');
  assert.ok(await page.locator('#adminSidebar.open').isVisible());
  await page.click('#sidebarOverlay', { position: { x: 340, y: 300 } });
  assert.equal(await page.locator('#adminSidebar').evaluate((el) => el.classList.contains('open')), false);

  assert.deepEqual(errors, []);
  await context.close();
});
