// QA STALL FLOWS: the salesperson's phone app (/app) used the way a busy stall uses it.
// Sign in, forced password change, Home, capture (card, QR, manual), review checks, products,
// save, offline, History and enquiry details, quotations, Chats, Follow-ups, Notifications,
// Account, and the layout on small phones and a tablet.
//
// Run alone: NODE_ENV=test node --test tests/qa/stall_flows.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./helpers');

const external = Boolean(process.env.QA_BASE_URL); // some checks need the in-process database
let base;
let c;
let browser;
let db;
let inbox;
let rep; // rahul's token
let homeEx; // the exhibition rahul's Home starts on
let otherEx; // rahul's second active exhibition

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
  otherEx = (me.body.exhibitions.find((e) => e.status === 'active' && e.id !== homeEx) || {}).id;
  if (qa.browserExe) browser = await qa.launchBrowser();
});
test.after(async () => {
  if (browser) await browser.close();
  await qa.stop();
});

async function phone({ width = 390, height = 844, user = 'rahul', password = qa.SALES_PASSWORD, init = [], signIn = true, remember = true } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.dismiss().catch(() => {}));
  for (const s of [].concat(init)) await page.addInitScript(s);
  await page.goto(`${base}/app`);
  if (signIn) {
    await page.fill('#loginIdentifier', user);
    await page.fill('#loginPassword', password);
    if (!remember) await page.uncheck('#rememberSessionCheck');
    await page.click('#loginSubmitBtn');
    await page.waitForSelector('#homeScreenPane:not(.hidden)');
  }
  return { ctx, page, errors };
}

const screen = (page) => page.evaluate(() => (document.getElementById('workspaceView').classList.contains('hidden') ? [] : ['homeScreenPane', 'captureScreenPane', 'historyScreenPane', 'chatsScreenPane', 'notifScreenPane', 'followupsScreenPane', 'calendarScreenPane'])
  .concat(['loginView']).filter((id) => !document.getElementById(id).classList.contains('hidden')).join(','));
const step = (page) => page.evaluate(() => ['stepScanPane', 'stepReviewPane', 'stepProductsPane', 'stepConfirmPane', 'stepSuccessPane']
  .filter((id) => !document.getElementById(id).classList.contains('hidden')).join(','));
const pathOf = (page) => page.evaluate(() => window.location.pathname);
const navActive = (page) => page.evaluate(() => [...document.querySelectorAll('.pwa-nav-btn.active')].map((b) => b.dataset.tab).join(','));
const toasts = (page) => page.evaluate(() => [...document.querySelectorAll('#toastContainer .toast')].map((t) => t.textContent).join(' | '));
const waitToast = (page, re, timeout = 6000) => page.waitForFunction((src) => [...document.querySelectorAll('#toastContainer .toast')].some((t) => new RegExp(src, 'i').test(t.textContent)), re.source, { timeout });
const prompted = (page, timeout = 1500) => page.waitForSelector('.unsaved-layer', { timeout }).then(() => true).catch(() => false);
const sideways = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

async function makeEnquiry(token, body) {
  const r = await c.api('POST', '/api/enquiries', { token, body: { exhibition_id: homeEx, products: [{ product_id: 1 }], ...body } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.enquiry;
}

async function newRep(username, exhibitionIds) {
  const admin = await c.admin();
  const r = await c.api('POST', '/api/salespeople', {
    token: admin,
    body: { name: `QA ${username}`, email: `${username}@example.com`, username, password: 'StallQa2026x', exhibition_ids: exhibitionIds },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.salesperson;
}

// Fills the Visitor step by hand and moves to Products.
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

// ---------------------------------------------------------------------------------------------
// Sign in, forced password change, sign out
// ---------------------------------------------------------------------------------------------

test('STALL01 sign in: clear errors, Show/Hide, remember me on and off', { timeout: 60000 }, async () => {
  if (!browser) return;
  const { ctx, page, errors } = await phone({ signIn: false });
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#loginErrorBox:not(.hidden)');
  assert.match(await page.textContent('#loginErrorBox'), /enter both username\/email and password/i);
  await page.fill('#loginIdentifier', 'rahul');
  await page.fill('#loginPassword', 'wrong-password-1');
  await page.click('#loginSubmitBtn');
  await page.waitForFunction(() => /Invalid login credentials/.test(document.getElementById('loginErrorBox').textContent));
  assert.equal(await screen(page), 'loginView');
  await page.tap('#togglePasswordBtn');
  assert.equal(await page.getAttribute('#loginPassword', 'type'), 'text');
  await page.tap('#togglePasswordBtn');
  assert.equal(await page.getAttribute('#loginPassword', 'type'), 'password');
  // Remember me on: the sign-in survives a new tab (localStorage)
  await page.fill('#loginPassword', qa.SALES_PASSWORD);
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
  assert.match(await page.textContent('#homeGreeting'), /Rahul/);
  assert.deepEqual(await page.evaluate(() => [Boolean(localStorage.getItem('leadpro_sales_token')), Boolean(sessionStorage.getItem('leadpro_sales_token'))]), [true, false]);
  await ctx.close();
  // Remember me off: only this tab (sessionStorage); a refresh keeps it
  const off = await phone({ remember: false });
  assert.deepEqual(await off.page.evaluate(() => [Boolean(localStorage.getItem('leadpro_sales_token')), Boolean(sessionStorage.getItem('leadpro_sales_token'))]), [false, true]);
  await off.page.reload();
  await off.page.waitForSelector('#homeScreenPane:not(.hidden)');
  const tab2 = await off.ctx.newPage();
  await tab2.goto(`${base}/app`);
  await tab2.waitForSelector('#loginView:not(.hidden)');
  await off.ctx.close();
  assert.deepEqual(errors, []);
});

test('STALL02 sign out asks first, then shows an empty sign-in form', { timeout: 60000 }, async () => {
  if (!browser) return;
  const { ctx, page } = await phone();
  await page.tap('#profileBtn'); // Sign out is in the profile menu, beside the bell
  await page.tap('#logoutBtn');
  assert.ok(await prompted(page), 'sign out asks first');
  await page.tap('.unsaved-layer [data-keep]'); // "Stay signed in"
  assert.equal(await screen(page), 'homeScreenPane');
  assert.ok(await page.isHidden('#profileMenu'), 'the menu closed');
  await page.tap('#profileBtn');
  await page.tap('#logoutBtn');
  await page.waitForSelector('.unsaved-layer');
  await page.tap('.unsaved-layer [data-leave]'); // "Sign out"
  await page.waitForSelector('#loginView:not(.hidden)');
  assert.equal(await page.evaluate(() => localStorage.getItem('leadpro_sales_token') || sessionStorage.getItem('leadpro_sales_token')), null);
  // Signing out empties the sign-in form, so the next person on a shared phone starts afresh.
  assert.equal(await page.inputValue('#loginPassword'), '', 'password field is empty after sign out');
  await ctx.close();
});

test('STALL03 forced password change: a wrong current password can be corrected and retried', { timeout: 60000 }, async () => {
  if (!browser || external) return;
  await newRep('qaforce1', [homeEx]);
  await db.run('UPDATE users SET must_change_password = 1 WHERE username = ?', ['qaforce1']);
  const { ctx, page } = await phone({ user: 'qaforce1', password: 'StallQa2026x', signIn: false });
  await page.fill('#loginIdentifier', 'qaforce1');
  await page.fill('#loginPassword', 'StallQa2026x');
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#forcePasswordOverlay.open');
  await page.fill('#forcePwCurrent', 'NotMyPassword1');
  await page.fill('#forcePwNew', 'BrandNewQa2026');
  await page.fill('#forcePwConfirm', 'BrandNewQa2026');
  await page.click('#forcePwSubmit');
  await page.waitForSelector('#forcePwError:not(.hidden)');
  assert.match(await page.textContent('#forcePwError'), /current password is incorrect/i);
  // A wrong current password is a 400 with its own message, not a 401, so the sign-in is kept (the
  // app has no 401 exception for change-password any more: every 401 ends the sign-in). The overlay
  // stays open and the corrected password opens the app.
  await page.fill('#forcePwCurrent', 'StallQa2026x');
  await page.fill('#forcePwNew', 'BrandNewQa2026');
  await page.fill('#forcePwConfirm', 'BrandNewQa2026');
  await page.click('#forcePwSubmit');
  const reachedHome = await page.waitForFunction(() => !document.getElementById('forcePasswordOverlay').classList.contains('open')
    && !document.getElementById('homeScreenPane').classList.contains('hidden'), null, { timeout: 8000 }).then(() => true).catch(() => false);
  assert.ok(reachedHome, `after correcting the current password the app opens (error shown: "${await page.textContent('#forcePwError')}")`);
  await ctx.close();
});

test('STALL04 forced password change survives a refresh', { timeout: 60000 }, async () => {
  if (!browser || external) return;
  await newRep('qaforce2', [homeEx]);
  await db.run('UPDATE users SET must_change_password = 1 WHERE username = ?', ['qaforce2']);
  const { ctx, page } = await phone({ signIn: false });
  await page.fill('#loginIdentifier', 'qaforce2');
  await page.fill('#loginPassword', 'StallQa2026x');
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#forcePasswordOverlay.open');
  await page.reload();
  await page.waitForFunction(() => !document.documentElement.classList.contains('auth-pending'), null, { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(800);
  // After a refresh the start-up sees the account still has its generated password and shows
  // "Set a new password" again before anything else, instead of an empty Home whose every request
  // fails with "Set a new password before using the app".
  assert.ok(await page.isVisible('#forcePasswordOverlay.open'), `the password overlay is shown again (screen: ${await screen(page)}, toasts: ${await toasts(page)})`);
  await ctx.close();
});

test('STALL05 an admin can open the stall app', { timeout: 60000 }, async () => {
  if (!browser) return;
  const { ctx, page, errors } = await phone({ user: 'admin', password: qa.ADMIN_PASSWORD });
  // The way back to the admin is in the profile menu (not crowding the header beside the bell).
  assert.ok(await page.isHidden('#adminLink'));
  await page.tap('#profileBtn');
  assert.ok(await page.isVisible('#ppAdminLink'));
  assert.equal(await page.getAttribute('#ppAdminLink', 'href'), '/admin');
  await page.tap('#profileBtn');
  assert.ok(await page.isVisible('#bottomNav'));
  await page.tap('.pwa-nav-btn[data-tab="history"]');
  await page.waitForSelector('#myEnquiriesList .enq-card');
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ---------------------------------------------------------------------------------------------
// Home
// ---------------------------------------------------------------------------------------------

test('STALL06 Home: greeting, counts and every tile and quick action', { timeout: 90000 }, async () => {
  if (!browser) return;
  const { ctx, page, errors } = await phone({ init: PORTRAIT_CAMERA });
  assert.match(await page.textContent('#homeGreeting'), /^Good (morning|afternoon|evening), Rahul/);
  const list = await c.api('GET', '/api/enquiries?limit=100', { token: rep });
  await page.waitForFunction((n) => document.getElementById('homeTotalCount').textContent === String(n), list.body.pagination.total);
  await page.tap('#homeStatToday');
  await page.waitForSelector('#historyScreenPane:not(.hidden)');
  assert.equal(await pathOf(page), '/app/enquiries');
  assert.equal(await page.getAttribute('#historyTodayChip', 'aria-pressed'), 'true');
  await page.tap('.pwa-nav-btn[data-tab="home"]');
  await page.tap('#homeStatTotal');
  await page.waitForSelector('#historyScreenPane:not(.hidden)');
  assert.equal(await page.getAttribute('#historyTodayChip', 'aria-pressed'), 'false');
  await page.tap('.pwa-nav-btn[data-tab="home"]');
  await page.tap('#homeStatChats');
  await page.waitForSelector('#chatsScreenPane:not(.hidden)');
  assert.equal(await pathOf(page), '/app/chats');
  await page.tap('.pwa-nav-btn[data-tab="home"]');
  await page.tap('#homeFollowupsAll');
  await page.waitForSelector('#followupsScreenPane:not(.hidden)');
  assert.equal(await pathOf(page), '/app/followups');
  for (const [btn, mode] of [['#startNewEnquiryBtn', 'ocr'], ['#homeScanQrBtn', 'qr']]) {
    await page.tap('.pwa-nav-btn[data-tab="home"]');
    await page.tap(btn);
    await page.waitForSelector('#stepScanPane:not(.hidden)');
    assert.equal(await pathOf(page), '/app/new');
    assert.ok(await page.evaluate((m) => document.querySelector(`.scan-mode-btn[data-mode="${m}"]`).classList.contains('active'), mode), `${btn} opens ${mode}`);
    await page.tap('#backToHomeBtn');
    await page.waitForSelector('#homeScreenPane:not(.hidden)');
  }
  await page.tap('#homeTypeBtn');
  await page.waitForSelector('#stepReviewPane:not(.hidden)');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('STALL07 Home "See all" (latest visitors) shows every enquiry, even after the Today tile', { timeout: 60000 }, async () => {
  if (!browser) return;
  const { ctx, page } = await phone();
  await page.tap('#homeStatToday');
  await page.waitForSelector('#historyScreenPane:not(.hidden)');
  await page.tap('.pwa-nav-btn[data-tab="home"]');
  await page.tap('#homeViewAllBtn');
  await page.waitForSelector('#historyScreenPane:not(.hidden)');
  // "See all" clears the history filters, as the All tile does.
  assert.equal(await page.getAttribute('#historyTodayChip', 'aria-pressed'), 'false', `Today filter is off (label: ${await page.textContent('#historyCountLabel')})`);
  await ctx.close();
});

test('STALL08 the "Working at" exhibition picked on Home is kept after a refresh', { timeout: 60000 }, async () => {
  if (!browser || !otherEx) return;
  const { ctx, page } = await phone();
  await page.selectOption('#activeExhibitionSelect', String(otherEx));
  await page.reload();
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
  // The choice is kept for this person on this phone while it is still assigned and active.
  assert.equal(await page.inputValue('#activeExhibitionSelect'), String(otherEx));
  await ctx.close();
});

test('STALL09 with only an upcoming exhibition, New is blocked from the bottom bar too', { timeout: 60000 }, async () => {
  if (!browser) return;
  const admin = await c.admin();
  const exs = (await c.api('GET', '/api/exhibitions', { token: admin })).body.exhibitions || [];
  const upcoming = exs.find((e) => e.status === 'upcoming');
  if (!upcoming) return;
  await newRep('qaupcoming', [upcoming.id]);
  const { ctx, page } = await phone({ user: 'qaupcoming', password: 'StallQa2026x' });
  assert.match(await page.textContent('#exhibitionStatusWarning'), /requires an ACTIVE exhibition/i);
  await page.tap('#startNewEnquiryBtn');
  await waitToast(page, /active assigned exhibition/);
  assert.equal(await screen(page), 'homeScreenPane', 'Home button is blocked');
  await page.tap('.pwa-nav-btn[data-tab="capture"]');
  await page.waitForTimeout(500);
  // The bottom-bar New goes through the same active-exhibition check as Home's button.
  assert.notEqual(await screen(page), 'captureScreenPane', 'bottom-bar New is blocked as well');
  await ctx.close();
});

// ---------------------------------------------------------------------------------------------
// Capture: Enter manually, review checks, products, save
// ---------------------------------------------------------------------------------------------

test('STALL10 manual capture end to end: confirm shows exactly what is saved, one save on a double tap', { timeout: 90000 }, async () => {
  if (!browser) return;
  const { ctx, page, errors } = await phone();
  const digits = mobile();
  const typed = `+91 ${digits.slice(0, 5)}-${digits.slice(5)}`;
  await page.tap('#homeTypeBtn');
  await page.waitForSelector('#stepReviewPane:not(.hidden)');
  await page.fill('#vContactName', 'Nikhil Rao');
  await page.fill('#vCompanyName', 'Rao Hydraulics');
  await page.fill('#vMobile', typed);
  assert.equal(await page.inputValue('#vWhatsappNumber'), typed, 'WhatsApp follows the mobile');
  assert.ok(await page.isChecked('#vSameAsMobile'));
  await page.fill('#vEmail', 'nikhil@raohydraulics.example');
  if (!(await page.evaluate(() => document.getElementById('moreVisitorFields').open))) await page.tap('#moreVisitorFields > summary');
  await page.fill('#vDesignation', 'Maintenance Head');
  await page.fill('#vWebsite', 'raohydraulics.example');
  await page.fill('#vAddress', 'Plot 7, Chakan MIDC, Pune');
  await page.fill('#vNotes', 'Needs two valves by March');
  await page.tap('#goToProductsBtn');
  await page.waitForSelector('#stepProductsPane:not(.hidden)');
  await page.fill('#productSearchInput', 'valve');
  await page.waitForFunction(() => document.querySelectorAll('.pwa-prod-card').length === 1);
  await page.tap('.pwa-prod-card .toggle-prod-btn');
  await page.tap('.pwa-prod-card.selected .qty-inc');
  await page.fill('.pwa-prod-card.selected .req-input', 'Panel mount');
  await page.fill('#productSearchInput', '');
  await page.tap('#goToConfirmBtn');
  await page.waitForSelector('#stepConfirmPane:not(.hidden)');
  const visitor = (await page.textContent('#summaryVisitorBox')).replace(/\s+/g, ' ');
  for (const v of ['Nikhil Rao', 'Rao Hydraulics', typed, 'nikhil@raohydraulics.example', 'Maintenance Head', 'raohydraulics.example', 'Plot 7, Chakan MIDC, Pune', 'Needs two valves by March']) {
    assert.ok(visitor.includes(v), `confirm shows ${v}: ${visitor}`);
  }
  const products = (await page.textContent('#summaryProductsBox')).replace(/\s+/g, ' ');
  assert.match(products, /HydroForce Proportional Valve V90/);
  assert.match(products, /Qty: 2/);
  assert.match(products, /Panel mount/);
  let posts = 0;
  page.on('request', (r) => { if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/enquiries') posts += 1; });
  await page.locator('#submitEnquiryBtn').dblclick(); // an impatient double tap
  await page.waitForSelector('#stepSuccessPane:not(.hidden)');
  assert.equal(posts, 1, 'one POST for a double tap');
  const code = (await page.textContent('#createdEnquiryCode')).trim();
  const found = (await c.api('GET', `/api/enquiries?search=${encodeURIComponent(code)}`, { token: rep })).body.enquiries.find((e) => e.enquiry_code === code);
  const saved = (await c.api('GET', `/api/enquiries/${found.id}`, { token: rep })).body.enquiry;
  assert.equal(saved.contact_name, 'Nikhil Rao');
  assert.equal(saved.email, 'nikhil@raohydraulics.example');
  assert.equal(saved.designation, 'Maintenance Head');
  assert.equal(saved.notes, 'Needs two valves by March');
  assert.equal(saved.mobile.replace(/\D/g, '').slice(-10), digits);
  assert.equal(saved.whatsapp_number.replace(/\D/g, '').slice(-10), digits);
  assert.deepEqual(saved.products.map((p) => [p.product_name, Number(p.quantity), p.requirement_notes]), [['HydroForce Proportional Valve V90', 2, 'Panel mount']]);
  // Success screen: View my enquiries, then New starts empty
  await page.tap('#viewMyEnquiriesAfterBtn');
  await page.waitForSelector('#historyScreenPane:not(.hidden)');
  await page.waitForFunction((n) => document.getElementById('myEnquiriesList').innerText.includes(n), 'Nikhil Rao');
  await page.tap('.pwa-nav-btn[data-tab="capture"]');
  await page.waitForSelector('#stepScanPane:not(.hidden)');
  await page.tap('.scan-mode-btn[data-mode="manual"]');
  await page.waitForSelector('#stepReviewPane:not(.hidden)');
  assert.equal(await page.inputValue('#vContactName'), '');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('STALL11 review step: every field explains what is wrong', { timeout: 60000 }, async () => {
  if (!browser) return;
  const { ctx, page } = await phone();
  await page.tap('#homeTypeBtn');
  await page.waitForSelector('#stepReviewPane:not(.hidden)');
  const next = async () => {
    await page.tap('#goToProductsBtn');
    await page.waitForTimeout(150);
    return { step: await step(page), alert: (await page.isVisible('#reviewValidationAlert')) ? (await page.textContent('#reviewValidationAlert')).trim() : '' };
  };
  let r = await next();
  assert.equal(r.step, 'stepReviewPane');
  // Each line names the box as the form does, in sentence case like the app's other messages.
  assert.match(r.alert, /Contact person name is required\./);
  assert.match(r.alert, /Company name is required\./);
  assert.match(r.alert, /Mobile number is required\./);
  await page.fill('#vContactName', 'Check Fields');
  await page.fill('#vCompanyName', 'Check Co');
  for (const [m, re] of [['98765abc10', /letters are not allowed/i], ['98765 4321', /reads as 9 digits/], ['5876543210', /10 digits starting 6-9/]]) {
    await page.fill('#vMobile', m);
    r = await next();
    assert.equal(r.step, 'stepReviewPane', m);
    assert.match(r.alert, re, m);
  }
  for (const ok of ['+91 98765 43210', '098765-43210', '(+91) 98765 43210', '91 9876543210']) {
    await page.fill('#vMobile', ok);
    await page.fill('#vEmail', '');
    r = await next();
    assert.equal(r.step, 'stepProductsPane', `${ok} accepted`);
    await page.tap('#backToReviewBtn');
    await page.waitForSelector('#stepReviewPane:not(.hidden)');
  }
  await page.fill('#vEmail', 'rahul@@x.com');
  r = await next();
  assert.match(r.alert, /Email format is invalid/);
  await page.fill('#vEmail', 'ok@visitor.example');
  await page.uncheck('#vSameAsMobile');
  await page.fill('#vWhatsappNumber', '12345');
  r = await next();
  assert.match(r.alert, /WhatsApp number: /);
  await page.check('#vSameAsMobile');
  assert.equal(await page.inputValue('#vWhatsappNumber'), await page.inputValue('#vMobile'));
  r = await next();
  assert.equal(r.step, 'stepProductsPane');
  await ctx.close();
});

test('STALL12 a foreign visitor\'s mobile number can be saved', { timeout: 60000 }, async () => {
  if (!browser) return;
  // The server takes 7 to 15 digits, and the Edit details form takes them too.
  const { ctx, page } = await phone();
  await page.tap('#homeTypeBtn');
  await page.waitForSelector('#stepReviewPane:not(.hidden)');
  await page.fill('#vContactName', 'Omar Haddad');
  await page.fill('#vCompanyName', 'Gulf Valves LLC');
  await page.fill('#vMobile', '+971 50 123 4567');
  await page.tap('#goToProductsBtn');
  await page.waitForTimeout(300);
  // A + with the country code and 7 to 15 digits is taken, as the server takes it.
  assert.equal(await step(page), 'stepProductsPane', (await page.textContent('#reviewValidationAlert')).trim());
  await ctx.close();
});

test('STALL13 a too-long name is stopped on the Visitor step, not at Save', { timeout: 60000 }, async () => {
  if (!browser) return;
  const { ctx, page } = await phone();
  await page.tap('#homeTypeBtn');
  await page.waitForSelector('#stepReviewPane:not(.hidden)');
  await page.fill('#vContactName', 'N'.repeat(130));
  await page.fill('#vCompanyName', 'Long Name Co');
  await page.fill('#vMobile', mobile());
  const kept = (await page.inputValue('#vContactName')).length;
  await page.tap('#goToProductsBtn');
  await page.waitForTimeout(200);
  // The boxes take no more than the server keeps (its ENQUIRY_TEXT_LIMITS), and the Visitor step checks it.
  assert.ok(kept <= 120 || (await step(page)) === 'stepReviewPane', `name of ${kept} characters went on to ${await step(page)}`);
  await ctx.close();
});

test('STALL14 a product quantity above the limit is capped while choosing products', { timeout: 60000 }, async () => {
  if (!browser) return;
  const { ctx, page } = await phone();
  await manualVisitor(page);
  await page.tap('.pwa-prod-card .toggle-prod-btn >> nth=0');
  await page.fill('.pwa-prod-card.selected .qty-input', '999999');
  await page.locator('.pwa-prod-card.selected .qty-input').blur();
  await page.waitForTimeout(150);
  // The quantity is kept between 1 and 100000, as in Edit products and on the server.
  const v = Number(await page.inputValue('.pwa-prod-card.selected .qty-input'));
  assert.ok(v <= 100000, `quantity shown ${v}`);
  await ctx.close();
});

test('STALL15 QR: a vCard fills the visitor form', { timeout: 60000 }, async () => {
  if (!browser) return;
  const { ctx, page } = await phone({ init: [PORTRAIT_CAMERA, FAKE_QR] });
  await page.tap('#homeScanQrBtn');
  await page.waitForSelector('#captureOcrBtn:not([disabled])');
  const card = ['BEGIN:VCARD', 'VERSION:3.0', 'N:Mehta;Rohan;;;', 'FN:Rohan Mehta', 'ORG:Kirloskar Pumps', 'TITLE:Purchase Head',
    'TEL;TYPE=CELL:+91 98201 44556', 'EMAIL:rohan@kpumps.example', 'URL:https://kpumps.example', 'END:VCARD'].join('\n');
  await page.evaluate((q) => { window.__qr = q; }, card);
  await page.waitForSelector('#stepReviewPane:not(.hidden)', { timeout: 30000 });
  await page.evaluate(() => { window.__qr = ''; });
  assert.equal(await page.inputValue('#vContactName'), 'Rohan Mehta');
  assert.equal(await page.inputValue('#vCompanyName'), 'Kirloskar Pumps');
  assert.equal((await page.inputValue('#vMobile')).replace(/\D/g, '').slice(-10), '9820144556');
  assert.equal(await page.inputValue('#vEmail'), 'rohan@kpumps.example');
  assert.equal(await page.inputValue('#vDesignation'), 'Purchase Head');
  await ctx.close();
});

test('STALL16 QR: a WhatsApp link fills the WhatsApp number, not the website', { timeout: 60000 }, async () => {
  if (!browser) return;
  const { ctx, page } = await phone({ init: [PORTRAIT_CAMERA, FAKE_QR] });
  await page.tap('#homeScanQrBtn');
  await page.waitForSelector('#captureOcrBtn:not([disabled])');
  await page.evaluate(() => { window.__qr = 'https://wa.me/919820144556'; });
  await page.waitForSelector('#stepReviewPane:not(.hidden)', { timeout: 30000 });
  await page.evaluate(() => { window.__qr = ''; });
  assert.equal((await page.inputValue('#vWhatsappNumber')).replace(/\D/g, '').slice(-10), '9820144556');
  // A wa.me link holds only a WhatsApp number: the card parser never makes it the website.
  assert.doesNotMatch(await page.inputValue('#vWebsite'), /wa\.me/, 'wa.me link is not a website');
  await ctx.close();
});

test('STALL17 a rescan that reads nothing keeps what was already typed', { timeout: 60000 }, async () => {
  if (!browser) return;
  const { ctx, page } = await phone({ init: PORTRAIT_CAMERA });
  await page.tap('#startNewEnquiryBtn');
  await page.waitForSelector('#captureOcrBtn:not([disabled])');
  await page.tap('#captureOcrBtn');
  await page.waitForSelector('#stepReviewPane:not(.hidden)', { timeout: 30000 });
  await waitToast(page, /No details could be read/);
  await page.fill('#vContactName', 'Typed By Hand');
  await page.fill('#vCompanyName', 'Typed Co');
  await page.tap('#backToScanBtn'); // "Rescan"
  await page.waitForSelector('#captureOcrBtn:not([disabled])');
  await page.tap('#captureOcrBtn');
  await page.waitForSelector('#stepReviewPane:not(.hidden)', { timeout: 30000 });
  await page.waitForTimeout(300);
  // A scan fills only the fields it read; what was typed stays.
  assert.equal(await page.inputValue('#vContactName'), 'Typed By Hand');
  assert.equal(await page.inputValue('#vCompanyName'), 'Typed Co');
  await ctx.close();
});

test('STALL18 the duplicate warning does not reveal another salesperson\'s visitor', { timeout: 30000 }, async () => {
  const priya = await c.rep('priya');
  const theirs = await makeEnquiry(priya, { contact_name: 'Private Visitor', company_name: 'Secret Co', mobile: mobile(), email: `secret${Date.now()}@example.com` });
  const r = await c.api('POST', '/api/enquiries', { token: rep, body: { exhibition_id: homeEx, contact_name: 'Probe', company_name: 'Probe Co', mobile: theirs.mobile, products: [{ product_id: 1 }] } });
  assert.equal(r.status, 409);
  assert.equal(r.body.requiresConfirmation, true);
  assert.equal((await c.api('GET', `/api/enquiries/${theirs.id}`, { token: rep })).status, 403, 'rahul cannot open it');
  // For another salesperson's visitor the 409 gives only the enquiry code and that someone else registered it.
  const leaked = ['contact_name', 'company_name', 'mobile', 'email'].filter((k) => r.body.duplicate && r.body.duplicate[k]);
  assert.deepEqual(leaked, [], `leaked fields: ${JSON.stringify(r.body.duplicate)}`);
});

test('STALL19 duplicate visitor in the app: closing the question saves nothing, "Save as new enquiry" saves a second enquiry', { timeout: 90000 }, async () => {
  if (!browser) return;
  const first = await makeEnquiry(rep, { contact_name: 'Repeat Visitor', company_name: 'Repeat Co', mobile: mobile() });
  const { ctx, page } = await phone();
  // The app asks in its own dialog (not window.confirm).
  await manualVisitor(page, { name: 'Repeat Visitor', company: 'Repeat Co', mob: first.mobile });
  await page.tap('.pwa-prod-card .toggle-prod-btn >> nth=0');
  await page.tap('#goToConfirmBtn');
  await page.waitForSelector('#stepConfirmPane:not(.hidden)');
  await page.tap('#submitEnquiryBtn');
  await page.waitForSelector('.unsaved-layer');
  assert.match(await page.textContent('.unsaved-layer'), /already registered at this exhibition/);
  await page.tap('.unsaved-layer [data-close]'); // closed without choosing: nothing is saved
  await page.waitForSelector('.unsaved-layer', { state: 'detached' });
  await page.waitForFunction(() => document.getElementById('submitEnquiryBtn').textContent.trim() === 'Save enquiry' && !document.getElementById('submitEnquiryBtn').disabled);
  assert.equal(await step(page), 'stepConfirmPane', 'Cancel stays on Save');
  await page.tap('#submitEnquiryBtn');
  await page.waitForSelector('.unsaved-layer');
  await page.tap('.unsaved-layer button:has-text("Save as new enquiry")');
  await page.waitForSelector('#stepSuccessPane:not(.hidden)');
  const same = (await c.api('GET', `/api/enquiries?limit=100&search=${first.mobile.slice(-10)}`, { token: rep })).body.enquiries;
  assert.equal(same.length, 2, '"Save as new enquiry" registers a second, separate enquiry');
  await ctx.close();
});

test('STALL20 offline at Save: entries kept, one enquiry saved when back online', { timeout: 90000 }, async () => {
  if (!browser) return;
  const { ctx, page } = await phone();
  const mob = await manualVisitor(page, { name: 'Offline Olga', company: 'Offline Co' });
  await page.tap('.pwa-prod-card .toggle-prod-btn >> nth=0');
  await page.tap('#goToConfirmBtn');
  await page.waitForSelector('#stepConfirmPane:not(.hidden)');
  await ctx.setOffline(true);
  await page.tap('#submitEnquiryBtn');
  await waitToast(page, /No connection\. Your entries are kept on this phone/);
  assert.equal(await step(page), 'stepConfirmPane');
  await ctx.setOffline(false);
  await page.waitForFunction(() => !document.getElementById('submitEnquiryBtn').disabled);
  await page.tap('#submitEnquiryBtn');
  await page.waitForSelector('#stepSuccessPane:not(.hidden)', { timeout: 15000 });
  const saved = (await c.api('GET', `/api/enquiries?limit=100&search=${mob}`, { token: rep })).body.enquiries;
  assert.equal(saved.length, 1);
  await ctx.close();
});

test('STALL21 refresh on Products and Save keeps the visitor, products, quantity and note', { timeout: 60000 }, async () => {
  if (!browser) return;
  const { ctx, page } = await phone();
  await manualVisitor(page, { name: 'Refresh Ravi', company: 'Refresh Co' });
  await page.tap('.pwa-prod-card .toggle-prod-btn >> nth=0');
  await page.tap('.pwa-prod-card.selected .qty-inc');
  await page.fill('.pwa-prod-card.selected .req-input', 'blue colour');
  await page.reload();
  await page.waitForSelector('#stepProductsPane:not(.hidden)');
  assert.equal(await page.locator('.pwa-prod-card.selected').count(), 1);
  assert.equal(await page.inputValue('.pwa-prod-card.selected .qty-input'), '2');
  assert.equal(await page.inputValue('.pwa-prod-card.selected .req-input'), 'blue colour');
  await page.tap('#goToConfirmBtn');
  await page.reload();
  await page.waitForSelector('#stepConfirmPane:not(.hidden)');
  assert.match(await page.textContent('#summaryVisitorBox'), /Refresh Ravi/);
  await ctx.close();
});

test('STALL22 phone Back inside the capture steps goes to the previous step', { timeout: 60000 }, async () => {
  if (!browser) return;
  const { ctx, page } = await phone();
  await manualVisitor(page, { name: 'Back Button', company: 'Back Co' });
  await page.goBack();
  await page.waitForTimeout(500);
  // Each step is its own history entry, so Back goes to the previous step.
  assert.equal(await step(page), 'stepReviewPane', `Back went to ${await pathOf(page)} (${await screen(page)})`);
  assert.equal(await screen(page), 'captureScreenPane');
  await ctx.close();
});

// ---------------------------------------------------------------------------------------------
// History and enquiry details
// ---------------------------------------------------------------------------------------------

test('STALL23 History: search by name, company, email, code and phone in any format; filters; clear', { timeout: 90000 }, async () => {
  if (!browser) return;
  const digits = mobile();
  const e = await makeEnquiry(rep, { contact_name: 'Searchable Sunita', company_name: 'Findme Fluidics', mobile: `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`, email: 'sunita@findme.example' });
  const other = otherEx ? await makeEnquiry(rep, { exhibition_id: otherEx, contact_name: 'Other Event Omkar', company_name: 'Elsewhere Ltd', mobile: mobile() }) : null;
  const { ctx, page } = await phone();
  await page.tap('.pwa-nav-btn[data-tab="history"]');
  await page.waitForFunction((n) => document.getElementById('myEnquiriesList').innerText.includes(n), 'Searchable Sunita');
  const names = () => page.evaluate(() => [...document.querySelectorAll('#myEnquiriesList .inspect-my-enq-btn b')].map((b) => b.textContent));
  for (const q of ['searchable', 'FINDME', 'sunita@findme', e.enquiry_code, e.enquiry_code.slice(-4), digits, `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`, `0${digits.slice(0, 5)}-${digits.slice(5)}`, `91${digits}`, `(${digits.slice(0, 5)}) ${digits.slice(5)}`]) {
    await page.fill('#historySearchInput', q);
    assert.deepEqual(await names(), ['Searchable Sunita'], `search "${q}"`);
    assert.ok(await page.isVisible('#historyClearFiltersBtn'));
  }
  await page.fill('#historySearchInput', 'no-such-visitor-zz');
  assert.match(await page.textContent('#myEnquiriesList'), /No matching enquiries found/);
  await page.tap('#historyClearFiltersBtn');
  assert.equal(await page.inputValue('#historySearchInput'), '');
  assert.ok(await page.isHidden('#historyClearFiltersBtn'));
  if (other) {
    await page.selectOption('#historyExhibitionFilter', String(otherEx));
    const shown = await names();
    assert.ok(shown.includes('Other Event Omkar') && !shown.includes('Searchable Sunita'), shown.join(', '));
    await page.selectOption('#historyExhibitionFilter', '');
  }
  await page.tap('#historyTodayChip');
  assert.equal(await page.getAttribute('#historyTodayChip', 'aria-pressed'), 'true');
  assert.ok((await names()).includes('Searchable Sunita'));
  await page.selectOption('#historyWelcomeFilter', 'sent');
  assert.ok(!(await names()).includes('Searchable Sunita'), 'welcome not sent: hidden under "Welcome sent"');
  await page.tap('#historyClearFiltersBtn');
  assert.equal(await page.getAttribute('#historyTodayChip', 'aria-pressed'), 'false');
  assert.equal(await page.inputValue('#historyWelcomeFilter'), '');
  // Refresh button picks up an enquiry saved elsewhere
  await makeEnquiry(rep, { contact_name: 'Late Lata', company_name: 'Late Co', mobile: mobile() });
  await page.tap('#refreshHistoryBtn');
  await page.waitForFunction(() => /Late Lata/.test(document.getElementById('myEnquiriesList').innerText));
  await page.reload();
  await page.waitForSelector('#historyScreenPane:not(.hidden)');
  assert.equal(await navActive(page), 'history');
  await ctx.close();
});

test('STALL24 enquiry details: links, close by X/Escape/Back, edit details with save state and unsaved prompt', { timeout: 90000 }, async () => {
  if (!browser) return;
  const e = await makeEnquiry(rep, { contact_name: 'Detail Divya', company_name: 'Detail Works', mobile: '+91 98450 12399', whatsapp_number: '+91 90000 11199', email: 'divya@detail.example', website: 'detail.example', address: 'Plot 4, MIDC, Pune', notes: 'Wants a demo' });
  const { ctx, page, errors } = await phone();
  await page.tap('.pwa-nav-btn[data-tab="history"]');
  await page.tap('.pwa-nav-btn[data-tab="home"]');
  await page.tap('.pwa-nav-btn[data-tab="history"]');
  const card = `.inspect-my-enq-btn[data-enq-id="${e.id}"]`;
  await page.waitForSelector(card);
  const open = async () => { await page.tap(card); await page.waitForSelector('#spDetailModalBackdrop.open #editMyEnqBtn'); };
  await open();
  assert.match((await page.textContent('#spDetailModalTitle')).replace(/\s+/g, ' '), new RegExp(`Enquiries ${e.enquiry_code}`));
  const links = await page.evaluate(() => [...document.querySelectorAll('#spDetailModalBody a')].map((a) => a.getAttribute('href')));
  assert.ok(links.includes('tel:+919845012399'), links.join(' '));
  assert.ok(links.includes('https://detail.example'));
  assert.ok(links.some((h) => h.startsWith('https://www.google.com/maps/search/')));
  const body = (await page.textContent('#spDetailModalBody')).replace(/\s+/g, ' ');
  assert.match(body, /WhatsApp\+91 90000 11199/);
  assert.match(body, /Notes ?Wants a demo/);
  await page.keyboard.press('Escape');
  await page.waitForSelector('#spDetailModalBackdrop.open', { state: 'detached', timeout: 2000 }).catch(() => {});
  assert.ok(!(await page.isVisible('#spDetailModalBackdrop.open')), 'Escape closes');
  await open();
  await page.goBack();
  await page.waitForFunction(() => !document.getElementById('spDetailModalBackdrop').classList.contains('open'));
  assert.equal(await pathOf(page), '/app/enquiries', 'Back closes the sheet and stays on the list');
  await open();
  await page.tap('#spDetailModalClose');
  await page.waitForFunction(() => !document.getElementById('spDetailModalBackdrop').classList.contains('open'));
  // Edit details
  await open();
  await page.tap('#editMyEnqBtn');
  await page.waitForSelector('#editEnqForm');
  await page.waitForFunction(() => document.getElementById('saveEnqEditsBtn').disabled, null, { timeout: 2000 });
  await page.fill('#ed_designation', 'Plant Director');
  await page.waitForFunction(() => !document.getElementById('saveEnqEditsBtn').disabled);
  await page.fill('#ed_designation', '');
  await page.waitForFunction(() => document.getElementById('saveEnqEditsBtn').disabled, null, { timeout: 2000 });
  await page.fill('#ed_notes', 'Wants a demo. Call after 5 pm');
  for (const leave of [() => page.tap('#spDetailModalClose'), () => page.keyboard.press('Escape'), () => page.goBack(), () => page.tap('#cancelEnqEditsBtn'), () => page.tap('.pwa-nav-btn[data-tab="home"]')]) {
    await leave();
    assert.ok(await prompted(page), 'leaving with an unsaved edit asks first');
    await page.tap('.unsaved-layer [data-keep]');
    await page.waitForTimeout(150);
    assert.ok(await page.isVisible('#editEnqForm'), 'Keep editing keeps the form');
  }
  await page.fill('#ed_contact_name', '');
  await page.fill('#ed_mobile', '98450abc99');
  await page.fill('#ed_email', 'not-an-email');
  await page.tap('#saveEnqEditsBtn');
  const errs = await page.evaluate(() => [...document.querySelectorAll('#editEnqForm .field-error:not(.hidden)')].map((x) => x.textContent));
  assert.deepEqual(errs, ['Contact person name is required', 'Letters are not allowed in a phone number', 'Enter a valid email address']);
  await page.fill('#ed_contact_name', 'Detail Divya');
  await page.fill('#ed_mobile', '+91 98450 12399');
  await page.fill('#ed_email', 'divya@detail.example');
  let puts = 0;
  page.on('request', (r) => { if (r.method() === 'PUT' && new URL(r.url()).pathname === `/api/enquiries/${e.id}`) puts += 1; });
  await page.locator('#saveEnqEditsBtn').dblclick();
  await page.waitForSelector('#editMyEnqBtn');
  await waitToast(page, /Enquiry updated/);
  assert.equal(puts, 1);
  const saved = (await c.api('GET', `/api/enquiries/${e.id}`, { token: rep })).body.enquiry;
  assert.equal(saved.notes, 'Wants a demo. Call after 5 pm');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('STALL25 Edit products: removing or adding a product and then closing asks first', { timeout: 60000 }, async () => {
  if (!browser) return;
  const e = await makeEnquiry(rep, { contact_name: 'Product Pooja', company_name: 'Product Co', mobile: mobile(), products: [{ product_id: 1, quantity: 2 }, { product_id: 2 }] });
  const { ctx, page } = await phone();
  await page.tap('.pwa-nav-btn[data-tab="history"]');
  await page.tap(`.inspect-my-enq-btn[data-enq-id="${e.id}"]`);
  await page.waitForSelector('#editMyEnqProductsBtn');
  await page.tap('#editMyEnqProductsBtn');
  await page.waitForSelector('#repProdForm');
  await page.waitForFunction(() => document.getElementById('saveRepProdBtn').disabled, null, { timeout: 2000 });
  await page.tap('.rep-qty-plus[data-idx="0"]');
  await page.waitForFunction(() => !document.getElementById('saveRepProdBtn').disabled);
  await page.tap('.rep-qty-minus[data-idx="0"]');
  await page.waitForFunction(() => document.getElementById('saveRepProdBtn').disabled, null, { timeout: 2000 });
  await page.tap('.rep-prod-remove >> nth=0');
  await page.waitForFunction(() => document.querySelectorAll('.rep-prod-line').length === 1);
  await page.tap('#spDetailModalClose');
  // Adding or removing a line marks the form as changed, so closing asks first.
  assert.ok(await prompted(page), 'closing after removing a product asks "Leave without saving?"');
  await ctx.close();
});

test('STALL26 Edit products: a quantity typed out of range is not silently dropped', { timeout: 60000 }, async () => {
  if (!browser) return;
  const e = await makeEnquiry(rep, { contact_name: 'Quantity Qadir', company_name: 'Qty Co', mobile: mobile(), products: [{ product_id: 1, quantity: 2 }] });
  const { ctx, page } = await phone();
  await page.tap('.pwa-nav-btn[data-tab="history"]');
  await page.tap(`.inspect-my-enq-btn[data-enq-id="${e.id}"]`);
  await page.waitForSelector('#editMyEnqProductsBtn');
  await page.tap('#editMyEnqProductsBtn');
  await page.waitForSelector('#repProdForm');
  await page.fill('.rep-prod-qty[data-idx="0"]', '15');
  await page.tap('#saveRepProdBtn');
  await waitToast(page, /Products updated/);
  assert.equal(Number((await c.api('GET', `/api/enquiries/${e.id}`, { token: rep })).body.enquiry.products[0].quantity), 15, 'a valid typed quantity is saved');
  await page.tap('#editMyEnqProductsBtn');
  await page.waitForSelector('#repProdForm');
  await page.fill('.rep-prod-qty[data-idx="0"]', '999999');
  await page.locator('.rep-prod-qty[data-idx="0"]').blur();
  const shown = Number(await page.inputValue('.rep-prod-qty[data-idx="0"]'));
  await page.tap('#saveRepProdBtn');
  await page.waitForTimeout(800);
  const savedQty = Number((await c.api('GET', `/api/enquiries/${e.id}`, { token: rep })).body.enquiry.products[0].quantity);
  const errorShown = await page.isVisible('#repProdError');
  // A quantity out of range is shown by its line and Save is refused until it is put right.
  assert.ok(errorShown || shown === savedQty, `box showed ${shown}, saved ${savedQty}, error shown ${errorShown}`);
  await ctx.close();
});

test('STALL27 quotation from the list: opens, Escape closes, Save & download gives the PDF', { timeout: 90000 }, async () => {
  if (!browser) return;
  const e = await makeEnquiry(rep, { contact_name: 'Quote Qamar', company_name: 'Quote Co', mobile: mobile(), email: 'qamar@quote.example' });
  const { ctx, page, errors } = await phone();
  await page.tap('.pwa-nav-btn[data-tab="history"]');
  const quote = `.enq-card:has(.inspect-my-enq-btn[data-enq-id="${e.id}"]) .enq-quote-btn`;
  await page.waitForSelector(quote);
  await page.tap(quote);
  await page.waitForSelector('.docs-overlay [data-act="save"]');
  assert.equal(await sideways(page), 0);
  await page.keyboard.press('Escape');
  await page.waitForSelector('.docs-overlay', { state: 'detached' });
  await page.tap(quote);
  await page.waitForSelector('.docs-overlay [data-act="save"]');
  await page.fill('.docs-overlay [data-f="notes"]', 'Show price');
  await page.keyboard.press('Escape');
  assert.ok(await prompted(page), 'Escape with a typed note asks first');
  await page.tap('.unsaved-layer [data-keep]');
  const download = page.waitForEvent('download', { timeout: 15000 });
  await page.tap('.docs-overlay [data-act="save"]');
  assert.match((await download).suggestedFilename(), /\.pdf$/);
  await waitToast(page, /saved/);
  const docs = (await c.api('GET', `/api/documents?enquiryId=${e.id}`, { token: rep })).body.documents;
  assert.equal(docs.length, 1);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('STALL28 quotation "Save & send on WhatsApp" says plainly that WhatsApp is not set up', { timeout: 60000 }, async () => {
  if (!browser) return;
  const e = await makeEnquiry(rep, { contact_name: 'Whats Wasim', company_name: 'WA Co', mobile: mobile() });
  const { ctx, page } = await phone();
  await page.tap('.pwa-nav-btn[data-tab="history"]');
  const quote = `.enq-card:has(.inspect-my-enq-btn[data-enq-id="${e.id}"]) .enq-quote-btn`;
  await page.waitForSelector(quote);
  await page.tap(quote);
  await page.waitForSelector('.docs-overlay [data-act="send"]');
  await page.tap('.docs-overlay [data-act="send"]');
  await waitToast(page, /saved, but not sent/, 15000);
  // Not Meta's template wording, and not "See Settings" (salespeople can't open it).
  const said = await toasts(page);
  assert.match(said, /WhatsApp is not set up/i);
  assert.match(said, /ask your admin/i);
  assert.doesNotMatch(said, /Settings|Meta/);
  await ctx.close();
});

// ---------------------------------------------------------------------------------------------
// Chats, Notifications, Follow-ups, Account
// ---------------------------------------------------------------------------------------------

test('STALL29 Chats: only my visitors; reply with WhatsApp off says why; private note; Back asks with a typed reply', { timeout: 90000 }, async () => {
  if (!browser || external) return;
  const mine = await makeEnquiry(rep, { contact_name: 'Chat Chitra', company_name: 'Chat Co', mobile: mobile() });
  const priya = await c.rep('priya');
  const theirs = await makeEnquiry(priya, { contact_name: 'Not Rahuls Visitor', company_name: 'Elsewhere', mobile: mobile() });
  const convMine = await inbox.conversationForEnquiry(mine.id, 'whatsapp');
  const convTheirs = await inbox.conversationForEnquiry(theirs.id, 'whatsapp');
  await inbox.addMessage({ conversationId: convMine.id, direction: 'in', body: 'Please send the price list', status: 'received' });
  await inbox.addMessage({ conversationId: convTheirs.id, direction: 'in', body: 'For priya only', status: 'received' });
  const { ctx, page, errors } = await phone();
  await page.tap('.pwa-nav-btn[data-tab="home"]');
  await page.tap('.pwa-nav-btn[data-tab="chats"]');
  await page.waitForFunction(() => /Chat Chitra/.test(document.getElementById('chatsMount').innerText));
  assert.doesNotMatch(await page.textContent('#chatsMount'), /Not Rahuls Visitor/);
  await page.tap(`#chatsMount .lx-item:has-text("Chat Chitra")`);
  await page.waitForSelector('#lxText');
  assert.equal(await pathOf(page), `/app/chats/${convMine.id}`);
  assert.ok(await page.isDisabled('#lxSend'), 'Send is off until something is typed');
  await page.fill('#lxText', 'Sending it now');
  await page.tap('#lxSend');
  await waitToast(page, /WhatsApp is not set up yet, so nothing was sent/);
  // Salespeople can't open Settings, so they are told to ask their admin instead.
  assert.match(await toasts(page), /Ask your admin to set it up/);
  assert.doesNotMatch(await toasts(page), /Settings/);
  await page.tap('.lx-ctab[data-mode="note"]');
  await page.fill('#lxText', 'Call on Monday');
  await page.tap('#lxSend');
  await page.waitForTimeout(800);
  const msgs = (await c.api('GET', `/api/inbox/conversations/${convMine.id}/messages`, { token: rep })).body.messages;
  assert.ok(msgs.some((m) => m.private && m.body === 'Call on Monday'), 'private note saved');
  await page.tap('.lx-ctab[data-mode="reply"]');
  await page.fill('#lxText', 'Half-typed');
  await page.goBack();
  assert.ok(await prompted(page), 'Back with a typed reply asks first');
  await page.tap('.unsaved-layer [data-leave]');
  await page.waitForFunction(() => window.location.pathname === '/app/chats');
  // Another salesperson's chat by its address is refused
  await page.goto(`${base}/app/chats/${convTheirs.id}`);
  await page.waitForSelector('#chatsScreenPane:not(.hidden)');
  await page.waitForTimeout(800);
  assert.doesNotMatch(await page.textContent('#chatsMount'), /For priya only/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('STALL30 Back from a chat opened from Enquiries returns to Enquiries', { timeout: 60000 }, async () => {
  if (!browser) return;
  const e = await makeEnquiry(rep, { contact_name: 'Back Chat Bala', company_name: 'Back Chat Co', mobile: mobile() });
  const { ctx, page } = await phone();
  await page.tap('.pwa-nav-btn[data-tab="history"]');
  const wa = `.enq-card:has(.inspect-my-enq-btn[data-enq-id="${e.id}"]) .sp-chat-btn[data-channel="whatsapp"]`;
  await page.waitForSelector(wa);
  await page.tap(wa);
  await page.waitForFunction(() => /^\/app\/chats\/\d+$/.test(window.location.pathname));
  await page.goBack();
  await page.waitForTimeout(500);
  // A chat opened straight into its thread is one history entry, so one Back returns.
  assert.equal(await pathOf(page), '/app/enquiries');
  await ctx.close();
});

test('STALL31 Notifications: live badge, open a message, mark all read, sound choice kept', { timeout: 90000 }, async () => {
  if (!browser || external) return;
  const e = await makeEnquiry(rep, { contact_name: 'Notify Nandini', company_name: 'Notify Co', mobile: mobile() });
  const conv = await inbox.conversationForEnquiry(e.id, 'whatsapp');
  const { ctx, page } = await phone();
  await page.waitForTimeout(800);
  const before = await page.textContent('#notifBadge');
  await inbox.addMessage({ conversationId: conv.id, direction: 'in', body: 'Are you at the stall now?', status: 'received' });
  await page.waitForFunction((b) => document.getElementById('notifBadge').textContent !== b && !document.getElementById('notifBadge').classList.contains('hidden'), before, { timeout: 8000 });
  await page.tap('#notifBtn');
  await page.waitForSelector('#notifMount .lx-notif');
  assert.equal(await pathOf(page), '/app/notifications');
  assert.match(await page.textContent('#notifMount'), /Notify Nandini: Are you at the stall now\?/);
  const sound = await page.isChecked('#lxSoundPref');
  await page.tap('#lxSoundPref');
  await page.reload();
  await page.waitForSelector('#lxSoundPref');
  assert.equal(await page.isChecked('#lxSoundPref'), !sound, 'sound choice survives a refresh');
  await page.tap('#notifMount .lx-notif:has-text("Notify Nandini")');
  await page.waitForFunction((id) => window.location.pathname === `/app/chats/${id}`, conv.id);
  await page.tap('#notifBtn');
  await page.waitForSelector('#notifMount .lx-notifs-bar');
  if (await page.isEnabled('#lxReadAll')) await page.tap('#lxReadAll');
  await page.waitForFunction(() => /All caught up/.test(document.querySelector('#notifMount .lx-notifs-count').textContent));
  await page.waitForFunction(() => document.getElementById('notifBadge').classList.contains('hidden'));
  await ctx.close();
});

test('STALL32 Follow-ups: add without and with a visitor, edit, done, reopen, delete', { timeout: 120000 }, async () => {
  if (!browser) return;
  const e = await makeEnquiry(rep, { contact_name: 'Followup Farah', company_name: 'Followup Co', mobile: mobile() });
  const { ctx, page, errors } = await phone();
  const sheet = '.docs-overlay';
  await page.waitForSelector('#homeFollowups .fu-due-empty, #homeFollowups .fu-item');
  // From Home, no visitor
  await page.tap('#homeFollowups [data-fu-new], #homeFollowups ~ * [data-fu-new]');
  await page.waitForSelector(`${sheet} [data-k="title"]`);
  await page.waitForFunction(() => document.querySelector('.docs-overlay [data-act="save"]').disabled, null, { timeout: 2000 });
  await page.fill(`${sheet} [data-k="title"]`, 'Plain to-do from Home');
  await page.tap(`${sheet} [data-quick="0"]`);
  await page.tap(`${sheet} [data-act="save"]`);
  await waitToast(page, /Follow-up added for today/);
  await page.waitForFunction(() => /Plain to-do from Home/.test(document.getElementById('homeFollowups').innerText));
  // Follow-ups screen, with a visitor found by phone number
  await page.tap('#homeFollowupsAll');
  await page.waitForSelector('#followupsMount [data-fu-new]');
  await page.tap('#followupsMount [data-fu-new]');
  await page.waitForSelector(`${sheet} [data-el="vsearch"]`);
  await page.fill(`${sheet} [data-k="title"]`, 'Send brochure to Farah');
  await page.fill(`${sheet} [data-el="vsearch"]`, e.mobile.slice(-10));
  const option = page.locator(`${sheet} [data-el="vresults"] :text("Followup Farah")`).first();
  await option.waitFor({ timeout: 8000 });
  await option.tap();
  assert.match(await page.textContent(`${sheet} [data-el="visitor"]`), /Followup Farah/);
  await page.tap(`${sheet} [data-quick="0"]`);
  await page.tap(`${sheet} [data-act="save"]`);
  await page.waitForFunction(() => /Send brochure to Farah/.test(document.getElementById('followupsMount').innerText));
  // Edit
  await page.tap('#followupsMount .fu-item:has-text("Send brochure to Farah") [data-fu-open]');
  await page.waitForSelector(`${sheet} [data-k="notes"]`);
  await page.waitForFunction(() => document.querySelector('.docs-overlay [data-act="save"]').disabled, null, { timeout: 2000 });
  await page.fill(`${sheet} [data-k="notes"]`, 'Include the servo kit sheet');
  await page.tap(`${sheet} [data-act="save"]`);
  await waitToast(page, /Follow-up saved/);
  // Done, then reopen from the Done tab
  await page.tap('#followupsMount .fu-item:has-text("Plain to-do from Home") [data-fu-toggle]');
  await waitToast(page, /Marked as done/);
  await page.tap('#followupsMount [data-tab="done"]');
  await page.waitForFunction(() => /Plain to-do from Home/.test(document.querySelector('#followupsMount [data-el="body"]').innerText));
  await page.tap('#followupsMount .fu-item:has-text("Plain to-do from Home") [data-fu-toggle]');
  await waitToast(page, /Marked as not done/);
  await page.tap('#followupsMount [data-tab="open"]');
  await page.waitForFunction(() => /Plain to-do from Home/.test(document.querySelector('#followupsMount [data-el="body"]').innerText));
  // Delete needs two taps
  await page.tap('#followupsMount .fu-item:has-text("Plain to-do from Home") [data-fu-open]');
  await page.waitForSelector(`${sheet} [data-act="delete"]`);
  await page.tap(`${sheet} [data-act="delete"]`);
  assert.match(await page.textContent(`${sheet} [data-act="delete"]`), /Delete for good\?/);
  await page.tap(`${sheet} [data-act="delete"]`);
  await waitToast(page, /Follow-up deleted/);
  await page.reload();
  await page.waitForSelector('#followupsMount [data-tab]');
  assert.equal(await pathOf(page), '/app/followups');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('STALL33 a follow-up added on the Follow-ups screen can be ticked off on Home', { timeout: 90000 }, async () => {
  if (!browser) return;
  const { ctx, page } = await phone({ user: 'arjun' });
  await page.waitForSelector('#homeFollowups .fu-due-empty, #homeFollowups .fu-item'); // Home drawn once
  await page.tap('#homeFollowupsAll');
  await page.waitForSelector('#followupsMount [data-fu-new]');
  await page.tap('#followupsMount [data-fu-new]');
  await page.waitForSelector('.docs-overlay [data-k="title"]');
  await page.fill('.docs-overlay [data-k="title"]', 'Added on the Follow-ups screen');
  await page.tap('.docs-overlay [data-quick="0"]');
  await page.tap('.docs-overlay [data-act="save"]');
  await page.waitForSelector('.docs-overlay', { state: 'detached' });
  await page.tap('.pwa-nav-btn[data-tab="home"]');
  await page.waitForFunction(() => /Added on the Follow-ups screen/.test(document.getElementById('homeFollowups').innerText));
  await page.tap('#homeFollowups .fu-item:has-text("Added on the Follow-ups screen") [data-fu-toggle]');
  // Home's follow-up rows always act on the latest list drawn there, so one added since Home was
  // first drawn can be ticked off at once.
  const ticked = await waitToast(page, /Marked as done/, 4000).then(() => true).catch(() => false);
  assert.ok(ticked, 'ticking it on Home marks it as done');
  await ctx.close();
});

test('STALL34 the profile menu shows who is signed in; Change password opens its own pop-up; the old Account address opens Home', { timeout: 60000 }, async () => {
  if (!browser) return;
  const { ctx, page, errors } = await phone();
  const me = (await c.api('GET', '/api/auth/me', { token: rep })).body.user;
  assert.equal(await page.textContent('#profileInitials'), 'RS');
  await page.tap('#profileBtn');
  await page.waitForSelector('#profileMenu:not(.hidden)');
  assert.equal(await page.getAttribute('#profileBtn', 'aria-expanded'), 'true');
  const menu = await page.innerText('#profileMenu');
  assert.match(menu, /Rahul Sharma/);
  assert.ok(menu.includes(me.email || me.username), 'the email is shown');
  assert.deepEqual(await page.$$eval('#profileMenu .pp-item:not(.hidden)', (els) => els.map((e) => e.textContent.trim())), ['Change password', 'Sign out']);
  // A tap anywhere else closes it.
  await page.tap('.pwa-header-title');
  await page.waitForSelector('#profileMenu', { state: 'hidden' });
  assert.equal(await page.getAttribute('#profileBtn', 'aria-expanded'), 'false');
  // Change password: a pop-up over the screen. Cancel (nothing typed) just closes it.
  await page.tap('#profileBtn');
  await page.tap('#openPwBtn');
  await page.waitForSelector('#pwModalBackdrop.open');
  assert.ok(await page.isHidden('#profileMenu'));
  assert.equal(await page.evaluate(() => document.activeElement.id), 'appPwCurrent');
  await page.tap('#pwModalCancel');
  await page.waitForSelector('#pwModalBackdrop:not(.open)', { state: 'attached' });
  assert.equal(await page.locator('.unsaved-layer').count(), 0, 'nothing typed: nothing asked');
  // Typed, then closed with the x: asked first; "Keep editing" keeps it, "Close" empties it.
  await page.tap('#profileBtn');
  await page.tap('#openPwBtn');
  await page.fill('#appPwCurrent', qa.SALES_PASSWORD);
  await page.tap('#pwModalClose');
  await page.waitForSelector('.unsaved-layer');
  assert.match(await page.textContent('.unsaved-layer'), /Close without changing your password/);
  await page.tap('.unsaved-layer [data-keep]');
  await page.waitForSelector('.unsaved-layer', { state: 'detached' });
  assert.ok(await page.isVisible('#pwModalBackdrop.open'));
  assert.equal(await page.inputValue('#appPwCurrent'), qa.SALES_PASSWORD);
  await page.tap('#pwModalClose');
  await page.waitForSelector('.unsaved-layer');
  await page.tap('.unsaved-layer [data-leave]');
  await page.waitForSelector('#pwModalBackdrop:not(.open)', { state: 'attached' });
  await page.tap('#profileBtn');
  await page.tap('#openPwBtn');
  assert.equal(await page.inputValue('#appPwCurrent'), '', 'opens empty again');
  // The phone's Back button closes it and stays on the screen.
  await page.goBack();
  await page.waitForSelector('#pwModalBackdrop:not(.open)', { state: 'attached' });
  assert.equal(await pathOf(page), '/app');
  assert.equal(await screen(page), 'homeScreenPane');
  // Account was a tab before: its old address opens Home.
  await page.goto(`${base}/app/account`);
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
  assert.equal(await pathOf(page), '/app');
  assert.equal(await navActive(page), 'home');
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ---------------------------------------------------------------------------------------------
// Layout on small phones and a tablet
// ---------------------------------------------------------------------------------------------

test('STALL35 every screen at 360x740, 390x844 and 768x1024: no sideways scroll, right tab lit, refresh stays', { timeout: 180000 }, async () => {
  if (!browser) return;
  for (const [width, height] of [[360, 740], [390, 844], [768, 1024]]) {
    const { ctx, page, errors } = await phone({ width, height });
    for (const [tab, path, nav] of [['home', '/app', 'home'], ['history', '/app/enquiries', 'history'], ['chats', '/app/chats', 'chats'], ['calendar', '/app/calendar', 'calendar']]) {
      await page.tap(`.pwa-nav-btn[data-tab="${tab}"]`);
      await page.waitForFunction((p) => window.location.pathname === p, path);
      await page.waitForTimeout(250);
      assert.equal(await sideways(page), 0, `${width}: ${tab} scrolls sideways`);
      assert.equal(await navActive(page), nav, `${width}: ${tab} highlighted`);
      await page.reload();
      await page.waitForFunction((p) => window.location.pathname === p && !document.documentElement.classList.contains('auth-pending'), path);
      await page.waitForTimeout(250);
      assert.equal(await navActive(page), nav, `${width}: ${tab} after refresh`);
    }
    for (const path of ['/app/notifications', '/app/followups']) {
      await page.goto(`${base}${path}`);
      await page.waitForFunction(() => !document.documentElement.classList.contains('auth-pending'));
      await page.waitForTimeout(400);
      assert.equal(await pathOf(page), path);
      assert.equal(await sideways(page), 0, `${width}: ${path} scrolls sideways`);
    }
    await page.goto(`${base}/app`);
    await page.waitForSelector('#homeScreenPane:not(.hidden)');
    await manualVisitor(page, { name: 'Layout Lalit', company: 'Layout Co' });
    assert.equal(await sideways(page), 0, `${width}: products scrolls sideways`);
    const next = await page.evaluate(() => { const b = document.getElementById('goToConfirmBtn').getBoundingClientRect(); return { bottom: b.bottom, h: b.height, vh: window.innerHeight }; });
    assert.ok(next.bottom <= next.vh && next.h >= 44, `${width}: Next button in reach ${JSON.stringify(next)}`);
    assert.deepEqual(errors, [], `${width}: page errors`);
    await ctx.close();
  }
});

test('STALL36 small controls are at least 36 px tall (Follow-up tick, chat tabs, chat status, quotation remove)', { timeout: 90000 }, async () => {
  if (!browser || external) return;
  const e = await makeEnquiry(rep, { contact_name: 'Target Tara', company_name: 'Target Co', mobile: mobile() });
  const conv = await inbox.conversationForEnquiry(e.id, 'whatsapp');
  await inbox.addMessage({ conversationId: conv.id, direction: 'in', body: 'hello', status: 'received' });
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  await c.api('POST', '/api/followups', { token: rep, body: { title: 'Tap target check', followup_type: 'call', date: today } });
  const { ctx, page } = await phone();
  const h = (sel) => page.evaluate((s) => { const el = document.querySelector(s); return el ? Math.round(Math.min(el.getBoundingClientRect().height, el.getBoundingClientRect().width)) : null; }, sel);
  const sizes = {};
  await page.goto(`${base}/app/followups`);
  await page.waitForSelector('#followupsMount .fu-item [data-fu-toggle]');
  sizes.followupTick = await h('#followupsMount .fu-item [data-fu-toggle]');
  await page.goto(`${base}/app/chats`);
  await page.waitForSelector('#lxStatus');
  sizes.chatStatus = await h('#lxStatus');
  await page.tap('#chatsMount .lx-item:has-text("Target Tara")');
  await page.waitForSelector('.lx-ctab');
  sizes.chatTab = await h('.lx-ctab');
  await page.tap('.pwa-nav-btn[data-tab="history"]');
  const quote = `.enq-card:has(.inspect-my-enq-btn[data-enq-id="${e.id}"]) .enq-quote-btn`;
  await page.waitForSelector(quote);
  await page.tap(quote);
  await page.waitForSelector('.docs-overlay .docs-item-remove');
  sizes.quoteRemove = await h('.docs-overlay .docs-item-remove');
  // The phone app gives these controls a target of 36 px or more (app.css), like the rest of the app.
  const small = Object.entries(sizes).filter(([, v]) => v !== null && v < 36);
  assert.deepEqual(small, [], JSON.stringify(sizes));
  await ctx.close();
});

test('STALL37 a refresh with no signal still opens the app and the unfinished visitor', { timeout: 90000 }, async () => {
  if (!browser) return;
  const { ctx, page } = await phone();
  const controlled = await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller, null, { timeout: 15000 }).then(() => true).catch(() => false);
  assert.ok(controlled, 'the offline helper (service worker) is running');
  await manualVisitor(page, { name: 'No Signal Naveen', company: 'Basement Hall Co' });
  await ctx.setOffline(true);
  await page.reload().catch(() => {});
  await page.waitForTimeout(1500);
  const shell = await page.evaluate(() => ({ app: Boolean(document.getElementById('workspaceView')), text: document.body ? document.body.innerText.slice(0, 80) : '' }));
  await ctx.setOffline(false);
  // Every /app address falls back to the saved app page, and every file app.html loads is saved.
  assert.ok(shell.app, `offline refresh shows the app, not: ${shell.text}`);
  await ctx.close();
});
