// QA FINAL STALL: the stall app's last round of fixes.
// Edit details keeps WhatsApp on a corrected mobile; an account turned off while in use says so,
// whichever screen asks first; a rescan never writes over what is on the form; Change password is
// left empty for the next person; pastes into email boxes; duplicate questions; QR codes with a
// WhatsApp link or no contact details; Account at 320 px.
// Run alone: NODE_ENV=test node --test tests/qa/final_stall.test.js
// FINAL_STALL_SHOTS=<folder> also saves screenshots of the screens these tests look at.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const qa = require('./helpers');
const { parseRawText, detectQrFormat } = require('../../server/utils/cardParser');

const external = Boolean(process.env.QA_BASE_URL); // some checks need the in-process database
const SHOTS = process.env.FINAL_STALL_SHOTS || '';
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
let base;
let c;
let browser;
let db;
let rep; // rahul's token
let homeEx; // the exhibition rahul's Home starts on

// A camera that shows a plain grey frame (no card), and a native QR reader that returns window.__qr.
const PORTRAIT_CAMERA = `(() => {
  const k = document.createElement('canvas'); k.width = 480; k.height = 640;
  const x = k.getContext('2d'); setInterval(() => { x.fillStyle = '#567'; x.fillRect(0, 0, 480, 640); }, 100);
  if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = async () => k.captureStream(10);
})()`;
const FAKE_QR = 'window.BarcodeDetector = class { async detect() { return window.__qr ? [{ rawValue: window.__qr }] : []; } };';

let seq = 0;
const mobile = () => `9${String(Date.now()).slice(-6)}${String(seq++ % 1000).padStart(3, '0')}`;
const digits10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);

test.before(async () => {
  base = await qa.start();
  c = qa.client(base);
  if (!external) db = require('../../server/db');
  rep = await c.rep('rahul');
  const me = await c.api('GET', '/api/auth/me', { token: rep });
  homeEx = me.body.user.assigned_exhibition_id;
  if (qa.browserExe) browser = await qa.launchBrowser();
});
test.after(async () => {
  if (browser) await browser.close();
  await qa.stop();
});

async function phone({ width = 390, height = 844, user = 'rahul', password = qa.SALES_PASSWORD, init = [], signIn = true, clipboard = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  if (clipboard) await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const dialogs = [];
  page.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss().catch(() => {}); });
  for (const s of [].concat(init)) await page.addInitScript(s);
  await page.goto(`${base}/app`);
  if (signIn) await signInAs(page, user, password);
  return { ctx, page, errors, dialogs };
}

async function signInAs(page, user, password = qa.SALES_PASSWORD) {
  await page.fill('#loginIdentifier', user);
  await page.fill('#loginPassword', password);
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#workspaceView:not(.hidden)');
  if (!(await isShown(page, '#homeScreenPane'))) await page.tap('.pwa-nav-btn[data-tab="home"]');
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
}

const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); };
const isShown = (page, sel) => page.evaluate((s) => { const el = document.querySelector(s); return Boolean(el && el.getClientRects().length); }, sel);
const screen = (page) => page.evaluate(() => (document.getElementById('workspaceView').classList.contains('hidden') ? [] : ['homeScreenPane', 'captureScreenPane', 'historyScreenPane', 'chatsScreenPane', 'notifScreenPane', 'followupsScreenPane', 'calendarScreenPane'])
  .concat(['loginView']).filter((id) => !document.getElementById(id).classList.contains('hidden')).join(','));
const toasts = (page) => page.evaluate(() => [...document.querySelectorAll('#toastContainer .toast')].map((t) => t.textContent).join(' | '));
const waitToast = (page, re, timeout = 8000) => page.waitForFunction((src) => [...document.querySelectorAll('#toastContainer .toast')].some((t) => new RegExp(src, 'i').test(t.textContent)), re.source, { timeout });
const TURNED_OFF = 'Your account has been turned off by the admin.';

async function makeEnquiry(token, body) {
  const r = await c.api('POST', '/api/enquiries', { token, body: { exhibition_id: homeEx, products: [{ product_id: 1 }], ...body } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.enquiry;
}

async function newRep(username) {
  const admin = await c.admin();
  const r = await c.api('POST', '/api/salespeople', {
    token: admin,
    body: { name: `QA ${username}`, email: `${username}@example.com`, username, password: 'StallQa2026x', exhibition_ids: [homeEx] },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.salesperson;
}

async function turnOff(sp) {
  const admin = await c.admin();
  const off = await c.api('PATCH', `/api/salespeople/${sp.id}/toggle`, { token: admin });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal(Boolean(off.body.salesperson ? off.body.salesperson.is_active : off.body.is_active), false, 'the account is now off');
}

// Types a visitor by hand, then Products, Confirm and Save.
async function captureByHand(page, { name, company, mob }) {
  await page.tap('#homeTypeBtn');
  await page.waitForSelector('#stepReviewPane:not(.hidden)');
  await page.fill('#vContactName', name);
  await page.fill('#vCompanyName', company);
  await page.fill('#vMobile', mob);
  await page.tap('#goToProductsBtn');
  await page.waitForSelector('#stepProductsPane:not(.hidden)');
  await page.tap('.pwa-prod-card .toggle-prod-btn >> nth=0');
  await page.tap('#goToConfirmBtn');
  await page.waitForSelector('#stepConfirmPane:not(.hidden)');
  await page.tap('#submitEnquiryBtn');
}

async function openDetails(page, enquiryId) {
  await page.tap('.pwa-nav-btn[data-tab="history"]');
  await page.waitForSelector(`.inspect-my-enq-btn[data-enq-id="${enquiryId}"]`);
  await page.tap(`.inspect-my-enq-btn[data-enq-id="${enquiryId}"]`);
  await page.waitForSelector('#spDetailModalBackdrop.open #editMyEnqBtn');
}

const vcard = (lines) => ['BEGIN:VCARD', 'VERSION:3.0', ...lines, 'END:VCARD'].join('\n');
async function scanQr(page, q) {
  await page.waitForSelector('#captureOcrBtn:not([disabled])');
  await page.evaluate((x) => { window.__qr = x; }, q);
  await page.waitForSelector('#stepReviewPane:not(.hidden)', { timeout: 30000 });
  await page.evaluate(() => { window.__qr = ''; });
  await page.waitForTimeout(250);
}

// ---------------------------------------------------------------------------------------------
// QR codes: WhatsApp links inside a vCard or MECARD, and codes that name nobody
// ---------------------------------------------------------------------------------------------

test('FS01 QR: a WhatsApp link in a vCard or MECARD fills WhatsApp, not Website; an encoded + is read; message, mail, event, map and ticket codes give nothing', async () => {
  const v = parseRawText(vcard(['FN:Kiran Desai', 'ORG:Desai Castings', 'URL:https://wa.me/919811122233']));
  assert.equal(v.whatsappNumber, '+919811122233');
  assert.equal(v.website, '', 'a wa.me link is not the visitor\'s website');
  assert.equal(v.contactName, 'Kiran Desai');
  // A real website next to it stays the website, whichever comes first.
  const v2 = parseRawText(vcard(['FN:Kiran Desai', 'URL:https://api.whatsapp.com/send?phone=%2B919811122233', 'URL:https://desai.example']));
  assert.equal(v2.whatsappNumber, '+919811122233');
  assert.equal(v2.website, 'https://desai.example');
  const m = parseRawText('MECARD:N:Desai,Kiran;ORG:Desai Castings;TEL:+919822043318;URL:https\\://wa.me/919811122233;;');
  assert.equal(m.whatsappNumber, '+919811122233');
  assert.equal(m.website, '');
  assert.equal(m.mobile, '+919822043318');
  const m2 = parseRawText('MECARD:N:Shah,Bina;W:https://shahpumps.example;URL:whatsapp://send?phone=919822233344;;');
  assert.equal(m2.whatsappNumber, '+919822233344');
  assert.equal(m2.website, 'https://shahpumps.example');
  // %2B is how a + is written in a link's query.
  assert.equal(parseRawText('https://api.whatsapp.com/send?phone=%2B919811122233&text=Hi').whatsappNumber, '+919811122233');
  // Codes about something else than a person: nothing at all, and the scan service says so.
  for (const code of [
    'SMSTO:+919811122233:Hello from the stall', 'sms:+919811122233', 'MATMSG:TO:sales@stall.example;SUB:Brochure;BODY:Send it;;',
    'BEGIN:VEVENT\nSUMMARY:IND-TECH demo\nDTSTART:20261228T100000\nEND:VEVENT', 'BEGIN:VCALENDAR\nVERSION:2.0\nBEGIN:VEVENT\nSUMMARY:x\nEND:VEVENT\nEND:VCALENDAR',
    'geo:12.9716,77.5946', 'ticket:ABC123', 'ORDER:AX-2291',
  ]) {
    assert.deepEqual(Object.entries(parseRawText(code)).filter(([, val]) => val), [], `${code} holds no contact details`);
    assert.equal(detectQrFormat(code), 'not_contact', code);
  }
  // Real cards still read: a labelled detail, MECARD, vCard and a plain card.
  assert.equal(parseRawText('Name:Asha').contactName, 'Asha');
  assert.equal(parseRawText('Mob:9811122233').mobile, '9811122233');
  assert.equal(parseRawText('Company:ABC123').companyName, 'ABC123');
  assert.equal(parseRawText('MECARD:N:Shah,Bina;TEL:9822233344;EMAIL:bina@shah.example;;').email, 'bina@shah.example');
  assert.equal(parseRawText(vcard(['FN:Ravi Kumar', 'TEL:9811122233'])).mobile, '9811122233');
  const card = parseRawText('Rohan Desai\nSales Director\nDesai Fabrication Works\nMob: +91 98220 43318\nrohan@desaifab.co.in');
  assert.equal(card.contactName, 'Rohan Desai');
  assert.equal(card.mobile, '+919822043318');
  assert.equal(card.email, 'rohan@desaifab.co.in');
  assert.equal(parseRawText('https://kpumps.example').website, 'https://kpumps.example');
  // The scan service answers the same way.
  const r = await c.api('POST', '/api/scan/parse-text', { token: rep, body: { rawText: vcard(['FN:Kiran Desai', 'URL:https://wa.me/919811122233']), mode: 'qr' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.fields.whatsappNumber, '+919811122233');
  assert.equal(r.body.fields.website, '');
  const t = await c.api('POST', '/api/scan/parse-text', { token: rep, body: { rawText: 'ticket:ABC123', mode: 'qr' } });
  assert.equal(t.status, 200);
  assert.equal(t.body.fields.companyName, '');
});

test('FS02 QR: a vCard whose link is wa.me fills the WhatsApp number (and the empty mobile), never the website', { timeout: 60000 }, async () => {
  if (!browser) return;
  const { ctx, page, errors } = await phone({ init: [PORTRAIT_CAMERA, FAKE_QR] });
  try {
    await page.tap('#homeScanQrBtn');
    await scanQr(page, vcard(['FN:Kiran Desai', 'ORG:Desai Castings', 'URL:https://wa.me/919811122233']));
    assert.equal(await page.inputValue('#vWebsite'), '');
    assert.equal(await page.inputValue('#vMobile'), '+919811122233');
    assert.equal(await page.inputValue('#vWhatsappNumber'), '+919811122233');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------------------------
// A rescan
// ---------------------------------------------------------------------------------------------

test('FS03 a rescan (the back of the card) fills only empty boxes; what the front gave is kept and the other reading is offered with Use / Use all', { timeout: 90000 }, async () => {
  if (!browser) return;
  const { ctx, page, errors } = await phone({ init: [PORTRAIT_CAMERA, FAKE_QR] });
  try {
    await page.tap('#homeScanQrBtn');
    await scanQr(page, vcard(['FN:Kiran Desai', 'ORG:Desai Castings', 'TEL;TYPE=CELL:+91 98111 22233', 'EMAIL:kiran@desai.example']));
    assert.equal(await page.inputValue('#vMobile'), '+919811122233');
    assert.equal(await page.isChecked('#vSameAsMobile'), true);
    await page.tap('#backToScanBtn');
    // The back of the card: the office landline, the address, the name spelled differently.
    await scanQr(page, vcard(['FN:K. Desai', 'TEL;TYPE=WORK:+91 20 2345 6789', 'ADR:;;12 MIDC Road;Pune;MH;411018;India']));
    assert.equal(await page.inputValue('#vContactName'), 'Kiran Desai', 'the front\'s name stays');
    assert.equal(await page.inputValue('#vMobile'), '+919811122233', 'the front\'s mobile stays');
    assert.equal(await page.inputValue('#vCompanyName'), 'Desai Castings', 'not read this time: kept');
    assert.match(await page.inputValue('#vAddress'), /12 MIDC Road/, 'an empty box is filled');
    await page.waitForSelector('#scanDiffResult:not(.hidden)');
    const panel = (await page.textContent('#scanDiffResult')).replace(/\s+/g, ' ');
    assert.match(panel, /Contact name K\. Desai You have: Kiran Desai/);
    assert.match(panel, /Mobile number \+912023456789 You have: \+919811122233/);
    assert.doesNotMatch(panel, /Address/, 'the address was empty, so it was simply filled');
    await waitToast(page, /Some details differ from what you have/);
    await shot(page, 'fs03-rescan-diffs-390');
    // A WhatsApp number that differs from the one there (the mobile, "Same as mobile") is offered too.
    await page.tap('#scanDiffResult [data-scan-close]');
    await page.tap('#backToScanBtn');
    await scanQr(page, vcard(['FN:Kiran Desai', 'URL:https://wa.me/919822200011']));
    assert.equal(await page.isChecked('#vSameAsMobile'), true, '"Same as mobile" is not unticked without a word');
    assert.equal(await page.inputValue('#vWhatsappNumber'), '+919811122233');
    assert.match((await page.textContent('#scanDiffResult')).replace(/\s+/g, ' '), /WhatsApp number \+919822200011 You have: \+919811122233/);
    await page.tap('#scanDiffResult [data-scan-use="whatsappNumber"]');
    assert.equal(await page.inputValue('#vWhatsappNumber'), '+919822200011');
    assert.equal(await page.isChecked('#vSameAsMobile'), false);
    // Use all takes every listed reading.
    await page.tap('#backToScanBtn');
    await scanQr(page, vcard(['FN:K. Desai', 'ORG:Desai Castings Pvt Ltd', 'TEL;TYPE=WORK:+91 20 2345 6789']));
    await page.tap('#scanDiffResult [data-scan-use-all]');
    assert.equal(await page.inputValue('#vContactName'), 'K. Desai');
    assert.equal(await page.inputValue('#vCompanyName'), 'Desai Castings Pvt Ltd');
    assert.equal(await page.inputValue('#vMobile'), '+912023456789');
    assert.equal(await isShown(page, '#scanDiffResult'), false);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Edit details: the WhatsApp number and a corrected mobile
// ---------------------------------------------------------------------------------------------

test('FS04 Edit details: a corrected mobile takes an untouched WhatsApp copy along; a typed WhatsApp is kept; a cleared one means the mobile', { timeout: 120000 }, async () => {
  if (!browser) return;
  const { ctx, page, errors } = await phone();
  const puts = [];
  page.on('request', (r) => { if (r.method() === 'PUT' && /\/api\/enquiries\/\d+$/.test(new URL(r.url()).pathname)) puts.push(JSON.parse(r.postData() || '{}')); });
  const saved = async (id) => (await c.api('GET', `/api/enquiries/${id}`, { token: rep })).body.enquiry;
  const save = async () => {
    puts.length = 0;
    await page.tap('#saveEnqEditsBtn');
    await waitToast(page, /Enquiry updated/);
    await page.waitForSelector('#spDetailModalBackdrop.open #editMyEnqBtn');
  };
  const detailRows = () => page.$$eval('#spDetailModalBody .detail-list > div', (rows) => rows.map((r) => [...r.children].map((x) => x.textContent.trim()).join(' ')));
  // The chat a WhatsApp button opens goes to this number.
  const whatsappChatNumber = async (id) => {
    await page.tap('#spDetailModalBody .sp-chat-btn[data-channel="whatsapp"]');
    await page.waitForFunction(() => /^\/app\/chats\/\d+$/.test(window.location.pathname));
    if (external) return null;
    const conv = await db.get("SELECT contact_phone FROM conversations WHERE enquiry_id = ? AND channel = 'whatsapp' ORDER BY id LIMIT 1", [id]);
    return conv && conv.contact_phone;
  };
  try {
    // (a) Captured in the app with no WhatsApp number of its own: the WhatsApp number is the mobile.
    const m1 = mobile();
    const m2 = mobile();
    await captureByHand(page, { name: 'Wrong Mobile Waman', company: 'Waman Works', mob: m1 });
    await page.waitForSelector('#stepSuccessPane:not(.hidden)');
    const found = (await c.api('GET', `/api/enquiries?limit=5&search=${m1}`, { token: rep })).body.enquiries;
    assert.equal(found.length, 1);
    const a = found[0];
    assert.equal(digits10(a.whatsapp_number), m1, 'saved with the mobile as its WhatsApp number');
    await page.tap('.pwa-nav-btn[data-tab="home"]');
    await openDetails(page, a.id);
    await page.tap('#editMyEnqBtn');
    await page.waitForSelector('#editEnqForm');
    assert.equal(digits10(await page.inputValue('#ed_whatsapp_number')), m1);
    await page.fill('#ed_mobile', m2); // the mobile was mistyped at the stall
    await shot(page, 'fs04-edit-mobile-390');
    await save();
    assert.deepEqual(Object.keys(puts[0]), ['mobile'], 'only the changed detail is sent');
    let en = await saved(a.id);
    assert.equal(en.mobile, m2);
    assert.equal(digits10(en.whatsapp_number), m2, 'the WhatsApp copy follows the corrected mobile');
    let rows = await detailRows();
    assert.ok(rows.some((r) => r === `Mobile ${m2}`), rows.join(' | '));
    assert.ok(!rows.some((r) => /^WhatsApp/.test(r)), `no separate (old) WhatsApp number: ${rows.join(' | ')}`);
    assert.ok(await page.$(`#spDetailModalBody a[href="tel:${m2}"]`), 'Call uses the new number');
    await shot(page, 'fs04-details-after-390');
    const chatA = await whatsappChatNumber(a.id);
    if (chatA !== null) assert.equal(chatA, `91${m2}`, 'the chat goes to the corrected number');

    // (b) A WhatsApp number typed in Edit details is kept, even when the mobile changes too.
    const m3 = mobile();
    const b = await makeEnquiry(rep, { contact_name: 'Typed Tara', company_name: 'Tara Co', mobile: m3, whatsapp_number: m3 });
    await page.tap('.pwa-nav-btn[data-tab="home"]');
    await openDetails(page, b.id);
    await page.tap('#editMyEnqBtn');
    await page.waitForSelector('#editEnqForm');
    const m4 = mobile();
    const w = mobile();
    await page.fill('#ed_mobile', m4);
    await page.fill('#ed_whatsapp_number', w);
    await save();
    assert.deepEqual(Object.keys(puts[0]).sort(), ['mobile', 'whatsapp_number']);
    en = await saved(b.id);
    assert.equal(en.mobile, m4);
    assert.equal(en.whatsapp_number, w);
    rows = await detailRows();
    assert.ok(rows.includes(`WhatsApp ${w}`), rows.join(' | '));
    const chatB = await whatsappChatNumber(b.id);
    if (chatB !== null) assert.equal(chatB, `91${w}`);

    // (c) A WhatsApp number cleared: none of its own, so the mobile is used.
    const m5 = mobile();
    const w5 = mobile();
    const cc = await makeEnquiry(rep, { contact_name: 'Cleared Chetan', company_name: 'Chetan Co', mobile: m5, whatsapp_number: w5 });
    await page.tap('.pwa-nav-btn[data-tab="home"]');
    await openDetails(page, cc.id);
    await page.tap('#editMyEnqBtn');
    await page.waitForSelector('#editEnqForm');
    await page.fill('#ed_whatsapp_number', '');
    await save();
    assert.deepEqual(puts[0], { whatsapp_number: '' });
    en = await saved(cc.id);
    assert.equal(en.whatsapp_number, '');
    assert.equal(en.mobile, m5);
    rows = await detailRows();
    assert.ok(!rows.some((r) => /^WhatsApp/.test(r)), rows.join(' | '));
    const chatC = await whatsappChatNumber(cc.id);
    if (chatC !== null) assert.equal(chatC, `91${m5}`);

    // (d) The WhatsApp box only followed the mobile on screen, and the admin gave this visitor a
    // separate WhatsApp number meanwhile: the save leaves the admin's number alone.
    const m6 = mobile();
    const d = await makeEnquiry(rep, { contact_name: 'Meanwhile Mohan', company_name: 'Mohan Co', mobile: m6, whatsapp_number: m6 });
    await page.tap('.pwa-nav-btn[data-tab="home"]');
    await openDetails(page, d.id);
    await page.tap('#editMyEnqBtn');
    await page.waitForSelector('#editEnqForm');
    const m7 = mobile();
    await page.fill('#ed_mobile', m7);
    assert.equal(digits10(await page.inputValue('#ed_whatsapp_number')), m7, 'the copy follows on screen');
    const wAdmin = mobile();
    const byAdmin = await c.api('PUT', `/api/enquiries/${d.id}`, { token: await c.admin(), body: { whatsapp_number: wAdmin } });
    assert.equal(byAdmin.status, 200, JSON.stringify(byAdmin.body));
    await save();
    assert.deepEqual(Object.keys(puts[0]), ['mobile'], 'a WhatsApp box that only followed is left to the server');
    en = await saved(d.id);
    assert.equal(en.mobile, m7);
    assert.equal(en.whatsapp_number, wAdmin, "the admin's WhatsApp number is kept");
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------------------------
// An account turned off while in use
// ---------------------------------------------------------------------------------------------

test('FS05 the admin turns a signed-in salesperson off: the next request, or a refresh, says so at once', { timeout: 90000 }, async () => {
  if (!browser) return;
  // The next request from the app itself (Enquiries).
  const sp = await newRep('qafinaloff1');
  let { ctx, page } = await phone({ user: 'qafinaloff1', password: 'StallQa2026x' });
  try {
    await turnOff(sp);
    await page.tap('.pwa-nav-btn[data-tab="history"]');
    await page.waitForSelector('#loginView:not(.hidden)', { timeout: 5000 });
    assert.equal((await page.textContent('#loginErrorBox')).trim(), TURNED_OFF);
    await page.waitForTimeout(400);
    assert.equal(await toasts(page), '', 'said once, in the box');
    assert.equal(await page.inputValue('#loginPassword'), '');
    await shot(page, 'fs05-turned-off-390');
  } finally {
    await ctx.close();
  }
  // A refresh.
  const sp2 = await newRep('qafinaloff2');
  ({ ctx, page } = await phone({ user: 'qafinaloff2', password: 'StallQa2026x' }));
  try {
    await turnOff(sp2);
    await page.reload();
    await page.waitForSelector('#loginView:not(.hidden)', { timeout: 15000 });
    await page.waitForFunction(() => document.getElementById('loginErrorBox').textContent.trim() !== '', null, { timeout: 5000 });
    assert.equal((await page.textContent('#loginErrorBox')).trim(), TURNED_OFF);
    assert.equal(await screen(page), 'loginView');
  } finally {
    await ctx.close();
  }
});

test('FS06 turned off while in use: Follow-ups or Chats asking first also signs out and says so', { timeout: 90000 }, async () => {
  if (!browser) return;
  for (const where of ['followups', 'chats']) {
    const sp = await newRep(`qafinal${where}`);
    const { ctx, page } = await phone({ user: `qafinal${where}`, password: 'StallQa2026x' });
    try {
      await turnOff(sp);
      if (where === 'followups') await page.tap('#homeFollowupsAll');
      else await page.tap('.pwa-nav-btn[data-tab="chats"]');
      await page.waitForSelector('#loginView:not(.hidden)', { timeout: 6000 }).catch(() => {});
      assert.equal(await screen(page), 'loginView', `${where}: back at sign-in`);
      assert.equal((await page.textContent('#loginErrorBox')).trim(), TURNED_OFF, where);
      await page.waitForTimeout(400);
      assert.equal(await toasts(page), '', `${where}: said once`);
    } finally {
      await ctx.close();
    }
  }
});

// ---------------------------------------------------------------------------------------------
// Change password (profile menu) on a shared phone
// ---------------------------------------------------------------------------------------------

test('FS07 Change password: what was typed goes when the pop-up is left (Back or Cancel, after asking) and at sign-out; the next person finds it empty', { timeout: 90000 }, async () => {
  if (!browser) return;
  const { ctx, page, errors } = await phone();
  const card = async () => ({
    open: await page.evaluate(() => document.getElementById('pwModalBackdrop').classList.contains('open')),
    current: await page.inputValue('#appPwCurrent'),
    next: await page.inputValue('#appPwNew'),
    repeat: await page.inputValue('#appPwConfirm'),
    error: await isShown(page, '#appPwError'),
  });
  const EMPTY = { open: true, current: '', next: '', repeat: '', error: false };
  const openPw = async () => {
    await page.tap('#profileBtn');
    await page.tap('#openPwBtn');
    await page.waitForSelector('#appPwCurrent', { state: 'visible' });
  };
  const closed = () => page.waitForSelector('#pwModalBackdrop:not(.open)', { state: 'attached' });
  try {
    await openPw();
    await page.fill('#appPwCurrent', qa.SALES_PASSWORD);
    await page.fill('#appPwNew', 'RahulsNewPw2027');
    await page.fill('#appPwConfirm', 'RahulsNewPw2028');
    await page.tap('#appPwBtn');
    await page.waitForSelector('#appPwError:not(.hidden)');
    // The phone's Back button asks first; Keep editing keeps it.
    await page.goBack();
    await page.waitForSelector('.unsaved-layer');
    await page.tap('.unsaved-layer [data-keep]');
    await page.waitForSelector('.unsaved-layer', { state: 'detached' });
    assert.equal((await card()).current, qa.SALES_PASSWORD);
    assert.equal((await card()).open, true);
    // Leave lets it go: the pop-up closes on the same screen, and opens empty again.
    await page.goBack();
    await page.waitForSelector('.unsaved-layer');
    await page.tap('.unsaved-layer [data-leave]');
    await closed();
    assert.equal(await screen(page), 'homeScreenPane');
    assert.equal(await page.evaluate(() => window.location.pathname), '/app');
    await openPw();
    assert.deepEqual(await card(), EMPTY, 'starts afresh');
    // Cancel after typing: asked too, then emptied.
    await page.fill('#appPwCurrent', qa.SALES_PASSWORD);
    await page.fill('#appPwNew', 'RahulsNewPw2027');
    await page.tap('#pwModalCancel');
    await page.waitForSelector('.unsaved-layer');
    await page.tap('.unsaved-layer [data-leave]');
    await closed();
    assert.equal(await page.inputValue('#appPwCurrent'), '');
    // Sign out; the next person on the phone finds it empty.
    await page.tap('#profileBtn');
    await page.tap('#logoutBtn');
    await page.waitForSelector('.unsaved-layer');
    await page.tap('.unsaved-layer [data-leave]');
    await page.waitForSelector('#loginView:not(.hidden)');
    await signInAs(page, 'priya');
    assert.match(await page.textContent('#salespersonNameBadge'), /Priya/);
    await openPw();
    assert.deepEqual(await card(), EMPTY, 'Priya finds it empty');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Pasting into a box with a limit
// ---------------------------------------------------------------------------------------------

test('FS08 a paste over a selected long email or website is not called "cut"; a paste that is cut says so', { timeout: 60000 }, async () => {
  if (!browser) return;
  const { ctx, page, errors } = await phone({ clipboard: true });
  const paste = async (id, text, selectAll) => {
    await page.evaluate(() => document.getElementById('toastContainer').replaceChildren());
    await page.focus(`#${id}`);
    await page.evaluate((t) => navigator.clipboard.writeText(t), text);
    if (selectAll) await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('ControlOrMeta+V');
    await page.waitForTimeout(250);
    return { value: await page.inputValue(`#${id}`), toasts: await toasts(page) };
  };
  try {
    await page.tap('#homeTypeBtn');
    await page.waitForSelector('#stepReviewPane:not(.hidden)');
    await page.fill('#vEmail', `${'e'.repeat(240)}@x.example`);
    let r = await paste('vEmail', 'a@b.example', true);
    assert.equal(r.value, 'a@b.example');
    assert.equal(r.toasts, '', 'a short address over a long one is not cut');
    await page.tap('#moreVisitorFields summary'); // Designation, website and address
    await page.fill('#vWebsite', `https://example.com/${'a'.repeat(270)}`);
    r = await paste('vWebsite', 'https://short.example', true);
    assert.equal(r.value, 'https://short.example');
    assert.equal(r.toasts, '');
    await page.fill('#vContactName', '');
    r = await paste('vContactName', 'N'.repeat(130), false);
    assert.equal(r.value.length, 120);
    assert.equal(r.toasts, 'Cut to 120 characters, the most this box takes.');
    // Exactly what fits is not cut.
    await page.fill('#vContactName', 'N'.repeat(100));
    r = await paste('vContactName', 'M'.repeat(20), false);
    assert.equal(r.value.length, 120);
    assert.equal(r.toasts, '');
    // A full box takes nothing more, and says why.
    r = await paste('vContactName', 'Rao', false);
    assert.equal(r.value, `${'N'.repeat(100)}${'M'.repeat(20)}`);
    assert.equal(r.toasts, 'Cut to 120 characters, the most this box takes.');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------------------------
// The duplicate questions
// ---------------------------------------------------------------------------------------------

test('FS09 duplicate questions: nothing in red; the main button (where the keyboard starts) is "Save as new enquiry" for another\'s visitor, "Open existing enquiry" for my own', { timeout: 90000 }, async () => {
  if (!browser) return;
  const priya = await c.rep('priya');
  const theirs = await makeEnquiry(priya, { contact_name: 'Other Owner', company_name: 'Other Works', mobile: mobile() });
  const mine = await makeEnquiry(rep, { contact_name: 'Own Owner', company_name: 'Own Works', mobile: mobile() });
  const { ctx, page, errors } = await phone();
  // Each button: its words and colours; which one is filled (the main one) and where the keyboard is.
  const look = () => page.evaluate(() => {
    const layer = document.querySelector('.unsaved-layer');
    const buttons = [...layer.querySelectorAll('[data-leave], [data-keep]')].map((el) => {
      const s = getComputedStyle(el);
      return { text: el.textContent.trim(), bg: s.backgroundColor, color: s.color };
    });
    return { buttons, focused: document.activeElement && document.activeElement.textContent.trim() };
  });
  const RED = 'rgb(180, 35, 24)';
  const WHITE = 'rgb(255, 255, 255)';
  try {
    for (const [who, mob, main, plain] of [['other', theirs.mobile, 'Save as new enquiry', 'Cancel'], ['own', mine.mobile, 'Open existing enquiry', 'Save as new enquiry']]) {
      await page.tap('.pwa-nav-btn[data-tab="home"]');
      await captureByHand(page, { name: `Again ${who}`, company: 'Again Co', mob });
      await page.waitForSelector('.unsaved-layer.open');
      await page.waitForTimeout(300);
      const l = await look();
      assert.deepEqual(l.buttons.map((b) => b.text).sort(), [main, plain].sort());
      assert.ok(l.buttons.every((b) => b.color !== RED), `${who}: nothing drawn as a destructive button ${JSON.stringify(l.buttons)}`);
      const filled = l.buttons.filter((b) => b.color === WHITE && b.bg !== WHITE).map((b) => b.text);
      assert.deepEqual(filled, [main], `${who}: one main button, "${main}"`);
      assert.equal(l.focused, main, `${who}: the keyboard starts on the main choice`);
      await shot(page, `fs09-dup-${who}-390`);
      await page.tap('.unsaved-layer button:has-text("Save as new enquiry")');
      await page.waitForSelector('#stepSuccessPane:not(.hidden)');
    }
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Header and profile menu at 320 px
// ---------------------------------------------------------------------------------------------

test('FS10 the bell and the profile button fit beside the title from 320 px, and the profile menu fits on the screen', { timeout: 60000 }, async () => {
  if (!browser) return;
  for (const [width, height] of [[320, 568], [360, 740], [390, 844]]) {
    const { ctx, page } = await phone({ width, height });
    try {
      const head = await page.evaluate(() => {
        const r = (id) => document.getElementById(id).getBoundingClientRect();
        const title = document.querySelector('.pwa-brand').getBoundingClientRect();
        return { bellRight: r('notifBtn').right <= r('profileBtn').left, apart: title.right <= r('notifBtn').left, inside: r('profileBtn').right <= window.innerWidth };
      });
      assert.deepEqual(head, { bellRight: true, apart: true, inside: true }, `${width}px header`);
      await page.tap('#profileBtn');
      await page.waitForSelector('#profileMenu:not(.hidden)');
      const m = await page.evaluate(() => {
        const menu = document.getElementById('profileMenu').getBoundingClientRect();
        // Each label (its words, not the icon beside them) on one line.
        const oneLine = [...document.querySelectorAll('#profileMenu .pp-item:not(.hidden)')].every((b) => {
          const words = [...b.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim());
          const range = document.createRange();
          range.selectNodeContents(words);
          return new Set([...range.getClientRects()].map((x) => Math.round(x.top))).size === 1;
        });
        const top = document.elementFromPoint(menu.left + menu.width / 2, menu.top + 20);
        return { fits: menu.left >= 0 && menu.right <= window.innerWidth, oneLine, onTop: document.getElementById('profileMenu').contains(top), overflow: document.documentElement.scrollWidth - window.innerWidth };
      });
      assert.deepEqual(m, { fits: true, oneLine: true, onTop: true, overflow: 0 }, `${width}px menu`);
      await shot(page, `fs10-profile-menu-${width}`);
    } finally {
      await ctx.close();
    }
  }
});
