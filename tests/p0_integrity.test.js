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
const welcome = require('../server/utils/welcome');
const email = require('../server/utils/email');
const { startFakeMeta, useFakeMeta, template } = require('./helpers/fakeMeta');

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

test('P0-1: Additive migrations, schema_migrations, user roles, and idempotent initDb', async () => {
  const migs = await db.query('SELECT * FROM schema_migrations');
  assert.ok(migs.some((m) => m.version === '001'));
  // Roles live on users.role (the unused roles table was removed in migration 013).
  const roles = await db.query('SELECT DISTINCT role AS name FROM users ORDER BY role');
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

test('P0-5: welcome truthfulness: never claims a welcome was sent, refuses unapproved templates, keeps the enquiry when WhatsApp or email fails', async () => {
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
  const statusOf = async (id) => db.get('SELECT wa_status, wa_error, wa_message_id, email_status, email_error, email_message_id, salesperson_id FROM enquiries WHERE id = ?', [id]);
  const settle = () => new Promise((r) => setTimeout(r, 200));

  // 1. Nothing set up: the enquiry saves; the welcome is "skipped" with the reason, never "sent".
  const plain = await createEnquiry({ company_name: 'No Channels Corp', email: 'buyer@nochannels.test' });
  assert.equal(plain.welcome.whatsapp.status, 'pending');
  await settle();
  let st = await statusOf(plain.enquiry.id);
  assert.equal(st.wa_status, 'skipped');
  assert.match(st.wa_error, /not set up/i);
  assert.equal(st.email_status, 'skipped');
  assert.match(st.email_error, /not set up/i);

  // 2. A fake Meta that records what LISCO sends, and a recording mailbox.
  const fake = await startFakeMeta({ templates: [template('welcome_tpl', 'Hi {{1}}, thanks for visiting {{2}} at {{3}}.', { status: 'PENDING' })] });
  const restore = useFakeMeta(config, fake);
  const savedEmail = { ...config.email };
  Object.assign(config.email, { transport: 'json', fromAddress: 'sales@lisco.test', fromName: 'LISCO Sales' });
  await db.run('DELETE FROM welcome_templates');
  await db.run("INSERT INTO welcome_templates (label, template_name, language, params, is_default) VALUES ('Std', 'welcome_tpl', 'en', 'customer_name,company_name,exhibition_name', 1)");
  await db.run('UPDATE exhibitions SET welcome_template_id = NULL, email_template_id = NULL');
  await db.run('UPDATE exhibitions SET wa_welcome_enabled = 1, email_welcome_enabled = 1');

  try {
    // 3. Template still pending at Meta: nothing goes out, status failed with the reason.
    const pending = await createEnquiry({ company_name: 'Pending Template Corp' });
    await settle();
    st = await statusOf(pending.enquiry.id);
    assert.equal(st.wa_status, 'failed');
    assert.match(st.wa_error, /pending/i);
    assert.equal(fake.sends().length, 0);

    // 4. No consent: nothing is sent on either channel, and it is not an error.
    const noConsent = await createEnquiry({ company_name: 'No Consent Corp', whatsapp_consent: false, email: 'no@consent.test' });
    await settle();
    st = await statusOf(noConsent.enquiry.id);
    assert.equal(st.wa_status, 'skipped');
    assert.match(st.wa_error, /did not agree/i);
    assert.equal(st.email_status, 'skipped');
    assert.equal(fake.sends().length, 0);
    assert.equal(email.recorded.filter((m) => m.to === 'no@consent.test').length, 0);

    // 5. Approved template: one message to the visitor, with the filled-in template, in a
    //    conversation assigned to the salesperson who captured them. The email goes out too.
    fake.state.templates[0].status = 'APPROVED';
    await fetch(`${baseUrl}/api/welcome-templates/refresh`, { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` } });
    const approved = await createEnquiry({ company_name: 'Approved Corp', contact_name: 'Asha Verma', email: 'asha@approved.test' });
    await settle();
    st = await statusOf(approved.enquiry.id);
    assert.equal(st.wa_status, 'sent');
    assert.ok(st.wa_message_id);
    const sends = fake.sends();
    assert.equal(sends.length, 1);
    assert.equal(sends[0].to, `91${approved.enquiry.mobile.slice(-10)}`);
    assert.equal(sends[0].template.name, 'welcome_tpl');
    assert.equal(sends[0].template.components[0].parameters[0].text, 'Asha Verma');
    const conv = await db.get("SELECT * FROM conversations WHERE enquiry_id = ? AND channel = 'whatsapp'", [approved.enquiry.id]);
    assert.equal(Number(conv.assignee_id), Number(st.salesperson_id));
    const msg = await db.get('SELECT * FROM messages WHERE id = ?', [st.wa_message_id]);
    assert.match(msg.body, /^Hi Asha Verma, thanks for visiting /);
    assert.equal(st.email_status, 'sent');
    const mail = email.recorded.find((m) => m.to === 'asha@approved.test');
    assert.ok(mail, 'welcome email recorded');
    assert.match(mail.text, /Asha Verma/);

    // 6. Sending again never sends the welcome twice.
    await welcome.sendWelcome(approved.enquiry.id, { force: true });
    assert.equal(fake.sends().length, 1);
    assert.equal(email.recorded.filter((m) => m.to === 'asha@approved.test').length, 1);
    const again = await fetch(`${baseUrl}/api/channels/enquiries/${approved.enquiry.id}/welcome`, {
      method: 'POST', headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'whatsapp' }),
    });
    assert.equal(again.status, 400);

    // 7. Meta refuses the send: the enquiry is still saved (201) and marked failed with Meta's reason.
    fake.state.failNext = { status: 400, code: 131031, message: 'Business Account locked' };
    const broken = await createEnquiry({ company_name: 'Broken WhatsApp Corp' });
    await settle();
    st = await statusOf(broken.enquiry.id);
    assert.equal(st.wa_status, 'failed');
    assert.match(st.wa_error, /locked/i);

    // 8. Retrying from the enquiry works once Meta accepts again.
    const retry = await fetch(`${baseUrl}/api/channels/enquiries/${broken.enquiry.id}/welcome`, {
      method: 'POST', headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'whatsapp' }),
    });
    assert.equal(retry.status, 200);
    assert.equal((await retry.json()).welcome.whatsapp.status, 'sent');
  } finally {
    restore();
    Object.assign(config.email, savedEmail);
    await fake.close();
  }
});
