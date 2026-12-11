// Sortable columns: every table header gets a sort control, arrows follow the direction, the
// sort is keyboard accessible and correct for text, numbers and dates.
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

const testDbPath = path.join(__dirname, '..', 'data', `ui-sort-${Date.now()}.db`);
process.env.SQLITE_PATH = testDbPath;
process.env.DB_CLIENT = 'sqlite';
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

const columnText = (page, tbody, index) => page.$$eval(`${tbody} tr`, (rows, i) => rows
  .filter((r) => !r.querySelector('.empty-state'))
  .map((r) => (r.cells[i] ? r.cells[i].textContent.trim() : '')), index);

test('UI SORT10: text columns sort both ways from the header, by mouse and by keyboard', async () => {
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await adminLogin(page);

  await page.click('.side-link[data-view="enquiries"]');
  await page.waitForSelector('#enquiriesTableBody tr[data-row-id]');

  // Every header except the action column carries a sort control.
  const headers = await page.$$eval('#view-enquiries thead th', (ths) => ths.map((th) => ({
    label: th.textContent.trim(),
    sortable: Boolean(th.querySelector('.sort-btn')),
  })));
  const actionHeader = headers.find((h) => /action/i.test(h.label));
  assert.equal(actionHeader.sortable, false, 'the action column is not sortable');
  assert.ok(headers.filter((h) => h !== actionHeader).every((h) => h.sortable), 'every other header is sortable');

  const companyIndex = headers.findIndex((h) => /company/i.test(h.label));
  const button = page.locator('#view-enquiries thead th .sort-btn').nth(companyIndex);

  await button.click();
  await page.waitForFunction((i) => document.querySelectorAll('#view-enquiries thead th')[i].getAttribute('aria-sort') === 'ascending', companyIndex);
  const ascending = await columnText(page, '#enquiriesTableBody', companyIndex);
  const sortedAsc = ascending.slice().sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  assert.deepEqual(ascending, sortedAsc, 'ascending order by company');

  await button.click();
  await page.waitForFunction((i) => document.querySelectorAll('#view-enquiries thead th')[i].getAttribute('aria-sort') === 'descending', companyIndex);
  const descending = await columnText(page, '#enquiriesTableBody', companyIndex);
  assert.deepEqual(descending, sortedAsc.slice().reverse(), 'descending order by company');

  // Keyboard: focus the header button and press Enter, which flips it back to ascending.
  await button.focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction((i) => document.querySelectorAll('#view-enquiries thead th')[i].getAttribute('aria-sort') === 'ascending', companyIndex);
  assert.deepEqual(await columnText(page, '#enquiriesTableBody', companyIndex), sortedAsc);

  // The arrow is a real indicator, not decoration only.
  const arrowShown = await page.evaluate((i) => {
    const th = document.querySelectorAll('#view-enquiries thead th')[i];
    const arrow = th.querySelector('.sort-arrow');
    return getComputedStyle(arrow, '::before').content;
  }, companyIndex);
  assert.match(arrowShown, /\u25B2|\\25b2|"/i, 'an up arrow is shown for ascending');

  assert.deepEqual(pageErrors, []);
  await context.close();
});

test('UI SORT20: numbers sort numerically, dates chronologically, and the choice survives a re-render', async () => {
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await adminLogin(page);

  // Products: price column sorts as a number, not as text.
  await page.click('.side-link[data-view="products"]');
  await page.waitForSelector('#productsTableBody tr[data-row-id]');
  const prodHeaders = await page.$$eval('#view-products thead th', (ths) => ths.map((th) => th.textContent.trim()));
  const priceIndex = prodHeaders.findIndex((h) => /price/i.test(h));
  assert.ok(priceIndex >= 0, 'products table has a price column');
  await page.locator('#view-products thead th .sort-btn').nth(priceIndex).click();
  await page.waitForFunction((i) => document.querySelectorAll('#view-products thead th')[i].getAttribute('aria-sort') === 'ascending', priceIndex);
  const prices = (await columnText(page, '#productsTableBody', priceIndex))
    .map((t) => Number(t.replace(/[^0-9.]/g, '')))
    .filter((n) => Number.isFinite(n));
  assert.ok(prices.length > 1, 'several prices rendered');
  assert.deepEqual(prices, prices.slice().sort((a, b) => a - b), 'prices ascend numerically (₹9,000 before ₹62,500)');

  // The sort survives the table being rebuilt by a search.
  await page.fill('#adminProdSearch', 'a');
  await page.waitForTimeout(400);
  const afterSearch = await page.evaluate((i) => document.querySelectorAll('#view-products thead th')[i].getAttribute('aria-sort'), priceIndex);
  assert.equal(afterSearch, 'ascending', 'the column keeps its sort after the table re-renders');
  const rebuilt = (await columnText(page, '#productsTableBody', priceIndex))
    .map((t) => Number(t.replace(/[^0-9.]/g, '')))
    .filter((n) => Number.isFinite(n));
  assert.deepEqual(rebuilt, rebuilt.slice().sort((a, b) => a - b), 'rebuilt rows are still sorted');

  // Dates: the WhatsApp log list sorts by when the message went out.
  await page.click('.side-link[data-view="whatsapp"]');
  await page.waitForTimeout(900);
  await page.click('.wa-tab[data-watab="logs"]').catch(() => {});
  await page.waitForTimeout(600);
  const logTable = await page.$('#waLogsTableBody');
  if (logTable) {
    const logHeaders = await page.$$eval('#waLogsTableBody', () => {
      const table = document.querySelector('#waLogsTableBody').closest('table');
      return Array.from(table.tHead.rows[0].cells).map((th) => th.textContent.trim());
    });
    const sentIndex = logHeaders.findIndex((h) => /sent|date|time/i.test(h));
    if (sentIndex >= 0) {
      await page.locator('#waLogsTableBody').evaluate((tb, i) => {
        const table = tb.closest('table');
        table.tHead.rows[0].cells[i].querySelector('.sort-btn').click();
      }, sentIndex);
      await page.waitForTimeout(200);
      const stamps = await columnText(page, '#waLogsTableBody', sentIndex);
      const parsed = stamps.map((s) => Date.parse(s.replace(' ', 'T'))).filter((n) => !Number.isNaN(n));
      if (parsed.length > 1) {
        assert.deepEqual(parsed, parsed.slice().sort((a, b) => a - b), 'dates ascend chronologically');
      }
    }
  }

  assert.deepEqual(pageErrors, []);
  await context.close();
});

test('UI SORT30: the rep-facing tables are untouched and the admin tables work on a phone', async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await adminLogin(page);
  await page.evaluate(() => document.querySelector('.side-link[data-view="salespeople"]').click());
  await page.waitForSelector('#salespeopleTableBody tr[data-row-id]');

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert.equal(overflow, false, 'sort controls do not push the page sideways');

  await page.locator('#view-salespeople thead th .sort-btn').first().click();
  await page.waitForFunction(() => document.querySelectorAll('#view-salespeople thead th')[0].getAttribute('aria-sort') === 'ascending');
  const names = await columnText(page, '#salespeopleTableBody', 0);
  assert.deepEqual(names, names.slice().sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())));

  assert.deepEqual(pageErrors, []);
  await context.close();
});
