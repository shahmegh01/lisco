// QA STALL FIXES: checks for the stall app fixes that the older stall tests do not cover:
// QR codes without contact details, the phone's Back on an open list, where messages appear,
// and the capture, chat, sign-in, account and details behaviour fixed with them.
// Run alone: NODE_ENV=test node --test tests/qa/stall_fixes.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./helpers');
const { parseRawText, detectQrFormat } = require('../../server/utils/cardParser');

const external = Boolean(process.env.QA_BASE_URL); // some checks need the in-process database
let base;
let c;
let browser;
let db;
let inbox;
let rep; // rahul's token
let homeEx; // the exhibition rahul's Home starts on

// Files a run can serve in place of the app's own (empty in normal runs).
const ROUTES = [];

// A camera that shows a plain grey frame (no card), and a native QR reader that returns window.__qr.
const PORTRAIT_CAMERA = `(() => {
  const k = document.createElement('canvas'); k.width = 480; k.height = 640;
  const x = k.getContext('2d'); setInterval(() => { x.fillStyle = '#567'; x.fillRect(0, 0, 480, 640); }, 100);
  if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = async () => k.captureStream(10);
})()`;
const FAKE_QR = 'window.BarcodeDetector = class { async detect() { return window.__qr ? [{ rawValue: window.__qr }] : []; } };';

let seq = 0;
const mobile = () => `9${String(Date.now()).slice(-6)}${String(seq++ % 1000).padStart(3, '0')}`;

test.before(async () => {
  base = await qa.start();
  c = qa.client(base);
  if (!external) {
    db = require('../../server/db');
    inbox = require('../../server/utils/inbox');
  }
  rep = await c.rep('rahul');
  const me = await c.api('GET', '/api/auth/me', { token: rep });
  homeEx = me.body.user.assigned_exhibition_id;
  if (qa.browserExe) browser = await qa.launchBrowser();
});
test.after(async () => {
  if (browser) await browser.close();
  await qa.stop();
});

async function phone({ width = 390, height = 844, user = 'rahul', password = qa.SALES_PASSWORD, init = [], signIn = true } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  for (const r of ROUTES) await ctx.route(r.url, r.handler);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const dialogs = [];
  page.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss().catch(() => {}); });
  for (const s of [].concat(init)) await page.addInitScript(s);
  await page.goto(`${base}/app`);
  if (signIn) {
    await page.fill('#loginIdentifier', user);
    await page.fill('#loginPassword', password);
    await page.click('#loginSubmitBtn');
    await page.waitForSelector('#homeScreenPane:not(.hidden)');
  }
  return { ctx, page, errors, dialogs };
}

const pathOf = (page) => page.evaluate(() => window.location.pathname);
const isShown = (page, sel) => page.evaluate((s) => { const el = document.querySelector(s); return Boolean(el && el.getClientRects().length); }, sel);
const back = (page) => page.evaluate(() => window.history.back());

async function makeEnquiry(token, body) {
  const r = await c.api('POST', '/api/enquiries', { token, body: { exhibition_id: homeEx, products: [{ product_id: 1 }], ...body } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.enquiry;
}

const screen = (page) => page.evaluate(() => (document.getElementById('workspaceView').classList.contains('hidden') ? [] : ['homeScreenPane', 'captureScreenPane', 'historyScreenPane', 'chatsScreenPane', 'notifScreenPane', 'followupsScreenPane', 'calendarScreenPane'])
  .concat(['loginView']).filter((id) => !document.getElementById(id).classList.contains('hidden')).join(','));
const step = (page) => page.evaluate(() => ['stepScanPane', 'stepReviewPane', 'stepProductsPane', 'stepConfirmPane', 'stepSuccessPane']
  .filter((id) => !document.getElementById(id).classList.contains('hidden')).join(','));
const address = (page) => page.evaluate(() => window.location.pathname + window.location.search);
const navActive = (page) => page.evaluate(() => [...document.querySelectorAll('.pwa-nav-btn.active')].map((b) => b.dataset.tab).join(','));
const toasts = (page) => page.evaluate(() => [...document.querySelectorAll('#toastContainer .toast')].map((t) => t.textContent).join(' | '));
const waitToast = (page, re, timeout = 8000) => page.waitForFunction((src) => [...document.querySelectorAll('#toastContainer .toast')].some((t) => new RegExp(src, 'i').test(t.textContent)), re.source, { timeout });
const focused = (page) => page.evaluate(() => (document.activeElement ? document.activeElement.id : ''));
const kept = (page) => page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith('leadpro_sales_draft_v2_')).length);
// Today in India, for follow-ups due today.
const indiaToday = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);

async function newRep(username, exhibitionIds) {
  const admin = await c.admin();
  const r = await c.api('POST', '/api/salespeople', {
    token: admin,
    body: { name: `QA ${username}`, email: `${username}@example.com`, username, password: 'StallQa2026x', exhibition_ids: exhibitionIds },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.salesperson;
}

// Types a visitor by hand and moves on to Products.
async function manualVisitor(page, { name = 'Walk In', company = 'Walk In Co', mob = mobile() } = {}) {
  await page.tap('#homeTypeBtn');
  await page.waitForSelector('#stepReviewPane:not(.hidden)');
  await page.fill('#vContactName', name);
  await page.fill('#vCompanyName', company);
  await page.fill('#vMobile', mob);
  await page.tap('#goToProductsBtn');
  await page.waitForSelector('#stepProductsPane:not(.hidden)');
  return mob;
}

// Products, then Confirm, then Save.
async function chooseAndSave(page) {
  await page.tap('.pwa-prod-card .toggle-prod-btn >> nth=0');
  await page.tap('#goToConfirmBtn');
  await page.waitForSelector('#stepConfirmPane:not(.hidden)');
  await page.tap('#submitEnquiryBtn');
}

async function signOut(page) {
  await page.tap('#profileBtn');
  await page.tap('#logoutBtn');
  await page.tap('.unsaved-layer [data-leave]');
  await page.waitForSelector('#loginView:not(.hidden)');
}

async function signIn(page, user, password = qa.SALES_PASSWORD) {
  await page.fill('#loginIdentifier', user);
  await page.fill('#loginPassword', password);
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#workspaceView:not(.hidden)');
  if (!(await isShown(page, '#homeScreenPane'))) await page.tap('.pwa-nav-btn[data-tab="home"]');
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
}

async function openDetails(page, enquiryId) {
  await page.tap('.pwa-nav-btn[data-tab="history"]');
  await page.tap(`.inspect-my-enq-btn[data-enq-id="${enquiryId}"]`);
  await page.waitForSelector('#spDetailModalBackdrop.open #editMyEnqBtn');
}

// ---------------------------------------------------------------------------------------------
// QR codes
// ---------------------------------------------------------------------------------------------

test('FIX01 QR: a WhatsApp link gives only the WhatsApp number; payment, Wi-Fi and one-word codes give nothing', async () => {
  const wa = parseRawText('https://wa.me/919820144556');
  assert.equal(wa.whatsappNumber, '+919820144556');
  assert.equal(wa.website, '', 'a wa.me link is not the visitor\'s website');
  assert.equal(wa.companyName, '');
  assert.equal(detectQrFormat('https://wa.me/919820144556'), 'whatsapp_url');
  const send = parseRawText('https://api.whatsapp.com/send?phone=971501234567&text=Hello');
  assert.equal(send.whatsappNumber, '+971501234567');
  assert.equal(send.website, '');
  for (const code of ['upi://pay?pa=stall@okhdfc&pn=Shop&am=100', 'UPI://PAY?pa=x@ybl', 'WIFI:S:StallNet;T:WPA;P:secret;;', 'HELLO-STALL-42']) {
    const f = parseRawText(code);
    assert.deepEqual(Object.entries(f).filter(([, v]) => v), [], `${code} holds no contact details`);
  }
  // A website stays the website, and a card with a wa.me line keeps its own mobile and website.
  assert.equal(parseRawText('https://kpumps.example').website, 'https://kpumps.example');
  const card = parseRawText('Rohan Desai\nSales Director\nDesai Fabrication Works\nMob: +91 98220 43318\nwa.me/919811122233\nwww.desaifab.co.in');
  assert.equal(card.mobile, '+919822043318');
  assert.equal(card.whatsappNumber, '+919811122233');
  assert.equal(card.website, 'https://www.desaifab.co.in');
  // The scan service answers the same way.
  const r = await c.api('POST', '/api/scan/parse-text', { token: rep, body: { rawText: 'https://wa.me/919820144556', mode: 'qr' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.fields.whatsappNumber, '+919820144556');
  assert.equal(r.body.fields.website, '');
  const upi = await c.api('POST', '/api/scan/parse-text', { token: rep, body: { rawText: 'upi://pay?pa=stall@okhdfc&pn=Shop', mode: 'qr' } });
  assert.equal(upi.status, 200);
  assert.equal(upi.body.fields.companyName, '');
});

// ---------------------------------------------------------------------------------------------
// Lists and messages
// ---------------------------------------------------------------------------------------------

test('FIX02 the phone\'s Back closes an open list and stays on the screen; a chosen option leaves no extra Back', { timeout: 60000 }, async () => {
  if (!browser) return;
  const { ctx, page, errors } = await phone();
  try {
    await page.tap('.pwa-nav-btn[data-tab="history"]');
    await page.waitForSelector('#historyScreenPane:not(.hidden)');
    assert.equal(await pathOf(page), '/app/enquiries');
    await page.tap('#historyWelcomeFilter');
    await page.waitForSelector('.lx-dd');
    await back(page);
    await page.waitForSelector('.lx-dd', { state: 'detached' });
    await page.waitForTimeout(300);
    assert.equal(await pathOf(page), '/app/enquiries', 'Back only closed the list');
    assert.equal(await isShown(page, '#historyScreenPane'), true);
    // Escape closes a list opened by a finger too, and leaves no step behind (see the last Back).
    await page.tap('#historyWelcomeFilter');
    await page.waitForSelector('.lx-dd');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.lx-dd', { state: 'detached' });
    await page.waitForTimeout(300);
    assert.equal(await pathOf(page), '/app/enquiries');
    // Choose an option: the list's history step goes with it, so one Back returns to Home.
    await page.tap('#historyWelcomeFilter');
    await page.waitForSelector('.lx-dd');
    await page.locator('.lx-dd-opt:not(.is-selected)').first().tap();
    await page.waitForSelector('.lx-dd', { state: 'detached' });
    assert.notEqual(await page.inputValue('#historyWelcomeFilter'), '');
    await page.waitForTimeout(300);
    await back(page);
    await page.waitForSelector('#homeScreenPane:not(.hidden)', { timeout: 5000 });
    assert.equal(await pathOf(page), '/app');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('FIX03 on a phone, messages sit above the bottom bar and the reply box, clear of the chat\'s back button', { timeout: 90000 }, async () => {
  if (!browser || external) return;
  const e = await makeEnquiry(rep, { contact_name: 'Toast Tanvi', company_name: 'Toast Co', mobile: mobile() });
  const conv = await inbox.conversationForEnquiry(e.id, 'whatsapp');
  await inbox.addMessage({ conversationId: conv.id, direction: 'in', body: 'hello', status: 'received' });
  for (const width of [360, 390]) {
    const { ctx, page } = await phone({ width, height: width === 360 ? 740 : 844 });
    try {
      await page.goto(`${base}/app/chats`);
      await page.tap('#chatsMount .lx-item:has-text("Toast Tanvi")');
      await page.waitForSelector('#lxBack');
      await page.waitForSelector('.lx-composer');
      const r = await page.evaluate(() => {
        const box = document.getElementById('toastContainer');
        box.replaceChildren();
        const t = document.createElement('div');
        t.className = 'toast';
        t.textContent = 'Message could not be sent. Check the connection and try again.';
        box.appendChild(t);
        const rect = (el) => { const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right }; };
        const composer = [...document.querySelectorAll('.lx-composer')].find((el) => el.getClientRects().length);
        return { toast: rect(t), back: rect(document.getElementById('lxBack')), composer: rect(composer), nav: rect(document.getElementById('bottomNav')) };
      });
      const overlaps = (a, b) => a.top < b.bottom && a.bottom > b.top && a.left < b.right && a.right > b.left;
      assert.equal(overlaps(r.toast, r.back), false, `${width}px: the message covers the back button ${JSON.stringify(r)}`);
      assert.ok(r.toast.bottom <= r.composer.top + 1, `${width}px: the message covers the reply box ${JSON.stringify(r)}`);
      assert.ok(r.toast.bottom <= r.nav.top, `${width}px: the message covers the bottom bar ${JSON.stringify(r)}`);
    } finally {
      await ctx.close();
    }
  }
});

// ---------------------------------------------------------------------------------------------
// Sign in, sign out, an account turned off, a new password
// ---------------------------------------------------------------------------------------------

test('FIX04 sign-in: a wrong password is said once and the password is ready to retype; the boxes empty after sign-in and sign-out', { timeout: 60000 }, async () => {
  if (!browser) return;
  const { ctx, page, errors } = await phone({ signIn: false });
  try {
    await page.fill('#loginIdentifier', 'rahul');
    await page.fill('#loginPassword', 'NotTheRightOne1');
    await page.click('#loginSubmitBtn');
    await page.waitForSelector('#loginErrorBox:not(.hidden)');
    await page.waitForTimeout(400);
    assert.equal(await toasts(page), '', 'the message is said once, in the box above the form');
    assert.equal(await focused(page), 'loginPassword', 'the password is ready to be typed again');
    // Shown, then signed in: the password is gone from the box and hidden again.
    await page.tap('#togglePasswordBtn');
    assert.equal(await page.getAttribute('#loginPassword', 'type'), 'text');
    await signIn(page, 'rahul');
    assert.equal(await page.inputValue('#loginPassword'), '');
    assert.equal(await page.getAttribute('#loginPassword', 'type'), 'password');
    // Signed out: both boxes are empty and the password is hidden.
    await signOut(page);
    assert.equal(await page.inputValue('#loginIdentifier'), '');
    assert.equal(await page.inputValue('#loginPassword'), '');
    assert.equal(await page.getAttribute('#loginPassword', 'type'), 'password');
    assert.equal((await page.textContent('#togglePasswordBtn')).trim(), 'Show');
    assert.equal(await address(page), '/app', 'the next person starts on Home, not on the last one\'s screen');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('FIX05 an account turned off while in use: back at sign-in with one message and nothing left from before', { timeout: 60000 }, async () => {
  if (!browser) return;
  const sp = await newRep('qaoff1', [homeEx]);
  const { ctx, page } = await phone({ user: 'qaoff1', password: 'StallQa2026x' });
  try {
    await waitToast(page, /Signed in as/);
    const admin = await c.admin();
    const off = await c.api('PATCH', `/api/salespeople/${sp.id}/toggle`, { token: admin });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    await page.tap('.pwa-nav-btn[data-tab="history"]'); // the next request finds the sign-in ended
    await page.waitForSelector('#loginView:not(.hidden)');
    assert.equal(await toasts(page), '', 'no "Signed in as" left on the sign-in page');
    assert.match(await page.textContent('#loginErrorBox'), /^(You were signed out\. Please sign in again\.|Your account has been turned off by the admin\.)$/);
    assert.equal(await page.inputValue('#loginPassword'), '');
    // Signing in again says why, once.
    await page.fill('#loginIdentifier', 'qaoff1');
    await page.fill('#loginPassword', 'StallQa2026x');
    await page.click('#loginSubmitBtn');
    await page.waitForFunction(() => /turned off/.test(document.getElementById('loginErrorBox').textContent));
    assert.equal((await page.textContent('#loginErrorBox')).trim(), 'Your account has been turned off by the admin.');
    await page.waitForTimeout(400);
    assert.equal(await toasts(page), '', 'not said a second time');
  } finally {
    await ctx.close();
  }
  // When the server's answer says the account is turned off, the sign-in page says so at once.
  const other = await phone();
  try {
    await other.page.route((url) => url.pathname === '/api/enquiries', (r) => r.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'Account is inactive or not found' }) }));
    await other.page.tap('.pwa-nav-btn[data-tab="history"]');
    await other.page.waitForSelector('#loginView:not(.hidden)');
    assert.equal((await other.page.textContent('#loginErrorBox')).trim(), 'Your account has been turned off by the admin.');
    await other.page.waitForTimeout(400);
    assert.equal(await toasts(other.page), '');
  } finally {
    await other.ctx.close();
  }
});

test('FIX06 Change password (profile menu) checks the current password, the repeat and the rules, then signs out the other phones', { timeout: 60000 }, async () => {
  if (!browser) return;
  await newRep('qapw1', [homeEx]);
  const otherPhone = await c.login('qapw1', 'StallQa2026x');
  const { ctx, page, errors } = await phone({ user: 'qapw1', password: 'StallQa2026x' });
  try {
    await page.tap('#profileBtn');
    await page.tap('#openPwBtn');
    await page.waitForSelector('#appPwCurrent', { state: 'visible' });
    // Only the new password typed.
    await page.fill('#appPwNew', 'BrandNewQa2027');
    await page.tap('#appPwBtn');
    await page.waitForSelector('#appPwError:not(.hidden)');
    assert.equal((await page.textContent('#appPwError')).trim(), 'Fill in your current and new password.');
    assert.equal(await focused(page), 'appPwCurrent');
    // A wrong current password is said in the form, and this phone stays signed in.
    await page.fill('#appPwCurrent', 'NotMyPassword1');
    await page.fill('#appPwConfirm', 'BrandNewQa2027');
    await page.tap('#appPwBtn');
    await page.waitForFunction(() => /current password is incorrect/i.test(document.getElementById('appPwError').textContent));
    assert.equal(await screen(page), 'homeScreenPane');
    assert.ok(await page.isVisible('#pwModalBackdrop.open'), 'the pop-up stays open');
    assert.equal(await focused(page), 'appPwCurrent');
    // The repeat must match, and the server's rules apply.
    await page.fill('#appPwCurrent', 'StallQa2026x');
    await page.fill('#appPwConfirm', 'BrandNewQa2028');
    await page.tap('#appPwBtn');
    await page.waitForFunction(() => document.getElementById('appPwError').textContent.trim() === 'The two new passwords do not match.');
    await page.fill('#appPwNew', 'short1');
    await page.fill('#appPwConfirm', 'short1');
    await page.tap('#appPwBtn');
    await page.waitForFunction(() => /at least 10 characters/.test(document.getElementById('appPwError').textContent));
    // Changed: the other phone is signed out, this one is not.
    await page.fill('#appPwNew', 'BrandNewQa2027');
    await page.fill('#appPwConfirm', 'BrandNewQa2027');
    await page.tap('#appPwBtn');
    await waitToast(page, /^Password changed\. You were signed out on 1 other device\.$/);
    await page.waitForSelector('#pwModalBackdrop:not(.open)', { state: 'attached' }); // the pop-up closes
    assert.equal(await page.locator('.unsaved-layer').count(), 0, 'nothing asked after a change');
    assert.equal(await page.inputValue('#appPwCurrent'), '');
    assert.equal((await c.api('GET', '/api/auth/me', { token: otherPhone })).status, 401);
    await c.login('qapw1', 'BrandNewQa2027');
    await page.tap('.pwa-nav-btn[data-tab="history"]');
    await page.waitForSelector('#historyScreenPane:not(.hidden)');
    assert.equal(await screen(page), 'historyScreenPane', 'still signed in here');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('FIX07 "Set a new password" can be left with Sign out, also after a refresh', { timeout: 60000 }, async () => {
  if (!browser || external) return;
  await newRep('qaforceout', [homeEx]);
  await db.run('UPDATE users SET must_change_password = 1 WHERE username = ?', ['qaforceout']);
  const { ctx, page } = await phone({ signIn: false });
  try {
    await page.fill('#loginIdentifier', 'qaforceout');
    await page.fill('#loginPassword', 'StallQa2026x');
    await page.click('#loginSubmitBtn');
    await page.waitForSelector('#forcePasswordOverlay.open');
    await page.reload();
    await page.waitForSelector('#forcePasswordOverlay.open');
    const token = await page.evaluate(() => localStorage.getItem('leadpro_sales_token') || sessionStorage.getItem('leadpro_sales_token'));
    assert.ok(token);
    await page.tap('#forcePwSignOut');
    await page.waitForSelector('#forcePasswordOverlay.open', { state: 'detached' });
    await page.waitForSelector('#loginForm', { state: 'visible' });
    assert.equal(await page.evaluate(() => localStorage.getItem('leadpro_sales_token') || sessionStorage.getItem('leadpro_sales_token')), null);
    assert.equal(await page.inputValue('#loginIdentifier'), '');
    assert.equal(await page.inputValue('#loginPassword'), '');
    assert.equal((await c.api('GET', '/api/auth/me', { token })).status, 401, 'the sign-in is ended on the server too');
    await page.reload();
    await page.waitForSelector('#loginForm', { state: 'visible' });
    assert.equal(await page.isVisible('#forcePasswordOverlay.open'), false);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Start-up and the unfinished visitor
// ---------------------------------------------------------------------------------------------

test('FIX08 a slow product list at start says it is loading and then opens the app', { timeout: 90000 }, async () => {
  if (!browser) return;
  const { ctx, page } = await phone();
  try {
    await page.route((url) => url.pathname === '/api/products', async (route) => {
      await new Promise((r) => { setTimeout(r, 15000); });
      await route.continue().catch(() => {});
    });
    await page.reload();
    await page.waitForSelector('#bootLoading:not(.hidden)', { timeout: 14500 });
    assert.match(await page.textContent('#bootLoading'), /Loading the product list/);
    assert.equal(await page.isVisible('#loginForm'), false, 'no sign-in form while signed in');
    assert.equal(await page.isVisible('#bootNotice'), false, 'no "can\'t reach" notice');
    await page.waitForSelector('#homeScreenPane:not(.hidden)', { timeout: 30000 });
    assert.equal(await page.isVisible('#bootLoading'), false);
  } finally {
    await ctx.close();
  }
});

test('FIX09 the next person\'s kept visitor comes back without the last person\'s card text', { timeout: 90000 }, async () => {
  if (!browser) return;
  const { ctx, page } = await phone({ user: 'priya', init: [PORTRAIT_CAMERA, FAKE_QR] });
  try {
    await page.tap('#homeTypeBtn');
    await page.waitForSelector('#stepReviewPane:not(.hidden)');
    await page.fill('#vContactName', 'Priya Visitor');
    await page.fill('#vCompanyName', 'Priya Co');
    await signOut(page);
    // Rahul scans a QR code on the same phone and signs out without saving.
    await signIn(page, 'rahul');
    await page.tap('#homeScanQrBtn');
    await page.waitForSelector('#captureOcrBtn:not([disabled])');
    const card = ['BEGIN:VCARD', 'VERSION:3.0', 'FN:Kiran Desai', 'ORG:Desai Castings Pvt Ltd', 'TEL;TYPE=CELL:+91 98111 22233', 'END:VCARD'].join('\n');
    await page.evaluate((q) => { window.__qr = q; }, card);
    await page.waitForSelector('#stepReviewPane:not(.hidden)', { timeout: 30000 });
    await page.evaluate(() => { window.__qr = ''; });
    assert.match(await page.textContent('#rawScanSummaryText'), /Kiran Desai/);
    await signOut(page);
    // Priya carries on with her own visitor: nothing of Rahul's is on the form.
    await signIn(page, 'priya');
    await page.waitForSelector('#resumeDraftCard:not(.hidden)');
    await page.tap('#resumeDraftBtn');
    await page.waitForSelector('#stepReviewPane:not(.hidden)');
    assert.equal(await page.inputValue('#vContactName'), 'Priya Visitor');
    assert.equal(await page.inputValue('#vMobile'), '');
    const leftover = await page.evaluate(() => ({
      raw: document.getElementById('rawScanSummaryBox').classList.contains('hidden') ? '' : document.getElementById('rawScanSummaryText').textContent,
      text: document.getElementById('rawScanSummaryText').textContent,
    }));
    assert.doesNotMatch(`${leftover.raw} ${leftover.text}`, /Kiran|Desai/);
  } finally {
    await ctx.close();
  }
});

test('FIX10 Home: Discard on the unfinished enquiry asks first', { timeout: 60000 }, async () => {
  if (!browser) return;
  const { ctx, page, dialogs } = await phone();
  try {
    await page.tap('#homeTypeBtn');
    await page.waitForSelector('#stepReviewPane:not(.hidden)');
    await page.fill('#vContactName', 'Draft Dinesh');
    await page.fill('#vCompanyName', 'Draft Co');
    await page.tap('.pwa-nav-btn[data-tab="home"]');
    await page.waitForSelector('#resumeDraftCard:not(.hidden)');
    await page.tap('#discardDraftBtn');
    await page.waitForSelector('.unsaved-layer');
    assert.match(await page.textContent('.unsaved-layer h3'), /Discard this visitor\?/);
    assert.match(await page.textContent('.unsaved-layer p'), /Draft Dinesh, Draft Co/);
    await page.tap('.unsaved-layer [data-keep]'); // "Keep it"
    await page.waitForSelector('.unsaved-layer', { state: 'detached' });
    assert.equal(await isShown(page, '#resumeDraftCard'), true, 'kept');
    assert.equal(await kept(page), 1);
    await page.tap('#discardDraftBtn');
    await page.waitForSelector('.unsaved-layer');
    await page.tap('.unsaved-layer [data-leave]'); // "Discard"
    await waitToast(page, /Unfinished enquiry discarded/);
    assert.equal(await isShown(page, '#resumeDraftCard'), false);
    assert.equal(await kept(page), 0);
    assert.deepEqual(dialogs, []);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Capture: phone numbers, long text, scans, the duplicate question, Back
// ---------------------------------------------------------------------------------------------

test('FIX11 phone numbers: landlines and numbers from abroad pass, an unusual one gets a note once, letters are refused; Edit details agrees', { timeout: 90000 }, async () => {
  if (!browser) return;
  const e = await makeEnquiry(rep, { contact_name: 'Edit Phone Esha', company_name: 'Edit Phone Co', mobile: mobile() });
  const { ctx, page } = await phone();
  try {
    await page.tap('#homeTypeBtn');
    await page.waitForSelector('#stepReviewPane:not(.hidden)');
    await page.fill('#vContactName', 'Landline Lata');
    await page.fill('#vCompanyName', 'Landline Co');
    const next = async () => { await page.tap('#goToProductsBtn'); await page.waitForTimeout(250); return step(page); };
    const alert = () => page.evaluate(() => { const a = document.getElementById('reviewValidationAlert'); return { text: a.textContent, note: a.classList.contains('is-note'), shown: !a.classList.contains('hidden') }; });
    await page.fill('#vMobile', '98200 1234x');
    assert.equal(await next(), 'stepReviewPane', 'letters are refused');
    assert.match((await alert()).text, /letters are not allowed/);
    assert.equal((await alert()).note, false);
    // An unusual number may still be right: a note the first time, and Next again keeps it.
    await page.fill('#vMobile', '2345 6789');
    assert.equal(await next(), 'stepReviewPane');
    const a = await alert();
    assert.ok(a.shown && a.note, JSON.stringify(a));
    assert.match(a.text, /reads as 8 digits/);
    assert.match(a.text, /tap Next again/);
    assert.equal(await next(), 'stepProductsPane', 'Next again keeps it');
    // A landline with its STD code and numbers from abroad pass at once.
    for (const num of ['020 2345 6789', '+44 20 7946 0958', '+1 (415) 555-0134', '+971 4 123 4567']) {
      await page.tap('#backToReviewBtn');
      await page.waitForSelector('#stepReviewPane:not(.hidden)');
      await page.fill('#vMobile', num);
      assert.equal(await next(), 'stepProductsPane', `${num}: ${(await alert()).text}`);
    }
    // Edit details takes the same numbers, and the server keeps them.
    await page.tap('.pwa-nav-btn[data-tab="home"]');
    await openDetails(page, e.id);
    await page.tap('#editMyEnqBtn');
    await page.waitForSelector('#editEnqForm');
    await page.fill('#ed_mobile', '020 2345 6789');
    await page.fill('#ed_whatsapp_number', '2345 6789');
    await page.tap('#saveEnqEditsBtn');
    await page.waitForSelector('#note_whatsapp_number:not(.hidden)');
    assert.match(await page.textContent('#note_whatsapp_number'), /reads as 8 digits.*tap Save again/);
    assert.equal(await page.isVisible('#note_mobile'), false, 'a landline needs no note');
    await page.tap('#saveEnqEditsBtn');
    await waitToast(page, /Enquiry updated/);
    const saved = (await c.api('GET', `/api/enquiries/${e.id}`, { token: rep })).body.enquiry;
    assert.equal(saved.mobile.replace(/\D/g, ''), '02023456789');
    assert.equal(saved.whatsapp_number.replace(/\D/g, ''), '23456789');
  } finally {
    await ctx.close();
  }
});

test('FIX12 a pasted text longer than a box takes is cut there with a note; Edit details has the same limits', { timeout: 60000 }, async () => {
  if (!browser) return;
  const e = await makeEnquiry(rep, { contact_name: 'Limit Lalita', company_name: 'Limit Co', mobile: mobile() });
  const { ctx, page } = await phone();
  try {
    await page.tap('#homeTypeBtn');
    await page.waitForSelector('#stepReviewPane:not(.hidden)');
    const capture = { vContactName: 120, vCompanyName: 160, vMobile: 32, vWhatsappNumber: 32, vEmail: 254, vDesignation: 120, vWebsite: 300, vAddress: 400, vNotes: 2000 };
    assert.deepEqual(await page.evaluate((ids) => Object.fromEntries(ids.map((id) => [id, document.getElementById(id).maxLength])), Object.keys(capture)), capture);
    const long = 'Shree Ganesh Precision Engineering Works Private Limited '.repeat(4);
    await page.focus('#vCompanyName');
    await page.evaluate((text) => {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      document.getElementById('vCompanyName').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, long);
    await page.keyboard.insertText(long); // what the paste puts in the box
    assert.equal((await page.inputValue('#vCompanyName')).length, 160);
    await waitToast(page, /^Cut to 160 characters, the most this box takes\.$/);
    // Edit details
    await page.tap('.pwa-nav-btn[data-tab="home"]');
    await openDetails(page, e.id);
    await page.tap('#editMyEnqBtn');
    await page.waitForSelector('#editEnqForm');
    const edit = { ed_contact_name: 120, ed_company_name: 160, ed_mobile: 32, ed_email: 254, ed_designation: 120, ed_website: 300, ed_address: 400, ed_notes: 2000 };
    const got = await page.evaluate((ids) => Object.fromEntries(ids.filter((id) => document.getElementById(id)).map((id) => [id, document.getElementById(id).maxLength])), Object.keys(edit));
    assert.deepEqual(got, Object.fromEntries(Object.keys(got).map((k) => [k, edit[k]])));
    assert.ok(Object.keys(got).length >= 6, JSON.stringify(got));
  } finally {
    await ctx.close();
  }
});

test('FIX13 a rescan fills only empty boxes; a different reading of a filled detail (typed or scanned) is offered with Use, not written over it', { timeout: 90000 }, async () => {
  if (!browser) return;
  const { ctx, page } = await phone({ init: [PORTRAIT_CAMERA, FAKE_QR] });
  const vcard = (lines) => ['BEGIN:VCARD', 'VERSION:3.0', ...lines, 'END:VCARD'].join('\n');
  const scan = async (q) => {
    await page.waitForSelector('#captureOcrBtn:not([disabled])');
    await page.evaluate((x) => { window.__qr = x; }, q);
    await page.waitForSelector('#stepReviewPane:not(.hidden)', { timeout: 30000 });
    await page.evaluate(() => { window.__qr = ''; });
  };
  try {
    await page.tap('#homeScanQrBtn');
    await scan(vcard(['FN:Rohan Mehta', 'ORG:Kirloskar Pumps', 'TEL;TYPE=CELL:+91 98201 44556']));
    await page.fill('#vContactName', 'Rohan S. Mehta'); // corrected by hand
    await page.tap('#backToScanBtn'); // Rescan
    await scan(vcard(['FN:Rohan Mehta', 'ORG:Kirloskar Brothers', 'EMAIL:rohan@kbl.example']));
    assert.equal(await page.inputValue('#vContactName'), 'Rohan S. Mehta', 'what was typed stays');
    // Changed on purpose (rescan rule): what the earlier scan filled is kept too, and listed below.
    assert.equal(await page.inputValue('#vCompanyName'), 'Kirloskar Pumps', 'what the earlier scan read stays');
    assert.equal(await page.inputValue('#vEmail'), 'rohan@kbl.example', 'an empty box is filled');
    assert.equal((await page.inputValue('#vMobile')).replace(/\D/g, '').slice(-10), '9820144556', 'not read this time: kept');
    await page.waitForSelector('#scanDiffResult:not(.hidden)');
    const panel = await page.textContent('#scanDiffResult');
    assert.match(panel, /The scan reads something else/);
    assert.match(panel, /Contact name\s*Rohan Mehta\s*You have: Rohan S\. Mehta/);
    assert.match(panel, /Company name\s*Kirloskar Brothers\s*You have: Kirloskar Pumps/);
    await waitToast(page, /Some details differ from what you have/);
    await page.tap('#scanDiffResult [data-scan-use="contactName"]');
    assert.equal(await page.inputValue('#vContactName'), 'Rohan Mehta');
    await waitToast(page, /^Used the scan's contact name$/);
    assert.doesNotMatch(await page.textContent('#scanDiffResult'), /Contact name/, 'a used detail leaves the list');
    await page.tap('#scanDiffResult [data-scan-use="companyName"]');
    assert.equal(await page.inputValue('#vCompanyName'), 'Kirloskar Brothers');
    assert.equal(await isShown(page, '#scanDiffResult'), false);
  } finally {
    await ctx.close();
  }
});

test('FIX14 a QR code with no contact details (a payment code) fills nothing and says so', { timeout: 60000 }, async () => {
  if (!browser) return;
  const { ctx, page } = await phone({ init: [PORTRAIT_CAMERA, FAKE_QR] });
  try {
    await page.tap('#homeScanQrBtn');
    await page.waitForSelector('#captureOcrBtn:not([disabled])');
    await page.evaluate(() => { window.__qr = 'upi://pay?pa=stall@okhdfc&pn=Stall%20Shop&am=250'; });
    await waitToast(page, /This QR code has no contact details/, 20000);
    await page.evaluate(() => { window.__qr = ''; });
    assert.equal(await step(page), 'stepScanPane');
    assert.match(await page.textContent('#scanStatusBox'), /This QR code has no contact details/);
    for (const id of ['vContactName', 'vCompanyName', 'vMobile', 'vWhatsappNumber', 'vWebsite']) assert.equal(await page.inputValue(`#${id}`), '', id);
  } finally {
    await ctx.close();
  }
});

test('FIX15 duplicate visitor: an in-app question; another salesperson\'s visitor is named only by its code, my own can be opened', { timeout: 90000 }, async () => {
  if (!browser) return;
  const priya = await c.rep('priya');
  const theirs = await makeEnquiry(priya, { contact_name: 'Hidden Harish', company_name: 'Hidden Works', mobile: mobile() });
  const mine = await makeEnquiry(rep, { contact_name: 'Mine Meera', company_name: 'Mine Traders', mobile: mobile() });
  const { ctx, page, dialogs } = await phone();
  try {
    const buttons = () => page.$$eval('.unsaved-layer [data-leave], .unsaved-layer [data-keep]', (b) => b.map((x) => x.textContent.trim()));
    // Another salesperson's visitor
    await manualVisitor(page, { name: 'Walk In Again', company: 'Again Co', mob: theirs.mobile });
    await chooseAndSave(page);
    await page.waitForSelector('.unsaved-layer');
    let text = await page.textContent('.unsaved-layer');
    assert.match(text, /Registered by another salesperson/);
    assert.match(text, new RegExp(`already registered at this exhibition by another salesperson \\(${theirs.enquiry_code}\\)`));
    assert.doesNotMatch(text, /Hidden Harish|Hidden Works/);
    assert.deepEqual(await buttons(), ['Save as new enquiry', 'Cancel']);
    await page.tap('.unsaved-layer [data-keep]'); // Cancel
    await page.waitForSelector('.unsaved-layer', { state: 'detached' });
    assert.equal(await step(page), 'stepConfirmPane');
    assert.equal((await page.textContent('#submitEnquiryBtn')).trim(), 'Save enquiry');
    await page.tap('#submitEnquiryBtn');
    await page.waitForSelector('.unsaved-layer');
    await page.tap('.unsaved-layer [data-leave]'); // Save as new enquiry
    await page.waitForSelector('#stepSuccessPane:not(.hidden)');
    // My own earlier visitor: who it is, and it can be opened.
    await page.tap('.pwa-nav-btn[data-tab="home"]');
    await manualVisitor(page, { name: 'Meera Again', company: 'Mine Traders', mob: mine.mobile });
    await chooseAndSave(page);
    await page.waitForSelector('.unsaved-layer');
    text = await page.textContent('.unsaved-layer');
    assert.match(text, /Visitor already saved/);
    assert.match(text, new RegExp(`Mine Meera, Mine Traders \\(${mine.enquiry_code}\\), saved on `));
    // Changed on purpose: opening my own earlier enquiry is now the main button (the "leave" one).
    assert.deepEqual(await buttons(), ['Open existing enquiry', 'Save as new enquiry']);
    await page.tap('.unsaved-layer [data-leave]'); // Open existing enquiry
    await page.waitForSelector('#spDetailModalBackdrop.open #editMyEnqBtn');
    assert.match(await page.textContent('#spDetailModalTitle'), new RegExp(mine.enquiry_code));
    assert.equal(await kept(page), 1, 'the visitor being typed is kept');
    assert.deepEqual(dialogs, [], 'no browser pop-ups');
    const same = (await c.api('GET', `/api/enquiries?limit=100&search=${theirs.mobile.slice(-10)}`, { token: rep })).body.enquiries;
    assert.equal(same.length, 1, 'one new enquiry for the other salesperson\'s visitor');
  } finally {
    await ctx.close();
  }
});

test('FIX16 the phone\'s Back walks back through the steps and keeps the visitor; after Save, Back from a chat returns to the saved screen and then leaves', { timeout: 90000 }, async () => {
  if (!browser) return;
  const { ctx, page, errors } = await phone();
  const at = (sel) => page.waitForSelector(sel, { timeout: 5000 });
  try {
    await manualVisitor(page, { name: 'Steps Sunil', company: 'Steps Co' });
    await page.tap('.pwa-prod-card .toggle-prod-btn >> nth=0');
    await page.tap('#goToConfirmBtn');
    await at('#stepConfirmPane:not(.hidden)');
    await back(page);
    await at('#stepProductsPane:not(.hidden)');
    await back(page);
    await at('#stepReviewPane:not(.hidden)');
    assert.equal(await page.inputValue('#vContactName'), 'Steps Sunil');
    // The on-screen buttons and Back agree.
    await page.tap('#goToProductsBtn');
    await at('#stepProductsPane:not(.hidden)');
    await page.tap('#goToConfirmBtn');
    await at('#stepConfirmPane:not(.hidden)');
    await page.tap('#backToProductsBtn');
    await at('#stepProductsPane:not(.hidden)');
    await back(page);
    await at('#stepReviewPane:not(.hidden)');
    await back(page); // the first step's Back leaves New enquiry; the visitor is kept
    await at('#homeScreenPane:not(.hidden)');
    assert.equal(await pathOf(page), '/app');
    assert.equal(await isShown(page, '#resumeDraftCard'), true);
    // Continue and save.
    await page.tap('#resumeDraftBtn');
    await at('#stepReviewPane:not(.hidden)');
    await page.tap('#goToProductsBtn');
    await at('#stepProductsPane:not(.hidden)');
    await page.tap('#goToConfirmBtn');
    await at('#stepConfirmPane:not(.hidden)');
    await page.tap('#submitEnquiryBtn');
    await at('#stepSuccessPane:not(.hidden)');
    await page.waitForTimeout(300);
    // A chat opened from the saved screen: one Back returns to it.
    await page.tap('.welcome-chat-btn[data-channel="whatsapp"]');
    await page.waitForFunction(() => /^\/app\/chats\/\d+$/.test(window.location.pathname));
    await page.waitForSelector('#lxBack');
    await back(page);
    await at('#stepSuccessPane:not(.hidden)');
    assert.equal(await pathOf(page), '/app/new');
    // Back from the saved screen leaves New enquiry, not into the saved visitor's steps.
    await back(page);
    await at('#homeScreenPane:not(.hidden)');
    assert.equal(await pathOf(page), '/app');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Chats, details, Follow-ups, Notifications
// ---------------------------------------------------------------------------------------------

test('FIX17 a chat opened from Notifications needs one Back; one that cannot be opened leaves no step of its own', { timeout: 90000 }, async () => {
  if (!browser || external) return;
  const chatWith = async (name) => {
    const e = await makeEnquiry(rep, { contact_name: name, company_name: `${name} Co`, mobile: mobile() });
    const conv = await inbox.conversationForEnquiry(e.id, 'whatsapp');
    await inbox.addMessage({ conversationId: conv.id, direction: 'in', body: 'Need the price list', status: 'received' });
    return conv;
  };
  const conv = await chatWith('Chat Back Charu');
  const broken = await chatWith('Chat Fail Farid');
  const { ctx, page } = await phone();
  const row = (name) => `#notifMount .lx-notif:has-text("${name}")`;
  try {
    await page.tap('#notifBtn');
    await page.waitForSelector(row('Chat Back Charu'));
    await page.tap(row('Chat Back Charu'));
    await page.waitForFunction((id) => window.location.pathname === `/app/chats/${id}`, conv.id);
    await page.waitForSelector('.lx-composer');
    await back(page);
    await page.waitForSelector('#notifScreenPane:not(.hidden)');
    assert.equal(await pathOf(page), '/app/notifications');
    // A chat that can't be opened just now: the address is the Chats list, and one Back returns.
    await page.route((url) => url.pathname.startsWith(`/api/inbox/conversations/${broken.id}`), (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Database busy"}' }));
    await page.waitForSelector(row('Chat Fail Farid'));
    await page.tap(row('Chat Fail Farid'));
    await waitToast(page, /Couldn't open the chat/);
    await page.waitForFunction(() => window.location.pathname === '/app/chats');
    await back(page);
    await page.waitForSelector('#notifScreenPane:not(.hidden)');
    assert.equal(await pathOf(page), '/app/notifications');
  } finally {
    await ctx.close();
  }
});

test('FIX18 a refresh keeps open details and the Follow-ups Done tab; Follow-ups and Notifications light the right place', { timeout: 90000 }, async () => {
  if (!browser) return;
  const e = await makeEnquiry(rep, { contact_name: 'Refresh Rekha', company_name: 'Refresh Co', mobile: mobile() });
  const fu = await c.api('POST', '/api/followups', { token: rep, body: { title: 'Call Rekha about the quote', followup_type: 'call', date: indiaToday(), enquiry_id: e.id } });
  assert.equal(fu.status, 201, JSON.stringify(fu.body));
  const { ctx, page, errors } = await phone();
  try {
    await openDetails(page, e.id);
    assert.equal(await address(page), `/app/enquiries?enquiry=${e.id}`);
    await page.reload();
    await page.waitForSelector('#spDetailModalBackdrop.open #editMyEnqBtn');
    assert.match(await page.textContent('#spDetailModalTitle'), new RegExp(e.enquiry_code));
    assert.equal(await navActive(page), 'history');
    await back(page); // Back closes the details and stays on Enquiries
    await page.waitForFunction(() => !document.getElementById('spDetailModalBackdrop').classList.contains('open'));
    assert.equal(await address(page), '/app/enquiries');
    assert.equal(await screen(page), 'historyScreenPane');
    // Follow-ups belongs with the Calendar tab, which is lit; details opened from it say where they came from.
    await page.tap('.pwa-nav-btn[data-tab="home"]');
    await page.tap('#homeFollowupsAll');
    await page.waitForSelector('#followupsMount .fu-item:has-text("Call Rekha") [data-fu-open]');
    assert.equal(await navActive(page), 'calendar');
    await page.tap('#followupsMount .fu-item:has-text("Call Rekha") [data-fu-open]');
    await page.waitForSelector('.docs-overlay [data-act="open-visitor"]');
    await page.tap('.docs-overlay [data-act="open-visitor"]');
    await page.waitForSelector('#spDetailModalBackdrop.open #editMyEnqBtn');
    assert.equal((await page.textContent('#spDetailModalTitle [data-crumb-root]')).trim(), 'Follow-ups');
    await page.tap('#spDetailModalClose');
    await page.waitForFunction(() => !document.getElementById('spDetailModalBackdrop').classList.contains('open'));
    // The Done tab is in the address, so a refresh stays on it.
    await page.tap('#followupsMount [data-tab="done"]');
    await page.waitForFunction(() => window.location.search === '?tab=done');
    await page.reload();
    await page.waitForSelector('#followupsMount [data-tab="done"][aria-selected="true"]');
    assert.equal(await pathOf(page), '/app/followups');
    // Notifications belongs to the bell: it is marked, and no bottom-bar tab is lit.
    await page.tap('#notifBtn');
    await page.waitForSelector('#notifScreenPane:not(.hidden)');
    assert.equal(await navActive(page), '');
    assert.equal(await page.getAttribute('#notifBtn', 'aria-current'), 'page');
    await page.tap('.pwa-nav-btn[data-tab="home"]');
    assert.equal(await page.getAttribute('#notifBtn', 'aria-current'), null);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('FIX19 Working at offers only open exhibitions, an upcoming one shown as not open yet; an admin\'s list is called All enquiries', { timeout: 60000 }, async () => {
  if (!browser) return;
  const admin = await c.admin();
  const exs = (await c.api('GET', '/api/exhibitions', { token: admin })).body.exhibitions || [];
  const upcoming = exs.find((x) => x.status === 'upcoming');
  if (!upcoming) return;
  await newRep('qapicker', [homeEx, upcoming.id]);
  let { ctx, page } = await phone({ user: 'qapicker', password: 'StallQa2026x' });
  try {
    const opts = await page.$$eval('#activeExhibitionSelect option', (os) => os.map((o) => ({ value: o.value, text: o.textContent, disabled: o.disabled })));
    assert.deepEqual(opts.filter((o) => !o.disabled).map((o) => o.value), [String(homeEx)]);
    const later = opts.find((o) => o.value === String(upcoming.id));
    assert.ok(later && later.disabled && / \(not open yet\)$/.test(later.text), JSON.stringify(opts));
    assert.equal(await page.inputValue('#activeExhibitionSelect'), String(homeEx));
    assert.equal(await page.textContent('#historyHeading'), 'My enquiries');
  } finally {
    await ctx.close();
  }
  ({ ctx, page } = await phone({ user: 'admin', password: qa.ADMIN_PASSWORD }));
  try {
    assert.equal(await page.textContent('#historyHeading'), 'All enquiries');
    assert.equal((await page.textContent('#viewMyEnquiriesAfterBtn')).trim(), 'All enquiries');
  } finally {
    await ctx.close();
  }
});

test('FIX20 Edit products: a quantity out of range is shown by its line and Save waits until it is right', { timeout: 60000 }, async () => {
  if (!browser) return;
  const e = await makeEnquiry(rep, { contact_name: 'Qty Line Lekha', company_name: 'Qty Line Co', mobile: mobile(), products: [{ product_id: 1, quantity: 2 }] });
  const { ctx, page } = await phone();
  const qty = '.rep-prod-qty[data-idx="0"]';
  const savedQty = async () => Number((await c.api('GET', `/api/enquiries/${e.id}`, { token: rep })).body.enquiry.products[0].quantity);
  try {
    await openDetails(page, e.id);
    await page.tap('#editMyEnqProductsBtn');
    await page.waitForSelector('#repProdForm');
    for (const bad of ['0', '-3', '2.5', '100001', '']) {
      await page.fill(qty, bad);
      await page.locator(qty).blur();
      await page.waitForSelector('[data-qty-error="0"]:not(.hidden)');
      assert.equal((await page.textContent('[data-qty-error="0"]')).trim(), 'Enter a whole number from 1 to 100000.', `"${bad}"`);
      assert.equal(await page.getAttribute(qty, 'aria-invalid'), 'true');
      await page.tap('#saveRepProdBtn');
      await page.waitForSelector('#repProdError:not(.hidden)');
      assert.match(await page.textContent('#repProdError'), /^Check the quantity for /);
      assert.equal(await page.evaluate((s) => document.activeElement.matches(s), qty), true, `"${bad}": the quantity has the focus`);
    }
    assert.equal(await savedQty(), 2, 'nothing was saved');
    await page.fill(qty, '7');
    await page.waitForSelector('[data-qty-error="0"].hidden', { state: 'attached' });
    await page.tap('#saveRepProdBtn');
    await waitToast(page, /Products updated/);
    assert.equal(await savedQty(), 7);
  } finally {
    await ctx.close();
  }
});

test('FIX21 a server message that points to Settings tells a salesperson to ask the admin', { timeout: 60000 }, async () => {
  if (!browser) return;
  const e = await makeEnquiry(rep, { contact_name: 'Settings Sita', company_name: 'Settings Co', mobile: mobile() });
  const { ctx, page } = await phone();
  try {
    await page.route((url) => url.pathname === `/api/enquiries/${e.id}`, (r) => (r.request().method() === 'GET'
      ? r.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'WhatsApp is not set up yet, so nothing was sent. See Settings › Channels.' }) })
      : r.continue()));
    await page.tap('.pwa-nav-btn[data-tab="history"]');
    await page.tap(`.inspect-my-enq-btn[data-enq-id="${e.id}"]`);
    await page.waitForFunction(() => /not set up/.test(document.getElementById('spDetailModalBody').textContent));
    const text = (await page.textContent('#spDetailModalBody')).trim();
    assert.equal(text, 'WhatsApp is not set up yet, so nothing was sent. Ask your admin to set it up.');
  } finally {
    await ctx.close();
  }
});

test('FIX22 the other small controls on a phone are at least 36 px: date chips, alerts, mark all as read, chat ⋯ and details, links in details', { timeout: 90000 }, async () => {
  if (!browser || external) return;
  const e = await makeEnquiry(rep, { contact_name: 'Small Sona', company_name: 'Small Co', mobile: mobile(), email: `sona${Date.now()}@example.com`, website: 'https://small.example' });
  const conv = await inbox.conversationForEnquiry(e.id, 'whatsapp');
  await inbox.addMessage({ conversationId: conv.id, direction: 'in', body: 'hello there', status: 'received' });
  const { ctx, page } = await phone({ width: 360, height: 740 });
  const size = (sel) => page.evaluate((s) => {
    const el = document.querySelector(s);
    if (!el || !el.getClientRects().length) return null;
    const r = el.getBoundingClientRect();
    return Math.round(Math.min(r.width, r.height));
  }, sel);
  const sizes = {};
  try {
    await page.tap('#notifBtn');
    await page.waitForSelector('#lxReadAll');
    sizes.markAllRead = await size('#lxReadAll');
    sizes.turnOnAlerts = await size('#lxDesktopBtn');
    await page.tap('#notifMount .lx-notif:has-text("Small Sona")');
    await page.waitForSelector('#lxMore');
    sizes.chatMore = await size('#lxMore');
    sizes.chatDetails = await size('#lxDetailsToggle');
    await page.tap('.pwa-nav-btn[data-tab="home"]');
    await page.tap('#homeFollowupsAll');
    await page.waitForSelector('#followupsMount [data-fu-new]');
    await page.tap('#followupsMount [data-fu-new]');
    await page.waitForSelector('.docs-overlay [data-quick]');
    sizes.dateChip = await size('.docs-overlay [data-quick]');
    await page.tap('.docs-overlay [data-act="close"]');
    await openDetails(page, e.id);
    sizes.detailLink = await page.evaluate(() => Math.min(...[...document.querySelectorAll('#spDetailModalBody .detail-list dd a')].map((a) => Math.round(a.getBoundingClientRect().height))));
    const small = Object.entries(sizes).filter(([, v]) => v !== null && v < 36);
    assert.deepEqual(small, [], JSON.stringify(sizes));
    assert.ok(Object.values(sizes).filter((v) => v !== null).length >= 6, JSON.stringify(sizes));
  } finally {
    await ctx.close();
  }
});
