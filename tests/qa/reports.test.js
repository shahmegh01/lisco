// QA REPORTS: the Reports page's tabs (each with its own address), period choices, and the clicks
// that open the matching enquiries.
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

const utcDay = (d) => d.toISOString().slice(0, 10);

test('REP01 Reports: tabs have their own address, Back and refresh keep the tab, filters apply at once', async () => {
  if (!qa.browserExe) return;
  // At least one QR-scanned visitor of Rahul's, so the tables and charts have something to open.
  const rep = await c.rep('rahul');
  const ex = await qa.firstActiveExhibitionFor(c, rep);
  const r = await c.api('POST', '/api/enquiries', {
    token: rep,
    body: { exhibition_id: ex, company_name: 'Report Works', contact_name: `Report Visitor ${Date.now()}`, mobile: qa.uniqueMobile(), scan_method: 'qr', products: [{ product_id: 1 }] },
  });
  assert.equal(r.status, 201);

  const browser = await qa.launchBrowser();
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/admin`);
  await page.fill('#adminUsername', 'admin');
  await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
  await page.click('#adminLoginBtn');
  await page.waitForSelector('#adminWorkspace:not(.hidden)');

  // /admin/reports opens the Sales tab and says so in the address.
  await page.goto(`${base}/admin/reports`);
  await page.waitForSelector('#repSalesKpis .kpi-card');
  assert.equal(new URL(page.url()).pathname, '/admin/reports/sales');
  assert.equal(await page.locator('#repSalesKpis .kpi-card').count(), 5, 'Quoted, Won, Invoiced, Received, Due');
  assert.equal(await page.getAttribute('[data-rep-tab="sales"]', 'aria-selected'), 'true');

  // Another tab: new address; Back returns to Sales; refresh stays on the tab.
  await page.click('[data-rep-tab="salespeople"]');
  await page.waitForSelector('#repPanel-salespeople:not(.hidden) #repSalesTableBody tr');
  assert.equal(new URL(page.url()).pathname, '/admin/reports/salespeople');
  assert.match(await page.textContent('#repSalesTableBody'), /Rahul Sharma/);
  assert.ok(await page.isHidden('#repPanel-sales'));
  await page.goBack();
  await page.waitForSelector('#repPanel-sales:not(.hidden)');
  assert.equal(new URL(page.url()).pathname, '/admin/reports/sales');
  await page.goto(`${base}/admin/reports/products`);
  await page.waitForSelector('#repPanel-products:not(.hidden) #repProdTableBody tr');
  assert.equal(await page.getAttribute('[data-rep-tab="products"]', 'aria-selected'), 'true');

  // A period fills the dates and applies at once; editing a date turns it into Custom; Clear resets.
  await page.selectOption('#repPeriod', '7d');
  const today = utcDay(new Date(Date.now() + 330 * 60000)); // today in India (UTC+5:30), as the page uses
  const weekAgo = utcDay(new Date(Date.parse(`${today}T00:00:00Z`) - 6 * 86400000));
  assert.equal(await page.inputValue('#repDateFrom'), weekAgo);
  assert.equal(await page.inputValue('#repDateTo'), today);
  await page.waitForSelector('#repResetBtn:not(.hidden)');
  await page.fill('#repDateFrom', '2020-01-01');
  assert.equal(await page.inputValue('#repPeriod'), 'custom');
  await page.click('#repResetBtn');
  assert.equal(await page.inputValue('#repDateFrom'), '');
  assert.equal(await page.inputValue('#repPeriod'), 'all');
  await page.waitForSelector('#repResetBtn.hidden', { state: 'attached' });

  // A salesperson's row opens their enquiries.
  await page.click('[data-rep-tab="salespeople"]');
  const row = page.locator('#repSalesTableBody tr:has-text("Rahul Sharma")');
  const rahulId = await row.getAttribute('data-row-id');
  await row.click();
  await page.waitForSelector('#view-enquiries:not(.hidden)');
  assert.equal(await page.inputValue('#enqFilterSalesperson'), rahulId);

  // A capture method in the Enquiries tab opens just those enquiries.
  await page.goto(`${base}/admin/reports/enquiries`);
  await page.waitForSelector('#repCaptureChart [data-pick="qr"]');
  await page.click('#repCaptureChart button[data-pick="qr"]');
  await page.waitForSelector('#view-enquiries:not(.hidden)');
  assert.equal(await page.inputValue('#enqFilterScan'), 'qr');
  await page.waitForSelector('#enquiriesTableBody tr');
  const methods = await page.$$eval('#enquiriesTableBody tr', (rows) => rows.length);
  assert.ok(methods >= 1, 'the QR visitor is listed');

  assert.deepEqual(errors, []);
  await browser.close();
});
