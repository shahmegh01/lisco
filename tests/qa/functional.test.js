// QA FUNC / FORM: the stall app's capture journey through the browser, its form validation,
// draft recovery, duplicate-submit protection, and that the record really lands in the database.
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./helpers');

let base;
let c;
let browser;

test.before(async () => {
  base = await qa.start();
  c = qa.client(base);
  assert.ok(qa.browserExe, 'Chrome or Edge must be installed for browser tests');
  browser = await qa.launchBrowser();
});
test.after(async () => {
  if (browser) await browser.close();
  await qa.stop();
});

async function signedInApp() {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => { errors.push(`unexpected dialog: ${d.message()}`); d.dismiss(); });
  await page.goto(`${base}/app`, { waitUntil: 'networkidle' });
  await page.fill('#loginIdentifier', 'rahul');
  await page.fill('#loginPassword', qa.SALES_PASSWORD);
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
  return { ctx, page, errors };
}

async function openManualReview(page) {
  await page.click('.pwa-nav-btn[data-tab="capture"]');
  await page.waitForSelector('#stepScanPane:not(.hidden)');
  await page.click('.scan-mode-btn[data-mode="manual"]');
  await page.waitForSelector('#stepReviewPane:not(.hidden)');
}

test('FORM01 stall app sign-in shows errors for wrong and empty credentials', async () => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`${base}/app`, { waitUntil: 'networkidle' });
  await page.click('#loginSubmitBtn');
  assert.ok(await page.locator('#loginForm').isVisible(), 'empty form is not submitted');
  await page.fill('#loginIdentifier', 'rahul');
  await page.fill('#loginPassword', 'wrong-password');
  await page.click('#loginSubmitBtn');
  await page.waitForFunction(() => /invalid login credentials/i.test(document.body.innerText));
  await ctx.close();
});

test('FORM02 visitor review blocks missing, malformed and non-numeric details (QA-004)', async () => {
  const { ctx, page, errors } = await signedInApp();
  await openManualReview(page);
  const stuck = async (label) => {
    await page.click('#goToProductsBtn');
    await page.waitForTimeout(150);
    assert.ok(await page.locator('#stepReviewPane:not(.hidden)').isVisible(), `${label}: stays on review`);
    return (await page.textContent('#reviewValidationAlert')).trim();
  };
  let msg = await stuck('all empty');
  assert.match(msg, /Contact Person Name is required/);
  assert.match(msg, /Mobile Number: This number is required/);
  await page.fill('#vContactName', 'Form Tester');
  await page.fill('#vCompanyName', 'Form Co');
  await page.fill('#vMobile', 'abc');
  msg = await stuck('letters only');
  assert.match(msg, /letters are not allowed/);
  await page.fill('#vMobile', 'call 9876543210 now');
  msg = await stuck('letters and digits');
  assert.match(msg, /letters are not allowed/);
  await page.fill('#vMobile', '12345');
  msg = await stuck('too short');
  assert.match(msg, /digits/);
  await page.fill('#vMobile', '9876543210');
  await page.fill('#vEmail', 'not-an-email');
  msg = await stuck('bad email');
  assert.match(msg, /Email format is invalid/);
  await page.fill('#vEmail', 'tester@example.com');
  await page.click('#goToProductsBtn');
  await page.waitForSelector('#stepProductsPane:not(.hidden)');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('FUNC01 manual capture end to end: draft survives refresh, one submit, saved with the right data', async () => {
  const { ctx, page, errors } = await signedInApp();
  const posts = [];
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith('/api/enquiries')) posts.push(r.url()); });
  await openManualReview(page);
  const mobile = qa.uniqueMobile();
  const company = `E2E Industries ${Date.now()}`;
  await page.fill('#vContactName', 'E2E Visitor 😀 Ünïcödé');
  await page.fill('#vCompanyName', company);
  await page.fill('#vMobile', mobile);
  await page.fill('#vEmail', `e2e${mobile}@example.com`);
  await page.click('#goToProductsBtn');
  await page.waitForSelector('#stepProductsPane:not(.hidden)');

  // Refresh in the middle of the flow: the draft must come back.
  await page.reload({ waitUntil: 'load' }); // not networkidle: the signed-in app keeps a live inbox stream open
  // The address (/app/new) keeps the capture screen open, so the draft is back without a Resume tap.
  assert.equal(new URL(page.url()).pathname, '/app/new');
  await page.waitForSelector('#captureScreenPane:not(.hidden)');
  await page.waitForFunction(() => /E2E Visitor/.test(document.querySelector('#vContactName')?.value || ''));
  if (await page.locator('#stepReviewPane:not(.hidden)').isVisible()) await page.click('#goToProductsBtn');
  await page.waitForSelector('#stepProductsPane:not(.hidden)');

  await page.click('#goToConfirmBtn');
  assert.ok(await page.locator('#stepProductsPane:not(.hidden)').isVisible(), 'cannot continue with no product');
  await page.locator('.toggle-prod-btn').first().click();
  await page.locator('.qty-input').first().fill('-5');
  await page.locator('.qty-input').first().dispatchEvent('change');
  assert.equal(await page.inputValue('.qty-input'), '1', 'negative quantity clamps to 1');
  await page.locator('.qty-input').first().fill('3');
  await page.locator('.qty-input').first().dispatchEvent('change');
  await page.click('#goToConfirmBtn');
  await page.waitForSelector('#stepConfirmPane:not(.hidden)');
  assert.match(await page.textContent('#summaryVisitorBox'), new RegExp(company));

  // Hammer the submit button: exactly one enquiry may be created.
  await page.click('#submitEnquiryBtn');
  await page.click('#submitEnquiryBtn', { force: true }).catch(() => {});
  await page.click('#submitEnquiryBtn', { force: true }).catch(() => {});
  await page.waitForSelector('#stepSuccessPane:not(.hidden)');
  assert.equal(posts.length, 1, 'one POST for three clicks');

  const admin = await c.admin();
  const list = await c.api('GET', `/api/enquiries?search=${encodeURIComponent(company)}`, { token: admin });
  assert.equal(list.body.pagination.total, 1);
  const saved = list.body.enquiries[0];
  assert.equal(saved.contact_name, 'E2E Visitor 😀 Ünïcödé', 'unicode and emoji stored intact');
  assert.equal(saved.mobile, mobile);
  assert.equal(saved.products_total_quantity, 3);
  assert.equal(saved.salesperson_username, 'rahul');
  assert.ok(saved.welcome, 'the welcome message state is reported');
  for (const ch of ['whatsapp', 'email']) {
    assert.ok(!['sent', 'delivered', 'read'].includes(saved.welcome[ch]?.status), `never claims a ${ch} welcome was sent when the channel is not set up`);
  }
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('FUNC02 stored XSS payloads render as text in the admin CRM and the stall app', async () => {
  const rep = await c.rep('rahul');
  const ex = await qa.firstActiveExhibitionFor(c, rep);
  const payload = '<img src=x onerror="window.__xss=1">';
  const r = await c.api('POST', '/api/enquiries', {
    token: rep,
    body: { exhibition_id: ex, company_name: `XSS Co ${payload}`, contact_name: payload, mobile: qa.uniqueMobile(), products: [{ product_id: 1 }] },
  });
  assert.equal(r.status, 201);

  const { ctx, page, errors } = await signedInApp();
  await page.click('.pwa-nav-btn[data-tab="history"]');
  await page.waitForFunction(() => /XSS Co/.test(document.body.innerText));
  assert.equal(await page.evaluate(() => window.__xss), undefined);
  assert.equal(await page.locator('#historyScreenPane img[src="x"]').count(), 0);
  await ctx.close();

  const actx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const ap = await actx.newPage();
  ap.on('dialog', (d) => { errors.push(d.message()); d.dismiss(); });
  await ap.goto(`${base}/admin`, { waitUntil: 'networkidle' });
  await ap.fill('#adminUsername', 'admin');
  await ap.fill('#adminPassword', qa.ADMIN_PASSWORD);
  await ap.click('#adminLoginBtn');
  await ap.waitForSelector('#view-dashboard:not(.hidden)');
  await ap.click('.side-link[data-view="enquiries"]');
  await ap.waitForFunction(() => /XSS Co/.test(document.querySelector('#view-enquiries')?.innerText || ''));
  await ap.locator('#view-enquiries tr:visible', { hasText: 'XSS Co' }).first().click();
  await ap.waitForTimeout(800);
  assert.equal(await ap.evaluate(() => window.__xss), undefined);
  assert.equal(await ap.locator('img[src="x"]').count(), 0);
  assert.deepEqual(errors, []);
  await actx.close();
});

test('FUNC03 admin creates a salesperson through the form, and the policy is shown and enforced', async () => {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await ctx.newPage();
  await page.goto(`${base}/admin`, { waitUntil: 'networkidle' });
  await page.fill('#adminUsername', 'admin');
  await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
  await page.click('#adminLoginBtn');
  await page.waitForSelector('#view-dashboard:not(.hidden)');
  await page.click('.side-link[data-view="salespeople"]');
  await page.click('#openNewSalespersonBtn');
  await page.waitForSelector('#spForm');
  assert.equal(await page.getAttribute('#spPassword', 'minlength'), '10');
  const t = Date.now();
  await page.fill('#spName', 'Form Made Rep');
  await page.fill('#spUsername', `formrep${t}`);
  await page.fill('#spEmail', `formrep${t}@example.com`);
  await page.fill('#spPassword', 'FormRepPass1');
  await page.click('#spSubmitBtn');
  await page.waitForFunction(() => /Salesperson created/.test(document.querySelector('#toastContainer')?.textContent || ''));
  const admin = await c.admin();
  const sps = (await c.api('GET', '/api/salespeople', { token: admin })).body.salespeople;
  assert.ok(sps.some((s) => s.username === `formrep${t}`), 'saved in the database');
  assert.ok(await c.login(`formrep${t}`, 'FormRepPass1'), 'the new account can sign in');
  await ctx.close();
});

test('FUNC04 admin exports download real files', async () => {
  const admin = await c.admin();
  const csv = await fetch(`${base}/api/enquiries/export/csv`, { headers: { Authorization: `Bearer ${admin}` } });
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-disposition'), /attachment; filename="exhibition-enquiries-.*\.csv"/);
  assert.match((await csv.text()).split('\r\n')[0], /^Enquiry ID,Date & Time/);
  for (const u of ['/api/enquiries/export/excel', '/api/reports/export/excel']) {
    const x = await fetch(base + u, { headers: { Authorization: `Bearer ${admin}` } });
    assert.equal(x.status, 200, u);
    const buf = Buffer.from(await x.arrayBuffer());
    assert.equal(buf.subarray(0, 2).toString(), 'PK', `${u} is an xlsx (zip) file`);
  }
});
