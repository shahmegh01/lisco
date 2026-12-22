const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const testDbPath = path.join(__dirname, '..', 'data', `p0-test-${Date.now()}.db`);
process.env.SQLITE_PATH = testDbPath;
process.env.DB_CLIENT = 'sqlite';
// Tests choose the first password; a real first run generates a random one.
process.env.INITIAL_ADMIN_PASSWORD = 'admin123';
process.env.INITIAL_SALES_PASSWORD = 'sales123';
process.env.PORT = '0';

const db = require('../server/db');
const { createApp } = require('../server/index');
const http = require('node:http');
const config = require('../server/config');
const chatwoot = require('../server/utils/chatwoot');

let server;
let baseUrl;
let adminToken;
let rahulToken;
let arjunToken;

test.before(async () => {
  await db.initDb({ seed: true });
  const app = createApp();
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  const login = async (identifier, password) => {
    const r = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier, password }),
    });
    return r.json();
  };

  adminToken = (await login('admin', 'admin123')).token;
  rahulToken = (await login('rahul', 'sales123')).token;
  arjunToken = (await login('arjun', 'sales123')).token;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.closeDb();
  if (fs.existsSync(testDbPath)) {
    try { fs.unlinkSync(testDbPath); } catch {}
  }
});

test('P0-1: Additive migrations, schema_migrations, roles, and idempotent initDb', async () => {
  const migs = await db.query('SELECT * FROM schema_migrations');
  assert.ok(migs.some((m) => m.version === '001'));
  const roles = await db.query('SELECT name FROM roles ORDER BY name');
  assert.deepEqual(roles.map((r) => r.name), ['admin', 'salesperson']);
  // Re-running initDb must be safe and non-destructive
  await db.initDb();
  const migsAfter = await db.query('SELECT * FROM schema_migrations');
  assert.equal(migsAfter.length, migs.length);
});

test('P0-2: Server-side session tracking, last_login_at, and POST /api/auth/logout revocation', async () => {
  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: 'priya', password: 'sales123' }),
  });
  assert.equal(loginRes.status, 200);
  const { token, user } = await loginRes.json();
  assert.ok(user.last_login_at);

  const meBefore = await fetch(`${baseUrl}/api/auth/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(meBefore.status, 200);

  const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(logoutRes.status, 200);

  // Token must be rejected after server-side logout
  const meAfter = await fetch(`${baseUrl}/api/auth/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(meAfter.status, 401);
});

test('P0-3: Exhibition-level access restrictions & exhibition date/status validation', async () => {
  // Arjun is assigned ONLY to exhibition 2, NOT exhibition 1
  const exRes = await fetch(`${baseUrl}/api/exhibitions`, {
    headers: { Authorization: `Bearer ${arjunToken}` },
  });
  assert.equal(exRes.status, 200);
  const { exhibitions } = await exRes.json();
  assert.equal(exhibitions.some((e) => e.id === 1), false, 'Unassigned exhibition 1 must be hidden from Arjun');
  assert.equal(exhibitions.some((e) => e.id === 2), true);

  // Arjun attempting to create enquiry on unassigned exhibition 1 -> 403
  const forbiddenEnq = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${arjunToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      exhibition_id: 1,
      company_name: 'Unassigned Corp',
      contact_name: 'Test Visitor',
      mobile: '+919800012345',
      products: [{ product_id: 1, quantity: 1 }],
    }),
  });
  assert.equal(forbiddenEnq.status, 403);

  // Admin cannot create exhibition with start_date > end_date
  const badDateEx = await fetch(`${baseUrl}/api/exhibitions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Invalid Date Expo',
      venue: 'Hall 1',
      start_date: '2026-12-20',
      end_date: '2026-12-10',
    }),
  });
  assert.equal(badDateEx.status, 400);

  // Upcoming exhibition cannot accept enquiries
  const upcomingEnq = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      exhibition_id: 3,
      company_name: 'Future Corp',
      contact_name: 'Future Visitor',
      mobile: '+919800012399',
      products: [{ product_id: 1, quantity: 1 }],
    }),
  });
  assert.equal(upcomingEnq.status, 400);

  // Exhibition with enquiries cannot be deleted; can be archived
  const delRes = await fetch(`${baseUrl}/api/exhibitions/1`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(delRes.status, 400);
});

test('P0-4: Concurrent enquiry submissions, idempotency replay, duplicate detection & product snapshot preservation', async () => {
  // 1. Invalid email rejected
  const badEmail = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      exhibition_id: 1,
      company_name: 'Bad Email Ltd',
      contact_name: 'Email Tester',
      mobile: '+919811199999',
      email: 'not-an-email',
      products: [{ product_id: 1, quantity: 1 }],
    }),
  });
  assert.equal(badEmail.status, 400);

  // 2. Concurrent submissions produce unique enquiry_codes
  const concurrentReqs = [1, 2, 3, 4, 5].map((idx) =>
    fetch(`${baseUrl}/api/enquiries`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        exhibition_id: 1,
        company_name: `Concurrent Corp ${idx}`,
        contact_name: `Visitor ${idx}`,
        mobile: `+9198100000${idx}0`,
        products: [{ product_id: 1, quantity: idx }],
      }),
    })
  );
  const concurrentRes = await Promise.all(concurrentReqs);
  const codes = new Set();
  for (const r of concurrentRes) {
    assert.equal(r.status, 201);
    const j = await r.json();
    codes.add(j.enquiry.enquiry_code);
  }
  assert.equal(codes.size, 5, 'All 5 concurrent enquiries must receive unique enquiry codes');

  // 3. Idempotency replay returns 200 without duplicating enquiry or WhatsApp log
  const idemKey = `idem-${Date.now()}`;
  const firstRes = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      exhibition_id: 1,
      company_name: 'Idem Corp',
      contact_name: 'Idem Visitor',
      mobile: '+919822223333',
      idempotency_key: idemKey,
      products: [{ product_id: 2, quantity: 2 }],
    }),
  });
  assert.equal(firstRes.status, 201);
  const firstData = await firstRes.json();

  const replayRes = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      exhibition_id: 1,
      company_name: 'Idem Corp',
      contact_name: 'Idem Visitor',
      mobile: '+919822223333',
      idempotency_key: idemKey,
      products: [{ product_id: 2, quantity: 2 }],
    }),
  });
  assert.equal(replayRes.status, 200);
  const replayData = await replayRes.json();
  assert.equal(replayData.idempotentReplay, true);
  assert.equal(replayData.enquiry.id, firstData.enquiry.id);

  // 4. Duplicate visitor detection (409 unless confirm_duplicate: true)
  const dupRes = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      exhibition_id: 1,
      company_name: 'Idem Corp Again',
      contact_name: 'Idem Visitor',
      mobile: '+919822223333',
      products: [{ product_id: 2, quantity: 1 }],
    }),
  });
  assert.equal(dupRes.status, 409);
  const dupJson = await dupRes.json();
  assert.equal(dupJson.requiresConfirmation, true);

  const confirmDupRes = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      exhibition_id: 1,
      company_name: 'Idem Corp Again',
      contact_name: 'Idem Visitor',
      mobile: '+919822223333',
      confirm_duplicate: true,
      products: [{ product_id: 2, quantity: 1 }],
    }),
  });
  assert.equal(confirmDupRes.status, 201);

  // 5. Historical product snapshot preserved after product rename
  await fetch(`${baseUrl}/api/products/2`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Renamed HMI Panel V2', sku: 'NEW-HMI-V2' }),
  });

  const histRes = await fetch(`${baseUrl}/api/enquiries/${firstData.enquiry.id}`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  const histData = await histRes.json();
  assert.equal(histData.enquiry.products[0].product_name, 'SmartTouch 10" Industrial HMI');
  assert.equal(histData.enquiry.products[0].sku, 'APX-HMI-10T');
});

test('P0-5: Chatwoot truthfulness: never claims a welcome was sent, refuses unapproved templates, keeps the enquiry when Chatwoot fails', async () => {
  let seq = 0;
  const createEnquiry = async (overrides = {}) => {
    seq += 1;
    const r = await fetch(`${baseUrl}/api/enquiries`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        exhibition_id: 1,
        company_name: 'Truth Corp',
        contact_name: 'Truth Tester',
        mobile: `98333${String(4400 + seq).padStart(5, '0')}`,
        whatsapp_consent: true,
        products: [{ product_id: 1, quantity: 1 }],
        ...overrides,
      }),
    });
    assert.equal(r.status, 201);
    return r.json();
  };
  const statusOf = async (id) => db.get('SELECT chatwoot_status, chatwoot_error, chatwoot_contact_id, chatwoot_conversation_id FROM enquiries WHERE id = ?', [id]);
  const settle = () => new Promise((r) => setTimeout(r, 150));

  // 1. Chatwoot not connected: the enquiry saves, and is marked not_connected (never "sent").
  const saved = config.chatwoot;
  config.chatwoot = { ...saved, url: '', platformToken: '' };
  const plain = await createEnquiry({ company_name: 'No Chatwoot Corp' });
  assert.equal(plain.chatwoot.status, 'pending');
  await settle();
  assert.equal((await statusOf(plain.enquiry.id)).chatwoot_status, 'not_connected');

  // 2. A fake Chatwoot that records what LISCO sends.
  let templateStatus = 'PENDING';
  let failContacts = false;
  const conversations = [];
  const fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      assert.equal(req.headers['api-access-token'], 'fake-token');
      const p = req.url.replace('/api/v1/accounts/1', '');
      if (failContacts && p.startsWith('/contacts')) return send(500, { error: 'boom' });
      if (p.startsWith('/contacts/search')) return send(200, { payload: [] });
      if (req.method === 'POST' && p === '/contacts') return send(200, { payload: { contact: { id: 501 } } });
      if (p.startsWith('/contacts/')) return send(200, { payload: [] });
      if (p === '/inboxes/9') {
        return send(200, { id: 9, message_templates: [{ name: 'welcome_tpl', language: 'en', status: templateStatus, category: 'UTILITY', components: [{ type: 'BODY', text: 'Hi {{1}}, thanks for visiting {{2}} at {{3}}.' }] }] });
      }
      if (req.method === 'POST' && p === '/conversations') { conversations.push(JSON.parse(body)); return send(200, { id: 777 + conversations.length }); }
      return send(404, { error: 'not found' });
    });
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  config.chatwoot = { ...saved, url: `http://127.0.0.1:${fake.address().port}`, platformToken: 'platform-fake' };
  await chatwoot.setSetting('chatwoot_account_id', '1');
  await chatwoot.setSetting('chatwoot_api_token', 'fake-token');
  await chatwoot.setSetting('chatwoot_whatsapp_inbox_id', '9');
  await chatwoot.setSetting('chatwoot_welcome_template', 'welcome_tpl');
  await chatwoot.setSetting('chatwoot_welcome_language', 'en');
  await chatwoot.setSetting('chatwoot_auto_send', 'true');
  await chatwoot.setSetting('chatwoot_welcome_params', 'customer_name,company_name,exhibition_name');
  await db.run("UPDATE users SET chatwoot_user_id = 31 WHERE username = 'rahul'");

  try {
    // 3. Template still pending at Meta: contact is created, no conversation, status welcome_failed with the reason.
    const pending = await createEnquiry({ company_name: 'Pending Template Corp' });
    await settle();
    let st = await statusOf(pending.enquiry.id);
    assert.equal(st.chatwoot_status, 'welcome_failed');
    assert.equal(st.chatwoot_contact_id, 501);
    assert.equal(st.chatwoot_conversation_id, null);
    assert.match(st.chatwoot_error, /pending/i);
    assert.equal(conversations.length, 0);

    // 4. No consent: contact only, no message, and not an error.
    const noConsent = await createEnquiry({ company_name: 'No Consent Corp', whatsapp_consent: false });
    await settle();
    st = await statusOf(noConsent.enquiry.id);
    assert.equal(st.chatwoot_status, 'contact_synced');
    assert.match(st.chatwoot_error, /did not agree/i);
    assert.equal(conversations.length, 0);

    // 5. Approved template: one conversation, assigned to the salesperson, with the filled-in template.
    templateStatus = 'APPROVED';
    const approved = await createEnquiry({ company_name: 'Approved Corp', contact_name: 'Asha Verma' });
    await settle();
    st = await statusOf(approved.enquiry.id);
    assert.equal(st.chatwoot_status, 'welcome_sent');
    assert.equal(st.chatwoot_conversation_id, 778);
    assert.equal(conversations.length, 1);
    const conv = conversations[0];
    assert.equal(conv.inbox_id, 9);
    assert.equal(conv.contact_id, 501);
    assert.equal(conv.assignee_id, 31);
    assert.equal(conv.message.template_params.name, 'welcome_tpl');
    assert.equal(conv.message.template_params.processed_params.body['1'], 'Asha Verma');
    assert.match(conv.message.content, /^Hi Asha Verma, thanks for visiting /);

    // 6. A re-sync never sends the welcome twice.
    await chatwoot.syncEnquiry(approved.enquiry.id, { sendWelcomeMessage: true });
    assert.equal(conversations.length, 1);
    assert.equal((await statusOf(approved.enquiry.id)).chatwoot_status, 'welcome_sent');

    // 7. Chatwoot errors: the enquiry is still saved (201) and marked failed.
    failContacts = true;
    const broken = await createEnquiry({ company_name: 'Broken Chatwoot Corp' });
    await settle();
    st = await statusOf(broken.enquiry.id);
    assert.equal(st.chatwoot_status, 'failed');
    assert.ok(st.chatwoot_error.length > 0);
  } finally {
    config.chatwoot = saved;
    await chatwoot.setSetting('chatwoot_api_token', '');
    await chatwoot.setSetting('chatwoot_account_id', '');
    await new Promise((r) => fake.close(r));
  }
});
