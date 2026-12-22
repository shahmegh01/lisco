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

  // Chatwoot admin routes: unauthenticated 401, salesperson 403
  assert.equal((await fetch(`${baseUrl}/api/chatwoot/status`)).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/chatwoot/status`, {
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

test('H-4: Chatwoot webhook HMAC verifies exact raw request bytes and rejects invalid, tampered or stale payloads', async () => {
  const chatwoot = require('../server/utils/chatwoot');
  const secret = 'cw-webhook-test-secret-2026';
  await chatwoot.setSetting('chatwoot_webhook_secret', secret);
  const en = await db.get('SELECT id FROM enquiries ORDER BY id LIMIT 1');
  await db.run("UPDATE enquiries SET chatwoot_conversation_id = 4242, chatwoot_status = 'welcome_sent' WHERE id = ?", [en.id]);

  // Pretty-printed JSON: whitespace differs from JSON.stringify(req.body), so only raw bytes verify.
  const rawBody = `{\n  "event": "message_updated",\n  "message_type": "outgoing",\n  "status": "failed",\n  "content_attributes": { "external_error": "(#131030) Recipient phone number not in allowed list" },\n  "additional_attributes": { "template_params": { "name": "exhibition_visitor_welcome" } },\n  "conversation": { "display_id": 4242 }\n}`;
  const sign = (body, ts) => 'sha256=' + crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
  const now = String(Math.floor(Date.now() / 1000));
  const send = (body, headers) => fetch(`${baseUrl}/api/chatwoot/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
  });

  // 1. Valid signature -> 200, and the failed welcome is recorded on the enquiry
  const okRes = await send(rawBody, { 'X-Chatwoot-Timestamp': now, 'X-Chatwoot-Signature': sign(rawBody, now) });
  assert.equal(okRes.status, 200);
  const row = await db.get('SELECT chatwoot_status, chatwoot_error FROM enquiries WHERE id = ?', [en.id]);
  assert.equal(row.chatwoot_status, 'welcome_failed');
  assert.match(row.chatwoot_error, /131030/);

  // 2. Wrong signature -> 401
  assert.equal((await send(rawBody, { 'X-Chatwoot-Timestamp': now, 'X-Chatwoot-Signature': 'sha256=' + '0'.repeat(64) })).status, 401);

  // 3. Tampered body with the original signature -> 401
  const tampered = rawBody.replace('"failed"', '"read"');
  assert.equal((await send(tampered, { 'X-Chatwoot-Timestamp': now, 'X-Chatwoot-Signature': sign(rawBody, now) })).status, 401);

  // 4. Correctly signed but older than 5 minutes (replay) -> 401
  const old = String(Math.floor(Date.now() / 1000) - 600);
  assert.equal((await send(rawBody, { 'X-Chatwoot-Timestamp': old, 'X-Chatwoot-Signature': sign(rawBody, old) })).status, 401);

  // 5. A later "read" update marks the welcome as sent again
  const readBody = rawBody.replace('"failed"', '"read"');
  const ts2 = String(Math.floor(Date.now() / 1000));
  assert.equal((await send(readBody, { 'X-Chatwoot-Timestamp': ts2, 'X-Chatwoot-Signature': sign(readBody, ts2) })).status, 200);
  assert.equal((await db.get('SELECT chatwoot_status FROM enquiries WHERE id = ?', [en.id])).chatwoot_status, 'welcome_sent');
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
