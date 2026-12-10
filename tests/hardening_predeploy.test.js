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
process.env.WHATSAPP_APP_SECRET = 'whsec-raw-body-test-secret-2026';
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

test('H-2: Enquiries & WhatsApp logs enforce max limit=100, pagination metadata, and admin-only access', async () => {
  const enqRes = await fetch(`${baseUrl}/api/enquiries?limit=2000`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(enqRes.status, 200);
  const enqJson = await enqRes.json();
  assert.equal(enqJson.pagination.limit, 100);

  // WhatsApp logs: unauthenticated 401, salesperson 403, admin 200 with pagination
  assert.equal((await fetch(`${baseUrl}/api/whatsapp/logs`)).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/whatsapp/logs`, {
    headers: { Authorization: `Bearer ${rahulToken}` },
  })).status, 403);

  const waP1 = await fetch(`${baseUrl}/api/whatsapp/logs?page=1&limit=2`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(waP1.status, 200);
  const waP1Json = await waP1.json();
  assert.ok(Array.isArray(waP1Json.logs));
  assert.ok(waP1Json.logs.length <= 2);
  assert.equal(waP1Json.pagination.page, 1);
  assert.equal(waP1Json.pagination.limit, 2);
  assert.ok(waP1Json.pagination.total >= waP1Json.logs.length);

  const waCap = await fetch(`${baseUrl}/api/whatsapp/logs?limit=2000`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(waCap.status, 200);
  const waCapJson = await waCap.json();
  assert.equal(waCapJson.pagination.limit, 100);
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

test('H-4: WhatsApp webhook HMAC verifies exact raw request bytes and rejects invalid or tampered payloads', async () => {
  // Get a real provider_message_id from logs
  const logsRes = await (await fetch(`${baseUrl}/api/whatsapp/logs?limit=50`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  })).json();
  const target = logsRes.logs.find((l) => l.provider_message_id && l.delivery_status !== 'read');
  assert.ok(target, 'Expected a WhatsApp log with provider_message_id');

  // Non-canonical pretty-printed JSON payload (whitespace differs from JSON.stringify(req.body))
  const rawBody = `{\n  "entry": [\n    {\n      "changes": [\n        {\n          "value": {\n            "statuses": [\n              { "id": "${target.provider_message_id}", "status": "delivered" }\n            ]\n          }\n        }\n      ]\n    }\n  ]\n}`;
  const validSig = 'sha256=' + crypto
    .createHmac('sha256', process.env.WHATSAPP_APP_SECRET)
    .update(Buffer.from(rawBody, 'utf8'))
    .digest('hex');

  // 1. Valid raw-byte signature -> 200
  const okRes = await fetch(`${baseUrl}/api/whatsapp/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Hub-Signature-256': validSig,
    },
    body: rawBody,
  });
  assert.equal(okRes.status, 200);
  const okJson = await okRes.json();
  assert.equal(okJson.received, true);

  // 2. Invalid signature -> 401
  const badSigRes = await fetch(`${baseUrl}/api/whatsapp/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Hub-Signature-256': 'sha256=' + '0'.repeat(64),
    },
    body: rawBody,
  });
  assert.equal(badSigRes.status, 401);

  // 3. Tampered payload reusing valid signature -> 401
  const tamperedBody = rawBody.replace('"delivered"', '"read"');
  const tamperedRes = await fetch(`${baseUrl}/api/whatsapp/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Hub-Signature-256': validSig,
    },
    body: tamperedBody,
  });
  assert.equal(tamperedRes.status, 401);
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
