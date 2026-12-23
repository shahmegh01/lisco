const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const testDbPath = path.join(__dirname, '..', 'data', `harden-test-${Date.now()}.db`);
process.env.SQLITE_PATH = testDbPath;
process.env.DB_CLIENT = 'sqlite';
// Tests choose the first password; a real first run generates a random one.
process.env.INITIAL_ADMIN_PASSWORD = 'admin123';
process.env.INITIAL_SALES_PASSWORD = 'sales123';
process.env.PORT = '0';
process.env.AUTH_MAX_ATTEMPTS = '4';

const db = require('../server/db');
const config = require('../server/config');
const { createApp } = require('../server/index');

let server;
let baseUrl;
let adminToken;
let rahulToken;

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
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.closeDb();
  if (fs.existsSync(testDbPath)) {
    try { fs.unlinkSync(testDbPath); } catch {}
  }
});

test('H-1: Demo quick sign-in & hardcoded sales123 removed from /app, normal login & enquiry create still work', async () => {
  const appHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  assert.equal(/demo-login-btn/i.test(appHtml), false, 'app.html must not contain demo-login-btn');
  assert.equal(/sales123/i.test(appHtml), false, 'app.html must not contain sales123');
  assert.equal(/demo-login-btn/i.test(appJs), false, 'app.js must not contain demo-login-btn');
  assert.equal(/sales123/i.test(appJs), false, 'app.js must not contain hardcoded sales123');

  // Normal salesperson login & enquiry submission still succeed
  const enqRes = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rahulToken}` },
    body: JSON.stringify({
      exhibition_id: 1,
      company_name: 'Hardening Verify Co',
      contact_name: 'Harden Contact',
      mobile: `+919555${String(Date.now()).slice(-6)}`,
      products: [{ product_id: 1, quantity: 1 }],
    }),
  });
  assert.equal(enqRes.status, 201);
});

test('H-2: Enquiries enforce max limit=100, pagination metadata, and admin-only access', async () => {
  const enqRes = await fetch(`${baseUrl}/api/enquiries?limit=2000`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(enqRes.status, 200);
  const enqJson = await enqRes.json();
  assert.equal(enqJson.pagination.limit, 100);

  // Channel settings: unauthenticated 401, salesperson 403
  assert.equal((await fetch(`${baseUrl}/api/channels/status`)).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/channels/status`, {
    headers: { Authorization: `Bearer ${rahulToken}` },
  })).status, 403);
});

test('H-3: Express trust proxy enables per-client-IP login rate limiting from trusted proxy without global lockout', async () => {
  assert.equal(config.trustProxy, 'loopback', 'Default trustProxy should strictly be loopback, not true');

  const sendLoginFromIp = (forwardedIp) =>
    fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': forwardedIp,
      },
      body: JSON.stringify({ identifier: 'rahul', password: 'wrong-password' }),
    });

  // Trigger rate limit on client IP 198.51.100.10 (4 attempts)
  for (let i = 0; i < 4; i++) {
    const r = await sendLoginFromIp('198.51.100.10');
    assert.equal(r.status, 401);
  }
  const blocked = await sendLoginFromIp('198.51.100.10');
  assert.equal(blocked.status, 429);

  // Another client IP 198.51.100.20 behind same loopback proxy is NOT blocked
  const otherClient = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-For': '198.51.100.20',
    },
    body: JSON.stringify({ identifier: 'rahul', password: 'sales123' }),
  });
  assert.equal(otherClient.status, 200);
});

test('H-4: WhatsApp webhook HMAC verifies exact raw request bytes and rejects unsigned or tampered payloads', async () => {
  const inbox = require('../server/utils/inbox');
  const secret = 'meta-app-secret-test-2026';
  const savedSecret = config.whatsapp.appSecret;
  config.whatsapp.appSecret = secret;
  try {
    const en = await db.get("SELECT id FROM enquiries WHERE mobile IS NOT NULL AND mobile <> '' ORDER BY id LIMIT 1");
    const conv = await inbox.conversationForEnquiry(en.id, 'whatsapp');
    const msgId = await inbox.addMessage({ conversationId: conv.id, direction: "out", kind: "template", body: "Welcome", externalId: "wamid.HARDEN1", status: "sent" });
    await db.run("UPDATE enquiries SET wa_message_id = ?, wa_status = 'sent', wa_error = '' WHERE id = ?", [msgId, en.id]);

    const statusBody = (status, errors) => `{\n  "object": "whatsapp_business_account",\n  "entry": [{ "id": "1", "changes": [{ "field": "messages", "value": {\n    "statuses": [{ "id": "wamid.HARDEN1", "status": "${status}"${errors ? `, "errors": ${errors}` : ''} }]\n  } }] }]\n}`;
    // Pretty-printed JSON: whitespace differs from JSON.stringify(req.body), so only raw bytes verify.
    const rawBody = statusBody('failed', '[{ "code": 131030, "title": "Recipient phone number not in allowed list", "message": "Recipient phone number not in allowed list" }]');
    const sign = (body) => 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
    const send = (body, headers) => fetch(`${baseUrl}/api/whatsapp/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body,
    });

    // 1. Valid signature -> 200, and the failed welcome is recorded on the enquiry
    const okRes = await send(rawBody, { 'X-Hub-Signature-256': sign(rawBody) });
    assert.equal(okRes.status, 200);
    const row = await db.get('SELECT wa_status, wa_error FROM enquiries WHERE id = ?', [en.id]);
    assert.equal(row.wa_status, 'failed');
    assert.match(row.wa_error, /131030/);

    // 2. No signature, or a wrong one -> 401
    assert.equal((await send(rawBody, {})).status, 401);
    assert.equal((await send(rawBody, { 'X-Hub-Signature-256': 'sha256=' + '0'.repeat(64) })).status, 401);

    // 3. Tampered body with the original signature -> 401
    const tampered = rawBody.replace('"failed"', '"read"');
    assert.equal((await send(tampered, { 'X-Hub-Signature-256': sign(rawBody) })).status, 401);

    // 4. A later signed "read" update marks the welcome as read
    const readBody = statusBody('read');
    assert.equal((await send(readBody, { 'X-Hub-Signature-256': sign(readBody) })).status, 200);
    assert.equal((await db.get('SELECT wa_status FROM enquiries WHERE id = ?', [en.id])).wa_status, 'read');

    // 5. Without an app secret configured, every delivery is refused
    config.whatsapp.appSecret = '';
    assert.equal((await send(readBody, { 'X-Hub-Signature-256': sign(readBody) })).status, 401);
  } finally {
    config.whatsapp.appSecret = savedSecret;
  }
});

test('H-5: /api/health verifies SELECT 1 and returns safe 503 without secret/internal leak when DB fails', async () => {
  const okRes = await fetch(`${baseUrl}/api/health`);
  assert.equal(okRes.status, 200);
  const okJson = await okRes.json();
  assert.equal(okJson.status, 'ok');
  assert.equal(okJson.database, 'connected');

  // Simulate DB outage temporarily via db.get stub
  const origGet = db.get;
  db.get = async () => {
    throw new Error('SQLITE_CANTOPEN sensitive internal path /var/secret/exhibition.db');
  };
  try {
    const downRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(downRes.status, 503);
    const downJson = await downRes.json();
    assert.equal(downJson.status, 'unhealthy');
    assert.equal(downJson.database, 'unavailable');
    const serialized = JSON.stringify(downJson);
    assert.equal(serialized.includes('SQLITE_CANTOPEN'), false, 'Health error must not leak internal details');
    assert.equal(serialized.includes('/var/secret'), false, 'Health error must not leak internal paths');
  } finally {
    db.get = origGet;
  }
});
