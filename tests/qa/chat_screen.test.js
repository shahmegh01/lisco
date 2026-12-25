// QA CHAT: the chat screen (public/js/inbox.js and public/css/inbox.css) in the admin and the phone app.
// Drafts and "keep editing or leave?", the More menu and the contact panel with the keyboard, "+ New chat",
// the list (counts, who wrote the last message, the "Assigned to" filter, a reload), the visitor's other
// chats, email subjects, the template picker, a phone-sized chat header, and a chat given to someone else.
//
// It runs its own app on a throwaway SQLite database with a fake WhatsApp (Meta) server and recorded
// email, so nothing is ever sent. It is skipped when QA_BASE_URL points at a running server, or without Chrome.
//   NODE_ENV=test node --test tests/qa/chat_screen.test.js
// Set QA_SHOTS_DIR to a folder to keep screenshots of the phone-sized header and the "+ New chat" window.
process.env.NODE_TEST_CONTEXT = process.env.NODE_TEST_CONTEXT || '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const qa = require('./helpers');
const { startFakeMeta, useFakeMeta, signWebhook, template } = require('../helpers/fakeMeta');

const SKIP = process.env.QA_BASE_URL ? 'needs its own app with a fake WhatsApp and recorded email'
  : (qa.browserExe ? false : 'no Chrome or Edge for the browser checks');
const UI = { skip: SKIP, timeout: 120000 };
const SHOTS = process.env.QA_SHOTS_DIR || '';

let base; let c; let config; let db; let email; let fake; let restoreMeta;
let admin; let rahul; let priya;
const uid = {};
// Visitors met at the stall, with the salesperson who captured them. `says` is their first WhatsApp message.
const P = {
  ravi: { rep: 'rahul', name: 'Ravi Kumar', company: 'Kumar Engineering', mobile: '9876500011', email: 'ravi@kumar.test', says: 'Hi, please send the price list' },
  meena: { rep: 'rahul', name: 'Meena Iyer', company: 'Iyer Pumps', mobile: '9876500022', email: 'meena@iyer.test', says: 'Do you have 5 HP pumps?' },
  suresh: { rep: 'priya', name: 'Suresh Patel', company: 'Patel Valves', mobile: '9876500033', email: 'suresh@patel.test', says: 'Need a quotation for 20 valves' },
  kavya: { rep: 'rahul', name: 'Kavya Reddy', company: 'Reddy Motors', mobile: '9876500044', email: 'kavya@reddy.test' },
  venkat: { rep: 'rahul', name: 'Venkataraman Subramaniam', company: 'Sri Venkateswara Hydraulics and Pneumatics', mobile: '9876500055', email: '', says: 'Please call me tomorrow morning' },
  gita: { rep: 'rahul', name: 'Gita Rao', company: 'Rao Textiles', mobile: '9876500066', email: '', says: 'Is the offer still on?' },
  hari: { rep: 'rahul', name: 'Hari Menon', company: 'Menon Agencies', mobile: '9876500077', email: '', says: 'Send the brochure please' },
  lata: { rep: 'rahul', name: 'Lata Joshi', company: 'Joshi Packaging', mobile: '9876500088', email: '', says: 'What is the delivery time?' },
};
let browser = null;
let adminState = null;

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------
async function deliverWa(from, text, name = 'Visitor') {
  const body = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ id: '1', changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp',
      metadata: { phone_number_id: config.whatsapp.phoneNumberId },
      contacts: [{ wa_id: from, profile: { name } }],
      messages: [{ from, id: `wamid.IN-${Date.now()}-${Math.random().toString(36).slice(2)}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }],
    } }] }],
  });
  const r = await fetch(`${base}/api/whatsapp/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': signWebhook(config.whatsapp.appSecret, body) }, body });
  return r.status;
}

async function deliverStatus(externalId, status, errors) {
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { statuses: [{ id: externalId, status, errors }] } }] }] });
  const r = await fetch(`${base}/api/whatsapp/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': signWebhook(config.whatsapp.appSecret, body) }, body });
  return r.status;
}

async function list(token, query = {}) {
  const qs = new URLSearchParams({ status: 'all', tab: 'all', limit: '100', ...query });
  const r = await c.api('GET', `/api/inbox/conversations?${qs}`, { token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.conversations;
}

async function adminPage(urlPath, { width = 1366, height = 900, before } = {}) {
  if (!browser) browser = await qa.launchBrowser();
  if (!adminState) {
    const ctx = await browser.newContext({ viewport: { width, height } });
    const page = await ctx.newPage();
    await page.goto(`${base}/admin`);
    await page.fill('#adminUsername', 'admin');
    await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
    await page.click('#adminLoginBtn');
    await page.waitForSelector('#adminWorkspace:not(.hidden)');
    adminState = await ctx.storageState();
    await ctx.close();
  }
  const ctx = await browser.newContext({ viewport: { width, height }, storageState: adminState });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => { errors.push(`browser dialog: ${d.message()}`); d.dismiss().catch(() => {}); });
  if (before) await before(page);
  await page.goto(base + urlPath);
  await page.waitForSelector('#adminWorkspace:not(.hidden)');
  return { ctx, page, errors };
}

async function openChat(channel, id, name, opts) {
  const s = await adminPage(`/admin/conversations/${channel}/${id}`, opts);
  await s.page.waitForSelector(`.lx-head-name:has-text("${name}")`);
  await s.page.waitForSelector('#lxText, .lx-closed');
  return s;
}

// The salesperson's phone app, signed in.
async function phone({ width = 390, height = 844, user = 'rahul' } = {}) {
  if (!browser) browser = await qa.launchBrowser();
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.dismiss().catch(() => {}));
  await page.goto(`${base}/app`);
  await page.fill('#loginIdentifier', user);
  await page.fill('#loginPassword', qa.SALES_PASSWORD);
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
  return { ctx, page, errors };
}

// Every GET of the conversation list the page makes, as its query values.
function watchListRequests(page) {
  const asked = [];
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (r.method() === 'GET' && u.pathname === '/api/inbox/conversations') asked.push(Object.fromEntries(u.searchParams));
  });
  return asked;
}

async function eventually(fn, ms = 8000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, 100));
  }
  return assert.fail(`never became true: ${fn}`);
}
// True if the condition becomes true within `ms`.
async function within(page, fn, arg, ms = 4000) {
  try { await page.waitForFunction(fn, arg, { timeout: ms }); return true; } catch { return false; }
}
async function waitToast(page, re, timeout = 8000) {
  await page.waitForFunction((src) => [...document.querySelectorAll('#toastContainer .toast')].some((t) => new RegExp(src, 'i').test(t.textContent)), re.source, { timeout });
}
const toasts = (page) => page.evaluate(() => [...document.querySelectorAll('#toastContainer .toast')].map((t) => t.textContent.trim()));
// The filter popup on a desktop closes with Esc (the Done button is for the phone's bottom sheet).
async function closeFilters(page) {
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.lx-fpop-layer'));
}
const panelOpen = (page) => page.evaluate(() => document.querySelector('.lx').classList.contains('lx-details-open'));
const focusedId = (page) => page.evaluate(() => (document.activeElement ? document.activeElement.id : ''));
async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }).catch(() => {});
}

// ---------------------------------------------------------------------------------------------
// Setup: visitors with WhatsApp chats, Ravi's email thread and Kavya's email chat with nothing sent yet.
// ---------------------------------------------------------------------------------------------
test.before(async () => {
  if (SKIP) return;
  base = await qa.start();
  c = qa.client(base);
  config = require('../../server/config');
  db = require('../../server/db');
  email = require('../../server/utils/email');
  fake = await startFakeMeta({
    templates: [
      template('followup_tpl', 'Hello {{1}}, following up from {{2}} about your visit. Regards, {{3}}.'),
      template('plain_hello', 'Hello! Thanks for visiting our stall. Reply to chat with us.'),
      template('pending_tpl', 'Pending {{1}} text', { status: 'PENDING' }),
      template('rejected_tpl', 'Rejected text', { status: 'REJECTED' }),
      template('quote_doc', 'Your quotation {{1}} is attached.', { documentHeader: true }),
    ],
  });
  restoreMeta = useFakeMeta(config, fake);
  Object.assign(config.email, { transport: 'json', fromAddress: 'sales@lisco.test', fromName: 'LISCO Sales' });
  await db.run('UPDATE exhibitions SET wa_welcome_enabled = 0, email_welcome_enabled = 0');

  admin = await c.admin();
  rahul = await c.rep('rahul');
  priya = await c.rep('priya');
  for (const [u, t] of Object.entries({ admin, rahul, priya })) uid[u] = (await c.api('GET', '/api/auth/me', { token: t })).body.user.id;
  const sync = await c.api('POST', '/api/channels/whatsapp/templates/sync', { token: admin });
  assert.equal(sync.status, 200, JSON.stringify(sync.body));

  for (const p of Object.values(P)) {
    const t = p.rep === 'rahul' ? rahul : priya;
    const exhibitionId = await qa.firstActiveExhibitionFor(c, t);
    const r = await c.api('POST', '/api/enquiries', {
      token: t,
      body: { exhibition_id: exhibitionId, company_name: p.company, contact_name: p.name, mobile: p.mobile, email: p.email, whatsapp_consent: true, products: [{ product_id: 1 }] },
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    p.enquiryId = r.body.enquiry.id;
    p.phone = `91${p.mobile}`;
    if (p.says) assert.equal(await deliverWa(p.phone, p.says, p.name.split(' ')[0]), 200);
  }
  const wa = await list(admin, { channel: 'whatsapp' });
  for (const p of Object.values(P)) if (p.says) p.wa = wa.find((x) => x.contactPhone === p.phone).id;

  // Ravi also has an email thread: his other chat in the contact panel.
  const ec = await c.api('POST', '/api/inbox/conversations', { token: admin, body: { enquiryId: P.ravi.enquiryId, channel: 'email' } });
  assert.equal(ec.status, 200, JSON.stringify(ec.body));
  P.ravi.mail = ec.body.id;
  const sent = await c.api('POST', `/api/inbox/conversations/${P.ravi.mail}/messages`, { token: admin, body: { text: 'Dear Ravi, our catalogue is attached.', subject: 'Catalogue from Apex' } });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  // Kavya: an email chat with nothing sent yet.
  const kc = await c.api('POST', '/api/inbox/conversations', { token: admin, body: { enquiryId: P.kavya.enquiryId, channel: 'email' } });
  assert.equal(kc.status, 200, JSON.stringify(kc.body));
  P.kavya.mail = kc.body.id;
});

test.after(async () => {
  if (browser) await browser.close().catch(() => {});
  if (restoreMeta) restoreMeta();
  if (fake) await fake.close();
  await qa.stop();
});

// ---------------------------------------------------------------------------------------------
// Typed replies are never lost without asking
// ---------------------------------------------------------------------------------------------
test('CHAT01 "+ New chat" over a typed reply asks first: Keep editing keeps it and opens nothing, Leave opens the other chat, the chat on screen asks nothing', UI, async () => {
  const { ctx, page, errors } = await openChat('whatsapp', P.meena.wa, 'Meena');
  try {
    const posts = [];
    page.on('request', (r) => { if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/inbox/conversations') posts.push(r.url()); });
    const startChatWith = async (name) => {
      await page.click('#lxNewChat');
      await page.waitForSelector('.lx-dialog-newchat');
      await page.fill('#lxNcSearch', name);
      const item = page.locator(`.lx-nc-item:has-text("${name}")`);
      await item.waitFor();
      await item.click();
      await page.click('.lx-dialog-newchat [data-ok]');
    };

    await page.fill('#lxText', 'Unsent answer for Meena');
    await startChatWith('Suresh Patel');
    await page.waitForSelector('.unsaved-layer');
    await page.click('.unsaved-layer [data-keep]');
    // Keep editing: back in the reply, with the window closed and nothing opened.
    await page.waitForFunction(() => !document.querySelector('.unsaved-layer') && !document.querySelector('.lx-dialog-newchat'));
    await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'lxText');
    assert.equal(await page.inputValue('#lxText'), 'Unsent answer for Meena');
    assert.match(await page.textContent('.lx-head-name'), /Meena/);
    assert.deepEqual(posts, [], 'Keep editing starts or opens no chat');

    await startChatWith('Suresh Patel');
    await page.waitForSelector('.unsaved-layer');
    await page.click('.unsaved-layer [data-leave]');
    await page.waitForSelector('.lx-head-name:has-text("Suresh")');
    await page.waitForFunction((id) => location.pathname === `/admin/conversations/whatsapp/${id}`, P.suresh.wa);
    assert.equal(await page.inputValue('#lxText'), '');
    assert.equal(posts.length, 1);

    // Picking the chat already on screen loses nothing, so nothing is asked and the reply stays.
    await page.fill('#lxText', 'Draft for Suresh');
    await startChatWith('Suresh Patel');
    assert.equal(await within(page, () => Boolean(document.querySelector('.unsaved-layer')), null, 1200), false, 'no question for the chat on screen');
    await page.waitForFunction(() => !document.querySelector('.lx-dialog-newchat'));
    assert.equal(await page.inputValue('#lxText'), 'Draft for Suresh');
    assert.equal(posts.length, 1);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('CHAT02 Reply and Private note keep a draft each (text and files); a dot marks the tab holding one, and leaving the chat still asks', UI, async () => {
  const { ctx, page, errors } = await openChat('whatsapp', P.meena.wa, 'Meena');
  try {
    await page.fill('#lxText', 'Reply about the 5 HP pump price');
    await page.setInputFiles('#lxFileInput', { name: 'price-list.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 price list') });
    await page.waitForSelector('#lxFiles .lx-file-chip:has-text("price-list.pdf")');

    await page.click('.lx-ctab[data-mode="note"]');
    assert.equal(await page.inputValue('#lxText'), '', 'the note starts empty');
    assert.equal(await page.$$eval('#lxFiles .lx-file-chip', (x) => x.length), 0, 'the file belongs to the reply');
    assert.ok(await page.$('.lx-ctab[data-mode="reply"] .lx-ctab-dot'), 'the Reply tab shows it holds a draft');
    assert.match(await page.textContent('.lx-ctab[data-mode="reply"]'), /unsent draft/, 'also for screen readers');
    await page.fill('#lxText', 'Note: call after lunch');

    await page.click('.lx-ctab[data-mode="reply"]');
    assert.equal(await page.inputValue('#lxText'), 'Reply about the 5 HP pump price');
    assert.ok(await page.$('#lxFiles .lx-file-chip:has-text("price-list.pdf")'), 'the file is still attached');
    assert.ok(await page.isEnabled('#lxSend'));
    assert.ok(await page.$('.lx-ctab[data-mode="note"] .lx-ctab-dot'));
    assert.equal(await page.$('.lx-ctab[data-mode="reply"] .lx-ctab-dot'), null, 'no dot on the tab on screen');
    await page.click('.lx-ctab[data-mode="note"]');
    assert.equal(await page.inputValue('#lxText'), 'Note: call after lunch');

    // Only the hidden Reply holds something now: opening another chat still asks.
    await page.fill('#lxText', '');
    await page.click(`#lxItems .lx-item[data-id="${P.ravi.wa}"]`);
    assert.ok(await within(page, () => Boolean(document.querySelector('.unsaved-layer')), null, 2500), 'asks keep editing or leave');
    await page.click('.unsaved-layer [data-keep]');
    await page.waitForFunction(() => !document.querySelector('.unsaved-layer'));
    assert.match(await page.textContent('.lx-head-name'), /Meena/);
    await page.click('.lx-ctab[data-mode="reply"]');
    assert.equal(await page.inputValue('#lxText'), 'Reply about the 5 HP pump price');

    // A reply with only a file attached is not thrown away without asking either.
    await page.fill('#lxText', '');
    await page.click(`#lxItems .lx-item[data-id="${P.ravi.wa}"]`);
    assert.ok(await within(page, () => Boolean(document.querySelector('.unsaved-layer')), null, 2500), 'a file alone also asks');
    await page.click('.unsaved-layer [data-keep]');
    await page.waitForFunction(() => !document.querySelector('.unsaved-layer'));
    // With the file taken off nothing is left to lose: the other chat opens at once.
    await page.click('#lxFiles .lx-file-chip [data-rm]');
    await page.click(`#lxItems .lx-item[data-id="${P.ravi.wa}"]`);
    await page.waitForSelector('.lx-head-name:has-text("Ravi")');
    assert.equal(await page.$('.unsaved-layer'), null);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('CHAT03 A slow @mention list that answers after the note was sent neither pops up nor changes the box', UI, async () => {
  const { ctx, page, errors } = await openChat('whatsapp', P.meena.wa, 'Meena');
  try {
    let answered = 0;
    await page.route((u) => u.pathname.endsWith('/mentionable'), async (route) => {
      await new Promise((r) => setTimeout(r, 1500));
      await route.continue();
      answered += 1;
    });
    await page.click('.lx-ctab[data-mode="note"]');
    await page.evaluate(() => {
      window.qaPopupSeen = false;
      setInterval(() => { const p = document.getElementById('lxPopup'); if (p && !p.classList.contains('hidden')) window.qaPopupSeen = true; }, 10);
    });
    await page.focus('#lxText');
    await page.keyboard.type('Thanks @');
    await page.click('#lxSend');
    await page.waitForFunction(() => [...document.querySelectorAll('#lxMessages .lx-msg-note .lx-msg-body')].some((m) => m.textContent.trim() === 'Thanks @'));
    await eventually(() => answered > 0, 6000);
    await page.waitForTimeout(600);
    assert.deepEqual(
      { popupSeen: await page.evaluate(() => window.qaPopupSeen), text: await page.inputValue('#lxText') },
      { popupSeen: false, text: '' },
    );
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------------------------
// The More menu and the contact panel, with the mouse and with Esc
// ---------------------------------------------------------------------------------------------
test('CHAT04 The More (...) menu closes on every click outside it and on every Esc, also after a live update redrew it', UI, async () => {
  const { ctx, page, errors } = await openChat('whatsapp', P.meena.wa, 'Meena', { width: 1280, height: 860 });
  try {
    const hidden = () => page.evaluate(() => document.getElementById('lxMoreMenu').classList.contains('hidden'));
    const closes = () => within(page, () => document.getElementById('lxMoreMenu').classList.contains('hidden'), null, 1500);
    for (const outside of ['#lxMessages', '.lx-list-title', '#lxSearch', '.lx-head-name']) {
      await page.click('#lxMore');
      assert.equal(await hidden(), false);
      assert.equal(await page.getAttribute('#lxMore', 'aria-expanded'), 'true');
      await page.click(outside, { position: { x: 5, y: 5 } });
      assert.ok(await closes(), `a click on ${outside} closes it`);
      assert.equal(await page.getAttribute('#lxMore', 'aria-expanded'), 'false');
    }
    for (let i = 1; i <= 3; i += 1) {
      await page.click('#lxMore');
      assert.equal(await hidden(), false);
      await page.keyboard.press('Escape');
      assert.ok(await closes(), `Esc number ${i} closes it`);
      assert.equal(await focusedId(page), 'lxMore', 'the focus goes back to the ... button');
    }
    await page.click('#lxMore');
    await page.click('#lxMore');
    assert.equal(await hidden(), true, 'the ... button closes it again');

    // Rahul marks the chat as pending while the menu is open: the header is drawn again with the menu
    // still open (with "Mark as open" now), and it still closes on a click outside and on Esc.
    await page.click('#lxMore');
    const set = async (status) => {
      const r = await c.api('PATCH', `/api/inbox/conversations/${P.meena.wa}`, { token: rahul, body: { status } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    };
    await set('pending');
    try {
      await page.waitForSelector('#lxMoreMenu:not(.hidden) [data-act="open"]');
      await page.click('#lxMessages', { position: { x: 5, y: 5 } });
      assert.ok(await closes(), 'closes on a click outside after the redraw');
      await page.click('#lxMore');
      await page.keyboard.press('Escape');
      assert.ok(await closes(), 'closes on Esc after the redraw');
    } finally {
      await set('open');
    }
    await page.waitForSelector('.lx-head-actions [data-act="resolved"]');

    // With the menu closed its Esc listener is gone: Esc reaches the contact panel lying over the chat.
    await page.click('#lxDetailsToggle');
    await page.waitForFunction(() => document.querySelector('.lx').classList.contains('lx-details-open'));
    await page.keyboard.press('Escape');
    assert.ok(await within(page, () => !document.querySelector('.lx').classList.contains('lx-details-open'), null, 1500), 'Esc closes the panel');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('CHAT05 Esc closes the contact panel lying over the chat and gives the focus back to the profile button; one Esc closes one layer', UI, async () => {
  const { ctx, page, errors } = await openChat('whatsapp', P.meena.wa, 'Meena', { width: 1280, height: 860 });
  try {
    const url = page.url();
    const openPanel = async () => {
      await page.click('#lxDetailsToggle');
      await page.waitForFunction(() => getComputedStyle(document.getElementById('lxDetails')).display !== 'none');
    };
    assert.ok(await page.$('.lx.lx-medium'), 'the panel lies over the chat at this width');
    await openPanel();
    assert.equal(await page.getAttribute('#lxDetailsToggle', 'aria-expanded'), 'true');
    assert.equal(await focusedId(page), 'lxDetailsClose', 'the focus goes into the panel');
    await page.keyboard.press('Escape');
    assert.ok(await within(page, () => getComputedStyle(document.getElementById('lxDetails')).display === 'none', null, 1500), 'Esc closes it');
    assert.equal(await focusedId(page), 'lxDetailsToggle', 'the focus is back on the profile button');
    assert.equal(await page.getAttribute('#lxDetailsToggle', 'aria-expanded'), 'false');
    assert.equal(page.url(), url, 'the chat stays open');

    // The saved-reply list first, then the panel.
    await openPanel();
    await page.focus('#lxText');
    await page.keyboard.type('/zzzz');
    await page.waitForSelector('#lxPopup:not(.hidden)');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#lxPopup.hidden', { state: 'attached' });
    assert.equal(await panelOpen(page), true, 'that Esc closed only the list');
    await page.keyboard.press('Escape');
    assert.ok(await within(page, () => !document.querySelector('.lx').classList.contains('lx-details-open'), null, 1500), 'the next Esc closes the panel');
    await page.fill('#lxText', '');

    // The enquiry opened from the panel closes first; the panel waits for the next Esc.
    await openPanel();
    await page.click('#lxOpenEnquiry');
    await page.waitForSelector('#drawerBackdrop.open');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('drawerBackdrop').classList.contains('open'));
    assert.equal(await panelOpen(page), true, 'one Esc, one layer');
    await page.keyboard.press('Escape');
    assert.ok(await within(page, () => !document.querySelector('.lx').classList.contains('lx-details-open'), null, 1500));
    assert.match(await page.textContent('.lx-head-name'), /Meena/);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------------------------
// The list: "+ New chat", counts, previews, the Assigned to filter, a reload
// ---------------------------------------------------------------------------------------------
test('CHAT06 "+ New chat" is never cut at 1024 to 1366 pixels on either channel, and keeps its name and tooltip', UI, async () => {
  const { ctx, page, errors } = await adminPage('/admin/conversations/whatsapp', { width: 1366, height: 860 });
  try {
    const bad = [];
    for (const channel of ['whatsapp', 'email']) {
      if (channel === 'email') await page.goto(`${base}/admin/conversations/email`);
      await page.waitForSelector('#lxNewChat');
      for (const width of [1024, 1180, 1280, 1366]) {
        await page.setViewportSize({ width, height: 860 });
        await page.waitForTimeout(250);
        const m = await page.evaluate(() => {
          const btn = document.getElementById('lxNewChat');
          const b = btn.getBoundingClientRect();
          const row = document.querySelector('.lx-list-title-row');
          const listBox = document.querySelector('.lx-list').getBoundingClientRect();
          const label = btn.querySelector('span');
          const labelShown = getComputedStyle(label).display !== 'none';
          return {
            rowOverflow: row.scrollWidth - row.clientWidth,
            pastList: Math.round(b.right - listBox.right),
            buttonOverflow: btn.scrollWidth - btn.clientWidth,
            labelShown,
            name: btn.getAttribute('aria-label'),
            tooltip: btn.title,
          };
        });
        if (m.rowOverflow > 0 || m.pastList > 0 || m.buttonOverflow > 0 || m.name !== 'New chat' || !/New chat/.test(m.tooltip)) bad.push({ channel, width, ...m });
      }
    }
    assert.deepEqual(bad, []);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('CHAT07 Email: the subject is kept across Reply and Private note; after a first email with no subject, the header and the Subject box show the subject used, without a reload', UI, async () => {
  const { ctx, page, errors } = await openChat('email', P.kavya.mail, 'Kavya');
  try {
    const hint = () => page.getAttribute('#lxSubject', 'placeholder');
    assert.equal(await hint(), 'Subject (if left empty: "Following up on your visit")');
    assert.equal(await page.$('.lx-head-subject'), null, 'no subject yet');
    await page.fill('#lxSubject', 'Brochure');
    await page.fill('#lxText', 'Dear Kavya, thank you for visiting our stall.');
    await page.click('.lx-ctab[data-mode="note"]');
    assert.equal(await page.$('#lxSubject'), null, 'a note has no subject');
    await page.click('.lx-ctab[data-mode="reply"]');
    assert.equal(await page.inputValue('#lxSubject'), 'Brochure');
    assert.equal(await page.inputValue('#lxText'), 'Dear Kavya, thank you for visiting our stall.');

    await page.fill('#lxSubject', '');
    const sentBefore = email.recorded.length;
    await page.click('#lxSend');
    await page.waitForFunction(() => /Following up on your visit/.test((document.querySelector('.lx-head-subject') || {}).textContent || ''));
    await page.waitForFunction(() => document.getElementById('lxSubject').placeholder === 'Subject (if left empty: "Re: Following up on your visit")');
    assert.equal(email.recorded.length, sentBefore + 1);
    assert.equal(email.recorded.at(-1).subject, 'Following up on your visit');

    // The next empty Subject answers the subject used last.
    await page.fill('#lxSubject', 'Quotation for 2 motors');
    await page.fill('#lxText', 'Please find the quotation.');
    await page.click('#lxSend');
    await page.waitForFunction(() => document.getElementById('lxSubject').placeholder === 'Subject (if left empty: "Re: Quotation for 2 motors")');
    assert.equal(email.recorded.at(-1).subject, 'Quotation for 2 motors');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('CHAT08 The Mine / Unassigned / All counts are those of the channel on screen when the server gives them per channel, and the totals otherwise', UI, async () => {
  let perChannel = true;
  const summary = () => ({
    unread: 0, unreadByChannel: { whatsapp: 0, email: 0 }, notifications: 0,
    open: { mine: 7, unassigned: 8, all: 9 },
    ...(perChannel ? { openByChannel: { whatsapp: { mine: 1, unassigned: 2, all: 3 }, email: { mine: 0, unassigned: 4, all: 5 } } } : {}),
  });
  const { ctx, page, errors } = await adminPage('/admin/conversations/whatsapp', {
    before: (p) => p.route((u) => u.pathname === '/api/inbox/summary', (route) => route.fulfill({ json: summary() })),
  });
  try {
    const counts = () => page.evaluate(() => Object.fromEntries(['mine', 'unassigned', 'all'].map((t) => [t, document.querySelector(`[data-count="${t}"]`).textContent.trim()])));
    await page.waitForSelector('[data-count="all"]');
    await eventually(async () => (await counts()).all === '3');
    assert.deepEqual(await counts(), { mine: '1', unassigned: '2', all: '3' });
    await page.click('.side-link[data-view="inbox"][data-channel="email"]');
    await eventually(async () => (await counts()).all === '5');
    assert.deepEqual(await counts(), { mine: '', unassigned: '4', all: '5' });
    // A server without the per-channel numbers: the totals, as before.
    perChannel = false;
    await page.evaluate(() => window.LiscoInbox.live.refreshSummary());
    await eventually(async () => (await counts()).all === '9');
    assert.deepEqual(await counts(), { mine: '7', unassigned: '8', all: '9' });
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('CHAT09 The contact panel lists the visitor\'s other chats with their channel and time; each opens that chat (asking first over a typed reply)', UI, async () => {
  const { ctx, page, errors } = await openChat('whatsapp', P.ravi.wa, 'Ravi');
  try {
    await page.click('#lxDetailsToggle');
    const other = page.locator(`#lxDetails .lx-other[data-other-chat="${P.ravi.mail}"]`);
    await other.waitFor();
    assert.match(await other.innerText(), /Email/);
    assert.match(await other.innerText(), /catalogue/i, 'with its last message');
    assert.notEqual((await other.locator('.lx-other-time').innerText()).trim(), '', 'and its time');
    assert.equal(await other.getAttribute('title'), 'Open this Email chat');

    await page.fill('#lxText', 'Typed for Ravi on WhatsApp');
    await other.click();
    await page.waitForSelector('.unsaved-layer');
    await page.click('.unsaved-layer [data-leave]');
    await page.waitForFunction((id) => location.pathname === `/admin/conversations/email/${id}`, P.ravi.mail);
    await page.waitForSelector('#lxSubject');
    assert.match(await page.textContent('.lx-head-name'), /Ravi/);
    assert.equal(await page.textContent('#lxTitle'), 'Email');

    // And back again: the email chat lists the WhatsApp one.
    await page.click('#lxDetailsToggle');
    const back = page.locator(`#lxDetails .lx-other[data-other-chat="${P.ravi.wa}"]`);
    await back.waitFor();
    assert.match(await back.innerText(), /WhatsApp/);
    await back.click();
    await page.waitForFunction((id) => location.pathname === `/admin/conversations/whatsapp/${id}`, P.ravi.wa);
    await page.waitForSelector('.lx-head-name:has-text("Ravi")');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('CHAT10 Filters: an admin can show one person\'s chats or the unassigned ones (assignee=<id> / none), with a chip; Reset and the tabs take it off', UI, async () => {
  const { ctx, page, errors } = await adminPage('/admin/conversations/whatsapp');
  try {
    const asked = watchListRequests(page);
    // The first list request from now on that passes `check`.
    const next = (check) => { const n = asked.length; return eventually(() => asked.slice(n).find(check)); };
    await page.waitForSelector('#lxItems .lx-item');
    await page.click('.lx-tab[data-tab="mine"]');
    await page.click('#lxFilterBtn');
    const priyaChip = page.locator(`.lx-fpop-layer [data-as="${uid.priya}"]`);
    await priyaChip.waitFor();
    assert.match(await priyaChip.innerText(), /Priya Nair/);
    assert.match(await page.locator(`.lx-fpop-layer [data-as="${uid.admin}"]`).innerText(), /\(you\)/);
    assert.equal(await page.getAttribute('.lx-fpop-layer [data-as=""]', 'aria-checked'), 'true', 'Anyone at first');

    const pending = next((x) => x.assignee === String(uid.priya));
    await priyaChip.click();
    const q = await pending;
    assert.equal(q.tab, 'all', 'a person is looked for among all chats');
    assert.equal(await page.getAttribute(`.lx-fpop-layer [data-as="${uid.priya}"]`, 'aria-checked'), 'true');
    assert.ok(await page.$('.lx-tab.active[data-tab="all"]'));

    const none = next((x) => x.assignee === 'none');
    await page.click('.lx-fpop-layer [data-as="none"]');
    await none;
    const reset = next((x) => !('assignee' in x));
    await page.click('.lx-fpop-layer [data-reset]');
    await reset; // Reset takes it off

    const again = next((x) => x.assignee === String(uid.priya));
    await page.click(`.lx-fpop-layer [data-as="${uid.priya}"]`);
    await again;
    await closeFilters(page);
    await page.waitForFunction(() => /Assigned to Priya Nair/.test(document.getElementById('lxActiveFilters').textContent));
    assert.equal(await page.textContent('#lxFilterCount'), '1');
    const removed = next((x) => !('assignee' in x));
    await page.click('#lxActiveFilters [data-clear="assignee"]');
    await removed; // the chip's x takes it off

    // The Mine and Unassigned tabs already say who: they take the person off.
    await page.click('#lxFilterBtn');
    const once = next((x) => x.assignee === String(uid.priya));
    await page.click(`.lx-fpop-layer [data-as="${uid.priya}"]`);
    await once;
    await closeFilters(page);
    const mine = next((x) => x.tab === 'mine');
    await page.click('.lx-tab[data-tab="mine"]');
    assert.equal((await mine).assignee, undefined, 'Mine takes the person off');
    assert.equal(await page.isHidden('#lxActiveFilters'), true);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('CHAT11 The list says who wrote the last message ("You", a teammate\'s first name, "Automatic") and marks one that was not delivered', UI, async () => {
  // The server's list items, with the fields that say who wrote the last message (Hari's: a server without them).
  const extra = {
    [P.meena.wa]: { lastDirection: 'out', lastAuthorId: uid.admin, lastAuthorName: 'Vikram Mehta', lastAuto: false, lastFailed: false, preview: 'Yes, 5 HP is in stock' },
    [P.ravi.wa]: { lastDirection: 'out', lastAuthorId: uid.priya, lastAuthorName: 'Priya Nair', lastAuto: false, lastFailed: false, preview: 'Sending the price list now' },
    [P.suresh.wa]: { lastDirection: 'out', lastAuthorId: null, lastAuthorName: '', lastAuto: true, lastFailed: false, preview: 'Thank you for visiting our stall' },
    [P.gita.wa]: { lastDirection: 'out', lastAuthorId: uid.admin, lastAuthorName: 'Vikram Mehta', lastAuto: false, lastFailed: true, preview: 'Our offer ends on Friday' },
    [P.hari.wa]: { lastDirection: 'out', preview: 'Brochure attached' },
  };
  // Lata's chat is not changed by the test: Rahul's reply there that WhatsApp could not deliver.
  const sent = await c.api('POST', `/api/inbox/conversations/${P.lata.wa}/messages`, { token: rahul, body: { text: 'About two weeks from the order' } });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  const row = await db.get('SELECT external_id FROM messages WHERE id = ?', [sent.body.messages[0].id]);
  assert.equal(await deliverStatus(row.external_id, 'failed', [{ code: 131026, title: 'Message undeliverable' }]), 200);
  const { ctx, page, errors } = await adminPage('/admin/conversations/whatsapp', {
    before: (p) => p.route((u) => u.pathname === '/api/inbox/conversations', async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      const res = await route.fetch();
      const body = await res.json();
      for (const conv of body.conversations || []) {
        const e = extra[conv.id];
        if (!e) continue;
        for (const k of ['lastAuthorId', 'lastAuthorName', 'lastAuto', 'lastFailed']) delete conv[k];
        Object.assign(conv, e);
      }
      return route.fulfill({ response: res, json: body });
    }),
  });
  try {
    await page.waitForSelector(`#lxItems .lx-item[data-id="${P.hari.wa}"]`);
    const preview = (id) => page.$eval(`#lxItems .lx-item[data-id="${id}"] .lx-item-preview`, (el) => ({
      text: el.textContent.replace(/\s+/g, ' ').trim(), failed: el.classList.contains('lx-preview-failed'), color: getComputedStyle(el).color,
    }));
    const mine = await preview(P.meena.wa);
    assert.equal(mine.text, 'You: Yes, 5 HP is in stock');
    assert.equal((await preview(P.ravi.wa)).text, 'Priya: Sending the price list now', 'a teammate by first name');
    assert.equal((await preview(P.suresh.wa)).text, 'Automatic: Thank you for visiting our stall');
    assert.equal((await preview(P.hari.wa)).text, 'You: Brochure attached', 'without the new fields: as before');
    assert.equal((await preview(P.venkat.wa)).text, 'Please call me tomorrow morning', 'the visitor wrote last');
    const failed = await preview(P.gita.wa);
    assert.match(failed.text, /Not delivered/);
    assert.match(failed.text, /You: Our offer ends on Friday$/);
    assert.equal(failed.failed, true);
    assert.notEqual(failed.color, mine.color, 'in red');
    assert.equal(mine.failed, false);
    const lata = await preview(P.lata.wa);
    assert.match(lata.text, /^!?\s*Not delivered Rahul: About two weeks from the order$/, 'from the server as it is');
    assert.equal(lata.failed, true);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('CHAT12 On a 390-pixel phone the chat header fits: nothing is cut and the page does not scroll sideways (admin and phone app)', UI, async () => {
  const measure = (page) => page.evaluate(() => {
    const vw = window.innerWidth;
    const head = document.querySelector('.lx-thread-head');
    const parts = ['#lxBack', '.lx-thread-head .lx-avatar', '.lx-head-actions [data-act]', '#lxMore', '#lxDetailsToggle'].map((sel) => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return { sel, left: Math.floor(r.left), right: Math.ceil(r.right) };
    });
    return {
      pageOverflow: document.documentElement.scrollWidth - vw,
      headOverflow: head.scrollWidth - head.clientWidth,
      cut: parts.filter((p) => p.left < 0 || p.right > vw),
      name: getComputedStyle(document.querySelector('.lx-head-name')).textOverflow,
    };
  });
  {
    const { ctx, page, errors } = await openChat('whatsapp', P.venkat.wa, 'Venkataraman', { width: 390, height: 844 });
    try {
      await page.waitForTimeout(300);
      await shot(page, 'chat12-admin-390');
      const m = await measure(page);
      assert.ok(m.pageOverflow <= 0 && m.headOverflow <= 0 && !m.cut.length, `admin: ${JSON.stringify(m)}`);
      assert.equal(await page.getAttribute('.lx-head-actions [data-act="resolved"]', 'aria-label'), 'Resolve', 'Resolve keeps its name');
      // A resolved chat shows "Reopen" there instead: it fits too.
      const set = (status) => c.api('PATCH', `/api/inbox/conversations/${P.venkat.wa}`, { token: admin, body: { status } });
      assert.equal((await set('resolved')).status, 200);
      try {
        await page.waitForSelector('.lx-head-actions [data-act="open"]');
        const r = await measure(page);
        assert.ok(r.pageOverflow <= 0 && r.headOverflow <= 0 && !r.cut.length, `admin, resolved chat: ${JSON.stringify(r)}`);
      } finally {
        assert.equal((await set('open')).status, 200);
      }
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  }
  {
    const { ctx, page, errors } = await phone();
    try {
      await page.goto(`${base}/app/chats/${P.venkat.wa}`);
      await page.waitForSelector('.lx-head-name:has-text("Venkataraman")');
      await page.waitForTimeout(300);
      await shot(page, 'chat12-app-390');
      const m = await measure(page);
      assert.ok(m.pageOverflow <= 0 && m.headOverflow <= 0 && !m.cut.length, `phone app: ${JSON.stringify(m)}`);
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  }
});

test('CHAT13 The template picker says why some templates are not offered', UI, async () => {
  const { ctx, page, errors } = await openChat('whatsapp', P.meena.wa, 'Meena');
  try {
    await page.click('#lxTemplateBtn');
    await page.waitForSelector('#lxTplSel');
    assert.deepEqual((await page.$$eval('#lxTplSel option', (o) => o.map((x) => x.textContent.trim()))).sort(), ['followup_tpl (en)', 'plain_hello (en)']);
    assert.equal((await page.textContent('#lxTplNote')).trim(),
      "Only approved text templates can be sent here. 3 others are not offered: 1 is waiting for Meta's approval, 1 was not approved by Meta and 1 needs a document.");
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.lx-dialog-backdrop'));

    // None can be sent yet: the window says why, and what to do.
    await page.route((u) => u.pathname === '/api/inbox/templates', (route) => route.fulfill({ json: { templates: [
      { name: 'offer_tpl', language: 'en', status: 'PENDING', headerFormat: '', variableCount: 0, body: 'Offer' },
      { name: 'visit_tpl', language: 'en', status: 'PENDING', headerFormat: '', variableCount: 0, body: 'Visit' },
    ] } }));
    await page.evaluate(() => window.LiscoInbox.invalidateTemplates());
    await page.click('#lxTemplateBtn');
    await page.waitForSelector('.lx-dialog-backdrop #lxTplNote');
    assert.match(await page.textContent('#lxTplNote'), /^Only approved text templates can be sent here\. 2 templates are waiting for Meta's approval\. Create one under Templates → WhatsApp/);
    assert.equal(await page.$('#lxTplSel'), null);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('CHAT14 "+ New chat": one "New contact" row leaves no empty box and picking it neither moves nor resizes the window; WhatsApp / Email never shows the other list', UI, async () => {
  let slowEmail = false;
  const { ctx, page, errors } = await adminPage('/admin/conversations/whatsapp', {
    before: (p) => p.route((u) => u.pathname === '/api/inbox/contacts', async (route) => {
      if (slowEmail && new URL(route.request().url()).searchParams.get('channel') === 'email') await new Promise((r) => setTimeout(r, 1500));
      await route.continue();
    }),
  });
  try {
    const box = () => page.evaluate(() => {
      const d = document.querySelector('.lx-dialog-newchat').getBoundingClientRect();
      const listEl = document.getElementById('lxNcList');
      const used = [...listEl.children].reduce((s, r) => s + r.getBoundingClientRect().height, 0);
      return {
        top: Math.round(d.top), height: Math.round(d.height),
        searchTop: Math.round(document.getElementById('lxNcSearch').getBoundingClientRect().top),
        rows: listEl.querySelectorAll('.lx-nc-item').length,
        empty: Math.round(listEl.clientHeight - used),
        nameBox: !document.getElementById('lxNcNameWrap').classList.contains('hidden'),
      };
    });
    await page.click('#lxNewChat');
    await page.waitForFunction(() => document.querySelectorAll('#lxNcList .lx-nc-item').length > 1);
    const full = await box();
    await page.fill('#lxNcSearch', '+91 98123 45678');
    await page.waitForSelector('.lx-dialog-newchat [data-nc-new]');
    await shot(page, 'chat14-new-contact');
    const one = await box();
    assert.equal(one.rows, 1, JSON.stringify(one));
    assert.ok(one.empty <= 12, `no empty box under the one row: ${JSON.stringify(one)}`);
    assert.equal(one.searchTop, full.searchTop, 'the search box stays where it was');
    assert.equal(one.nameBox, true, 'the Name box shows with the New contact row');
    await page.click('[data-nc-new]');
    const picked = await box();
    assert.deepEqual({ top: picked.top, height: picked.height, searchTop: picked.searchTop }, { top: one.top, height: one.height, searchTop: one.searchTop }, 'picking it moves nothing');
    assert.equal(await page.textContent('.lx-dialog-newchat [data-ok]'), 'Start chat');
    assert.equal(await page.isEnabled('.lx-dialog-newchat [data-ok]'), true);

    // Email tab: while its visitors load, the WhatsApp rows are gone and the box keeps its height.
    await page.fill('#lxNcSearch', '');
    await page.waitForFunction(() => document.querySelectorAll('#lxNcList .lx-nc-item').length > 1);
    const listHeight = await page.evaluate(() => document.getElementById('lxNcList').getBoundingClientRect().height);
    slowEmail = true;
    await page.click('[data-nc-channel="email"]');
    const during = await page.evaluate(() => ({
      rows: document.querySelectorAll('#lxNcList .lx-nc-item').length,
      text: document.getElementById('lxNcList').innerText.trim(),
      height: document.getElementById('lxNcList').getBoundingClientRect().height,
    }));
    assert.equal(during.rows, 0, `no rows of the other channel: ${JSON.stringify(during)}`);
    assert.equal(during.text, 'Searching…');
    assert.ok(during.height >= listHeight - 1, `the box keeps its height meanwhile: ${JSON.stringify({ listHeight, during })}`);
    await page.waitForFunction(() => document.querySelectorAll('#lxNcList .lx-nc-item').length > 0, null, { timeout: 8000 });
    const rows = await page.$$eval('#lxNcList .lx-nc-item', (els) => els.map((r) => r.querySelector('.lx-nc-sub').textContent.trim()));
    assert.ok(rows.every((s) => /@|No email address/.test(s)), `email rows only: ${JSON.stringify(rows)}`);
    assert.equal(await page.evaluate(() => document.getElementById('lxNcList').style.minHeight), '');
    slowEmail = false;
    await page.click('[data-nc-channel="whatsapp"]');
    await page.waitForFunction(() => document.querySelectorAll('#lxNcList .lx-nc-item').length > 0);
    const waRows = await page.$$eval('#lxNcList .lx-nc-item', (els) => els.map((r) => r.querySelector('.lx-nc-sub').textContent.trim()));
    assert.ok(waRows.every((s) => /^\+\d|No WhatsApp number/.test(s)), `WhatsApp rows only: ${JSON.stringify(waRows)}`);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('CHAT15 A reload keeps the list as it was (tab, status, search, filters), and each channel keeps its own', UI, async () => {
  const { ctx, page, errors } = await adminPage('/admin/conversations/whatsapp');
  try {
    const asked = watchListRequests(page);
    await page.waitForSelector('#lxItems .lx-item');
    await page.click('.lx-tab[data-tab="unassigned"]');
    await page.selectOption('#lxStatus', 'all');
    await page.fill('#lxSearch', 'Kumar');
    await eventually(() => asked.some((q) => q.q === 'Kumar'));
    await page.click('#lxFilterBtn');
    await page.click('.lx-fpop-layer [data-unread]');
    await closeFilters(page);
    await eventually(() => asked.some((q) => q.q === 'Kumar' && q.unread === '1'));

    const pick = (q) => ({ channel: q.channel, tab: q.tab, status: q.status, q: q.q, unread: q.unread });
    const waState = { channel: 'whatsapp', tab: 'unassigned', status: 'all', q: 'Kumar', unread: '1' };
    asked.length = 0;
    await page.reload();
    await page.waitForSelector('#adminWorkspace:not(.hidden)');
    await eventually(() => asked.length > 0);
    assert.deepEqual(pick(asked[0]), waState, 'the first list after the reload');
    await page.waitForSelector('#lxSearch');
    assert.equal(await page.inputValue('#lxSearch'), 'Kumar');
    assert.equal(await page.inputValue('#lxStatus'), 'all');
    assert.ok(await page.$('.lx-tab.active[data-tab="unassigned"]'));
    await page.waitForFunction(() => /Unread only/.test(document.getElementById('lxActiveFilters').textContent));

    // The Email page has its own list settings.
    await page.click('.side-link[data-view="inbox"][data-channel="email"]');
    await eventually(() => asked.some((q) => q.channel === 'email'));
    assert.deepEqual(pick(asked.filter((q) => q.channel === 'email').at(-1)), { channel: 'email', tab: 'all', status: 'open', q: undefined, unread: undefined });
    assert.equal(await page.inputValue('#lxSearch'), '');
    await page.fill('#lxSearch', 'ravi');
    await eventually(() => asked.some((q) => q.channel === 'email' && q.q === 'ravi'));
    asked.length = 0;
    await page.reload();
    await page.waitForSelector('#adminWorkspace:not(.hidden)');
    await eventually(() => asked.length > 0);
    assert.deepEqual(pick(asked[0]), { channel: 'email', tab: 'all', status: 'open', q: 'ravi', unread: undefined });
    await page.click('.side-link[data-view="inbox"][data-channel="whatsapp"]');
    await eventually(() => asked.some((q) => q.channel === 'whatsapp'));
    assert.deepEqual(pick(asked.filter((q) => q.channel === 'whatsapp').at(-1)), waState);
    assert.equal(await page.inputValue('#lxSearch'), 'Kumar');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------------------------
// The phone app: a chat given to someone else
// ---------------------------------------------------------------------------------------------
test('CHAT16 A salesperson opening a chat given to someone else is told so plainly and lands on the chat list', UI, async () => {
  const give = async (id) => {
    const r = await c.api('PATCH', `/api/inbox/conversations/${id}`, { token: admin, body: { assigneeId: uid.priya } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };
  await give(P.gita.wa);
  // An admin sees every chat; a link to one that is gone says so and shows the list.
  {
    const s = await adminPage('/admin/conversations/whatsapp/999999');
    try {
      await waitToast(s.page, /This chat no longer exists/);
      await s.page.waitForFunction(() => location.pathname === '/admin/conversations/whatsapp');
      await s.page.waitForSelector('#lxItems .lx-item');
      assert.deepEqual(s.errors, []);
    } finally {
      await s.ctx.close();
    }
  }
  const { ctx, page, errors } = await phone();
  try {
    // An old notification or link to Gita's chat.
    await page.goto(`${base}/app/chats/${P.gita.wa}`);
    await waitToast(page, /given to someone else/);
    await page.waitForFunction(() => location.pathname === '/app/chats');
    await page.waitForSelector('#chatsMount .lx-item');
    assert.equal(await page.$('#chatsMount .lx-head-name'), null, 'no chat is open');
    const said = await toasts(page);
    assert.ok(said.includes('This chat was given to someone else, so you can no longer open it.'), JSON.stringify(said));
    assert.doesNotMatch(await page.textContent('#chatsMount'), /Cannot open|not found/i);

    // Hari's chat is open on the phone when the admin gives it to Priya.
    await page.evaluate(() => document.querySelectorAll('#toastContainer .toast').forEach((t) => t.remove()));
    await page.tap(`#chatsMount .lx-item[data-id="${P.hari.wa}"]`);
    await page.waitForSelector('.lx-head-name:has-text("Hari")');
    await give(P.hari.wa);
    await page.waitForFunction(() => location.pathname === '/app/chats');
    await waitToast(page, /given to someone else/);
    assert.equal(await page.$('#chatsMount .lx-head-name'), null);

    // Lata's chat is taken back by the admin (nobody's now): the message says that.
    await page.evaluate(() => document.querySelectorAll('#toastContainer .toast').forEach((t) => t.remove()));
    await page.tap(`#chatsMount .lx-item[data-id="${P.lata.wa}"]`);
    await page.waitForSelector('.lx-head-name:has-text("Lata")');
    const r = await c.api('PATCH', `/api/inbox/conversations/${P.lata.wa}`, { token: admin, body: { assigneeId: null } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await page.waitForFunction(() => location.pathname === '/app/chats');
    await waitToast(page, /no longer assigned to you/);

    // Salespeople see only their own chats: their filters have no "Assigned to".
    await page.tap('#lxFilterBtn');
    await page.waitForSelector('.lx-fpop-layer .lx-fpop-body');
    assert.equal(await page.$('.lx-fpop-layer [data-as]'), null);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------------------------
// What is being typed is never lost, sent twice or moved by a click on the open chat, a send that is
// still going, or a live update
// ---------------------------------------------------------------------------------------------
// Every POST of a reply or note the page makes.
function watchSends(page) {
  const posts = [];
  page.on('request', (r) => { if (r.method() === 'POST' && /\/api\/inbox\/conversations\/\d+\/messages$/.test(new URL(r.url()).pathname)) posts.push(r.url()); });
  return posts;
}
const dotOn = async (page, mode) => Boolean(await page.$(`.lx-ctab[data-mode="${mode}"] .lx-ctab-dot`));
const caretOf = (page) => page.evaluate(() => {
  const t = document.getElementById('lxText');
  return { value: t.value, start: t.selectionStart, end: t.selectionEnd, focus: document.activeElement === t };
});
const putCaret = (page, at) => page.evaluate((n) => { const t = document.getElementById('lxText'); t.focus(); t.setSelectionRange(n, n); }, at);
// WhatsApp's 24-hour window, closed or opened while the chat is on screen.
const dayAgo = () => new Date(Date.now() - 25 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
async function closeWindowLive(page, id) {
  await db.run('UPDATE conversations SET last_inbound_at = ? WHERE id = ?', [dayAgo(), id]);
  // Any change to the chat makes the page load it again: here its labels, left as they are.
  const r = await c.api('PATCH', `/api/inbox/conversations/${id}`, { token: admin, body: { labelIds: [] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await page.waitForSelector('#lxBanner .lx-banner-warn');
}
async function openWindowLive(page, p, text) {
  assert.equal(await deliverWa(p.phone, text, p.name.split(' ')[0]), 200);
  await page.waitForFunction((t) => document.getElementById('lxMessages').textContent.includes(t), text);
  await page.waitForSelector('#lxBanner .lx-banner-ok');
  await page.waitForTimeout(300);
}

test('CHAT17 Clicking the chat that is already open in the list keeps the typed reply, its file and the note waiting in the other tab; its messages are fetched again', UI, async () => {
  // No live updates on this page: only the click can bring in Rahul's new note.
  const { ctx, page, errors } = await openChat('whatsapp', P.meena.wa, 'Meena', {
    before: (p) => p.route((u) => u.pathname === '/api/inbox/stream', (route) => route.abort()),
  });
  try {
    await page.click('.lx-ctab[data-mode="note"]');
    await page.fill('#lxText', 'Note: she wants the 5 HP model');
    await page.click('.lx-ctab[data-mode="reply"]');
    await page.fill('#lxText', 'Typed reply for Meena');
    await page.setInputFiles('#lxFileInput', { name: 'pump-specs.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 pump specs') });
    await page.waitForSelector('#lxFiles .lx-file-chip:has-text("pump-specs.pdf")');
    const r = await c.api('POST', `/api/inbox/conversations/${P.meena.wa}/messages`, { token: rahul, body: { text: 'Stock checked: 4 pumps left', private: true } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const at = { path: new URL(page.url()).pathname, steps: await page.evaluate(() => history.length) };

    await page.click(`#lxItems .lx-item[data-id="${P.meena.wa}"]`);
    assert.equal(await within(page, () => Boolean(document.querySelector('.unsaved-layer')), null, 1200), false, 'nothing to ask');
    await page.waitForFunction(() => document.getElementById('lxMessages').textContent.includes('Stock checked: 4 pumps left'));
    assert.deepEqual({
      reply: await page.inputValue('#lxText'),
      file: Boolean(await page.$('#lxFiles .lx-file-chip:has-text("pump-specs.pdf")')),
      noteDot: await dotOn(page, 'note'),
      path: new URL(page.url()).pathname,
      steps: await page.evaluate(() => history.length),
    }, { reply: 'Typed reply for Meena', file: true, noteDot: true, ...at }, 'everything stays, and no new step in the history');
    await page.click('.lx-ctab[data-mode="note"]');
    assert.equal(await page.inputValue('#lxText'), 'Note: she wants the 5 HP model');
    // Another chat is still asked about.
    await page.click(`#lxItems .lx-item[data-id="${P.ravi.wa}"]`);
    assert.ok(await within(page, () => Boolean(document.querySelector('.unsaved-layer')), null, 2500), 'asks keep editing or leave');
    await page.click('.unsaved-layer [data-keep]');
    await page.waitForFunction(() => !document.querySelector('.unsaved-layer'));
    assert.match(await page.textContent('.lx-head-name'), /Meena/);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('CHAT18 A reply or note still being sent when the other tab is opened does not come back as that tab\'s draft; one the server refuses stays', UI, async () => {
  let hold = 0;
  let refuse = false;
  const { ctx, page, errors } = await openChat('whatsapp', P.ravi.wa, 'Ravi', {
    before: (p) => p.route((u) => /\/api\/inbox\/conversations\/\d+\/messages$/.test(u.pathname), async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      if (hold) await new Promise((res) => setTimeout(res, hold));
      if (refuse) return route.fulfill({ status: 400, json: { error: 'This visitor has no valid WhatsApp number.' } });
      return route.continue();
    }),
  });
  try {
    const posts = watchSends(page);
    const shown = (cls, text) => page.waitForFunction(([k, t]) => [...document.querySelectorAll(`#lxMessages .lx-msg-${k} .lx-msg-body`)].some((m) => m.textContent.includes(t)), [cls, text], { timeout: 10000 });

    // A reply goes; Private note is opened while it is still on its way, and a note typed there.
    hold = 1500;
    await page.fill('#lxText', 'Price list coming up');
    await page.click('#lxSend');
    await page.waitForTimeout(200);
    await page.click('.lx-ctab[data-mode="note"]');
    await page.keyboard.type('Call him after lunch');
    await shown('out', 'Price list coming up');
    await page.waitForTimeout(400);
    assert.deepEqual({ replyDot: await dotOn(page, 'reply'), note: await page.inputValue('#lxText') },
      { replyDot: false, note: 'Call him after lunch' }, 'the sent reply is no draft; the note typed meanwhile stays');
    await page.click('.lx-ctab[data-mode="reply"]');
    assert.equal(await page.inputValue('#lxText'), '', 'the Reply box is empty: nothing to send twice');
    assert.equal(await dotOn(page, 'note'), true, 'the note waits in its tab');
    assert.equal(posts.length, 1);

    // The other way round: a note goes while Reply, holding a file, is opened. The file stays.
    await page.setInputFiles('#lxFileInput', { name: 'quote.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 quote') });
    await page.waitForSelector('#lxFiles .lx-file-chip:has-text("quote.pdf")');
    await page.click('.lx-ctab[data-mode="note"]');
    assert.equal(await page.inputValue('#lxText'), 'Call him after lunch');
    await page.click('#lxSend');
    await page.waitForTimeout(200);
    await page.click('.lx-ctab[data-mode="reply"]');
    await shown('note', 'Call him after lunch');
    await page.waitForTimeout(400);
    assert.deepEqual({
      file: Boolean(await page.$('#lxFiles .lx-file-chip:has-text("quote.pdf")')),
      noteDot: await dotOn(page, 'note'),
      send: await page.isEnabled('#lxSend'),
    }, { file: true, noteDot: false, send: true }, 'the reply keeps its file; the added note is no draft');
    await page.click('.lx-ctab[data-mode="note"]');
    assert.equal(await page.inputValue('#lxText'), '');
    await page.click('.lx-ctab[data-mode="reply"]');
    await page.click('#lxFiles [data-rm="0"]');
    assert.equal(posts.length, 2);

    // Refused by the server: the reply stays, as the Reply tab's draft with its dot.
    hold = 800;
    refuse = true;
    await page.fill('#lxText', 'Is Tuesday fine for the demo?');
    await page.click('#lxSend');
    await page.waitForTimeout(150);
    await page.click('.lx-ctab[data-mode="note"]');
    await waitToast(page, /no valid WhatsApp number/);
    await page.waitForTimeout(200);
    assert.equal(await dotOn(page, 'reply'), true, 'the refused reply is still a draft');
    await page.click('.lx-ctab[data-mode="reply"]');
    assert.equal(await page.inputValue('#lxText'), 'Is Tuesday fine for the demo?');
    assert.ok(await page.isEnabled('#lxSend'), 'and can be sent again');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('CHAT19 A reply still being sent can\'t be sent twice, also from a box drawn again meanwhile; text typed after Send stays', UI, async () => {
  let hold = 0;
  const { ctx, page, errors } = await openChat('whatsapp', P.ravi.wa, 'Ravi', {
    before: (p) => p.route((u) => /\/api\/inbox\/conversations\/\d+\/messages$/.test(u.pathname), async (route) => {
      if (route.request().method() === 'POST' && hold) await new Promise((res) => setTimeout(res, hold));
      return route.continue();
    }),
  });
  try {
    const posts = watchSends(page);
    const metaBefore = fake.sends().length;
    const shown = (text) => page.waitForFunction((t) => [...document.querySelectorAll('#lxMessages .lx-msg-out .lx-msg-body')].some((m) => m.textContent.includes(t)), text, { timeout: 10000 });
    const idle = () => page.waitForFunction(() => !document.getElementById('lxSend').dataset.sending, null, { timeout: 10000 });

    hold = 1500;
    await page.fill('#lxText', 'Only once, please');
    await page.click('#lxSend');
    await page.waitForTimeout(150);
    await page.click('.lx-ctab[data-mode="note"]');
    await page.click('.lx-ctab[data-mode="reply"]');
    // Back in Reply while it is still going: the box is drawn again, and its Send is off.
    assert.deepEqual({ text: await page.inputValue('#lxText'), off: await page.isDisabled('#lxSend'), label: (await page.textContent('#lxSend')).trim() },
      { text: 'Only once, please', off: true, label: 'Sending…' });
    await page.press('#lxText', 'Control+Enter');
    await shown('Only once, please');
    await idle();
    assert.equal(posts.length, 1, 'sent once');
    assert.equal(fake.sends().length, metaBefore + 1);
    assert.deepEqual({ text: await page.inputValue('#lxText'), off: await page.isDisabled('#lxSend'), label: (await page.textContent('#lxSend')).trim(), dot: await dotOn(page, 'note') },
      { text: '', off: true, label: 'Send', dot: false });

    // The next message typed while the first is still on its way is kept.
    await page.fill('#lxText', 'Price for 20 units: Rs 4,000 each.');
    await page.press('#lxText', 'Control+Enter');
    await page.keyboard.type(' Delivery in a week.');
    await shown('Price for 20 units: Rs 4,000 each.');
    await idle();
    assert.equal(await page.inputValue('#lxText'), 'Delivery in a week.');
    assert.ok(await page.isEnabled('#lxSend'));
    assert.equal(posts.length, 2);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('CHAT20 A live update never takes the focus or moves the caret: WhatsApp\'s window opening or closing, the header, the list', UI, async () => {
  await db.run('UPDATE conversations SET last_inbound_at = ? WHERE id = ?', [dayAgo(), P.venkat.wa]);
  const { ctx, page, errors } = await openChat('whatsapp', P.venkat.wa, 'Venkataraman');
  try {
    assert.ok(await page.$('.lx-closed'), 'the window is closed: only a template can be sent');
    // Typing in the list search when the visitor writes: the reply box opens, the typing stays in the search.
    await page.click('#lxSearch');
    await page.keyboard.type('Ra');
    await openWindowLive(page, P.venkat, 'Calling you at 10');
    await page.waitForSelector('#lxText');
    await page.keyboard.type('vi');
    assert.deepEqual({ search: await page.inputValue('#lxSearch'), reply: await page.inputValue('#lxText'), focus: await focusedId(page) },
      { search: 'Ravi', reply: '', focus: 'lxSearch' });
    await page.fill('#lxSearch', '');

    // A note with the caret in the middle, while the window closes and opens again.
    await page.click('.lx-ctab[data-mode="note"]');
    await page.fill('#lxText', 'abc def');
    await putCaret(page, 3);
    await closeWindowLive(page, P.venkat.wa);
    await openWindowLive(page, P.venkat, 'Sorry, call at 11 instead');
    assert.deepEqual(await caretOf(page), { value: 'abc def', start: 3, end: 3, focus: true });
    await page.keyboard.type('X');
    assert.equal(await page.inputValue('#lxText'), 'abcX def');
    await page.fill('#lxText', '');

    // A reply typed before the window closed stays, and so does its caret when it opens again.
    await page.click('.lx-ctab[data-mode="reply"]');
    await page.fill('#lxText', 'Hello sir we');
    await putCaret(page, 5);
    await closeWindowLive(page, P.venkat.wa);
    assert.deepEqual(await caretOf(page), { value: 'Hello sir we', start: 5, end: 5, focus: true }, 'kept while the window is closed');
    await openWindowLive(page, P.venkat, 'Ok, waiting');
    assert.deepEqual(await caretOf(page), { value: 'Hello sir we', start: 5, end: 5, focus: true });
    await page.keyboard.type(',');
    assert.equal(await page.inputValue('#lxText'), 'Hello, sir we');

    // An empty reply box goes when the window closes: the focus moves to "Choose a template", not off the page.
    await page.fill('#lxText', '');
    await closeWindowLive(page, P.venkat.wa);
    await page.waitForSelector('.lx-closed');
    assert.equal(await focusedId(page), 'lxTemplateBtn2');
    // The focus on the Template tab stays there when the window opens.
    await page.focus('#lxTemplateBtn');
    await openWindowLive(page, P.venkat, 'One more thing');
    await page.waitForSelector('#lxText');
    assert.equal(await focusedId(page), 'lxTemplateBtn');

    // The header drawn again (Rahul marks the chat as pending) keeps the focus on the profile button.
    await page.focus('#lxDetailsToggle');
    const set = async (status) => {
      const r = await c.api('PATCH', `/api/inbox/conversations/${P.venkat.wa}`, { token: rahul, body: { status } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    };
    await set('pending');
    try {
      await page.waitForSelector('#lxMoreMenu [data-act="open"]', { state: 'attached' });
      assert.equal(await focusedId(page), 'lxDetailsToggle');
    } finally {
      await set('open');
    }
    await page.waitForSelector('#lxMoreMenu [data-act="open"]', { state: 'detached' });

    // The list drawn again (another visitor writes) keeps the focus on the row it was on.
    await page.waitForSelector(`#lxItems .lx-item[data-id="${P.meena.wa}"]`);
    await page.focus(`#lxItems .lx-item[data-id="${P.meena.wa}"]`);
    assert.equal(await deliverWa(P.meena.phone, 'Any update on the pumps?', 'Meena'), 200);
    await page.waitForFunction((id) => /Any update on the pumps\?/.test(document.querySelector(`#lxItems .lx-item[data-id="${id}"]`)?.textContent || ''), P.meena.wa);
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.dataset.id), String(P.meena.wa));
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});
