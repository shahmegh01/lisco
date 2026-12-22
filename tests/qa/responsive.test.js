// QA RESP: the portal, both sign-in screens and the signed-in screens at the eight audit widths:
// no horizontal scroll, no runtime errors, nothing requested that 404s.
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./helpers');

const WIDTHS = [320, 375, 390, 430, 768, 1024, 1366, 1920];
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

function watch(page) {
  const problems = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`console: ${m.text()}`); });
  page.on('response', (r) => { if (r.status() >= 400 && !r.url().includes('/api/auth/me')) problems.push(`${r.status()} ${r.url()}`); });
  return problems;
}

async function horizontalOverflow(page) {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

for (const width of WIDTHS) {
  test(`RESP-${width} public pages and sign-in screens fit ${width}px`, async () => {
    const ctx = await browser.newContext({ viewport: { width, height: width < 768 ? 800 : 900 } });
    const page = await ctx.newPage();
    const problems = watch(page);
    for (const p of ['/', '/admin', '/app']) {
      await page.goto(base + p, { waitUntil: 'networkidle' });
      assert.ok(await horizontalOverflow(page) <= 1, `${p} scrolls sideways at ${width}px`);
    }
    assert.deepEqual(problems, []);
    await ctx.close();
  });
}

for (const width of [375, 768, 1366, 1920]) {
  test(`RESP-ADMIN-${width} every admin view fits ${width}px`, async () => {
    const ctx = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await ctx.newPage();
    const problems = watch(page);
    await page.goto(`${base}/admin`, { waitUntil: 'networkidle' });
    await page.fill('#adminUsername', 'admin');
    await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
    await page.click('#adminLoginBtn');
    await page.waitForSelector('#view-dashboard:not(.hidden)');
    for (const v of ['dashboard', 'enquiries', 'salespeople', 'exhibitions', 'products', 'inbox', 'integrations', 'reports']) {
      await page.evaluate((view) => window.adminNav(view), v);
      await page.waitForSelector(`#view-${v}:not(.hidden)`);
      await page.waitForLoadState('networkidle');
      assert.ok(await horizontalOverflow(page) <= 1, `admin ${v} scrolls sideways at ${width}px`);
    }
    assert.deepEqual(problems, []);
    await ctx.close();
  });
}

test('RESP-PWA long unbroken visitor text wraps inside its card on phones (QA-007)', async () => {
  const rep = await c.rep('rahul');
  const ex = await qa.firstActiveExhibitionFor(c, rep);
  const created = await c.api('POST', '/api/enquiries', {
    token: rep,
    body: { exhibition_id: ex, company_name: 'W'.repeat(160), contact_name: 'L'.repeat(120), mobile: qa.uniqueMobile(), email: `${'e'.repeat(50)}${Date.now()}@example.com`, products: [{ product_id: 1 }] },
  });
  assert.equal(created.status, 201);
  for (const width of [320, 375, 390, 430]) {
    const ctx = await browser.newContext({ viewport: { width, height: 800 } });
    const page = await ctx.newPage();
    const problems = watch(page);
    await page.goto(`${base}/app`, { waitUntil: 'networkidle' });
    await page.fill('#loginIdentifier', 'rahul');
    await page.fill('#loginPassword', qa.SALES_PASSWORD);
    await page.click('#loginSubmitBtn');
    await page.waitForSelector('#homeScreenPane:not(.hidden)');
    assert.ok(await horizontalOverflow(page) <= 1, `home scrolls sideways at ${width}px`);
    await page.click('.pwa-nav-btn[data-tab="history"]');
    await page.waitForFunction(() => /LLLLLLLLLL/.test(document.body.innerText));
    assert.ok(await horizontalOverflow(page) <= 1, `My Enquiries scrolls sideways at ${width}px`);
    await page.click('.pwa-nav-btn[data-tab="capture"]');
    await page.waitForSelector('#captureScreenPane:not(.hidden)');
    assert.ok(await horizontalOverflow(page) <= 1, `capture scrolls sideways at ${width}px`);
    assert.deepEqual(problems, []);
    await ctx.close();
  }
});

test('RESP-PWA the "Today Only" filter chip is styled like the other chips (QA-022)', async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 800 } });
  const page = await ctx.newPage();
  await page.goto(`${base}/app`, { waitUntil: 'networkidle' });
  await page.fill('#loginIdentifier', 'rahul');
  await page.fill('#loginPassword', qa.SALES_PASSWORD);
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
  await page.click('.pwa-nav-btn[data-tab="history"]');
  const style = await page.$eval('#historyTodayChip', (el) => {
    const s = getComputedStyle(el);
    return { radius: s.borderTopLeftRadius, weight: s.fontWeight, size: s.fontSize };
  });
  assert.notEqual(style.radius, '0px');
  assert.equal(style.weight, '600');
  assert.equal(style.size, '12px');
  await ctx.close();
});

test('A11Y keyboard focus is visible on the sign-in forms', async () => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  for (const p of ['/admin', '/app']) {
    await page.goto(base + p, { waitUntil: 'networkidle' });
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    const focus = await page.evaluate(() => {
      const el = document.activeElement;
      const s = getComputedStyle(el);
      return { tag: el.tagName, outline: s.outlineStyle !== 'none' && s.outlineWidth !== '0px', shadow: s.boxShadow !== 'none' };
    });
    assert.notEqual(focus.tag, 'BODY', `${p}: Tab moves focus`);
    assert.ok(focus.outline || focus.shadow, `${p}: focused ${focus.tag} shows a focus ring`);
  }
  await ctx.close();
});
