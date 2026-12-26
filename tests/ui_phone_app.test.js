// The salesperson app on a phone: main actions in thumb reach, finger-sized buttons,
// one-tap call, and a Back button that closes what is open before leaving the screen.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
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

async function signedIn({ width = 390, height = 844, init, route } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: true, hasTouch: true, serviceWorkers: route ? 'block' : 'allow' });
  const page = await ctx.newPage();
  if (route) await page.route('**/css/*.css', route);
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
    await page.click('.pwa-nav-btn[data-tab="calendar"]');
    await page.waitForSelector('#calendarMount .cal-day');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'no sideways scroll on the calendar');
    await page.click('#profileBtn');
    assert.ok(await page.isVisible('#logoutBtn'));
    assert.ok(await page.evaluate(() => { const m = document.getElementById('profileMenu').getBoundingClientRect(); return m.left >= 0 && m.right <= window.innerWidth; }), 'the profile menu fits on the screen');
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
    for (const id of ['#captureOcrBtn', '#uploadCardLabel']) await assertInReach(page, id);
    assert.equal(await page.isVisible('#startCameraBtn'), false, 'only Take photo and Choose photo while the camera runs');
    assert.ok(await page.$eval('#uploadCardLabel', (l) => l.scrollWidth <= l.clientWidth && l.getBoundingClientRect().height < 60), 'Choose photo fits on one line');
    const cam = await page.evaluate(() => {
      const r = document.getElementById('cameraBox').getBoundingClientRect();
      return { height: r.height, shape: r.width / r.height, scroll: document.documentElement.scrollHeight - window.innerHeight, side: document.documentElement.scrollWidth - window.innerWidth };
    });
    assert.ok(Math.abs(cam.shape - 0.75) < 0.03, `${width}x${height} shows the whole picture (${cam.shape})`);
    assert.ok(cam.scroll <= 1, `${width}x${height} nothing to scroll (${cam.scroll}px)`);
    if (height > 420) assert.ok(await page.evaluate(() => { const h = document.getElementById('scanStatusBox').getBoundingClientRect(); return h.height > 0 && h.bottom <= document.getElementById('cameraBox').getBoundingClientRect().top; }), `${width}x${height} the instruction is above the camera view`);
    if (height > 420) assert.ok(await page.isVisible('.pwa-header'), 'the top bar stays');
    if (height >= 560) assert.ok(cam.height >= (height >= 600 ? 230 : 200), `${width}x${height} camera view is big enough to aim (${cam.height}px)`);
    assert.ok(cam.side <= 0, `${width}x${height} no sideways scroll`);
    assert.deepEqual(await smallTargets(page), [], `${width}x${height}`);
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

test('PHONE-NOSCROLL no blank strip below the bottom bar, and the scan page does not scroll', async () => {
  // On a phone 100vh includes the hidden address bar. Desktop Chrome has none, so serve every vh as
  // 80px taller than the visible screen (dvh is left alone, as on a real phone).
  for (const [width, height] of [[320, 568], [355, 640], [390, 664]]) {
    const { ctx, page, errors } = await signedIn({
      width, height, init: portraitCamera,
      route: async (r) => {
        const res = await r.fetch();
        await r.fulfill({ response: res, body: (await res.text()).replace(/\b(\d+)vh\b/g, 'calc($1vh + 80px)') });
      },
    });
    const scrolled = () => page.evaluate(() => { window.scrollTo(0, 9999); return window.scrollY; });
    for (const tab of ['chats', 'capture']) {
      await page.click(`.pwa-nav-btn[data-tab="${tab}"]`);
      assert.equal(await scrolled(), 0, `${width}x${height} ${tab} stays put`);
    }
    await page.waitForSelector('#cameraBox.has-frame');
    assert.equal(await scrolled(), 0, `${width}x${height} camera page stays put`);
    assert.ok(await page.evaluate(() => { const c = document.querySelector('#captureScreenPane > .pwa-content'); return c.scrollHeight - c.clientHeight <= 1; }), 'nothing to scroll inside either');
    await assertInReach(page, '#captureOcrBtn');
    // Longer stages must still scroll normally.
    await page.click('.scan-mode-btn[data-mode="manual"]');
    await page.waitForSelector('#stepReviewPane:not(.hidden)');
    assert.ok(await scrolled() > 0, 'the visitor form still scrolls');
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

test('PHONE-SCAN-OFF Open camera and Choose photo stay on screen when the camera is blocked', async () => {
  for (const [width, height] of [[320, 568], [360, 560], [390, 844]]) {
    const { ctx, page } = await signedIn({ width, height, init: noCamera });
    await page.click('#startNewEnquiryBtn');
    await page.waitForSelector('#scanStatusBox:not(.hidden)');
    assert.match(await page.textContent('#scanStatusBox'), /camera did not open/);
    assert.equal(await page.isVisible('#captureOcrBtn'), false);
    for (const id of ['#startCameraBtn', '#uploadCardLabel']) await assertInReach(page, id);
    await ctx.close();
  }
});

test('PHONE-CHOICE choosing Card or QR opens the camera at once with Choose photo beside it; Manually never does', async () => {
  const init = `${portraitCamera};
    window.__asked = 0; window.__tracks = [];
    const real = navigator.mediaDevices.getUserMedia;
    navigator.mediaDevices.getUserMedia = async () => { window.__asked += 1; const st = await real(); window.__tracks.push(...st.getTracks()); return st; };`;
  const { ctx, page, errors } = await signedIn({ init });
  const asked = () => page.evaluate(() => window.__asked);
  const running = () => page.evaluate(() => window.__tracks.filter((t) => t.readyState === 'live').length);
  await page.click('#homeTypeBtn');
  await page.waitForSelector('#stepReviewPane:not(.hidden)');
  await page.waitForTimeout(200);
  assert.equal(await asked(), 0, 'Enter manually does not touch the camera');
  let n = 0;
  for (const [btn, mode] of [['#startNewEnquiryBtn', 'ocr'], ['#homeScanQrBtn', 'qr'], ['.pwa-nav-btn[data-tab="capture"]', 'ocr']]) {
    await page.click('.pwa-nav-btn[data-tab="home"]');
    assert.equal(await running(), 0, 'the camera is off on Home');
    await page.click(btn);
    await page.waitForSelector('#captureOcrBtn:not([disabled])');
    n += 1;
    assert.equal(await asked(), n, `${btn} opens the camera once`);
    assert.equal(await page.getAttribute('.scan-mode-btn.active', 'data-mode'), mode);
    for (const id of ['#captureOcrBtn', '#uploadCardLabel']) await assertInReach(page, id);
  }
  // Changing between Card and QR keeps the same camera running.
  await page.click('.scan-mode-btn[data-mode="qr"]');
  assert.match(await page.textContent('#scanStatusBox'), /Point the camera at the QR code/);
  await page.click('.scan-mode-btn[data-mode="ocr"]');
  assert.match(await page.textContent('#scanStatusBox'), /Fit the whole card/);
  assert.equal(await asked(), n);
  assert.equal(await running(), 1);
  // Choosing a photo switches the camera off and reads that photo.
  await page.click('.scan-mode-btn[data-mode="qr"]');
  await page.setInputFiles('#cardFileInput', path.join(__dirname, 'qa', 'scan-benchmark', 'fixtures', 'qr', 'qr-vcard-clean-p0.png'));
  await page.waitForSelector('#stepReviewPane:not(.hidden)');
  assert.equal(await page.inputValue('#vContactName'), 'Rohan Mehta');
  assert.equal(await running(), 0);
  // Rescan opens it again.
  await page.click('#backToScanBtn');
  await page.waitForSelector('#captureOcrBtn:not([disabled])');
  assert.equal(await running(), 1);
  // A code that was read but whose details failed must not be scanned again in a loop.
  await page.route('**/api/scan/parse-text', (x) => x.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Try later"}' }));
  await page.setInputFiles('#cardFileInput', path.join(__dirname, 'qa', 'scan-benchmark', 'fixtures', 'qr', 'qr-vcard-clean-p0.png'));
  await page.waitForFunction(() => /could not be read/.test(document.getElementById('scanStatusBox').textContent));
  assert.equal(await running(), 0);
  await page.click('#startCameraBtn');
  await page.waitForSelector('#captureOcrBtn:not([disabled])');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('PHONE-NEW every new enquiry starts at Scan, and an unfinished one is not lost by accident', async () => {
  const { ctx, page, errors } = await signedIn({ init: noCamera });
  const NEW = '.pwa-nav-btn[data-tab="capture"]';
  const atScan = async (why) => {
    await page.waitForSelector('#stepScanPane:not(.hidden)');
    assert.equal(await page.getAttribute('.scan-mode-btn.active', 'data-mode'), 'ocr', `${why}: Card is selected, not Manually`);
    assert.equal(await page.getAttribute('.pwa-step-btn[aria-current="step"]', 'data-step'), '3', `${why}: Scan is the current stage`);
    assert.equal(await page.locator('.pwa-step-btn.done').count(), 0, `${why}: no stage is ticked`);
  };
  await page.click('#homeTypeBtn');
  await page.waitForSelector('#stepReviewPane:not(.hidden)');
  await page.click(NEW);
  await atScan('after Enter manually with nothing filled in');

  await page.click('.pwa-nav-btn[data-tab="home"]');
  await page.click('#homeTypeBtn');
  await page.fill('#vContactName', 'Half Done');
  await page.click(NEW);
  await page.waitForSelector('.unsaved-card');
  assert.match(await page.textContent('.unsaved-card'), /Half Done is not saved yet/);
  await page.click('.unsaved-keep');
  await page.waitForSelector('#stepReviewPane:not(.hidden)');
  assert.equal(await page.inputValue('#vContactName'), 'Half Done', 'Continue keeps the details');
  await page.click(NEW);
  await page.click('.unsaved-leave');
  await atScan('after Start new');
  assert.equal(await page.inputValue('#vContactName'), '', 'Start new clears the old visitor');

  // The Home shortcuts must not mix an old visitor into a new scan either.
  await page.click('.pwa-step-btn[data-step="4"]');
  await page.fill('#vContactName', 'Old Visitor');
  await page.click('.pwa-nav-btn[data-tab="home"]');
  await page.click('#startNewEnquiryBtn');
  await page.click('.unsaved-leave');
  await atScan('Home scan button');
  assert.equal(await page.inputValue('#vContactName'), '');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('PHONE-STAGES the stages can be tapped both ways and stop where something is missing', async () => {
  const { ctx, page, errors } = await signedIn({ init: noCamera });
  const tap = (n) => page.click(`.pwa-step-btn[data-step="${n}"]`);
  const at = (pane) => page.waitForSelector(`#${pane}:not(.hidden)`);
  const done = () => page.$$eval('.pwa-step-btn.done', (b) => b.map((x) => x.dataset.step).join());
  const shown = () => page.$$eval('.pwa-step-btn', (b) => b.filter((x) => x.offsetParent).map((x) => [...x.children].map((c) => c.textContent).join(' ')).join());
  await page.click('.pwa-nav-btn[data-tab="capture"]');
  assert.equal(await shown(), '1 Scan,2 Visitor,3 Products,4 Save');
  await tap(6);
  await at('stepReviewPane');
  assert.equal(await page.isVisible('#reviewValidationAlert'), false, 'an untouched form is not shown as wrong');
  await page.fill('#vContactName', 'Stage Tester');
  await tap(5);
  assert.ok(await page.isVisible('#stepReviewPane'), 'missing details hold the visitor stage');
  const clear = await page.evaluate(() => {
    const t = document.querySelector('.toast').getBoundingClientRect();
    return t.top - document.querySelector('.pwa-stepper').getBoundingClientRect().bottom;
  });
  assert.ok(clear >= 0, `the message sits below the stages, not over them (${clear}px)`);
  await page.fill('#vCompanyName', 'Stage Co');
  await page.fill('#vMobile', qa.uniqueMobile());
  await tap(6);
  await at('stepProductsPane'); // no product yet, so it stops here
  await page.locator('.prod-pick').first().click();
  await tap(6);
  await at('stepConfirmPane');
  assert.equal(await done(), '3,4,5');
  assert.equal(await shown(), '1 Visitor,2 Products,3 Save', 'nothing was scanned, so Scan is not shown as done');
  await tap(4);
  await at('stepReviewPane');
  assert.equal(await done(), '3,5', 'products stay ticked after going back');
  assert.equal(await page.textContent('#backToScanBtn'), 'Scan instead');
  await tap(6);
  await at('stepConfirmPane');
  await tap(4);
  // Scan instead asks before clearing what was entered; Stay keeps everything.
  await page.click('#backToScanBtn');
  await page.waitForSelector('.unsaved-card');
  assert.match(await page.textContent('.unsaved-card'), /Discard these details\?/);
  await page.click('.unsaved-keep');
  await page.waitForSelector('.unsaved-card', { state: 'detached' });
  assert.ok(await page.isVisible('#stepReviewPane'));
  assert.equal(await page.inputValue('#vContactName'), 'Stage Tester');
  assert.equal(await done(), '3,5');
  await page.click('#backToScanBtn');
  await page.click('.unsaved-leave');
  await at('stepScanPane');
  assert.equal(await shown(), '1 Scan,2 Visitor,3 Products,4 Save');
  assert.equal(await done(), '', 'Discard resets the stages');
  assert.equal(await page.inputValue('#vContactName'), '');
  // Nothing entered: no question.
  await page.click('.scan-mode-btn[data-mode="manual"]');
  await page.click('#backToScanBtn');
  await at('stepScanPane');
  assert.equal(await page.locator('.unsaved-card').count(), 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('PHONE-LATE a scan still being read does not fill in the next enquiry', async () => {
  const { ctx, page, errors } = await signedIn({ init: noCamera });
  let release;
  const held = new Promise((r) => { release = r; });
  await page.route('**/api/scan/parse-text', async (route) => { await held; await route.continue(); });
  await page.click('.pwa-nav-btn[data-tab="capture"]');
  await page.click('.scan-mode-btn[data-mode="qr"]');
  const asked = page.waitForRequest('**/api/scan/parse-text');
  await page.setInputFiles('#cardFileInput', path.join(__dirname, 'qa', 'scan-benchmark', 'fixtures', 'qr', 'qr-vcard-clean-p0.png'));
  await asked;
  await page.click('#scanLoaderCancel');
  await page.click('.pwa-nav-btn[data-tab="capture"]');
  const answered = page.waitForResponse('**/api/scan/parse-text');
  release();
  await answered;
  await page.waitForTimeout(1200); // longer than the loader's tick
  assert.ok(await page.isVisible('#stepScanPane'));
  assert.equal(await page.inputValue('#vContactName'), '');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('PHONE-LOADER reading a card or QR code shows a loader, then a tick, or says what went wrong', async () => {
  const { ctx, page, errors } = await signedIn({ init: portraitCamera });
  const title = () => page.textContent('#scanLoaderTitle');
  const hold = async (url) => {
    let answer;
    const wait = new Promise((r) => { answer = r; });
    await page.route(url, async (route) => route.fulfill(await wait));
    return answer;
  };
  const ok = (fields) => ({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, fields, rawText: 'x', confidence: 90 }) });

  // Card photo: the loader covers the wait, then the visitor's name confirms it worked.
  let answer = await hold('**/api/scan/ocr-image');
  await page.click('.pwa-nav-btn[data-tab="capture"]');
  await page.click('#captureOcrBtn');
  await page.waitForSelector('#scanLoader:not(.hidden)');
  assert.equal(await title(), 'Reading the card');
  answer(ok({ contactName: 'Loader Lata', companyName: 'Loader Ltd' }));
  await page.waitForSelector('#scanLoader.is-done');
  assert.equal(await title(), 'Details found');
  assert.match(await page.textContent('#scanLoaderText'), /Loader Lata, Loader Ltd/);
  await page.waitForSelector('#stepReviewPane:not(.hidden)');
  assert.equal(await page.isVisible('#scanLoader'), false);
  assert.ok(await page.isVisible('.pwa-step-btn.done[data-step="3"]'), 'a real scan keeps Scan in the stages, ticked');

  // Phone Back cancels the scan and stays on the scan screen.
  await page.unroute('**/api/scan/ocr-image');
  answer = await hold('**/api/scan/ocr-image');
  await page.click('#backToScanBtn');
  await page.click('#captureOcrBtn');
  await page.waitForSelector('#scanLoader:not(.hidden)');
  await page.goBack();
  await page.waitForSelector('#scanLoader', { state: 'hidden' });
  assert.ok(await page.isVisible('#stepScanPane'));
  answer(ok({ contactName: 'Too Late' }));

  // A failure closes the loader and explains; nothing found never claims success.
  await page.unroute('**/api/scan/ocr-image');
  await page.route('**/api/scan/ocr-image', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Reader is busy"}' }));
  await page.click('#captureOcrBtn');
  await page.waitForFunction(() => /could not be read/.test(document.getElementById('scanStatusBox').textContent));
  assert.equal(await page.isVisible('#scanLoader'), false);
  await page.unroute('**/api/scan/ocr-image');
  await page.route('**/api/scan/ocr-image', (r) => r.fulfill(ok({})));
  await page.click('#captureOcrBtn');
  await page.waitForSelector('#stepReviewPane:not(.hidden)');
  assert.match(await page.textContent('#toastContainer'), /No details could be read/);

  // A photo without a QR code in QR mode.
  await page.click('#backToScanBtn');
  await page.click('.scan-mode-btn[data-mode="qr"]');
  await page.click('#captureOcrBtn');
  await page.waitForFunction(() => /No QR code found/.test(document.getElementById('scanStatusBox').textContent));
  assert.equal(await page.isVisible('#scanLoader'), false);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('PHONE-SELECT the Working at list opens as its own card just under the box and works by finger', async () => {
  const { ctx, page, errors } = await signedIn({ width: 360, height: 640 });
  const box = '#activeExhibitionSelect';
  const chosen = () => page.$eval(box, (s) => s.options[s.selectedIndex].text);
  const before = await chosen();
  await page.tap(box);
  await page.waitForSelector('.lx-dd');
  await page.$eval('.lx-dd', (l) => Promise.all(l.getAnimations().map((a) => a.finished)));
  const gap = await page.evaluate((sel) => {
    const s = document.querySelector(sel).getBoundingClientRect();
    const l = document.querySelector('.lx-dd').getBoundingClientRect();
    return { left: l.left - s.left, right: l.right - s.right, top: l.top - s.bottom, option: document.querySelector('.lx-dd-opt').offsetHeight };
  }, box);
  assert.ok(Math.abs(gap.left) < 1 && Math.abs(gap.right) < 1 && gap.top >= 6 && gap.top <= 12, `same width, a small clear gap under the box (${JSON.stringify(gap)})`);
  assert.ok(gap.option >= 44, 'options are finger-sized');
  // Tapping outside only closes the list; it must not press the button underneath.
  await page.locator('#homeStatTotal').evaluate((b) => { window.__pressed = 0; b.addEventListener('click', () => { window.__pressed += 1; }); });
  const under = await page.locator('#homeStatTotal').boundingBox();
  await page.touchscreen.tap(under.x + under.width / 2, under.y + under.height / 2);
  await page.waitForSelector('.lx-dd', { state: 'detached' });
  assert.ok(await page.isVisible('#homeScreenPane'));
  // A list opened by a tap has no focus anywhere: Esc (a keyboard on a tablet) still closes it.
  await page.tap(box);
  await page.waitForSelector('.lx-dd');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.lx-dd', { state: 'detached' });
  assert.equal(await chosen(), before, 'Esc changes nothing');
  await page.tap(box);
  await page.locator('.lx-dd-opt:not(.is-selected)').first().tap();
  await page.waitForSelector('.lx-dd', { state: 'detached' });
  assert.notEqual(await chosen(), before, 'the tapped exhibition is selected');
  assert.equal(await page.evaluate(() => window.__pressed), 0);
  assert.deepEqual(errors, []);
  await ctx.close();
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

test('PHONE-SIGNOUT signing out asks first, and mentions an unfinished enquiry', async () => {
  const { ctx, page, errors } = await signedIn({ init: noCamera });
  const token = () => page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
  const before = await token();
  await page.click('#profileBtn');
  await page.click('#logoutBtn');
  assert.match(await page.textContent('.unsaved-card'), /Sign out\?.*need your password/s);
  await page.click('.unsaved-keep');
  await page.waitForSelector('.unsaved-card', { state: 'detached' });
  await page.click('#profileBtn');
  await page.click('#logoutBtn');
  assert.ok(await page.locator('.unsaved-icon svg').count(), 'the sign-out icon is shown, not a "!"');
  await page.click('.unsaved-x');
  await page.waitForSelector('.unsaved-card', { state: 'detached' });
  assert.ok(await page.isVisible('#homeScreenPane'));
  assert.equal(await token(), before, 'still signed in');
  await page.click('#homeTypeBtn');
  await page.fill('#vContactName', 'Not Saved');
  // From the profile menu over the typed visitor: one question, which says it isn't saved.
  await page.click('#profileBtn');
  await page.click('#logoutBtn');
  assert.equal(await page.locator('.unsaved-card').count(), 1, 'asked once');
  assert.match(await page.textContent('.unsaved-card'), /not saved yet/);
  await page.click('.unsaved-leave');
  await page.waitForSelector('#loginView:not(.hidden)');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('PHONE-CRUMBS the enquiry sheet shows where you are, and each step goes back', async () => {
  for (const width of [320, 390]) {
    const { ctx, page, errors } = await signedIn({ width, height: 700 });
    const crumbs = () => page.$$eval('#spDetailModalTitle li', (l) => l.map((x) => x.textContent.trim().replace(/\s+/g, ' ')).join(' > '));
    const fits = () => page.$eval('#spDetailModalTitle', (n) => {
      const last = n.querySelector('[aria-current]');
      return last.scrollWidth <= last.clientWidth && last.getBoundingClientRect().right <= document.getElementById('spDetailModalClose').getBoundingClientRect().left;
    });
    await page.click('.pwa-nav-btn[data-tab="history"]');
    await page.locator('.inspect-my-enq-btn').first().click();
    await page.waitForSelector('#editMyEnqBtn');
    assert.match(await crumbs(), /^Enquiries > ENQ-[\d-]+$/);
    assert.ok(await fits());
    for (const [btn, name] of [['#editMyEnqBtn', 'Edit details'], ['#editMyEnqProductsBtn', 'Edit products']]) {
      await page.click(btn);
      assert.match(await crumbs(), new RegExp(`^Enquiries > ENQ-[\\d-]+ > ${name}$`));
      assert.ok(await fits(), `${name} fits at ${width}px`);
      await page.click('[data-crumb-enquiry]');
      await page.waitForSelector('#editMyEnqBtn');
    }
    // Unsaved typing is not lost by tapping a step.
    await page.click('#editMyEnqBtn');
    await page.fill('#ed_notes', 'half typed');
    for (const step of ['[data-crumb-enquiry]', '[data-crumb-root]']) {
      await page.click(step);
      await page.click('.unsaved-keep');
      assert.equal(await page.inputValue('#ed_notes'), 'half typed');
    }
    await page.click('[data-crumb-root]');
    await page.click('.unsaved-leave');
    await page.waitForFunction(() => !document.getElementById('spDetailModalBackdrop').classList.contains('open'));
    assert.ok(await page.isVisible('#historyScreenPane'));
    // Opened from Home, the first step leads back to Home.
    await page.click('.pwa-nav-btn[data-tab="home"]');
    await page.locator('#homeRecentList [data-open-enq]').first().click();
    await page.waitForSelector('#editMyEnqBtn');
    assert.match(await crumbs(), /^Home > ENQ-/);
    await page.click('[data-crumb-root]');
    await page.waitForFunction(() => !document.getElementById('spDetailModalBackdrop').classList.contains('open'));
    assert.ok(await page.isVisible('#homeScreenPane'));
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

test('PHONE-BARS the top and bottom bars stay in place and work on every page', async () => {
  const { ctx, page, errors } = await signedIn({ width: 360, height: 640, init: portraitCamera });
  const nav = (t) => page.click(`.pwa-nav-btn[data-tab="${t}"]`);
  const path = () => page.evaluate(() => window.location.pathname);
  const sheetGone = () => page.waitForFunction(() => !document.getElementById('spDetailModalBackdrop').classList.contains('open') && !document.querySelector('.docs-overlay'));
  // Not just visible: nothing may lie on top of them, and the open page must fit between them.
  const bars = async (where) => {
    await page.waitForTimeout(250);
    const r = await page.evaluate(() => {
      const onTop = (el) => { const b = el.getBoundingClientRect(); return b.height > 0 && el.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)); };
      const head = document.querySelector('.pwa-header').getBoundingClientRect();
      const foot = document.getElementById('bottomNav').getBoundingClientRect();
      const open = [...document.querySelectorAll('.docs-sheet, #spDetailModalBackdrop.open .modal')].map((e) => e.getBoundingClientRect());
      return { logo: onTop(document.querySelector('.pwa-header .pwa-logo-mark')), bell: onTop(document.getElementById('notifBtn')), home: onTop(document.querySelector('.pwa-nav-btn[data-tab="home"]')), top: head.top, fits: open.every((b) => b.top >= head.bottom - 1 && b.bottom <= foot.top + 1) };
    });
    assert.deepEqual(r, { logo: true, bell: true, home: true, top: 0, fits: true }, where);
  };
  const open = async () => { await page.locator('.inspect-my-enq-btn').first().click(); await page.waitForSelector('#editMyEnqBtn'); };
  for (const t of ['home', 'capture', 'chats', 'calendar', 'history']) { await nav(t); await bars(t); }
  await open();
  await bars('enquiry details');
  await page.click('#editMyEnqProductsBtn');
  await bars('edit products');
  await page.click('[data-crumb-enquiry]');
  await page.waitForSelector('#spDocsPanel [data-new="quotation"]');
  await page.click('#spDocsPanel [data-new="quotation"]');
  await page.waitForSelector('.docs-overlay');
  await bars('quotation form');

  // The bottom bar closes what is open; Back then behaves as if it had been closed first.
  await nav('home');
  await sheetGone();
  assert.ok(await page.isVisible('#homeScreenPane'));
  await page.goBack();
  await page.waitForSelector('#historyScreenPane:not(.hidden)');
  assert.equal(await path(), '/app/enquiries');
  await sheetGone();
  // Tapping the tab you are already on just closes the enquiry.
  await open();
  await nav('history');
  await sheetGone();
  await page.waitForFunction(() => !window.history.state?.sheet);
  assert.ok(await page.isVisible('#historyScreenPane'));
  // The bell asks first when something is typed.
  await open();
  await page.click('#editMyEnqBtn');
  await page.fill('#ed_notes', 'half typed');
  await page.click('#notifBtn');
  await page.click('.unsaved-keep');
  assert.equal(await page.inputValue('#ed_notes'), 'half typed');
  await page.click('#notifBtn');
  await page.click('.unsaved-leave');
  await sheetGone();
  assert.ok(await page.isVisible('#notifScreenPane'));
  await bars('notifications');
  assert.deepEqual(errors, []);
  await ctx.close();
});
