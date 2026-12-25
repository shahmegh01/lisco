// QA MSG: messaging in the admin, used the way an admin (and, through the API, a salesperson) uses it:
// Conversations (WhatsApp and email), search and the filter popup, a chat with its contact panel,
// "+ New chat", WhatsApp templates outside the 24-hour window, saved replies and labels, message
// templates, Settings > Channels and the notifications bell.
//
// It runs its own app on a throwaway SQLite database with a fake WhatsApp (Meta) server and recorded
// email, so nothing is ever sent. It is skipped when QA_BASE_URL points at a running server.
//   NODE_ENV=test node --test tests/qa/messaging_flows.test.js
//
// Tests whose name starts with "BUG" describe what should happen and fail until that bug is fixed;
// each carries a "// BUG:" comment with the cause.
process.env.NODE_TEST_CONTEXT = process.env.NODE_TEST_CONTEXT || '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./helpers');
const { startFakeMeta, useFakeMeta, signWebhook, template } = require('../helpers/fakeMeta');

const SKIP = process.env.QA_BASE_URL ? 'needs its own app with a fake WhatsApp and recorded email' : false;
const SKIP_UI = SKIP || (qa.browserExe ? false : 'no Chrome or Edge for the browser checks');
const UI = { skip: SKIP_UI, timeout: 120000 };
const API = { skip: SKIP, timeout: 60000 };

let base; let c; let config; let db; let email; let inbox; let fake; let restoreMeta;
let admin; let rahul; let priya; let arjun;
const uid = {};
// Visitors met at the stall, with the salesperson who captured them.
const P = {
  ravi: { rep: 'rahul', name: 'Ravi Kumar', company: 'Kumar Engineering', mobile: '9876500011', email: 'ravi@kumar.test', says: 'Hi, please send the price list' },
  meena: { rep: 'rahul', name: 'Meena Iyer', company: 'Iyer Pumps', mobile: '9876500022', email: 'meena@iyer.test', says: 'Do you have 5 HP pumps?' },
  suresh: { rep: 'priya', name: 'Suresh Patel', company: 'Patel Valves', mobile: '9876500033', email: 'suresh@patel.test', says: 'Need a quotation for 20 valves' },
  anita: { rep: 'priya', name: 'Anita Desai', company: 'Desai Hydraulics', mobile: '9876500044', email: '' },
};
const STRANGER = '919000000099'; // wrote in first, not from any enquiry
let strangerConv;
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
const idsOf = (rows) => rows.map((x) => x.id).sort((a, b) => a - b);
const sorted = (arr) => [...arr].sort((a, b) => a - b);

async function detail(id, token = admin) {
  const r = await c.api('GET', `/api/inbox/conversations/${id}`, { token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

async function messages(id, token = admin) {
  const r = await c.api('GET', `/api/inbox/conversations/${id}/messages`, { token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.messages;
}

async function notes(token) {
  const r = await c.api('GET', '/api/inbox/notifications?limit=100', { token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

async function labelId(name) {
  const r = await c.api('GET', '/api/inbox/labels', { token: admin });
  const l = r.body.labels.find((x) => x.name === name);
  return l ? l.id : null;
}

async function makeLabel(name, color = '#1F6FEB') {
  if (!(await labelId(name))) {
    const r = await c.api('POST', '/api/inbox/labels', { token: admin, body: { name, color } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  }
  return labelId(name);
}

// A WhatsApp chat's 24-hour window closes when the visitor last wrote two days ago.
async function closeWindow(convId) {
  await db.run('UPDATE conversations SET last_inbound_at = ? WHERE id = ?', [inbox.nowStr(new Date(Date.now() - 2 * 86400000)), convId]);
}

// Sends a WhatsApp reply and has Meta report it as failed with only a code and a title, the way
// status webhooks often look.
async function replyThatFails(token, convId, text) {
  const r = await c.api('POST', `/api/inbox/conversations/${convId}/messages`, { token, body: { text } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const row = await db.get('SELECT external_id FROM messages WHERE id = ?', [r.body.messages[0].id]);
  assert.equal(await deliverStatus(row.external_id, 'failed', [{ code: 131026, title: 'Message undeliverable' }]), 200);
  return (await messages(convId, token)).find((m) => m.id === r.body.messages[0].id);
}

async function adminPage(path, { width = 1366, height = 900 } = {}) {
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
  await page.goto(base + path);
  await page.waitForSelector('#adminWorkspace:not(.hidden)');
  return { ctx, page, errors };
}

async function openChat(channel, id, name, opts) {
  const s = await adminPage(`/admin/conversations/${channel}/${id}`, opts);
  await s.page.waitForSelector(`.lx-head-name:has-text("${name}")`);
  await s.page.waitForSelector('#lxText, .lx-closed');
  return s;
}

const names = (page) => page.$$eval('#lxItems .lx-item-name', (els) => els.map((e) => e.textContent.trim()));
// Waits until the names in the conversation list pass `check`.
async function waitNames(page, check, arg, ms = 10000) {
  const end = Date.now() + ms;
  let last = [];
  while (Date.now() < end) {
    last = await names(page);
    if (check(last, arg)) return last;
    await new Promise((r) => setTimeout(r, 100));
  }
  return assert.fail(`the list never matched ${check}: ${JSON.stringify(last)}`);
}
// Retries a server-side check while the page catches up.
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
async function waitToast(page, re) {
  await page.waitForFunction((src) => [...document.querySelectorAll('#toastContainer .toast')].some((t) => new RegExp(src, 'i').test(t.textContent)), re.source);
}
// For the BUG checks: true if the condition becomes true within a few seconds.
async function within(page, fn, arg, ms = 4000) {
  try { await page.waitForFunction(fn, arg, { timeout: ms }); return true; } catch { return false; }
}

// ---------------------------------------------------------------------------------------------
// Setup: four visitors from the stall, their WhatsApp messages, a stranger, and an email thread.
// ---------------------------------------------------------------------------------------------
test.before(async () => {
  if (SKIP) return;
  base = await qa.start();
  c = qa.client(base);
  config = require('../../server/config');
  db = require('../../server/db');
  email = require('../../server/utils/email');
  inbox = require('../../server/utils/inbox');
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
  arjun = await c.rep('arjun');
  for (const [u, t] of Object.entries({ admin, rahul, priya, arjun })) uid[u] = (await c.api('GET', '/api/auth/me', { token: t })).body.user.id;
  const sync = await c.api('POST', '/api/channels/whatsapp/templates/sync', { token: admin });
  assert.equal(sync.status, 200, JSON.stringify(sync.body));

  for (const p of Object.values(P)) {
    const t = p.rep === 'rahul' ? rahul : priya;
    p.exhibitionId = await qa.firstActiveExhibitionFor(c, t);
    const r = await c.api('POST', '/api/enquiries', {
      token: t,
      body: { exhibition_id: p.exhibitionId, company_name: p.company, contact_name: p.name, mobile: p.mobile, email: p.email, whatsapp_consent: true, products: [{ product_id: 1 }] },
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    p.enquiryId = r.body.enquiry.id;
    p.code = r.body.enquiry.enquiry_code;
    p.phone = `91${p.mobile}`;
  }
  for (const p of [P.ravi, P.meena, P.suresh]) assert.equal(await deliverWa(p.phone, p.says, p.name.split(' ')[0]), 200);
  assert.equal(await deliverWa(STRANGER, 'Who is this? Got your card at the expo.', 'Stranger'), 200);
  const wa = await list(admin, { channel: 'whatsapp' });
  for (const p of [P.ravi, P.meena, P.suresh]) p.wa = wa.find((x) => x.contactPhone === p.phone).id;
  strangerConv = wa.find((x) => x.contactPhone === STRANGER).id;

  // Email with Ravi: the admin writes first, Ravi answers in the same thread.
  const ec = await c.api('POST', '/api/inbox/conversations', { token: admin, body: { enquiryId: P.ravi.enquiryId, channel: 'email' } });
  assert.equal(ec.status, 200, JSON.stringify(ec.body));
  P.ravi.mail = ec.body.id;
  const sent = await c.api('POST', `/api/inbox/conversations/${P.ravi.mail}/messages`, { token: admin, body: { text: 'Dear Ravi, our catalogue is attached.', subject: 'Catalogue from Apex' } });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  const out = email.recorded.at(-1);
  await email.processInbound({
    from: { value: [{ address: P.ravi.email, name: P.ravi.name }] }, subject: 'Re: Catalogue from Apex',
    messageId: `<reply-${Date.now()}@kumar.test>`, inReplyTo: out.messageId, references: [out.messageId], text: 'Thanks, please quote 20 units.', attachments: [],
  });
});

test.after(async () => {
  if (browser) await browser.close().catch(() => {});
  if (restoreMeta) restoreMeta();
  if (fake) await fake.close();
  await qa.stop();
});

// ---------------------------------------------------------------------------------------------
// API: who sees what, search, filters, replies, the 24-hour window, assignment, notifications
// ---------------------------------------------------------------------------------------------
test('MSG01 A salesperson sees only the conversations of their own visitors; an admin sees all', API, async () => {
  assert.deepEqual(idsOf(await list(admin)), sorted([P.ravi.wa, P.meena.wa, P.suresh.wa, strangerConv, P.ravi.mail]));
  assert.deepEqual(idsOf(await list(rahul)), sorted([P.ravi.wa, P.meena.wa, P.ravi.mail]));
  assert.deepEqual(idsOf(await list(priya)), [P.suresh.wa]);
  assert.deepEqual(idsOf(await list(arjun)), []);
  assert.deepEqual(idsOf(await list(priya, { q: 'Ravi' })), [], 'search does not reach other people\'s chats');

  for (const path of [`/api/inbox/conversations/${P.ravi.wa}`, `/api/inbox/conversations/${P.ravi.wa}/messages`]) {
    assert.equal((await c.api('GET', path, { token: priya })).status, 404, path);
  }
  const send = await c.api('POST', `/api/inbox/conversations/${P.ravi.wa}/messages`, { token: priya, body: { text: 'Hi' } });
  assert.equal(send.status, 404, 'cannot write in someone else\'s chat');

  const reassign = await c.api('PATCH', `/api/inbox/conversations/${P.suresh.wa}`, { token: priya, body: { assigneeId: uid.priya } });
  assert.equal(reassign.status, 403);
  assert.equal(reassign.body.error, 'Only an admin can reassign conversations');
  for (const [method, path, body] of [
    ['POST', '/api/inbox/canned', { shortCode: 'x', content: 'y' }],
    ['POST', '/api/inbox/labels', { name: 'x' }],
    ['GET', '/api/inbox/contacts'],
    ['GET', '/api/inbox/team'],
    ['GET', '/api/channels/status'],
  ]) assert.equal((await c.api(method, path, { token: priya, body })).status, 403, `${method} ${path}`);

  // Salespeople read the saved replies and labels they use in their chats.
  assert.equal((await c.api('GET', '/api/inbox/canned', { token: priya })).status, 200);
  assert.equal((await c.api('GET', '/api/inbox/labels', { token: priya })).status, 200);
});

test('MSG02 Search finds a chat by name, company, email, message text, enquiry code and a phone number typed any way', API, async () => {
  const found = async (q, extra = { channel: 'whatsapp' }, token = admin) => idsOf(await list(token, { q, ...extra }));
  assert.deepEqual(await found('meena'), [P.meena.wa]);
  assert.deepEqual(await found('Iyer Pumps'), [P.meena.wa]);
  assert.deepEqual(await found('ravi@kumar.test', {}), sorted([P.ravi.wa, P.ravi.mail]));
  assert.deepEqual(await found('5 HP pumps'), [P.meena.wa], 'text of a message');
  assert.deepEqual(await found('quote 20 units', { channel: 'email' }), [P.ravi.mail], 'text of an email reply');
  assert.deepEqual(await found(P.suresh.code), [P.suresh.wa]);
  for (const typed of ['9876500011', '98765 00011', '+91 98765 00011', '+919876500011', '098765-00011', '(98765) 00011', '500011']) {
    assert.deepEqual(await found(typed), [P.ravi.wa], typed);
  }
  assert.deepEqual(await found('98765 00022', { channel: 'whatsapp' }, rahul), [P.meena.wa], 'a salesperson searches their own chats');
  assert.deepEqual(await found('nobody-like-this', {}), []);
});

test('MSG03 Searching for "%" or "_" finds nothing instead of every conversation', API, async () => {
  // The search escapes % and _ (and the escape character), so they are matched literally.
  assert.deepEqual(idsOf(await list(admin, { q: '%' })), []);
  assert.deepEqual(idsOf(await list(admin, { q: '_' })), []);
});

test('MSG04 Filters: exhibition, not from an exhibition, label, unread only, status and the Unassigned tab', API, async () => {
  const exhibition = idsOf(await list(admin, { channel: 'whatsapp', exhibition: P.ravi.exhibitionId }));
  assert.ok(exhibition.includes(P.ravi.wa) && exhibition.includes(P.meena.wa));
  assert.ok(!exhibition.includes(strangerConv));
  assert.deepEqual(idsOf(await list(admin, { exhibition: 'none' })), [strangerConv]);

  const label = await makeLabel('msg04-hot');
  await c.api('PATCH', `/api/inbox/conversations/${P.meena.wa}`, { token: rahul, body: { labelIds: [label] } });
  assert.deepEqual(idsOf(await list(admin, { label })), [P.meena.wa]);
  await c.api('PATCH', `/api/inbox/conversations/${P.meena.wa}`, { token: rahul, body: { labelIds: [] } });
  assert.deepEqual(idsOf(await list(admin, { label })), []);

  const unread = idsOf(await list(admin, { unread: '1', channel: 'whatsapp' }));
  assert.ok(unread.includes(P.meena.wa), 'nobody in the admin account opened Meena\'s chat yet');
  assert.equal((await c.api('POST', `/api/inbox/conversations/${P.meena.wa}/read`, { token: admin })).status, 200);
  assert.ok(!idsOf(await list(admin, { unread: '1', channel: 'whatsapp' })).includes(P.meena.wa));
  assert.ok(idsOf(await list(rahul, { unread: '1' })).includes(P.meena.wa), 'reading is per person');

  await c.api('PATCH', `/api/inbox/conversations/${strangerConv}`, { token: admin, body: { status: 'pending' } });
  assert.deepEqual(idsOf(await list(admin, { status: 'pending' })), [strangerConv]);
  assert.ok(!idsOf(await list(admin, { status: 'open' })).includes(strangerConv));
  await c.api('PATCH', `/api/inbox/conversations/${strangerConv}`, { token: admin, body: { status: 'open' } });

  assert.deepEqual(idsOf(await list(admin, { tab: 'unassigned' })), [strangerConv]);
  assert.deepEqual(idsOf(await list(admin, { tab: 'mine' })), [], 'nothing is assigned to the admin yet');
});

test('MSG05 Replies reach the right visitor: WhatsApp text, private note (never sent), email with a subject, and the email answer lands in the same chat', API, async () => {
  const before = fake.sends().length;
  const r = await c.api('POST', `/api/inbox/conversations/${P.meena.wa}/messages`, { token: rahul, body: { text: 'Yes, 5 HP pumps are in stock.' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(fake.sends().length, before + 1);
  const wa = fake.sends().at(-1);
  assert.equal(wa.to, P.meena.phone);
  assert.equal(wa.text.body, 'Yes, 5 HP pumps are in stock.');

  const note = await c.api('POST', `/api/inbox/conversations/${P.meena.wa}/messages`, { token: rahul, body: { text: 'She wants a demo next week', private: true } });
  assert.equal(note.status, 201);
  assert.equal(note.body.messages[0].private, true);
  assert.equal(fake.sends().length, before + 1, 'a private note is not sent to the visitor');

  const empty = await c.api('POST', `/api/inbox/conversations/${P.meena.wa}/messages`, { token: rahul, body: { text: '   ' } });
  assert.equal(empty.status, 400);
  assert.equal(empty.body.error, 'Write a message or attach a file');

  const mail = await c.api('POST', `/api/inbox/conversations/${P.ravi.mail}/messages`, { token: rahul, body: { text: 'Please find our prices for 20 units.', subject: 'Price list for 20 units' } });
  assert.equal(mail.status, 201, JSON.stringify(mail.body));
  const out = email.recorded.at(-1);
  assert.equal(out.to, P.ravi.email);
  assert.equal(out.subject, 'Price list for 20 units');
  await email.processInbound({
    from: { value: [{ address: P.ravi.email, name: P.ravi.name }] }, subject: 'Re: Price list for 20 units',
    messageId: `<r2-${Date.now()}@kumar.test>`, inReplyTo: out.messageId, references: [out.messageId], text: 'The price is fine. Send a quotation.', attachments: [],
  });
  const last = (await messages(P.ravi.mail, rahul)).at(-1);
  assert.equal(last.direction, 'in');
  assert.match(last.body, /Send a quotation/);
  assert.deepEqual(idsOf(await list(admin, { channel: 'email' })), [P.ravi.mail], 'no second email chat for the same visitor');
});

test('MSG06 After 24 hours WhatsApp needs an approved template: free text is refused with the reason; template rules are explained', API, async () => {
  await closeWindow(P.suresh.wa);
  const d = await detail(P.suresh.wa, priya);
  assert.equal(d.conversation.window.open, false);
  const free = await c.api('POST', `/api/inbox/conversations/${P.suresh.wa}/messages`, { token: priya, body: { text: 'Hello again' } });
  assert.equal(free.status, 409);
  assert.match(free.body.error, /within 24 hours.*template/);

  const tpl = await c.api('GET', '/api/inbox/templates', { token: priya });
  assert.deepEqual(tpl.body.templates.map((t) => t.name).sort(), ['followup_tpl', 'plain_hello', 'quote_doc'], 'only approved templates');

  const blanks = await c.api('POST', `/api/inbox/conversations/${P.suresh.wa}/template`, { token: priya, body: { name: 'followup_tpl', language: 'en', params: ['Suresh'] } });
  assert.equal(blanks.status, 400);
  assert.match(blanks.body.error, /Fill in all 3 blanks/);
  const pending = await c.api('POST', `/api/inbox/conversations/${P.suresh.wa}/template`, { token: priya, body: { name: 'pending_tpl', language: 'en', params: ['x'] } });
  assert.equal(pending.status, 400);
  assert.match(pending.body.error, /pending at Meta/);
  const doc = await c.api('POST', `/api/inbox/conversations/${P.suresh.wa}/template`, { token: priya, body: { name: 'quote_doc', language: 'en', params: ['Q-1'] } });
  assert.equal(doc.status, 400);
  assert.match(doc.body.error, /needs a document/);
  const onEmail = await c.api('POST', `/api/inbox/conversations/${P.ravi.mail}/template`, { token: admin, body: { name: 'plain_hello', language: 'en', params: [] } });
  assert.equal(onEmail.status, 400);

  const ok = await c.api('POST', `/api/inbox/conversations/${P.suresh.wa}/template`, { token: priya, body: { name: 'followup_tpl', language: 'en', params: ['Suresh', 'Engimach', 'Priya'] } });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const sent = fake.sends().at(-1);
  assert.equal(sent.to, P.suresh.phone);
  assert.equal(sent.type, 'template');
  assert.equal(sent.template.name, 'followup_tpl');
});

test('MSG07 Assign and reassign (the new person is told and can see it), labels, resolve (a new message reopens), snooze and wake-up', API, async () => {
  let r = await c.api('PATCH', `/api/inbox/conversations/${P.meena.wa}`, { token: admin, body: { assigneeId: uid.priya } });
  assert.equal(r.status, 200);
  assert.equal(r.body.assigneeId, uid.priya);
  assert.ok((await notes(priya)).notifications.some((n) => n.type === 'assigned' && n.conversationId === P.meena.wa));
  assert.ok(idsOf(await list(priya)).includes(P.meena.wa));
  assert.ok(!idsOf(await list(rahul)).includes(P.meena.wa), 'the previous salesperson no longer sees it');
  r = await c.api('PATCH', `/api/inbox/conversations/${P.meena.wa}`, { token: admin, body: { assigneeId: 99999 } });
  assert.equal(r.status, 400);
  r = await c.api('PATCH', `/api/inbox/conversations/${P.meena.wa}`, { token: admin, body: { assigneeId: uid.rahul } });
  assert.equal(r.body.assigneeId, uid.rahul);

  r = await c.api('PATCH', `/api/inbox/conversations/${P.meena.wa}`, { token: rahul, body: { labelIds: [999999] } });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'Unknown label');

  r = await c.api('PATCH', `/api/inbox/conversations/${P.meena.wa}`, { token: rahul, body: { status: 'resolved' } });
  assert.equal(r.body.status, 'resolved');
  await deliverWa(P.meena.phone, 'One more question about delivery', 'Meena');
  assert.equal((await detail(P.meena.wa)).conversation.status, 'open', 'a new message reopens a resolved chat');

  r = await c.api('PATCH', `/api/inbox/conversations/${P.meena.wa}`, { token: rahul, body: { status: 'snoozed', snoozedUntil: new Date(Date.now() - 60000).toISOString() } });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'Choose a time in the future to snooze until');
  r = await c.api('PATCH', `/api/inbox/conversations/${P.meena.wa}`, { token: rahul, body: { status: 'snoozed', snoozedUntil: new Date(Date.now() + 3600000).toISOString() } });
  assert.equal(r.body.status, 'snoozed');
  await db.run('UPDATE conversations SET snoozed_until = ? WHERE id = ?', [inbox.nowStr(new Date(Date.now() - 1000)), P.meena.wa]);
  await inbox.wakeSnoozed();
  assert.equal((await detail(P.meena.wa)).conversation.status, 'open');
  assert.ok((await notes(rahul)).notifications.some((n) => n.type === 'snooze' && n.conversationId === P.meena.wa));
});

test('MSG08 An @mention in a private note tells that person, but only if they can see the chat', API, async () => {
  const r = await c.api('POST', `/api/inbox/conversations/${P.ravi.wa}/messages`, { token: admin, body: { text: 'Call him today @rahul, and @priya FYI', private: true } });
  assert.equal(r.status, 201);
  assert.ok((await notes(rahul)).notifications.some((n) => n.type === 'mention' && n.conversationId === P.ravi.wa));
  assert.ok(!(await notes(priya)).notifications.some((n) => n.type === 'mention' && n.conversationId === P.ravi.wa), 'Priya cannot open Ravi\'s chat, so she is not told about it');
  const people = await c.api('GET', `/api/inbox/conversations/${P.ravi.wa}/mentionable`, { token: admin });
  assert.equal(people.status, 200);
  assert.ok(people.body.people.some((p) => p.username === 'rahul'));
});

test('MSG09 A WhatsApp message Meta could not deliver is marked failed and its sender is told', API, async () => {
  const m = await replyThatFails(rahul, P.ravi.wa, 'Our offer: 5% off on 20 units');
  assert.equal(m.status, 'failed');
  assert.ok(m.error, 'the reason is kept on the message');
  const n = (await notes(rahul)).notifications.find((x) => x.type === 'failed' && x.conversationId === P.ravi.wa);
  assert.ok(n);
  assert.match(n.body, /was not delivered/);
});

test('MSG10 The reason for a failed WhatsApp message is Meta\'s explanation, not just a code', API, async () => {
  const m = await replyThatFails(rahul, P.ravi.wa, 'Following up on the offer');
  // The reason is built from Meta's title, message and details, in words, with the code at the end.
  assert.match(m.error, /undeliverable/i);
  assert.doesNotMatch(m.error, / {2}/);
});

test('MSG11 "New chat" (API): a visitor\'s enquiry, a brand-new number or email, no duplicates, and clear refusals', API, async () => {
  let r = await c.api('POST', '/api/inbox/conversations', { token: admin, body: { enquiryId: P.suresh.enquiryId, channel: 'email' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const sureshMail = r.body.id;
  r = await c.api('POST', '/api/inbox/conversations', { token: admin, body: { enquiryId: P.suresh.enquiryId, channel: 'email' } });
  assert.equal(r.body.id, sureshMail, 'the same chat again, not a second one');
  assert.equal((await detail(sureshMail)).conversation.assignee.id, uid.priya, 'it belongs to the visitor\'s salesperson');

  r = await c.api('POST', '/api/inbox/conversations', { token: admin, body: { channel: 'whatsapp', phone: '+91 98111 22233', name: 'Walk-in Buyer' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.created, true);
  const walkIn = r.body.id;
  const w = (await detail(walkIn)).conversation;
  assert.equal(w.contactName, 'Walk-in Buyer');
  assert.equal(w.contactPhone, '919811122233');
  assert.equal(w.assignee.id, uid.admin, 'whoever starts it owns it');
  r = await c.api('POST', '/api/inbox/conversations', { token: admin, body: { channel: 'whatsapp', phone: '098111-22233' } });
  assert.deepEqual([r.body.id, r.body.created], [walkIn, false]);
  r = await c.api('POST', '/api/inbox/conversations', { token: admin, body: { channel: 'email', email: P.ravi.email.toUpperCase() } });
  assert.equal(r.body.id, P.ravi.mail, 'a typed address of a known visitor opens their chat');

  for (const [body, msg] of [
    [{ channel: 'whatsapp', phone: '12' }, 'Enter a valid WhatsApp number, with the country code.'],
    [{ channel: 'email', email: 'nope' }, 'Enter a valid email address.'],
    [{ channel: 'email', enquiryId: P.anita.enquiryId }, 'This visitor has no valid email address.'],
  ]) {
    r = await c.api('POST', '/api/inbox/conversations', { token: admin, body });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.error, msg);
  }
  r = await c.api('POST', '/api/inbox/conversations', { token: rahul, body: { channel: 'whatsapp', phone: '+91 98111 99999' } });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'Choose an enquiry');
  r = await c.api('POST', '/api/inbox/conversations', { token: rahul, body: { channel: 'whatsapp', enquiryId: P.suresh.enquiryId } });
  assert.equal(r.status, 404, 'not someone else\'s visitor');
  r = await c.api('GET', `/api/inbox/contacts?channel=email&q=${encodeURIComponent('Anita')}`, { token: admin });
  assert.equal(r.status, 200);
});

test('MSG12 Saved replies and labels: add, edit, delete, with clear messages for duplicates and bad input', API, async () => {
  let r = await c.api('POST', '/api/inbox/canned', { token: admin, body: { shortCode: '/Bank', content: 'Bank: HDFC, A/c 001122, IFSC HDFC0000123' } });
  assert.equal(r.status, 201);
  let canned = (await c.api('GET', '/api/inbox/canned', { token: rahul })).body.canned;
  const bank = canned.find((x) => x.shortCode === 'bank');
  assert.ok(bank, 'stored without the slash, in small letters');
  r = await c.api('POST', '/api/inbox/canned', { token: admin, body: { shortCode: 'bank', content: 'again' } });
  assert.deepEqual([r.status, r.body.error], [409, 'That short code is already used']);
  r = await c.api('POST', '/api/inbox/canned', { token: admin, body: { shortCode: 'my bank', content: 'x' } });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /letters, numbers, - and _ only/);
  r = await c.api('POST', '/api/inbox/canned', { token: admin, body: { shortCode: 'empty', content: '' } });
  assert.equal(r.status, 400);
  r = await c.api('PUT', `/api/inbox/canned/${bank.id}`, { token: admin, body: { shortCode: 'bank', content: 'Bank: SBI, A/c 9988' } });
  assert.equal(r.status, 200);
  canned = (await c.api('GET', '/api/inbox/canned', { token: admin })).body.canned;
  assert.equal(canned.find((x) => x.id === bank.id).content, 'Bank: SBI, A/c 9988');
  assert.equal((await c.api('DELETE', `/api/inbox/canned/${bank.id}`, { token: admin })).status, 200);
  canned = (await c.api('GET', '/api/inbox/canned', { token: admin })).body.canned;
  assert.ok(!canned.some((x) => x.id === bank.id));

  r = await c.api('POST', '/api/inbox/labels', { token: admin, body: { name: 'Site Visit', color: '#2E7D32' } });
  assert.equal(r.status, 201);
  const site = await labelId('Site Visit');
  assert.ok(site, 'the name is kept as typed');
  r = await c.api('POST', '/api/inbox/labels', { token: admin, body: { name: 'site visit' } });
  assert.deepEqual([r.status, r.body.error], [409, 'That label already exists']);
  r = await c.api('POST', '/api/inbox/labels', { token: admin, body: { name: 'colour', color: 'red' } });
  assert.deepEqual([r.status, r.body.error], [400, 'Colour must look like #B3261E']);
  const other = await makeLabel('msg12-other');
  r = await c.api('PUT', `/api/inbox/labels/${other}`, { token: admin, body: { name: 'site-visit', color: '#2E7D32' } });
  assert.deepEqual([r.status, r.body.error], [409, 'That label already exists']);
  await c.api('PATCH', `/api/inbox/conversations/${P.ravi.wa}`, { token: admin, body: { labelIds: [site] } });
  const used = (await c.api('GET', '/api/inbox/labels', { token: admin })).body.labels.find((l) => l.id === site);
  assert.equal(used.used, 1);
  assert.equal((await c.api('DELETE', `/api/inbox/labels/${site}`, { token: admin })).status, 200);
  assert.deepEqual((await detail(P.ravi.wa)).conversation.labels, [], 'deleting a label takes it off its chats');
  await c.api('DELETE', `/api/inbox/labels/${other}`, { token: admin });
});

test('MSG13 Notifications: new messages go to the chat\'s owner (or the admins if nobody owns it); mark one / all as read', API, async () => {
  const mine = await notes(admin);
  assert.ok(mine.notifications.some((n) => n.type === 'message' && n.conversationId === strangerConv), 'admins hear about unassigned chats');
  assert.ok(!mine.notifications.some((n) => n.type === 'message' && n.conversationId === P.meena.wa), 'not about chats a salesperson owns');
  assert.ok((await notes(rahul)).notifications.some((n) => n.type === 'message' && n.conversationId === P.meena.wa));
  assert.ok(!(await notes(priya)).notifications.some((n) => n.conversationId === P.ravi.wa), 'never about someone else\'s visitor');

  const before = await notes(admin);
  assert.ok(before.unread >= 2);
  const one = before.notifications.find((n) => !n.read);
  assert.equal((await c.api('POST', '/api/inbox/notifications/read', { token: admin, body: { ids: [one.id] } })).status, 200);
  const after = await notes(admin);
  assert.equal(after.unread, before.unread - 1);
  assert.equal(after.notifications.find((n) => n.id === one.id).read, true);
  await c.api('POST', '/api/inbox/notifications/read', { token: admin, body: { ids: [one.id] } });
  assert.equal((await notes(admin)).unread, before.unread - 1, 'reading it twice changes nothing');
  await c.api('POST', '/api/inbox/notifications/read', { token: admin, body: {} });
  assert.equal((await notes(admin)).unread, 0);
  assert.ok((await notes(rahul)).unread > 0, 'only your own are marked');
});

test('MSG14 The bell also hears about new enquiries and failed welcome messages, with a link to the enquiry', API, async () => {
  const enq = (await notes(admin)).notifications.find((n) => n.type === 'enquiry' && n.link === `/admin/enquiries?enquiry=${P.suresh.enquiryId}`);
  assert.ok(enq, 'admins hear about an enquiry a salesperson added');

  const wt = await c.api('POST', '/api/welcome-templates', { token: admin, body: { label: 'MSG14 welcome', templateName: 'plain_hello', params: [], isDefault: true } });
  assert.equal(wt.status, 201, JSON.stringify(wt.body));
  try {
    const r = await c.api('POST', '/api/enquiries', {
      token: rahul,
      body: { exhibition_id: P.ravi.exhibitionId, company_name: 'Welcome Fail Works', contact_name: 'Wasim Fail', mobile: '9876500055', email: '', whatsapp_consent: true, products: [{ product_id: 1 }] },
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    fake.state.failNext = { status: 400, message: 'Recipient phone number not in allowed list', code: 131030 };
    const welcome = require('../../server/utils/welcome');
    const out = await welcome.sendWelcome(r.body.enquiry.id, { channels: ['whatsapp'], force: true });
    assert.equal(out.wa_status, 'failed');
    const n = (await notes(admin)).notifications.find((x) => x.type === 'welcome_failed');
    assert.ok(n, 'admins are told a welcome failed');
    assert.equal(n.link, `/admin/enquiries?enquiry=${r.body.enquiry.id}`);
    assert.match(n.body, /Wasim Fail.*could not be sent: Recipient phone number not in allowed list/);
  } finally {
    fake.state.failNext = null;
    await c.api('DELETE', `/api/welcome-templates/${wt.body.id}`, { token: admin });
  }
});

test('MSG15 Channels: status without secrets, test email, and clear messages when WhatsApp or email is not set up', API, async () => {
  const st = await c.api('GET', '/api/channels/status', { token: admin });
  assert.equal(st.status, 200);
  assert.equal(st.body.whatsapp.configured, true);
  assert.equal(st.body.email.canSend, true);
  const raw = JSON.stringify(st.body);
  for (const secret of ['fake-token', 'fake-app-secret', 'fake-verify-token']) assert.ok(!raw.includes(secret), `${secret} is never sent to the page`);

  let r = await c.api('POST', '/api/channels/email/test', { token: admin, body: { to: 'not-an-email' } });
  assert.deepEqual([r.status, r.body.error], [400, 'Enter the address to send the test email to']);
  r = await c.api('POST', '/api/channels/email/test', { token: admin, body: { to: 'owner@lisco.test' } });
  assert.equal(r.status, 200);
  assert.equal(email.recorded.at(-1).to, 'owner@lisco.test');

  const saved = { wa: { ...config.whatsapp }, mail: { ...config.email } };
  try {
    Object.assign(config.whatsapp, { phoneNumberId: '', accessToken: '', wabaId: '', appSecret: '', verifyToken: '' });
    Object.assign(config.email, { transport: '', fromAddress: '' });
    const off = await c.api('GET', '/api/channels/status', { token: admin });
    assert.equal(off.body.whatsapp.configured, false);
    assert.equal(off.body.email.canSend, false);
    r = await c.api('POST', '/api/channels/email/test', { token: admin, body: { to: 'owner@lisco.test' } });
    assert.ok(r.status >= 400);
    assert.match(r.body.error, /not set up/i);
    r = await c.api('POST', '/api/channels/whatsapp/templates/sync', { token: admin });
    assert.ok(r.status >= 400);
    assert.match(r.body.error, /not set up/i);
    r = await c.api('POST', '/api/channels/email/poll', { token: admin });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /not set up/i);
  } finally {
    Object.assign(config.whatsapp, saved.wa);
    Object.assign(config.email, saved.mail);
  }
});

test('MSG16 A welcome message cannot be set up with a template that can never be sent', API, async () => {
  const made = [];
  try {
    const doc = await c.api('POST', '/api/welcome-templates', { token: admin, body: { label: 'Quote as welcome', templateName: 'quote_doc', params: ['customer_name'] } });
    if (doc.body.id) made.push(doc.body.id);
    const few = await c.api('POST', '/api/welcome-templates', { token: admin, body: { label: 'Too few values', templateName: 'followup_tpl', params: [] } });
    if (few.body.id) made.push(few.body.id);
    // POST /api/welcome-templates refuses a template Meta does not have, one that is not approved, one
    // with a document, picture or video header, and one given a different number of values than blanks.
    assert.equal(doc.status, 400, 'a template with a document header cannot be a welcome');
    assert.equal(few.status, 400, 'followup_tpl needs 3 values');
  } finally {
    for (const id of made) await c.api('DELETE', `/api/welcome-templates/${id}`, { token: admin });
  }
  if (SKIP_UI) return;
  // The picker (Templates > WhatsApp > Add welcome message) offers only the templates that can be a welcome and
  // says why the others are missing.
  const { ctx, page, errors } = await adminPage('/admin/templates/whatsapp');
  try {
    await page.click('#wtAddBtn');
    await page.waitForSelector('#wtForm');
    const offered = await page.$$eval('#wtTemplate option', (os) => os.map((o) => o.value).filter(Boolean));
    assert.deepEqual(offered.sort(), ['followup_tpl|en', 'plain_hello|en']);
    const why = (await page.textContent('#wtUnusable')).replace(/\s+/g, ' ');
    assert.match(why, /3 templates can't be used for a welcome/);
    for (const name of ['pending_tpl', 'rejected_tpl', 'quote_doc']) assert.ok(why.includes(name), `${name} is named with its reason`);
    await page.fill('#wtLabel', 'MSG16 no template');
    await page.click('#wtSubmitBtn');
    await page.waitForSelector('#wtTemplateError:not(.hidden)');
    assert.match(await page.textContent('#wtTemplateError'), /Choose a Meta template/);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------------------------
// In the browser
// ---------------------------------------------------------------------------------------------
test('MSG20 Conversation list: tabs, status, search, the filter popup (exhibition list and its search, label, unread), chips, empty state, live updates', UI, async () => {
  const open = await list(admin, { channel: 'whatsapp', status: 'open' });
  const label = await makeLabel('msg20-quote');
  await c.api('PATCH', `/api/inbox/conversations/${P.suresh.wa}`, { token: admin, body: { labelIds: [label] } });
  const { ctx, page, errors } = await adminPage('/admin/conversations/whatsapp');
  try {
    await waitNames(page, (n, k) => n.length === k, open.length);

    await page.click('.lx-tab[data-tab="unassigned"]');
    await waitNames(page, (n) => n.length >= 1 && n.every((x) => !/Ravi|Meena|Suresh/.test(x)));
    await page.click('.lx-tab[data-tab="all"]');
    await waitNames(page, (n, k) => n.length === k, open.length);

    await page.fill('#lxSearch', 'Iyer Pumps');
    await waitNames(page, (n) => n.length === 1 && n[0].includes('Meena'));
    await page.fill('#lxSearch', '+91 98765 00033');
    await waitNames(page, (n) => n.length === 1 && n[0].includes('Suresh'));
    await page.fill('#lxSearch', '');
    await waitNames(page, (n, k) => n.length === k, open.length);

    // The filter popup: exhibition list beside it, with its own search.
    await page.click('#lxFilterBtn');
    await page.waitForSelector('.lx-fpop-layer.open');
    await page.click('[data-view-exhibitions]');
    const exSearch = '.lx-fpop-side .lx-fpop-search input';
    await page.waitForSelector(exSearch);
    await page.fill(exSearch, 'zzzz');
    await page.waitForSelector('.lx-fpop-empty:has-text("No exhibition matches.")');
    await page.fill(exSearch, '');
    await page.click('.lx-fopt[data-ex="none"]');
    await waitNames(page, (n) => n.length >= 1 && n.some((x) => x.includes('Stranger')) && n.every((x) => !/Ravi|Meena|Suresh/.test(x)));
    assert.match(await page.textContent('#lxActiveFilters'), /Not from an exhibition/);
    assert.equal(await page.textContent('#lxFilterCount'), '1');

    await page.click('.lx-fpop [data-reset]');
    await waitNames(page, (n, k) => n.length === k, open.length);
    await page.click(`.lx-fpop-label[data-lb="${label}"]`);
    await waitNames(page, (n) => n.length === 1 && n[0].includes('Suresh'));
    await page.click('.lx-fpop [data-unread]');
    await page.waitForSelector('#lxActiveFilters [data-clear="all"]');
    assert.equal(await page.textContent('#lxFilterCount'), '2');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.lx-fpop-layer', { state: 'detached' });

    await page.click('#lxActiveFilters [data-clear="unread"]');
    await waitNames(page, (n) => n.length === 1 && n[0].includes('Suresh'));
    await page.fill('#lxSearch', 'Meena');
    await page.waitForSelector('#lxItems [data-empty-clear]');
    assert.match(await page.textContent('#lxItems .lx-empty-list'), /match your search and filters/);
    await page.click('#lxItems [data-empty-clear]');
    await waitNames(page, (n) => n.length === 1 && n[0].includes('Meena'));
    assert.ok(await page.isHidden('#lxActiveFilters'));
    await page.fill('#lxSearch', '');

    await page.selectOption('#lxStatus', 'resolved');
    await page.waitForSelector('#lxItems .lx-empty-list');
    await page.selectOption('#lxStatus', 'open');
    await waitNames(page, (n, k) => n.length === k, open.length);

    // A new message comes to the top without reloading.
    await deliverWa(P.meena.phone, 'Can you deliver to Chennai?', 'Meena');
    await page.waitForFunction(() => {
      const first = document.querySelector('#lxItems .lx-item');
      return first && first.textContent.includes('Meena') && first.textContent.includes('Can you deliver to Chennai?');
    });
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('MSG21 A chat: contact panel closed by default, opened from the profile icon; assign, labels, reply, note with @mention, resolve, snooze, keep-or-leave, reload and Back', UI, async () => {
  const label = await makeLabel('msg21-demo');
  const { ctx, page, errors } = await openChat('whatsapp', P.meena.wa, 'Meena');
  try {
    const panelShown = () => page.$eval('#lxDetails', (d) => getComputedStyle(d).display !== 'none');
    assert.equal(await panelShown(), false, 'the contact panel starts closed');
    await page.click('#lxDetailsToggle');
    await page.waitForFunction(() => getComputedStyle(document.getElementById('lxDetails')).display !== 'none');
    assert.match(await page.textContent('#lxDetails'), new RegExp(P.meena.code));
    assert.ok(await page.isVisible('#lxAssign'), 'assignment lives in the contact panel');

    await page.selectOption('#lxAssign', String(uid.priya));
    await waitToast(page, /Assigned/);
    await eventually(async () => (await detail(P.meena.wa)).conversation.assignee?.id === uid.priya);
    await page.selectOption('#lxAssign', String(uid.rahul));
    await eventually(async () => (await detail(P.meena.wa)).conversation.assignee?.id === uid.rahul);

    await page.click(`.lx-label-toggle[data-label="${label}"]`);
    await page.waitForSelector(`.lx-label-toggle.on[data-label="${label}"]`);
    await eventually(async () => (await detail(P.meena.wa)).conversation.labels.some((l) => l.id === label));
    await page.click(`.lx-label-toggle[data-label="${label}"]`);
    await page.waitForSelector(`.lx-label-toggle:not(.on)[data-label="${label}"]`);
    await eventually(async () => (await detail(P.meena.wa)).conversation.labels.length === 0);
    await page.click('#lxDetailsClose');
    await page.waitForFunction(() => getComputedStyle(document.getElementById('lxDetails')).display === 'none');

    // Reply: Send stays off until there is text; Ctrl+Enter sends to Meena's number.
    assert.ok(await page.isDisabled('#lxSend'));
    await page.fill('#lxText', 'Yes, we deliver to Chennai in 4 days.');
    assert.ok(await page.isEnabled('#lxSend'));
    const before = fake.sends().length;
    await page.press('#lxText', 'Control+Enter');
    await page.waitForFunction((t) => document.getElementById('lxMessages').textContent.includes(t), 'Yes, we deliver to Chennai in 4 days.');
    assert.equal(fake.sends().length, before + 1);
    assert.equal(fake.sends().at(-1).to, P.meena.phone);

    // Private note with an @mention picked from the list.
    await page.click('.lx-ctab[data-mode="note"]');
    await page.focus('#lxText');
    await page.keyboard.type('Please call her @');
    await page.waitForSelector('#lxPopup:not(.hidden) .lx-popup-item'); // the people list has arrived (see BUG MSG40)
    await page.keyboard.type('rah');
    await page.waitForSelector('#lxPopup:not(.hidden) .lx-popup-item:has-text("@rahul")');
    await page.keyboard.press('Enter');
    assert.match(await page.inputValue('#lxText'), /@rahul $/);
    await page.keyboard.type('before noon');
    await page.click('#lxSend');
    await page.waitForFunction(() => document.getElementById('lxMessages').textContent.includes('before noon'));
    assert.equal(fake.sends().length, before + 1, 'a note is not sent to WhatsApp');
    await eventually(async () => (await notes(rahul)).notifications.some((n) => n.type === 'mention' && n.body.includes('before noon')));
    await page.click('.lx-ctab[data-mode="reply"]');

    // Resolve, then reopen.
    await page.click('.lx-head-actions [data-act="resolved"]');
    await page.waitForSelector('.lx-head-actions .lx-btn[data-act="open"]');
    assert.match(await page.textContent('#lxBanner'), /Resolved\. It reopens by itself/);
    await eventually(async () => (await detail(P.meena.wa)).conversation.status === 'resolved');
    await page.click('.lx-head-actions .lx-btn[data-act="open"]');
    await page.waitForSelector('.lx-head-actions [data-act="resolved"]');
    await eventually(async () => (await detail(P.meena.wa)).conversation.status === 'open');

    // Snooze for an hour, then mark as open from the same menu.
    await page.click('#lxMore');
    await page.click('#lxMoreMenu [data-snooze="1h"]');
    await page.waitForFunction(() => document.getElementById('lxBanner').textContent.includes('Snoozed until'));
    await eventually(async () => (await detail(P.meena.wa)).conversation.status === 'snoozed');
    await page.click('#lxMore');
    await page.click('#lxMoreMenu [data-act="open"]');
    await page.waitForFunction(() => !document.getElementById('lxBanner').textContent.includes('Snoozed until'));
    await eventually(async () => (await detail(P.meena.wa)).conversation.status === 'open');

    // A typed reply is not lost by clicking another chat: keep editing or leave.
    await page.fill('#lxText', 'Draft about the Chennai delivery');
    await page.click(`.lx-item[data-id="${P.ravi.wa}"]`);
    await page.waitForSelector('.unsaved-layer');
    await page.click('.unsaved-layer [data-keep]');
    await page.waitForSelector('.unsaved-layer', { state: 'detached' });
    assert.equal(await page.inputValue('#lxText'), 'Draft about the Chennai delivery');
    await page.fill('#lxText', '');

    // Reload keeps the chat; Back returns to it from the next one.
    await page.reload();
    await page.waitForSelector('.lx-head-name:has-text("Meena")');
    await page.click(`.lx-item[data-id="${P.ravi.wa}"]`);
    await page.waitForFunction((id) => location.pathname === `/admin/conversations/whatsapp/${id}`, P.ravi.wa);
    await page.waitForSelector('.lx-head-name:has-text("Ravi")');
    await page.evaluate(() => history.back());
    await page.waitForFunction((id) => location.pathname === `/admin/conversations/whatsapp/${id}`, P.meena.wa);
    await page.waitForSelector('.lx-head-name:has-text("Meena")');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('MSG22 Outside the 24-hour window the chat explains why and offers only approved text templates, with filled-in values and a preview', UI, async () => {
  await closeWindow(P.suresh.wa);
  const { ctx, page, errors } = await openChat('whatsapp', P.suresh.wa, 'Suresh');
  try {
    await page.waitForSelector('.lx-closed');
    assert.match(await page.textContent('.lx-closed'), /24-hour window is closed\. Send an approved template/);
    assert.equal(await page.$('#lxText'), null, 'no free-text box while the window is closed');
    await page.click('#lxTemplateBtn2');
    await page.waitForSelector('#lxTplSel');
    const options = await page.$$eval('#lxTplSel option', (o) => o.map((x) => x.textContent.trim()));
    assert.deepEqual(options.sort(), ['followup_tpl (en)', 'plain_hello (en)'], 'not pending, rejected or document templates');
    const values = await page.$$eval('.lx-dialog [data-var]', (i) => i.map((x) => x.value));
    assert.equal(values.length, 3);
    assert.equal(values[0], 'Suresh Patel', 'the visitor\'s name is filled in');
    assert.match(await page.textContent('#lxTplPreview'), /Hello Suresh Patel, following up from/);

    await page.fill('.lx-dialog [data-var="0"]', '');
    await page.click('.lx-dialog [data-ok]');
    await page.waitForSelector('.lx-dialog-error:not(.hidden)');
    assert.match(await page.textContent('.lx-dialog-error'), /Fill in all 3 blanks/);
    await page.fill('.lx-dialog [data-var="0"]', 'Mr Patel');
    await page.fill('.lx-dialog [data-var="1"]', 'Engimach 2026');
    await page.fill('.lx-dialog [data-var="2"]', 'Vikram');
    assert.match(await page.textContent('#lxTplPreview'), /Hello Mr Patel, following up from Engimach 2026 about your visit\. Regards, Vikram\./);
    const before = fake.sends().length;
    await page.click('.lx-dialog [data-ok]');
    await page.waitForSelector('.lx-dialog-backdrop', { state: 'detached' });
    await waitToast(page, /Template sent/);
    assert.equal(fake.sends().length, before + 1);
    const sent = fake.sends().at(-1);
    assert.deepEqual([sent.to, sent.type, sent.template.name], [P.suresh.phone, 'template', 'followup_tpl']);

    await page.click('#lxTemplateBtn2');
    await page.waitForSelector('#lxTplSel');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.lx-dialog-backdrop', { state: 'detached' });
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('MSG23 "+ New chat": channel tabs, greyed-out visitors without that channel, "Has a chat" opens it, Start chat opens a new one, Esc closes', UI, async () => {
  const { ctx, page, errors } = await adminPage('/admin/conversations/email');
  try {
    await page.click('#lxNewChat');
    await page.waitForSelector('.lx-dialog-newchat');
    assert.equal(await page.getAttribute('[data-nc-channel="email"]', 'aria-checked'), 'true');
    assert.ok(await page.isDisabled('.lx-dialog-newchat [data-ok]'), 'Start chat is off until someone is chosen');

    await page.fill('#lxNcSearch', 'Anita');
    const anita = page.locator('.lx-nc-item:has-text("Anita Desai")');
    await anita.waitFor();
    assert.ok(await anita.isDisabled(), 'no email address: greyed out');
    assert.match(await anita.textContent(), /No email address/);

    await page.fill('#lxNcSearch', 'Ravi Kumar');
    const ravi = page.locator('.lx-nc-item:has-text("Ravi Kumar")');
    await ravi.waitFor();
    assert.match(await ravi.textContent(), /Has a chat/);
    await ravi.click();
    assert.equal((await page.textContent('.lx-dialog-newchat [data-ok]')).trim(), 'Open chat');
    await page.click('.lx-dialog-newchat [data-ok]');
    await page.waitForSelector('.lx-dialog-newchat', { state: 'detached' });
    await page.waitForFunction((id) => location.pathname === `/admin/conversations/email/${id}`, P.ravi.mail);
    await page.waitForSelector('.lx-head-name:has-text("Ravi")');

    await page.click('#lxNewChat');
    await page.waitForSelector('.lx-dialog-newchat');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.lx-dialog-newchat', { state: 'detached' });

    // WhatsApp: Anita has a number but no chat yet.
    await page.click('#lxNewChat');
    await page.waitForSelector('.lx-dialog-newchat');
    await page.click('[data-nc-channel="whatsapp"]');
    await page.fill('#lxNcSearch', 'Anita');
    // The email list is replaced once the WhatsApp one arrives; there she can be picked.
    const anitaWa = page.locator('.lx-nc-item:not([disabled]):has-text("Anita Desai")');
    await anitaWa.waitFor();
    assert.doesNotMatch(await anitaWa.textContent(), /Has a chat/);
    await anitaWa.click();
    assert.equal((await page.textContent('.lx-dialog-newchat [data-ok]')).trim(), 'Start chat');
    await page.click('.lx-dialog-newchat [data-ok]');
    await page.waitForSelector('.lx-dialog-newchat', { state: 'detached' });
    await page.waitForFunction(() => /^\/admin\/conversations\/whatsapp\/\d+$/.test(location.pathname));
    await page.waitForSelector('.lx-head-name:has-text("Anita")');
    assert.match(await page.textContent('.lx-closed'), /start a chat only with an approved template/);
    const anitaConv = (await list(admin, { q: 'Anita', channel: 'whatsapp' }))[0];
    assert.equal(new URL(page.url()).pathname, `/admin/conversations/whatsapp/${anitaConv.id}`);
    assert.equal(anitaConv.assignee.id, uid.priya, 'the visitor\'s salesperson owns the new chat');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('MSG24 Saved replies in a chat: "/" and the / button list them, Enter puts the text in', UI, async () => {
  const r = await c.api('POST', '/api/inbox/canned', { token: admin, body: { shortCode: 'stock', content: 'All listed models are in stock and ship within 3 days.' } });
  assert.equal(r.status, 201);
  const { ctx, page, errors } = await openChat('whatsapp', P.ravi.wa, 'Ravi');
  try {
    await page.focus('#lxText');
    await page.keyboard.type('/');
    await page.waitForSelector('#lxPopup:not(.hidden) .lx-popup-item:has-text("/stock")');
    await page.keyboard.type('sto');
    await page.waitForFunction(() => document.querySelectorAll('#lxPopup:not(.hidden) .lx-popup-item').length === 1);
    await page.keyboard.press('Enter');
    assert.equal(await page.inputValue('#lxText'), 'All listed models are in stock and ship within 3 days.');
    await page.fill('#lxText', '');
    await page.click('#lxCannedBtn');
    await page.waitForSelector('#lxPopup:not(.hidden) .lx-popup-item:has-text("/stock")');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#lxPopup.hidden', { state: 'attached' });
    await page.fill('#lxText', '');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('MSG25 Settings > Saved replies & labels: side by side; Save stays off until a change; keep-or-leave on Esc; duplicates explained', UI, async () => {
  const { ctx, page, errors } = await adminPage('/admin/settings/saved-replies');
  try {
    await page.waitForSelector('#cannedAddBtn');
    const a = await page.$eval('#savedRepliesSection', (e) => e.getBoundingClientRect().toJSON());
    const b = await page.$eval('#labelsSection', (e) => e.getBoundingClientRect().toJSON());
    assert.ok(Math.abs(a.top - b.top) < 4 && b.left >= a.right - 4, 'saved replies and labels sit side by side');

    await page.click('#cannedAddBtn');
    await page.waitForSelector('#cannedForm');
    await page.waitForFunction(() => document.getElementById('cannedSaveBtn').disabled);
    await page.fill('#cannedCode', 'visit');
    await page.fill('#cannedText', 'Thank you for visiting our stall today.');
    await page.waitForFunction(() => !document.getElementById('cannedSaveBtn').disabled);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.unsaved-layer');
    await page.click('.unsaved-layer [data-keep]');
    await page.click('#cannedSaveBtn');
    await page.waitForSelector('#cannedTableBody tr:has-text("Thank you for visiting our stall today.")');

    await page.click('#cannedAddBtn');
    await page.waitForSelector('#cannedForm');
    await page.fill('#cannedCode', 'visit');
    await page.fill('#cannedText', 'Another text');
    await page.click('#cannedSaveBtn');
    await waitToast(page, /That short code is already used/);
    await page.click('#modalCloseBtn');
    await page.waitForSelector('.unsaved-layer');
    await page.click('.unsaved-layer [data-leave]');

    await page.click('#labelAddBtn');
    await page.waitForSelector('#labelForm');
    await page.waitForFunction(() => document.getElementById('labelSaveBtn').disabled);
    await page.fill('#labelName', 'Price Sent');
    await page.click('#labelSaveBtn');
    // The label keeps its name as typed.
    await page.waitForFunction(() => [...document.querySelectorAll('#labelTableBody .label-pill')].some((p) => p.textContent.trim() === 'Price Sent'));
    assert.ok(await labelId('Price Sent'), 'saved as typed');

    await page.reload();
    await page.waitForSelector('#cannedAddBtn');
    assert.equal(new URL(page.url()).pathname, '/admin/settings/saved-replies', 'refresh stays on the page');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('MSG26 Templates: WhatsApp templates with their Meta status and a welcome built from one; email templates edited beside a live preview', UI, async () => {
  const { ctx, page, errors } = await adminPage('/admin/templates/whatsapp');
  try {
    await page.waitForSelector('#waAllTemplatesBody tr');
    const rows = await page.$$eval('#waAllTemplatesBody tr', (r) => r.map((x) => x.innerText.replace(/\s+/g, ' ')));
    for (const name of ['followup_tpl', 'plain_hello', 'pending_tpl', 'rejected_tpl', 'quote_doc']) assert.ok(rows.some((r) => r.includes(name)), name);
    assert.match(rows.find((r) => r.includes('pending_tpl')), /pending/i);
    assert.match(rows.find((r) => r.includes('rejected_tpl')), /rejected/i);

    await page.click('#wtAddBtn');
    await page.waitForSelector('#wtForm');
    await page.waitForFunction(() => document.getElementById('wtSubmitBtn').disabled);
    await page.fill('#wtLabel', 'Expo follow-up');
    await page.selectOption('#wtTemplate', 'followup_tpl|en');
    await page.waitForFunction(() => document.querySelectorAll('#wtParamsList .param-row').length === 3);
    assert.match(await page.textContent('#wtPreviewBubble'), /Hello .+, following up from .+ about your visit/);
    await page.click('#wtSubmitBtn');
    await page.waitForSelector('#wtTableBody tr:has-text("Expo follow-up")');

    await page.click('.subnav-link[data-subnav-view="email-templates"]');
    await page.waitForFunction(() => location.pathname === '/admin/templates/email');
    await page.waitForSelector('#etTableBody tr');
    await page.click('#etTableBody tr:nth-child(1)');
    await page.waitForSelector('#etForm');
    await page.waitForFunction(() => document.getElementById('etSaveBtn').disabled);
    const ed = await page.$eval('#etBody', (e) => e.getBoundingClientRect().toJSON());
    const pv = await page.$eval('#etPreview', (e) => e.getBoundingClientRect().toJSON());
    assert.ok(pv.left >= ed.right - 2, 'the preview sits beside the editor');
    await page.click('#etSubject');
    await page.keyboard.press('End');
    await page.click('.et-insert[data-field="enquiry_code"]');
    assert.match(await page.inputValue('#etSubject'), /\{\{enquiry_code\}\}$/);
    await page.waitForFunction(() => !document.getElementById('etSaveBtn').disabled);
    assert.match(await page.textContent('#etPreview'), /ENQ-\d{4}-\d+/, 'the preview fills the field in');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.unsaved-layer');
    await page.click('.unsaved-layer [data-leave]');
    await page.waitForSelector('.unsaved-layer', { state: 'detached' });
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('MSG27 Settings > Channels: connection details without secrets; the test email goes out or says what is wrong', UI, async () => {
  const { ctx, page, errors } = await adminPage('/admin/settings/channels');
  try {
    await page.waitForFunction(() => { const b = document.getElementById('waStatusBadge'); return b && b.textContent.trim() && b.textContent !== 'Checking…'; });
    const html = await page.content();
    for (const secret of ['fake-token', 'fake-app-secret', 'fake-verify-token']) assert.ok(!html.includes(secret), `${secret} is not on the page`);
    assert.match(await page.innerText('#waStatusList'), /Test Business|555/);
    await page.fill('#emailTestTo', 'owner@lisco.test');
    await page.click('#emailTestBtn');
    await page.waitForFunction(() => [...document.querySelectorAll('#toastContainer .toast')].some((t) => !t.classList.contains('error')));
    assert.equal(email.recorded.at(-1).to, 'owner@lisco.test');
    await page.fill('#emailTestTo', 'not-an-email');
    await page.click('#emailTestBtn');
    await waitToast(page, /Enter the address to send the test email to/);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('MSG28 The bell: count, list, Esc closes, a mention opens its chat, an enquiry opens its drawer, Mark all as read', UI, async () => {
  await c.api('POST', '/api/inbox/notifications/read', { token: admin, body: {} });
  await c.api('POST', `/api/inbox/conversations/${P.ravi.wa}/messages`, { token: rahul, body: { text: '@admin can we offer 5% off?', private: true } });
  const { ctx, page, errors } = await adminPage('/admin/settings/saved-replies');
  try {
    await page.waitForFunction(() => document.getElementById('notifBadge').textContent.trim() === '1' && !document.getElementById('notifBadge').classList.contains('hidden'));
    await page.click('#notifBtn');
    await page.waitForSelector('#notifPanel:not(.hidden) .notif-item:has-text("can we offer 5% off")');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#notifPanel', { state: 'hidden' });
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'notifBtn', 'focus goes back to the bell');

    await page.click('#notifBtn');
    await page.click('.notif-item:has-text("can we offer 5% off")');
    await page.waitForFunction((id) => location.pathname === `/admin/conversations/whatsapp/${id}`, P.ravi.wa);
    await page.waitForSelector('.lx-head-name:has-text("Ravi")');
    await page.waitForFunction(() => document.getElementById('notifBadge').classList.contains('hidden'));
    await eventually(async () => (await notes(admin)).unread === 0);

    await page.click('#notifBtn');
    await page.click(`.notif-item:has-text("${P.suresh.name}")`);
    await page.waitForFunction((id) => location.pathname === '/admin/enquiries' && location.search === `?enquiry=${id}`, P.suresh.enquiryId);
    await page.waitForSelector('#drawerBackdrop.open');
    await page.keyboard.press('Escape');

    await c.api('POST', `/api/inbox/conversations/${P.ravi.wa}/messages`, { token: rahul, body: { text: '@admin second question', private: true } });
    await page.click('#notifBtn');
    await page.waitForSelector('#notifPanel:not(.hidden) .notif-item.unread:has-text("second question")');
    await page.waitForFunction(() => !document.getElementById('notifReadAll').disabled);
    await page.click('#notifReadAll');
    await page.waitForFunction(() => document.getElementById('notifBadge').classList.contains('hidden') && document.getElementById('notifReadAll').disabled);
    assert.equal(await page.$$eval('#notifPanel .notif-item.unread', (e) => e.length), 0);
    await eventually(async () => (await notes(admin)).unread === 0);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Known bugs, in the browser
// ---------------------------------------------------------------------------------------------
test('MSG30 The bell count updates by itself when a notification arrives', UI, async () => {
  await c.api('POST', '/api/inbox/notifications/read', { token: admin, body: {} });
  const { ctx, page } = await adminPage('/admin/settings/saved-replies');
  try {
    await page.waitForFunction(() => document.getElementById('notifBadge').classList.contains('hidden'));
    await page.waitForTimeout(800); // the live stream connects
    await c.api('POST', `/api/inbox/conversations/${P.ravi.wa}/messages`, { token: rahul, body: { text: '@admin live bell check', private: true } });
    assert.equal((await notes(admin)).unread, 1);
    // The bell listens to the live stream's notification and read events and reloads its count and list.
    assert.ok(await within(page, () => document.getElementById('notifBadge').textContent.trim() === '1' && !document.getElementById('notifBadge').classList.contains('hidden')), 'the badge shows 1 without a click');
  } finally {
    await ctx.close();
  }
});

test('MSG31 On the Email page, the Mine / Unassigned / All counts count email chats only', UI, async () => {
  const { ctx, page } = await adminPage('/admin/conversations/email');
  try {
    await page.waitForSelector('#lxItems .lx-item');
    await page.waitForFunction(() => document.querySelector('[data-count="all"]').textContent.trim() !== '');
    const want = {};
    for (const tab of ['mine', 'unassigned', 'all']) {
      const n = (await list(admin, { channel: 'email', status: 'open', tab })).length;
      want[tab] = n ? String(n) : '';
    }
    const shown = await page.evaluate(() => Object.fromEntries(['mine', 'unassigned', 'all'].map((t) => [t, document.querySelector(`[data-count="${t}"]`).textContent.trim()])));
    // GET /api/inbox/summary gives the open counts per channel (openByChannel), and each page shows its own.
    assert.deepEqual(shown, want);
  } finally {
    await ctx.close();
  }
});

test('MSG32 Switching Reply -> Private note -> Reply keeps the typed reply', UI, async () => {
  const { ctx, page } = await openChat('whatsapp', P.meena.wa, 'Meena');
  try {
    await page.fill('#lxText', 'Half-written reply about the price');
    await page.click('.lx-ctab[data-mode="note"]');
    await page.click('.lx-ctab[data-mode="reply"]');
    // Reply and Private note keep a draft each: switching back puts the typed reply back in the box.
    assert.equal(await page.inputValue('#lxText'), 'Half-written reply about the price');
  } finally {
    await ctx.close();
  }
});

test('MSG33 The More (...) menu closes on a click outside it and on Esc', UI, async () => {
  const { ctx, page } = await openChat('whatsapp', P.meena.wa, 'Meena');
  try {
    await page.click('#lxText'); // any click in the chat first
    await page.click('#lxMore');
    await page.waitForSelector('#lxMoreMenu:not(.hidden)');
    await page.click('#lxMessages', { position: { x: 20, y: 20 } });
    // While the menu is open, one listener closes it on any click outside it and on Esc; it is removed
    // when the menu closes.
    const closedByClick = await within(page, () => document.getElementById('lxMoreMenu').classList.contains('hidden'), null, 1500);
    if (!closedByClick) await page.click('#lxMore');
    await page.click('#lxMore');
    await page.waitForSelector('#lxMoreMenu:not(.hidden)');
    await page.keyboard.press('Escape');
    const closedByEsc = await within(page, () => document.getElementById('lxMoreMenu').classList.contains('hidden'), null, 1500);
    assert.deepEqual({ closedByClick, closedByEsc }, { closedByClick: true, closedByEsc: true });
  } finally {
    await ctx.close();
  }
});

test('MSG34 With no matching saved reply, the hint points to Settings > Saved replies & labels', UI, async () => {
  const { ctx, page } = await openChat('whatsapp', P.meena.wa, 'Meena');
  try {
    await page.focus('#lxText');
    await page.keyboard.type('/zzzz');
    await page.waitForSelector('#lxPopup:not(.hidden)');
    const hint = await page.textContent('#lxPopup');
    await page.keyboard.press('Escape');
    await page.fill('#lxText', '');
    // The hint names the page where saved replies are added: Settings → Saved replies & labels.
    assert.match(hint, /Saved replies/);
  } finally {
    await ctx.close();
  }
});

test('MSG35 A typed reply is not lost when a bell notification opens another chat (keep editing or leave)', UI, async () => {
  const { ctx, page } = await openChat('whatsapp', P.meena.wa, 'Meena');
  try {
    await page.fill('#lxText', 'Unsent answer for Meena');
    await c.api('POST', `/api/inbox/conversations/${P.ravi.wa}/messages`, { token: rahul, body: { text: '@admin guard check from the bell', private: true } });
    await page.click('#notifBtn');
    await page.click('.notif-item:has-text("guard check from the bell")');
    // A notification leaves the chat, so the unsent reply makes it ask first, in words about the reply.
    assert.ok(await within(page, () => Boolean(document.querySelector('.unsaved-layer')), null, 2500), 'asks keep editing or leave');
    const words = await page.evaluate(() => [...document.querySelectorAll('.unsaved-layer h3, .unsaved-layer button')].map((el) => el.textContent.trim()));
    assert.deepEqual(words, ['Discard your reply?', 'Discard', 'Keep writing']);
  } finally {
    await ctx.close();
  }
});

test('MSG36 A typed reply is not lost when "+ New chat" opens another chat (keep editing or leave)', UI, async () => {
  const { ctx, page } = await openChat('whatsapp', P.meena.wa, 'Meena');
  try {
    await page.fill('#lxText', 'Another unsent answer for Meena');
    await page.click('#lxNewChat');
    await page.waitForSelector('.lx-dialog-newchat');
    await page.fill('#lxNcSearch', 'Suresh Patel');
    const item = page.locator('.lx-nc-item:has-text("Suresh Patel")');
    await item.waitFor();
    await item.click();
    await page.click('.lx-dialog-newchat [data-ok]');
    // Start chat / Open chat asks "keep editing or leave?" before another chat replaces the typed reply.
    assert.ok(await within(page, () => Boolean(document.querySelector('.unsaved-layer')), null, 2500), 'asks keep editing or leave');
  } finally {
    await ctx.close();
  }
});

test('MSG37 Back after opening a chat from the bell returns to the page you were on', UI, async () => {
  await c.api('POST', `/api/inbox/conversations/${P.ravi.mail}/messages`, { token: rahul, body: { text: '@admin please check this email thread', private: true } });
  const { ctx, page } = await adminPage('/admin/settings/saved-replies');
  try {
    await page.waitForSelector('#cannedAddBtn');
    await page.click('#notifBtn');
    await page.click('.notif-item:has-text("please check this email thread")');
    await page.waitForFunction((id) => location.pathname === `/admin/conversations/email/${id}`, P.ravi.mail);
    await page.waitForSelector('.lx-head-name:has-text("Ravi")');
    await page.evaluate(() => history.back());
    await page.waitForTimeout(800);
    // A chat opened from the bell goes straight to its own channel's address: one history step.
    assert.equal(new URL(page.url()).pathname, '/admin/settings/saved-replies');
  } finally {
    await ctx.close();
  }
});

test('MSG38 Esc closes the contact panel when it slides over the chat', UI, async () => {
  const { ctx, page } = await openChat('whatsapp', P.meena.wa, 'Meena', { width: 1280, height: 860 });
  try {
    assert.ok(await page.$('.lx.lx-medium'), 'the panel slides over the chat at this width');
    await page.click('#lxDetailsToggle');
    await page.waitForFunction(() => getComputedStyle(document.getElementById('lxDetails')).display !== 'none');
    await page.keyboard.press('Escape');
    // Esc closes the panel lying over the chat and gives the focus back to the profile button.
    assert.ok(await within(page, () => getComputedStyle(document.getElementById('lxDetails')).display === 'none', null, 1500), 'Esc closes it');
  } finally {
    await ctx.close();
  }
});

test('MSG39 "+ New chat" is not cut off on a 1366-pixel screen', UI, async () => {
  const { ctx, page } = await adminPage('/admin/conversations/whatsapp');
  try {
    await page.waitForSelector('#lxNewChat');
    const m = await page.evaluate(() => {
      const row = document.querySelector('.lx-list-title-row');
      const btn = document.getElementById('lxNewChat').getBoundingClientRect();
      const listBox = document.querySelector('.lx-list').getBoundingClientRect();
      return { overflow: row.scrollWidth - row.clientWidth, buttonPastList: Math.round(btn.right - listBox.right) };
    });
    // In the medium layout (a 300px list column) the button shows only its + icon, and keeps
    // "New chat" as its name and tooltip.
    assert.ok(m.overflow <= 0 && m.buttonPastList <= 0, JSON.stringify(m));
  } finally {
    await ctx.close();
  }
});

test('MSG40 On a slow connection, a quickly typed @mention offers only the matching person and Enter puts in just that name', UI, async () => {
  const { ctx, page } = await openChat('whatsapp', P.meena.wa, 'Meena');
  try {
    // Earlier requests answer later, as on a busy exhibition-hall network.
    let n = 0;
    await page.route('**/mentionable', async (route) => {
      const wait = Math.max(0, 1200 - 400 * n);
      n += 1;
      await new Promise((r) => setTimeout(r, wait));
      await route.continue();
    });
    await page.click('.lx-ctab[data-mode="note"]');
    await page.focus('#lxText');
    await page.keyboard.type('Ask @rah', { delay: 40 });
    await page.waitForTimeout(1800); // every answer is in
    const offered = await page.$$eval('#lxPopup:not(.hidden) .lx-popup-item b', (b) => b.map((x) => x.textContent));
    if (offered.length) await page.keyboard.press('Enter');
    const text = await page.inputValue('#lxText');
    await page.fill('#lxText', '');
    // After each wait for the server, the list is drawn only if the text before the cursor is still the
    // same, so a late answer never replaces a newer list or puts a name in at the wrong place.
    assert.deepEqual({ offered, text }, { offered: ['@rahul'], text: 'Ask @rahul ' });
  } finally {
    await ctx.close();
  }
});
