// The salesperson app on a phone: main actions in thumb reach, finger-sized buttons,
// one-tap call, and a Back button that closes what is open before leaving the screen.
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./qa/helpers');

let base;
let browser;
let mobile;

test.before(async () => {
  base = await qa.start();
  assert.ok(qa.browserExe, 'Chrome or Edge must be installed for browser tests');
  const c = qa.client(base);
  const rep = await c.rep('rahul');
  mobile = qa.uniqueMobile();
  const created = await c.api('POST', '/api/enquiries', {
    token: rep,
    body: {
      exhibition_id: await qa.firstActiveExhibitionFor(c, rep), company_name: 'Phone Test Traders', contact_name: 'Asha Phone',
      mobile, address: 'Plot 9, Pune', products: [{ product_id: 1, quantity: 2 }],
    },
  });
  assert.equal(created.status, 201);
  browser = await qa.launchBrowser();
});
test.after(async () => {
  if (browser) await browser.close();
  await qa.stop();
});

async function signedIn({ width = 390, height = 844, init } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  if (init) await page.addInitScript(init);
  await page.goto(`${base}/app`, { waitUntil: 'networkidle' });
  await page.fill('#loginIdentifier', 'rahul');
  await page.fill('#loginPassword', qa.SALES_PASSWORD);
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
  await page.waitForSelector('#homeRecentList [data-open-enq]');
  return { ctx, page, errors };
}

// Visible buttons, links, inputs and selects smaller than a fingertip.
const smallTargets = (page) => page.evaluate(() => [...document.querySelectorAll('.pwa-shell button, .pwa-shell select, .pwa-shell a, .pwa-shell input:not([type="checkbox"]):not([type="file"])')]
  .filter((el) => el.offsetParent && !el.closest('.lx, .lx-notifs'))
  .map((el) => ({ what: el.id || el.className || el.tagName, h: Math.round(el.getBoundingClientRect().height) }))
  .filter((x) => x.h < 36));

async function assertInReach(page, selector) {
  const r = await page.evaluate((sel) => {
    const b = document.querySelector(sel).getBoundingClientRect();
    return { top: b.top, bottom: b.bottom, nav: document.getElementById('bottomNav').getBoundingClientRect().top };
  }, selector);
  assert.ok(r.top > 0 && r.bottom <= r.nav + 1, `${selector} is on screen above the bottom bar without scrolling (${JSON.stringify(r)})`);
}

for (const [width, height] of [[320, 568], [390, 844]]) {
  test(`PHONE-${width} next step stays in reach and buttons are finger-sized`, async () => {
    const { ctx, page, errors } = await signedIn({ width, height });
    await assertInReach(page, '#startNewEnquiryBtn');
    assert.deepEqual(await smallTargets(page), [], 'home');
    await page.click('#homeTypeBtn');
    await page.waitForSelector('#stepReviewPane:not(.hidden)');
    await assertInReach(page, '#goToProductsBtn');
    await page.click('#goToProductsBtn');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'vContactName', 'goes to the first box that needs fixing');
    await page.fill('#vContactName', 'Reach Tester');
    await page.fill('#vCompanyName', 'Reach Co');
    await page.fill('#vMobile', qa.uniqueMobile());
    assert.deepEqual(await smallTargets(page), [], 'visitor details');
    await page.click('#goToProductsBtn');
    await page.waitForSelector('#stepProductsPane:not(.hidden)');
    await page.locator('.prod-pick').first().click();
    assert.equal(await page.textContent('#selectedCountBadge'), '1', 'tapping the product name adds it');
    await assertInReach(page, '#goToConfirmBtn');
    assert.deepEqual(await smallTargets(page), [], 'products');
    await page.click('#goToConfirmBtn');
    await page.waitForSelector('#stepConfirmPane:not(.hidden)');
    await assertInReach(page, '#submitEnquiryBtn');
    await page.click('.pwa-nav-btn[data-tab="history"]');
    assert.deepEqual(await smallTargets(page), [], 'my enquiries');
    await page.click('.pwa-nav-btn[data-tab="account"]');
    assert.ok(await page.isVisible('#logoutBtn'));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'no sideways scroll');
    assert.deepEqual(errors, []);
    await ctx.close();
  });
}

const portraitCamera = `(() => {
  const k = document.createElement('canvas'); k.width = 480; k.height = 640;
  const x = k.getContext('2d'); setInterval(() => { x.fillStyle = '#567'; x.fillRect(0, 0, 480, 640); }, 100);
  navigator.mediaDevices.getUserMedia = async () => k.captureStream(10);
})()`;
const noCamera = "navigator.mediaDevices.getUserMedia = async () => { throw new Error('blocked'); }";

test('PHONE-SCAN camera buttons are on screen without scrolling on every phone size', async () => {
  // The short ones are ordinary phones with the browser's address bar showing; the last is held sideways.
  for (const [width, height] of [[320, 480], [320, 568], [360, 560], [360, 640], [390, 664], [390, 844], [740, 360]]) {
    const { ctx, page, errors } = await signedIn({ width, height, init: portraitCamera });
    await page.click('#startNewEnquiryBtn');
    await page.waitForSelector('#cameraVideo:not(.hidden)');
    await page.waitForSelector('#cameraBox.has-frame');
    for (const id of ['#captureOcrBtn', '#startCameraBtn']) await assertInReach(page, id);
    assert.equal(await page.isVisible('#uploadCardLabel'), false, 'only Take photo and Stop while the camera runs');
    const cam = await page.evaluate(() => {
      const r = document.getElementById('cameraBox').getBoundingClientRect();
      return { height: r.height, shape: r.width / r.height, scroll: document.documentElement.scrollHeight - window.innerHeight, side: document.documentElement.scrollWidth - window.innerWidth };
    });
    assert.ok(Math.abs(cam.shape - 0.75) < 0.03, `${width}x${height} shows the whole picture (${cam.shape})`);
    assert.ok(cam.scroll <= 1, `${width}x${height} nothing to scroll (${cam.scroll}px)`);
    if (height >= 560) assert.ok(cam.height >= 230, `${width}x${height} camera view is big enough to aim (${cam.height}px)`);
    assert.ok(cam.side <= 0, `${width}x${height} no sideways scroll`);
    assert.deepEqual(await smallTargets(page), [], `${width}x${height}`);
    await page.click('#startCameraBtn');
    await assertInReach(page, '#uploadCardLabel');
    assert.equal(await page.isVisible('#captureOcrBtn'), false, 'Stop brings back Open camera and Choose photo');
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

test('PHONE-SCAN-OFF Open camera and Choose photo stay on screen when the camera is blocked', async () => {
  for (const [width, height] of [[320, 568], [360, 560], [390, 844]]) {
    const { ctx, page } = await signedIn({ width, height, init: noCamera });
    await page.click('#startNewEnquiryBtn');
    await page.waitForSelector('#scanStatusBox:not(.hidden)');
    for (const id of ['#startCameraBtn', '#uploadCardLabel']) await assertInReach(page, id);
    await ctx.close();
  }
});

test('PHONE-CALL visitors can be called from Home, the list and the details', async () => {
  const { ctx, page, errors } = await signedIn();
  assert.equal(await page.getAttribute('#homeRecentList .round-btn', 'href'), `tel:${mobile}`);
  await page.click('#homeStatToday');
  await page.waitForSelector('#historyScreenPane:not(.hidden)');
  assert.ok(await page.locator('#historyTodayChip.active').count(), 'the Today figure opens the list filtered to today');
  assert.match(await page.textContent('#myEnquiriesList'), /Asha Phone/);
  assert.equal(await page.locator('#myEnquiriesList .quick-actions a').first().getAttribute('href'), `tel:${mobile}`);
  await page.locator('.inspect-my-enq-btn').first().click();
  await page.waitForSelector('.detail-actions a');
  assert.equal(await page.getAttribute('.detail-actions a', 'href'), `tel:${mobile}`);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('PHONE-BACK the Back button closes the quotation, then the details, then leaves the list', async () => {
  const { ctx, page, errors } = await signedIn();
  const path = () => page.evaluate(() => window.location.pathname);
  const sheet = () => page.evaluate(() => document.getElementById('spDetailModalBackdrop').classList.contains('open'));
  await page.click('.pwa-nav-btn[data-tab="history"]');
  await page.locator('.inspect-my-enq-btn').first().click();
  await page.waitForSelector('#spDocsPanel [data-new="quotation"]');
  await page.click('#spDocsPanel [data-new="quotation"]');
  await page.waitForSelector('.docs-overlay');
  await page.goBack();
  await page.waitForSelector('.docs-overlay', { state: 'detached' });
  assert.equal(await sheet(), true, 'details are still open under the quotation');
  await page.goBack();
  await page.waitForFunction(() => !document.getElementById('spDetailModalBackdrop').classList.contains('open'));
  assert.equal(await path(), '/app/enquiries');

  // Closing with the X leaves no extra step behind: one Back returns to Home.
  await page.locator('.inspect-my-enq-btn').first().click();
  await page.waitForSelector('#editMyEnqBtn');
  await page.click('#spDetailModalClose');
  await page.waitForFunction(() => !window.history.state?.sheet);
  assert.equal(await sheet(), false);
  await page.goBack();
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
  assert.equal(await path(), '/app');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('PHONE-CAM leaving the scan screen before the camera answers never leaves it running', async () => {
  const init = `(() => {
    const stream = document.createElement('canvas').captureStream(5);
    window.__track = stream.getTracks()[0];
    navigator.mediaDevices.getUserMedia = () => new Promise((resolve) => { window.__allow = () => resolve(stream); });
  })();`;
  const { ctx, page, errors } = await signedIn({ init });
  await page.click('#startNewEnquiryBtn');
  await page.waitForFunction(() => Boolean(window.__allow));
  await page.click('.pwa-nav-btn[data-tab="home"]');
  await page.evaluate(() => window.__allow());
  await page.waitForFunction(() => window.__track.readyState === 'ended');
  assert.equal(await page.isVisible('#cameraVideo'), false);
  assert.deepEqual(errors, []);
  await ctx.close();
});
