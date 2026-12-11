// QA round: the search box treats % and _ literally, every filter control has an accessible
// name, and the sort controls are big enough to hit.
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const testDbPath = path.join(__dirname, '..', 'data', `p8-qa-${Date.now()}.db`);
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
let adminToken;

test.before(async () => {
  await db.initDb({ seed: true });
  const app = createApp();
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: 'admin', password: 'admin123' }),
  });
  adminToken = (await login.json()).token;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.closeDb();
  if (fs.existsSync(testDbPath)) {
    try { fs.unlinkSync(testDbPath); } catch {}
  }
});

const search = async (term) => {
  const res = await fetch(`${baseUrl}/api/enquiries?limit=100&search=${encodeURIComponent(term)}`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  const json = await res.json();
  return { status: res.status, total: json.pagination ? json.pagination.total : -1 };
};

test('QA-1: the enquiry search treats % and _ as characters, not as wildcards', async () => {
  const all = await search('');
  assert.ok(all.total > 0, 'the seeded database has enquiries to search');
  for (const term of ['%', '_', '%%', 'a_b', "'; DROP TABLE enquiries; --"]) {
    const hit = await search(term);
    assert.equal(hit.status, 200, `search ${term} answers 200`);
    assert.equal(hit.total, 0, `search ${term} matches nothing instead of everything`);
  }
  const real = await search('ENQ-2026-1001');
  assert.equal(real.total, 1, 'a real code still finds its enquiry');
});

test('QA-2: every filter control has an accessible name and sort controls are 24px tall', async (t) => {
  if (!browserExe) return t.skip('Chrome or Edge binary is not installed');
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ executablePath: browserExe, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
    await page.goto(`${baseUrl}/admin`, { waitUntil: 'networkidle' });
    await page.fill('#adminUsername', 'admin');
    await page.fill('#adminPassword', 'admin123');
    await page.click('#adminLoginBtn');
    await page.waitForSelector('#adminWorkspace:not(.hidden)');

    const unnamed = [];
    const ids = [
      'enqFilterSalesperson', 'enqFilterProduct', 'enqFilterExhibition', 'enqFilterWaStatus',
      'enqFilterStatus', 'enqFilterFrom', 'enqFilterTo', 'enqPageSizeSelect',
      'repExhibitionFilter', 'repDateFrom', 'repDateTo',
    ];
    for (const view of ['enquiries', 'reports']) {
      await page.click(`.side-link[data-view="${view}"]`);
      await page.waitForTimeout(400);
    }
    for (const id of ids) {
      const name = await page.$eval(`#${id}`, (el) => el.getAttribute('aria-label') || el.getAttribute('aria-labelledby')
        || (el.id && document.querySelector(`label[for="${el.id}"]`) ? 'label' : '') || el.getAttribute('placeholder') || '');
      if (!name) unnamed.push(id);
    }
    assert.deepEqual(unnamed, [], 'no filter control is left without a name');

    await page.click('.side-link[data-view="enquiries"]');
    await page.waitForSelector('#enquiriesTableBody tr[data-row-id]');
    const tooSmall = await page.$$eval('#view-enquiries thead .sort-btn', (btns) => btns
      .map((b) => Math.round(b.getBoundingClientRect().height))
      .filter((h) => h > 0 && h < 24));
    assert.deepEqual(tooSmall, [], 'sort controls are at least 24px tall');

    // The products column says the number it sorts by, so the arrow never looks wrong.
    const counts = await page.$$eval('#enquiriesTableBody tr[data-row-id] td:nth-child(4) .cell-count', (els) => els.map((e) => e.textContent.trim()));
    assert.ok(counts.length > 0, 'product cells show their line count');
    assert.ok(counts.every((c) => /^\d+ lines?$/.test(c)), `line counts read as text: ${counts.slice(0, 3)}`);
  } finally {
    await browser.close();
  }
});
