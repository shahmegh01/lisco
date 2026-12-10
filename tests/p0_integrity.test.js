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
process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = 'test-verify-token';

const db = require('../server/db');
const { createApp } = require('../server/index');
const { processWebhookStatusUpdate } = require('../server/utils/whatsapp');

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

test('P0-5: WhatsApp truthfulness, approval enforcement, failure resilience, retry & webhook idempotency', async () => {
  // 1. Sandbox mode logs 'queued' (never fake 'delivered')
  const sandboxEnq = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      exhibition_id: 1,
      company_name: 'Sandbox Truth Corp',
      contact_name: 'Truth Tester',
      mobile: '+919833334444',
      products: [{ product_id: 1, quantity: 1 }],
    }),
  });
  assert.equal(sandboxEnq.status, 201);
  const sandboxData = await sandboxEnq.json();
  assert.equal(sandboxData.whatsapp.deliveryStatus, 'queued');

  // 2. Cloud mode without credentials logs 'failed' AND enquiry still persists (201)
  await fetch(`${baseUrl}/api/whatsapp/settings`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ whatsapp_mode: 'cloud', whatsapp_phone_number_id: '' }),
  });

  const failCloudEnq = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      exhibition_id: 1,
      company_name: 'Cloud Failure Resilient Corp',
      contact_name: 'Resilient Visitor',
      mobile: '+919844445555',
      products: [{ product_id: 1, quantity: 1 }],
    }),
  });
  assert.equal(failCloudEnq.status, 201);
  const failCloudData = await failCloudEnq.json();
  assert.equal(failCloudData.whatsapp.deliveryStatus, 'failed');
  assert.match(failCloudData.whatsapp.errorMessage, /not configured/i);

  // 3. Retry failed log updates existing row (retry_count = 1)
  const retryRes = await fetch(`${baseUrl}/api/whatsapp/logs/${failCloudData.whatsapp.logId}/retry`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(retryRes.status, 200);
  const retryJson = await retryRes.json();
  assert.equal(retryJson.log.retry_count, 1);

  // 4. Retrying an already 'delivered'/'sent' log returns 409 (duplicate send blocked)
  const allLogsRes = await fetch(`${baseUrl}/api/whatsapp/logs`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  const { logs } = await allLogsRes.json();
  const deliveredLog = logs.find((l) => l.delivery_status === 'delivered' || l.delivery_status === 'read');
  assert.ok(deliveredLog);
  const blockedRetry = await fetch(`${baseUrl}/api/whatsapp/logs/${deliveredLog.id}/retry`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(blockedRetry.status, 409);

  // 5. Webhook verification challenge + monotonic status update
  const verifyOk = await fetch(`${baseUrl}/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=123456`);
  assert.equal(verifyOk.status, 200);
  assert.equal(await verifyOk.text(), '123456');

  const verifyFail = await fetch(`${baseUrl}/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=123`);
  assert.equal(verifyFail.status, 403);

  // Cannot regress 'read' -> 'delivered'
  const readLog = logs.find((l) => l.delivery_status === 'read' && l.provider_message_id);
  const regressRes = await processWebhookStatusUpdate({
    providerMessageId: readLog.provider_message_id,
    status: 'delivered',
  });
  assert.equal(regressRes.updated, false);

  // 6. Unapproved default template fails cleanly when dispatching
  await fetch(`${baseUrl}/api/whatsapp/settings`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ whatsapp_mode: 'sandbox' }),
  });
  await fetch(`${baseUrl}/api/whatsapp/templates`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Pending Unapproved Template',
      body: 'Hi {{customer_name}}',
      approval_status: 'pending',
      is_default: true,
    }),
  });
  const unapprovedEnq = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      exhibition_id: 1,
      company_name: 'Template Approval Check Corp',
      contact_name: 'Approval Tester',
      mobile: '+919855556666',
      products: [{ product_id: 1, quantity: 1 }],
    }),
  });
  assert.equal(unapprovedEnq.status, 201);
  const unapprovedData = await unapprovedEnq.json();
  assert.equal(unapprovedData.whatsapp.deliveryStatus, 'failed');
  assert.match(unapprovedData.whatsapp.errorMessage, /pending/i);
});
