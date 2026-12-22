const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { chromium } = require('playwright-core');

const testDbPath = path.join(__dirname, '..', 'data', `p3-qa-${Date.now()}.db`);
process.env.SQLITE_PATH = testDbPath;
process.env.DB_CLIENT = 'sqlite';
// Tests choose the first password; a real first run generates a random one.
process.env.INITIAL_ADMIN_PASSWORD = 'admin123';
process.env.INITIAL_SALES_PASSWORD = 'sales123';
process.env.PORT = '0';

const { parseRawText, detectQrFormat } = require('../server/utils/cardParser');
const { crawlQrUrl } = require('../server/utils/urlCrawler');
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
let adminToken;
let rahulToken;
let priyaToken;
let arjunToken;

test.before(async () => {
  assert.ok(browserExe, 'Chrome or Edge binary required for P3 OCR canvas generation & browser QA checks');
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

  adminToken = (await login('admin', 'admin123')).token;
  rahulToken = (await login('rahul', 'sales123')).token;
  priyaToken = (await login('priya', 'sales123')).token;
  arjunToken = (await login('arjun', 'sales123')).token;
});

test.after(async () => {
  if (browser) await browser.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.closeDb();
  if (fs.existsSync(testDbPath)) {
    try { fs.unlinkSync(testDbPath); } catch {}
  }
});

async function renderCardPngBuffer(cardSpec) {
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 600 } });
  const page = await ctx.newPage();
  const dataUrl = await page.evaluate((spec) => {
    const c = document.createElement('canvas');
    c.width = spec.width || 960;
    c.height = spec.height || 540;
    const g = c.getContext('2d');
    g.fillStyle = spec.bg || '#FFFFFF';
    g.fillRect(0, 0, c.width, c.height);

    if (spec.angleRad) {
      g.translate(c.width / 2, c.height / 2);
      g.rotate(spec.angleRad);
      g.translate(-c.width / 2, -c.height / 2);
    }

    if (spec.accent !== false) {
      g.fillStyle = '#B91C1C';
      g.fillRect(0, 0, 24, c.height);
    }

    spec.lines.forEach((line) => {
      g.fillStyle = line.color || '#0F172A';
      g.font = line.font || '26px Arial';
      g.fillText(line.text, line.x || 56, line.y);
    });

    if (spec.noiseDots) {
      g.fillStyle = 'rgba(148, 163, 184, 0.45)';
      for (let i = 0; i < spec.noiseDots; i++) {
        g.fillRect((i * 73) % c.width, (i * 41) % c.height, 3, 2);
      }
    }
    return c.toDataURL('image/png');
  }, cardSpec);
  await ctx.close();
  return Buffer.from(dataUrl.split(',')[1], 'base64');
}

test('P3-1: OCR Labeled Corpus Benchmark & File Failure Boundary Checks (Module F)', async () => {
  const corpus = [
    {
      label: 'Standard horizontal crisp layout',
      expected: {
        companyName: 'Vortex Precision Industries Pvt Ltd',
        contactName: 'Rohan Kulkarni',
        mobile: '+919820554321',
        email: 'rohan.kulkarni@vortexind.in',
        website: 'www.vortexind.in',
        address: 'Pune',
      },
      spec: {
        lines: [
          { text: 'VORTEX PRECISION INDUSTRIES PVT LTD', font: 'bold 34px Arial', y: 90 },
          { text: 'Rohan Kulkarni', font: 'bold 30px Arial', color: '#B91C1C', y: 175 },
          { text: 'Head of Procurement', font: '24px Arial', color: '#334155', y: 215 },
          { text: 'Mobile: +91 9820554321', y: 295 },
          { text: 'Email: rohan.kulkarni@vortexind.in', y: 340 },
          { text: 'Web: www.vortexind.in', y: 385 },
          { text: 'Plot 44, Chakan MIDC Phase 2, Pune 410501', y: 440 },
        ],
      },
    },
    {
      label: 'Executive layout with multi-line NCR address',
      expected: {
        companyName: 'Aether Robotics Systems Ltd',
        contactName: 'Ananya Verma',
        mobile: '+919811445566',
        email: 'ananya@aetherrobotics.in',
        website: 'aetherrobotics.in',
        address: 'Gurugram',
      },
      spec: {
        lines: [
          { text: 'AETHER ROBOTICS SYSTEMS LTD', font: 'bold 34px Arial', y: 90 },
          { text: 'Ananya Verma', font: 'bold 30px Arial', y: 170 },
          { text: 'Managing Director', font: '24px Arial', color: '#475569', y: 210 },
          { text: 'Phone: +91 9811445566', y: 285 },
          { text: 'Email: ananya@aetherrobotics.in', y: 330 },
          { text: 'https://aetherrobotics.in', y: 375 },
          { text: 'Plot 19, Sector 18 Industrial Area', y: 430 },
          { text: 'Gurugram, Haryana 122015', y: 468 },
        ],
      },
    },
    {
      label: 'Person-first reversed hierarchy layout',
      expected: {
        companyName: 'Kaveri Industrial Drives Pvt Ltd',
        contactName: 'Vikram Narayan',
        mobile: '+919444112233',
        email: 'vikram@kaveridrives.com',
        website: 'kaveridrives.com',
        address: 'Chennai',
      },
      spec: {
        lines: [
          { text: 'Vikram Narayan', font: 'bold 34px Arial', y: 95 },
          { text: 'Principal Engineer', font: '24px Arial', color: '#475569', y: 138 },
          { text: 'Kaveri Industrial Drives Pvt Ltd', font: 'bold 30px Arial', color: '#B91C1C', y: 215 },
          { text: 'M: +91 9444112233', y: 295 },
          { text: 'E: vikram@kaveridrives.com', y: 340 },
          { text: 'www.kaveridrives.com', y: 385 },
          { text: 'Guindy Industrial Estate, Chennai 600032', y: 445 },
        ],
      },
    },
    {
      label: 'Multiple phones & emails card',
      expected: {
        companyName: 'Zenith Controls LLP',
        contactName: 'Priya Sethi',
        mobile: '+919898776655',
        email: 'priya@zenithcontrols.in',
        website: 'zenithcontrols.in',
        address: 'Ahmedabad',
      },
      spec: {
        lines: [
          { text: 'Zenith Controls LLP', font: 'bold 34px Arial', y: 88 },
          { text: 'Priya Sethi', font: 'bold 30px Arial', y: 165 },
          { text: 'VP Sales', font: '24px Arial', y: 205 },
          { text: 'Mob: +91 9898776655 | Tel: 079-25891234', y: 280 },
          { text: 'priya@zenithcontrols.in | sales@zenithcontrols.in', y: 325 },
          { text: 'Web: zenithcontrols.in', y: 370 },
          { text: 'Phase 3, GIDC Vatva, Ahmedabad 382445', y: 430 },
        ],
      },
    },
    {
      label: 'Degraded low-contrast tilted 4deg noisy card',
      expected: {
        companyName: 'Apex Valves Ltd',
        contactName: 'Kiran Patel',
        mobile: '+919825998877',
        email: 'kiran@apexvalves.in',
        website: 'apexvalves.in',
        address: 'Pune',
      },
      spec: {
        bg: '#E2E8F0',
        angleRad: 0.07,
        noiseDots: 320,
        lines: [
          { text: 'Apex Valves Ltd', font: 'bold 32px Arial', color: '#334155', y: 95 },
          { text: 'Kiran Patel', font: 'bold 28px Arial', color: '#475569', y: 175 },
          { text: 'Director', font: '22px Arial', color: '#64748B', y: 215 },
          { text: '+91 9825998877', color: '#334155', y: 290 },
          { text: 'kiran@apexvalves.in', color: '#334155', y: 335 },
          { text: 'www.apexvalves.in', color: '#334155', y: 380 },
          { text: 'Bhosari MIDC, Pune 411026', color: '#334155', y: 435 },
        ],
      },
    },
  ];

  const fieldStats = {
    contactName: { hit: 0, total: corpus.length },
    companyName: { hit: 0, total: corpus.length },
    mobile: { hit: 0, total: corpus.length },
    email: { hit: 0, total: corpus.length },
    website: { hit: 0, total: corpus.length },
    address: { hit: 0, total: corpus.length },
  };
  const cardReports = [];

  for (const sample of corpus) {
    const pngBuf = await renderCardPngBuffer(sample.spec);
    const form = new FormData();
    form.append('cardImage', new Blob([pngBuf], { type: 'image/png' }), 'card.png');

    const t0 = performance.now();
    const res = await fetch(`${baseUrl}/api/scan/ocr-image`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rahulToken}` },
      body: form,
    });
    const elapsedMs = Math.round(performance.now() - t0);
    assert.equal(res.status, 200);
    const data = await res.json();
    const f = data.fields || {};

    // Never auto-verified!
    for (const k of Object.keys(data.fieldSources || {})) {
      assert.equal(data.fieldSources[k], 'extracted');
    }

    const norm = (v) => String(v || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const digits = (v) => String(v || '').replace(/\D/g, '').slice(-10);

    const matched = {
      contactName: norm(f.contactName).includes(norm(sample.expected.contactName).split(' ')[0]),
      companyName: norm(f.companyName).includes(norm(sample.expected.companyName).split(' ')[0]),
      mobile: digits(f.mobile) === digits(sample.expected.mobile),
      email: norm(f.email) === norm(sample.expected.email),
      website: norm(f.website).includes(norm(sample.expected.website).replace(/^www\./, '')),
      address: norm(f.address).includes(norm(sample.expected.address)),
    };

    for (const key of Object.keys(matched)) {
      if (matched[key]) fieldStats[key].hit += 1;
    }

    cardReports.push({
      label: sample.label,
      confidence: Math.round(data.confidence || 0),
      lowConfidence: data.lowConfidence,
      elapsedMs,
      matchedCount: Object.values(matched).filter(Boolean).length,
      matched,
    });
  }

  const totalHits = Object.values(fieldStats).reduce((s, r) => s + r.hit, 0);
  const totalExpected = corpus.length * 6;
  const overallPct = Math.round((totalHits / totalExpected) * 1000) / 10;

  console.log('[P3 OCR BENCHMARK]', JSON.stringify({ sampleSize: corpus.length, totalHits, totalExpected, overallPct, fieldStats, cardReports }));
  assert.ok(totalHits >= 20, `Expected high recognition across clean cards, got ${totalHits}/${totalExpected}`);

  // Boundary negative OCR uploads: blank card, corrupted bytes, oversized >8MB, disallowed MIME
  const blankPng = await renderCardPngBuffer({ lines: [] });
  const blankForm = new FormData();
  blankForm.append('cardImage', new Blob([blankPng], { type: 'image/png' }), 'blank.png');
  const blankRes = await fetch(`${baseUrl}/api/scan/ocr-image`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}` },
    body: blankForm,
  });
  assert.equal(blankRes.status, 200);
  const blankData = await blankRes.json();
  assert.equal(blankData.fields.contactName, '');

  const corruptForm = new FormData();
  corruptForm.append('cardImage', new Blob([Buffer.from('not-a-valid-png-stream')], { type: 'image/png' }), 'corrupt.png');
  const corruptRes = await fetch(`${baseUrl}/api/scan/ocr-image`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}` },
    body: corruptForm,
  });
  assert.equal(corruptRes.status, 400);

  const bigForm = new FormData();
  bigForm.append('cardImage', new Blob([Buffer.alloc(8 * 1024 * 1024 + 512)], { type: 'image/png' }), 'huge.png');
  const bigRes = await fetch(`${baseUrl}/api/scan/ocr-image`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}` },
    body: bigForm,
  });
  assert.equal(bigRes.status, 400);

  const pdfForm = new FormData();
  pdfForm.append('cardImage', new Blob(['%PDF-1.4'], { type: 'application/pdf' }), 'card.pdf');
  const pdfRes = await fetch(`${baseUrl}/api/scan/ocr-image`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}` },
    body: pdfForm,
  });
  assert.equal(pdfRes.status, 400);
});

test('P3-2: QR edge cases - incomplete, damaged, empty, unsupported payloads & SSRF URL blocking (Module E)', async () => {
  // Incomplete MECARD
  const incomplete = parseRawText('MECARD:N:Only Name;;');
  assert.equal(incomplete.contactName, 'Only Name');
  assert.equal(incomplete.mobile, '');

  // Truncated/damaged vCard (< 7 phone digits rejected safely)
  const damagedVCard = parseRawText('BEGIN:VCARD\nFN:Broken Visitor\nTEL:+9198');
  assert.equal(damagedVCard.contactName, 'Broken Visitor');
  assert.equal(damagedVCard.mobile, ''); // < 7 digits safely rejected

  // Random gibberish payload
  assert.equal(detectQrFormat('###@@@999$$$%%%'), 'text');

  // Empty string rejected by API with 400
  const emptyRes = await fetch(`${baseUrl}/api/scan/parse-text`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rahulToken}` },
    body: JSON.stringify({ rawText: '' }),
  });
  assert.equal(emptyRes.status, 400);

  // SSRF protection on crawlQrUrl for private/loopback/metadata/non-http schemes
  for (const unsafeUrl of [
    'http://127.0.0.1:3000/api/health',
    'http://localhost:3000/admin',
    'http://169.254.169.254/latest/meta-data/',
    'http://192.168.1.10/config',
    'file:///etc/passwd',
  ]) {
    await assert.rejects(() => crawlQrUrl(unsafeUrl), /cannot be crawled|restricted|Only HTTP/i);
  }
});

test('P3-3: Pagination boundaries, invalid inputs, Unicode safety & empty report boundaries (Modules G, H, K, L, M)', async () => {
  // Pagination boundary & safe sortBy fallback (max limit clamped to 100)
  const pBound = await (await fetch(`${baseUrl}/api/enquiries?page=9999&limit=2000&sortBy=DROP_TABLE&sortDir=ASC`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  })).json();
  assert.deepEqual(pBound.enquiries, []);
  assert.equal(pBound.pagination.limit, 100);
  assert.ok(pBound.pagination.totalPages >= 1);

  // Unicode & long company name submission + CSV round-trip
  const longCompany = `Müller & Söhne — 鈴木工業株式会社 ${'Industrial Systems '.repeat(4)}`.trim();
  const me = await (await fetch(`${baseUrl}/api/auth/me`, {
    headers: { Authorization: `Bearer ${rahulToken}` },
  })).json();
  const activeEx = me.exhibitions.find((e) => e.status === 'active');
  const prods = await (await fetch(`${baseUrl}/api/products?activeOnly=true`, {
    headers: { Authorization: `Bearer ${rahulToken}` },
  })).json();

  // Negative/invalid submission boundaries
  for (const badBody of [
    { exhibition_id: activeEx.id, company_name: '', contact_name: 'X', mobile: '9820012345', products: [{ product_id: prods.products[0].id, quantity: 1 }] },
    { exhibition_id: activeEx.id, company_name: 'Co', contact_name: 'X', mobile: '12345', products: [{ product_id: prods.products[0].id, quantity: 1 }] },
    { exhibition_id: activeEx.id, company_name: 'Co', contact_name: 'X', mobile: '+919876543210', email: 'not-an-email', products: [{ product_id: prods.products[0].id, quantity: 1 }] },
    { exhibition_id: activeEx.id, company_name: 'Co', contact_name: 'X', mobile: '+919876543210', products: [{ product_id: prods.products[0].id, quantity: 0 }] },
  ]) {
    const r = await fetch(`${baseUrl}/api/enquiries`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rahulToken}` },
      body: JSON.stringify(badBody),
    });
    assert.equal(r.status, 400);
  }

  // Valid Unicode long company name succeeds & appears properly in CSV
  const uniRes = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rahulToken}` },
    body: JSON.stringify({
      exhibition_id: activeEx.id,
      company_name: longCompany,
      contact_name: 'Hans Müller',
      mobile: '+491701234567',
      email: 'hans@mueller-sohne.de',
      country: 'Germany',
      products: [{ product_id: prods.products[0].id, quantity: 2 }],
    }),
  });
  assert.equal(uniRes.status, 201);

  const csvText = await (await fetch(`${baseUrl}/api/enquiries/export/csv?search=Hans`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  })).text();
  assert.match(csvText, /Müller & Söhne/);

  // Empty future date range boundary matches identically across Dashboard & Analytics
  const dashFuture = await (await fetch(`${baseUrl}/api/reports/dashboard?dateFrom=2099-01-01&dateTo=2099-01-02`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  })).json();
  const repFuture = await (await fetch(`${baseUrl}/api/reports/analytics?dateFrom=2099-01-01&dateTo=2099-01-02`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  })).json();
  assert.equal(dashFuture.kpis.totalEnquiries, 0);
  assert.equal(repFuture.kpis.totalEnquiries, 0);
  assert.equal(dashFuture.kpis.chatwootWelcomeSent, 0);
});

test('P3-4: Accessibility audit - labels, ARIA dialogs, keyboard navigation, Escape focus restore & alt attributes (Module N)', async () => {
  // 1. Salesperson PWA Accessibility
  const spCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const spPage = await spCtx.newPage();
  await spPage.goto(`${baseUrl}/app`, { waitUntil: 'networkidle' });

  const spChecks = await spPage.evaluate(() => {
    const lang = document.documentElement.getAttribute('lang');
    const missingAlt = Array.from(document.querySelectorAll('img')).filter((i) => !i.hasAttribute('alt')).length;
    const modal = document.getElementById('spDetailModalBackdrop');
    const modalAria = modal?.getAttribute('role') === 'dialog' && modal?.getAttribute('aria-modal') === 'true';
    const navAria = Boolean(document.getElementById('bottomNav')?.getAttribute('aria-label'));
    const unlabelledInputs = Array.from(document.querySelectorAll('input:not([type="hidden"]):not([type="checkbox"]):not([type="file"])'))
      .filter((el) => {
        if (el.id && document.querySelector(`label[for="${el.id}"]`)) return false;
        if (el.getAttribute('aria-label') || el.getAttribute('placeholder')) return false;
        return true;
      }).length;
    return { lang, missingAlt, modalAria, navAria, unlabelledInputs };
  });
  assert.equal(spChecks.lang, 'en');
  assert.equal(spChecks.missingAlt, 0);
  assert.equal(spChecks.modalAria, true);
  assert.equal(spChecks.navAria, true);
  assert.equal(spChecks.unlabelledInputs, 0);

  // Keyboard Tab reaches login identifier & password cleanly with focus style
  await spPage.focus('#loginIdentifier');
  await spPage.keyboard.press('Tab');
  await spPage.keyboard.press('Tab');
  const activeTag = await spPage.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
  assert.ok(['loginPassword', 'togglePasswordBtn'].includes(activeTag));
  await spCtx.close();

  // 2. Admin CRM Accessibility + Escape focus restoration
  const adCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const adPage = await adCtx.newPage();
  await adPage.goto(`${baseUrl}/admin`, { waitUntil: 'networkidle' });
  await adPage.fill('#adminUsername', 'admin');
  await adPage.fill('#adminPassword', 'admin123');
  await adPage.click('#adminLoginBtn');
  await adPage.waitForSelector('#adminWorkspace:not(.hidden)');

  const adminAria = await adPage.evaluate(() => {
    const modal = document.getElementById('modalBackdrop');
    const drawer = document.getElementById('drawerBackdrop');
    const imgsMissingAlt = Array.from(document.querySelectorAll('img')).filter((i) => !i.hasAttribute('alt')).length;
    return {
      lang: document.documentElement.getAttribute('lang'),
      modalDialog: modal?.getAttribute('role') === 'dialog' && modal?.getAttribute('aria-modal') === 'true',
      drawerDialog: drawer?.getAttribute('role') === 'dialog' && drawer?.getAttribute('aria-modal') === 'true',
      imgsMissingAlt,
    };
  });
  assert.equal(adminAria.lang, 'en');
  assert.equal(adminAria.modalDialog, true);
  assert.equal(adminAria.drawerDialog, true);
  assert.equal(adminAria.imgsMissingAlt, 0);

  // Open modal -> press Escape -> verify closed & focus restored to trigger button
  await adPage.focus('#qaAddSalespersonBtn');
  await adPage.click('#qaAddSalespersonBtn');
  await adPage.waitForSelector('#modalBackdrop.open');
  await adPage.keyboard.press('Escape');
  await adPage.waitForSelector('#modalBackdrop', { state: 'hidden' });
  const restoredId = await adPage.evaluate(() => document.activeElement?.id);
  assert.equal(restoredId, 'qaAddSalespersonBtn');
  await adCtx.close();
});

test('P3-5: Offline resilience - draft preservation across disconnect, honest submit failure, reconnect retry & zero duplicate (Module I)', async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await page.goto(`${baseUrl}/app`, { waitUntil: 'networkidle' });

  await page.fill('#loginIdentifier', 'rahul');
  await page.fill('#loginPassword', 'sales123');
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
  await page.click('#startNewEnquiryBtn');
  await page.click('.scan-mode-btn[data-mode="manual"]');
  await page.waitForSelector('#stepReviewPane:not(.hidden)');

  const offlinePhone = `+919900${String(Date.now()).slice(-6)}`;
  await page.fill('#vContactName', 'Offline Retry Visitor');
  await page.fill('#vCompanyName', 'Resilient Industrial Co');
  await page.fill('#vMobile', offlinePhone);
  await page.click('#goToProductsBtn');
  await page.waitForSelector('#stepProductsPane:not(.hidden)');
  await page.locator('.toggle-prod-btn').first().click();
  await page.click('#goToConfirmBtn');
  await page.waitForSelector('#stepConfirmPane:not(.hidden)');

  // Simulate sudden stall connectivity loss BEFORE clicking Submit
  await context.setOffline(true);
  await page.click('#submitEnquiryBtn');
  // Must NOT fake success: stays on Confirm screen and re-enables Submit button
  await page.waitForTimeout(500);
  assert.equal(await page.isVisible('#stepSuccessPane'), false, 'Offline submit must NOT show fake success');
  assert.equal(await page.isEnabled('#submitEnquiryBtn'), true, 'Submit button must re-enable after offline failure');

  // Verify navigating back to Home keeps draft intact while offline
  await page.click('.pwa-nav-btn[data-tab="home"]');
  await page.waitForSelector('#resumeDraftCard:not(.hidden)');
  await page.click('#resumeDraftBtn');
  await page.waitForSelector('#stepConfirmPane:not(.hidden)');

  // Reconnect network and retry submit
  await context.setOffline(false);
  await page.click('#submitEnquiryBtn');
  await page.waitForSelector('#stepSuccessPane:not(.hidden)');
  const code = await page.textContent('#createdEnquiryCode');
  assert.match(code, /^ENQ-\d{4}-\d+$/);

  // Confirm DB contains exactly 1 record for offlinePhone (no duplicate after retry)
  const check = await (await fetch(`${baseUrl}/api/enquiries?search=${encodeURIComponent(offlinePhone)}`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  })).json();
  assert.equal(check.enquiries.length, 1);
  await context.close();
});

test('P3-6: Performance latency budgets & controlled 10-worker concurrent reads/writes (Module O)', async () => {
  const measure = async (fn) => {
    const t0 = performance.now();
    const res = await fn();
    return { ms: Math.round((performance.now() - t0) * 100) / 100, res };
  };

  const dash = await measure(() => fetch(`${baseUrl}/api/reports/dashboard`, { headers: { Authorization: `Bearer ${adminToken}` } }));
  const list = await measure(() => fetch(`${baseUrl}/api/enquiries?page=1&limit=20`, { headers: { Authorization: `Bearer ${adminToken}` } }));
  const csv = await measure(() => fetch(`${baseUrl}/api/enquiries/export/csv`, { headers: { Authorization: `Bearer ${adminToken}` } }));

  assert.equal(dash.res.status, 200);
  assert.equal(list.res.status, 200);
  assert.equal(csv.res.status, 200);
  assert.ok(dash.ms < 1000 && list.ms < 1000 && csv.ms < 1000);

  // 10 concurrent operations (5 reads + 5 distinct enquiry submissions across salespeople)
  const prod = (await (await fetch(`${baseUrl}/api/products?activeOnly=true`, {
    headers: { Authorization: `Bearer ${rahulToken}` },
  })).json()).products[0];

  const basePhone = Date.now() % 1000000;
  const tasks = [
    measure(() => fetch(`${baseUrl}/api/enquiries`, { headers: { Authorization: `Bearer ${rahulToken}` } })),
    measure(() => fetch(`${baseUrl}/api/enquiries`, { headers: { Authorization: `Bearer ${priyaToken}` } })),
    measure(() => fetch(`${baseUrl}/api/enquiries`, { headers: { Authorization: `Bearer ${arjunToken}` } })),
    measure(() => fetch(`${baseUrl}/api/reports/analytics`, { headers: { Authorization: `Bearer ${adminToken}` } })),
    measure(() => fetch(`${baseUrl}/api/exhibitions`, { headers: { Authorization: `Bearer ${rahulToken}` } })),
    ...[1, 2, 3, 4, 5].map((idx) =>
      measure(() =>
        fetch(`${baseUrl}/api/enquiries`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idx % 2 === 0 ? priyaToken : rahulToken}` },
          body: JSON.stringify({
            exhibition_id: 1,
            company_name: `Concurrent Corp ${idx}`,
            contact_name: `Concurrent Visitor ${idx}`,
            mobile: `+919611${String(basePhone + idx).padStart(6, '0')}`,
            products: [{ product_id: prod.id, quantity: 1 }],
          }),
        }).then(async (r) => ({ status: r.status, body: await r.json() }))
      )
    ),
  ];

  const results = await Promise.all(tasks);
  const readResults = results.slice(0, 5);
  const writeResults = results.slice(5);
  readResults.forEach((r) => assert.equal(r.res.status, 200));

  const codes = new Set();
  writeResults.forEach((w) => {
    assert.equal(w.res.status, 201);
    codes.add(w.res.body.enquiry.enquiry_code);
  });
  assert.equal(codes.size, 5, 'All concurrent writes must produce unique ENQ codes');

  const latencies = results.map((r) => r.ms);
  const avgMs = Math.round((latencies.reduce((a, b) => a + b, 0) / latencies.length) * 100) / 100;
  console.log('[P3 PERF BENCHMARK]', JSON.stringify({
    dashboardMs: dash.ms,
    enquiriesPageMs: list.ms,
    csvExportMs: csv.ms,
    concurrentCount: 10,
    concurrentMinMs: Math.min(...latencies),
    concurrentAvgMs: avgMs,
    concurrentMaxMs: Math.max(...latencies),
  }));
});
