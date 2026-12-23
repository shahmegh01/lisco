// The built-in inbox: WhatsApp (Meta Cloud API, faked here) and email (one shared mailbox,
// recorded instead of sent). Covers the webhook, who sees which conversation, replies and the
// 24-hour window, notes and @mentions, labels, read state, notifications and email threading.
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const testDbPath = path.join(__dirname, '..', 'data', `p14-test-${Date.now()}.db`);
process.env.SQLITE_PATH = testDbPath;
process.env.DB_CLIENT = 'sqlite';
process.env.INITIAL_ADMIN_PASSWORD = 'admin123';
process.env.INITIAL_SALES_PASSWORD = 'sales123';
process.env.PORT = '0';

const db = require('../server/db');
const config = require('../server/config');
const { createApp } = require('../server/index');
const inbox = require('../server/utils/inbox');
const email = require('../server/utils/email');
const { startFakeMeta, useFakeMeta, signWebhook, template } = require('./helpers/fakeMeta');

let server;
let baseUrl;
let adminToken;
let rahulToken;
let priyaToken;
let fake;
let restoreMeta;
let savedEmail;
let rahulEnquiry;

const call = (method, url, token, body) => fetch(`${baseUrl}${url}`, {
  method,
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const json = async (method, url, token, body) => {
  const r = await call(method, url, token, body);
  return { status: r.status, data: await r.json().catch(() => ({})) };
};

// Meta posting a webhook to LISCO, signed with the app secret.
const deliver = (payload, secret = config.whatsapp.appSecret) => {
  const body = JSON.stringify(payload);
  return fetch(`${baseUrl}/api/whatsapp/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': signWebhook(secret, body) },
    body,
  });
};
const inboundText = (from, id, text, name = 'Visitor') => ({
  object: 'whatsapp_business_account',
  entry: [{ id: '1', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp',
    metadata: { phone_number_id: config.whatsapp.phoneNumberId },
    contacts: [{ wa_id: from, profile: { name } }],
    messages: [{ from, id, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }],
  } }] }],
});

test.before(async () => {
  await db.initDb({ seed: true });
  const app = createApp();
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
  const login = async (identifier, password) => (await (await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identifier, password }),
  })).json()).token;
  adminToken = await login('admin', 'admin123');
  rahulToken = await login('rahul', 'sales123');
  priyaToken = await login('priya', 'sales123');

  fake = await startFakeMeta({ templates: [template('followup_tpl', 'Hello {{1}}, following up from {{2}}.')] });
  restoreMeta = useFakeMeta(config, fake);
  savedEmail = { ...config.email };
  Object.assign(config.email, { transport: 'json', fromAddress: 'sales@lisco.test', fromName: 'LISCO Sales' });
  await db.run('UPDATE exhibitions SET wa_welcome_enabled = 0, email_welcome_enabled = 0');

  const r = await json('POST', '/api/enquiries', rahulToken, {
    exhibition_id: 1, company_name: 'Kumar Engineering', contact_name: 'Ravi Kumar', mobile: '9876500011',
    email: 'ravi@kumar.test', whatsapp_consent: true, products: [{ product_id: 1, quantity: 2 }],
  });
  assert.equal(r.status, 201);
  rahulEnquiry = r.data.enquiry;
});

test.after(async () => {
  restoreMeta();
  Object.assign(config.email, savedEmail);
  await fake.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.closeDb();
  if (fs.existsSync(testDbPath)) {
    try { fs.unlinkSync(testDbPath); } catch {}
  }
});

test('P14-1: Meta webhook verification answers the challenge only with the right token', async () => {
  const ok = await fetch(`${baseUrl}/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=fake-verify-token&hub.challenge=4242`);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), '4242');
  assert.equal((await fetch(`${baseUrl}/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1`)).status, 403);
  // Signed with another secret: refused.
  assert.equal((await deliver(inboundText('919876500011', 'wamid.X0', 'hi'), 'other-secret')).status, 401);
});

test('P14-2: a visitor\'s WhatsApp message lands in their salesperson\'s conversation, and only they and admins see it', async () => {
  const r = await deliver(inboundText('919876500011', 'wamid.IN-A1', 'Hi, please send the price list', 'Ravi K'));
  assert.equal(r.status, 200);
  // Meta retries: the same message is stored once.
  await deliver(inboundText('919876500011', 'wamid.IN-A1', 'Hi, please send the price list', 'Ravi K'));

  const mine = await json('GET', '/api/inbox/conversations', rahulToken);
  const conv = mine.data.conversations.find((c) => c.enquiryId === rahulEnquiry.id && c.channel === 'whatsapp');
  assert.ok(conv, 'Rahul sees the conversation');
  assert.equal(conv.assignee.name, 'Rahul Sharma');
  assert.equal(conv.unread, 1);
  assert.equal(conv.window.open, true);
  const msgs = await json('GET', `/api/inbox/conversations/${conv.id}/messages`, rahulToken);
  assert.equal(msgs.data.messages.filter((m) => m.direction === 'in').length, 1);

  // Priya (another salesperson) sees nothing and cannot open it, even when asking for every tab.
  for (const tab of ['mine', 'all', 'unassigned']) {
    const theirs = await json('GET', `/api/inbox/conversations?tab=${tab}`, priyaToken);
    assert.equal(theirs.data.conversations.some((c) => c.id === conv.id), false, tab);
  }
  assert.equal((await call('GET', `/api/inbox/conversations/${conv.id}`, priyaToken)).status, 404);
  assert.equal((await call('GET', `/api/inbox/conversations/${conv.id}/messages`, priyaToken)).status, 404);
  assert.equal((await call('POST', `/api/inbox/conversations/${conv.id}/messages`, priyaToken, { text: 'hi' })).status, 404);

  // The admin sees it under All.
  const all = await json('GET', '/api/inbox/conversations?tab=all', adminToken);
  assert.ok(all.data.conversations.some((c) => c.id === conv.id));

  // Rahul got a notification, and the summary counts it as unread.
  const notes = await json('GET', '/api/inbox/notifications', rahulToken);
  assert.ok(notes.data.notifications.some((n) => n.conversationId === conv.id));
  const sum = await json('GET', '/api/inbox/summary', rahulToken);
  assert.equal(sum.data.unreadByChannel.whatsapp, 1);
  await call('POST', `/api/inbox/conversations/${conv.id}/read`, rahulToken);
  assert.equal((await json('GET', '/api/inbox/summary', rahulToken)).data.unreadByChannel.whatsapp, 0);
});

test('P14-3: replies go out inside the 24-hour window; after it only a template can be sent', async () => {
  const conv = await inbox.conversationForEnquiry(rahulEnquiry.id, 'whatsapp');
  let r = await json('POST', `/api/inbox/conversations/${conv.id}/messages`, rahulToken, { text: 'Sure, sending it now.' });
  assert.equal(r.status, 201, r.data.error);
  assert.equal(r.data.messages[0].status, 'sent');
  const sent = fake.sends().at(-1);
  assert.equal(sent.to, '919876500011');
  assert.equal(sent.text.body, 'Sure, sending it now.');

  // Delivery receipts move the message forward.
  const wamid = (await db.get('SELECT external_id FROM messages WHERE id = ?', [r.data.messages[0].id])).external_id;
  await deliver({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { statuses: [{ id: wamid, status: 'read' }] } }] }] });
  assert.equal((await db.get('SELECT status FROM messages WHERE id = ?', [r.data.messages[0].id])).status, 'read');

  // A file goes as its own WhatsApp message.
  const form = new FormData();
  form.append('text', 'Price list attached');
  form.append('files', new Blob([Buffer.from('%PDF-1.4 test')], { type: 'application/pdf' }), 'prices.pdf');
  const up = await fetch(`${baseUrl}/api/inbox/conversations/${conv.id}/messages`, { method: 'POST', headers: { Authorization: `Bearer ${rahulToken}` }, body: form });
  assert.equal(up.status, 201);
  assert.equal(fake.sends().at(-1).type, 'document');

  // 25 hours later: free text is refused, a template still works.
  const old = inbox.nowStr(new Date(Date.now() - 25 * 3600 * 1000));
  await db.run('UPDATE conversations SET last_inbound_at = ? WHERE id = ?', [old, conv.id]);
  r = await json('POST', `/api/inbox/conversations/${conv.id}/messages`, rahulToken, { text: 'Any update?' });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /24 hours/);
  await call('POST', '/api/channels/whatsapp/templates/sync', adminToken);
  r = await json('POST', `/api/inbox/conversations/${conv.id}/template`, rahulToken, { name: 'followup_tpl', language: 'en', params: ['Ravi', 'Apex'] });
  assert.equal(r.status, 201, r.data.error);
  assert.equal(r.data.messages[0].body, 'Hello Ravi, following up from Apex.');
  assert.equal(fake.sends().at(-1).template.name, 'followup_tpl');
});

test('P14-4: private notes never reach the visitor, and @mentions notify only people who can open the chat', async () => {
  const conv = await inbox.conversationForEnquiry(rahulEnquiry.id, 'whatsapp');
  const before = fake.sends().length;
  const r = await json('POST', `/api/inbox/conversations/${conv.id}/messages`, rahulToken, { text: 'Asked for a discount @admin @priya', private: true });
  assert.equal(r.status, 201);
  assert.equal(r.data.messages[0].private, true);
  assert.equal(fake.sends().length, before, 'nothing sent to WhatsApp');
  const adminNotes = await json('GET', '/api/inbox/notifications', adminToken);
  assert.ok(adminNotes.data.notifications.some((n) => n.type === 'mention' && n.conversationId === conv.id));
  const priyaNotes = await json('GET', '/api/inbox/notifications', priyaToken);
  assert.equal(priyaNotes.data.notifications.some((n) => n.conversationId === conv.id), false);
});

test('P14-5: only admins reassign; the new salesperson sees it and the old one no longer does', async () => {
  const conv = await inbox.conversationForEnquiry(rahulEnquiry.id, 'whatsapp');
  const priya = await db.get("SELECT id FROM users WHERE username = 'priya'");
  assert.equal((await call('PATCH', `/api/inbox/conversations/${conv.id}`, rahulToken, { assigneeId: priya.id })).status, 403);
  let r = await json('PATCH', `/api/inbox/conversations/${conv.id}`, adminToken, { assigneeId: priya.id });
  assert.equal(r.status, 200);
  assert.equal((await call('GET', `/api/inbox/conversations/${conv.id}`, priyaToken)).status, 200);
  assert.equal((await call('GET', `/api/inbox/conversations/${conv.id}`, rahulToken)).status, 404);
  const pn = await json('GET', '/api/inbox/notifications', priyaToken);
  assert.ok(pn.data.notifications.some((n) => n.type === 'assigned' && n.conversationId === conv.id));
  // Back to Rahul for the next tests.
  const rahul = await db.get("SELECT id FROM users WHERE username = 'rahul'");
  r = await json('PATCH', `/api/inbox/conversations/${conv.id}`, adminToken, { assigneeId: rahul.id });
  assert.equal(r.status, 200);
});

test('P14-6: status, snooze and labels; a new message reopens a resolved conversation', async () => {
  const conv = await inbox.conversationForEnquiry(rahulEnquiry.id, 'whatsapp');
  assert.equal((await call('PATCH', `/api/inbox/conversations/${conv.id}`, rahulToken, { status: 'snoozed', snoozedUntil: '2001-01-01T00:00:00Z' })).status, 400);
  const labels = (await json('GET', '/api/inbox/labels', rahulToken)).data.labels;
  const hot = labels.find((l) => l.name === 'hot');
  let r = await json('PATCH', `/api/inbox/conversations/${conv.id}`, rahulToken, { status: 'resolved', labelIds: [hot.id] });
  assert.equal(r.status, 200);
  const filtered = await json('GET', `/api/inbox/conversations?status=resolved&label=${hot.id}`, rahulToken);
  assert.ok(filtered.data.conversations.some((c) => c.id === conv.id));

  await deliver(inboundText('919876500011', 'wamid.IN-A2', 'One more question'));
  assert.equal((await inbox.getConversation(conv.id)).status, 'open');
  r = await json('GET', `/api/inbox/conversations?q=one%20more`, rahulToken);
  assert.ok(r.data.conversations.some((c) => c.id === conv.id), 'message text is searchable');
});

test('P14-7: an unknown number starts an unassigned conversation that only admins see', async () => {
  await deliver(inboundText('919000000099', 'wamid.IN-U1', 'Who is this?', 'Stranger'));
  const conv = await db.get("SELECT * FROM conversations WHERE contact_phone = '919000000099'");
  assert.ok(conv);
  assert.equal(conv.assignee_id, null);
  const un = await json('GET', '/api/inbox/conversations?tab=unassigned', adminToken);
  assert.ok(un.data.conversations.some((c) => c.id === Number(conv.id)));
  assert.equal((await call('GET', `/api/inbox/conversations/${conv.id}`, rahulToken)).status, 404);
});

test('P14-7b: the list filters by exhibition, and by chats that came from no exhibition', async () => {
  const kumar = await db.get("SELECT c.id, en.exhibition_id FROM conversations c JOIN enquiries en ON en.id = c.enquiry_id WHERE c.contact_phone = '919876500011'");
  const stranger = await db.get("SELECT id FROM conversations WHERE contact_phone = '919000000099'");
  assert.ok(kumar && stranger);
  const ids = async (q) => (await json('GET', `/api/inbox/conversations?tab=all&status=all&${q}`, adminToken)).data.conversations.map((c) => c.id);
  const same = await ids(`exhibition=${kumar.exhibition_id}`);
  assert.ok(same.includes(Number(kumar.id)) && !same.includes(Number(stranger.id)));
  const other = await db.get('SELECT id FROM exhibitions WHERE id <> ? ORDER BY id LIMIT 1', [kumar.exhibition_id]);
  if (other) assert.ok(!(await ids(`exhibition=${other.id}`)).includes(Number(kumar.id)));
  const none = await ids('exhibition=none');
  assert.ok(none.includes(Number(stranger.id)) && !none.includes(Number(kumar.id)));
});

test('P14-8: email: send from the inbox, replies thread back by In-Reply-To, quoted text is removed', async () => {
  const r0 = await json('POST', '/api/inbox/conversations', rahulToken, { enquiryId: rahulEnquiry.id, channel: 'email' });
  assert.equal(r0.status, 200);
  const convId = r0.data.id;
  const r = await json('POST', `/api/inbox/conversations/${convId}/messages`, rahulToken, { text: 'Dear Ravi, our catalogue is attached.', subject: 'Catalogue from Apex' });
  assert.equal(r.status, 201, r.data.error);
  const out = email.recorded.at(-1);
  assert.equal(out.to, 'ravi@kumar.test');
  assert.equal(out.subject, 'Catalogue from Apex');

  // The visitor replies (as the IMAP reader would hand it over).
  const res = await email.processInbound({
    from: { value: [{ address: 'Ravi@Kumar.test', name: 'Ravi Kumar' }] },
    subject: 'Re: Catalogue from Apex',
    messageId: '<reply-1@kumar.test>',
    inReplyTo: out.messageId,
    references: [out.messageId],
    text: 'Thanks, please quote 20 units.\n\nOn Mon, 1 Dec 2026 at 10:00, LISCO Sales <sales@lisco.test> wrote:\n> Dear Ravi, our catalogue is attached.',
    attachments: [],
  });
  assert.equal(res.conversationId, convId);
  const msgs = (await json('GET', `/api/inbox/conversations/${convId}/messages`, rahulToken)).data.messages;
  const reply = msgs.find((m) => m.direction === 'in');
  assert.equal(reply.body, 'Thanks, please quote 20 units.');

  // Our next reply continues the same thread.
  await json('POST', `/api/inbox/conversations/${convId}/messages`, rahulToken, { text: 'Quotation follows.' });
  const next = email.recorded.at(-1);
  assert.equal(next.subject, 'Re: Catalogue from Apex');
  assert.equal(next.inReplyTo, '<reply-1@kumar.test>');

  // Own address and the same message twice are ignored.
  assert.equal((await email.processInbound({ from: { value: [{ address: 'sales@lisco.test' }] }, messageId: '<x@lisco.test>', text: 'loop' })).ignored, 'own address');
  assert.equal((await email.processInbound({ from: { value: [{ address: 'ravi@kumar.test' }] }, messageId: '<reply-1@kumar.test>', text: 'again' })).ignored, 'duplicate');

  // Priya cannot see the email conversation either.
  assert.equal((await call('GET', `/api/inbox/conversations/${convId}`, priyaToken)).status, 404);
});

test('P14-9: saved replies and labels are managed by admins and used by everyone', async () => {
  assert.equal((await call('POST', '/api/inbox/canned', rahulToken, { shortCode: 'addr', content: 'x' })).status, 403);
  const created = await call('POST', '/api/inbox/canned', adminToken, { shortCode: 'addr', content: 'Plot 12, MIDC, Pune' });
  assert.equal(created.status, 201);
  assert.equal((await call('POST', '/api/inbox/canned', adminToken, { shortCode: 'addr', content: 'dup' })).status, 409);
  const list = await json('GET', '/api/inbox/canned', rahulToken);
  assert.ok(list.data.canned.some((c) => c.shortCode === 'addr'));
});

test('P14-10: the live stream needs a sign-in and sends a salesperson only their own events', async () => {
  assert.equal((await fetch(`${baseUrl}/api/inbox/stream`)).status, 401);
  const controller = new AbortController();
  const res = await fetch(`${baseUrl}/api/inbox/stream`, { headers: { Authorization: `Bearer ${priyaToken}` }, signal: controller.signal });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  let text = '';
  const reading = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += Buffer.from(value).toString('utf8');
      }
    } catch { /* aborted */ }
  })();
  // A message in Rahul's conversation must not reach Priya.
  await deliver(inboundText('919876500011', 'wamid.IN-A3', 'Private to Rahul'));
  await new Promise((r) => setTimeout(r, 300));
  controller.abort();
  await reading;
  assert.doesNotMatch(text, /Private to Rahul/);
  assert.doesNotMatch(text, /"conversationId"/);
});
