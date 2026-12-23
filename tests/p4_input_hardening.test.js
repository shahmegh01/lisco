const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const testDbPath = path.join(__dirname, '..', 'data', `p4-test-${Date.now()}.db`);
process.env.SQLITE_PATH = testDbPath;
process.env.DB_CLIENT = 'sqlite';
// Tests choose the first password; a real first run generates a random one.
process.env.INITIAL_ADMIN_PASSWORD = 'admin123';
process.env.INITIAL_SALES_PASSWORD = 'sales123';
process.env.PORT = '0';
process.env.AUTH_MAX_ATTEMPTS = '1000';

const db = require('../server/db');
const { createApp } = require('../server/index');

let server; let base; let repToken; let productId; let exhibitionId;
const post = (u, body, token) => fetch(base + u, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });

test.before(async () => {
  await db.initDb({ seed: true });
  await new Promise((r) => { server = createApp().listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; r(); }); });
  const login = await (await post('/api/auth/login', { username: 'rahul', password: 'sales123' })).json();
  repToken = login.token;
  const h = { authorization: `Bearer ${repToken}` };
  productId = (await (await fetch(base + '/api/products', { headers: h })).json()).products?.[0]?.id;
  exhibitionId = (await (await fetch(base + '/api/exhibitions', { headers: h })).json()).exhibitions[0].id;
});
test.after(async () => { await new Promise((r) => server.close(r)); await db.closeDb(); try { fs.unlinkSync(testDbPath); } catch {} });

test('login: non-string credentials return 400, never 500', async () => {
  for (const body of [{ username: { $ne: 1 }, password: { $ne: 1 } }, { username: ['a'], password: 'x' }, { username: 'admin', password: 123 }, { username: 'a'.repeat(500), password: 'x' }]) {
    const res = await post('/api/auth/login', body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60));
  }
});

test('enquiry create: oversized and non-text fields are rejected with 400', async () => {
  const base_ = { exhibition_id: exhibitionId, company_name: 'Acme', contact_name: 'Jo', mobile: '+919800000000', products: [{ product_id: productId, quantity: 1 }] };
  assert.equal((await post('/api/enquiries', { ...base_, company_name: 'A'.repeat(100000) }, repToken)).status, 400);
  assert.equal((await post('/api/enquiries', { ...base_, notes: 'n'.repeat(5000) }, repToken)).status, 400);
  assert.equal((await post('/api/enquiries', { ...base_, contact_name: { x: 1 } }, repToken)).status, 400);
  assert.equal((await post('/api/enquiries', { ...base_, email: ['a@b.c'] }, repToken)).status, 400);
});

test('unauthenticated and rep access to admin endpoints is blocked', async () => {
  assert.equal((await fetch(base + '/api/enquiries')).status, 401);
  for (const u of ['/api/salespeople', '/api/reports/dashboard', '/api/enquiries/export/csv', '/api/channels/status', '/api/channels/email-templates', '/api/inbox/team']) {
    assert.equal((await fetch(base + u, { headers: { authorization: `Bearer ${repToken}` } })).status, 403, u);
  }
});

test('channel settings and email templates reject bad values', async () => {
  const adminToken = (await (await post('/api/auth/login', { username: 'admin', password: 'admin123' })).json()).token;
  const send = (method, url, body) => fetch(base + url, {
    method,
    headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(body),
  });
  const put = (body) => send('PUT', '/api/channels/settings', body);
  assert.equal((await put({ companyName: 'Z'.repeat(121) })).status, 400);
  assert.equal((await put({ companyName: '' })).status, 400);
  const ok = await put({ companyName: 'LISCO Test Co' });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).autoSend, undefined, 'no company-wide welcome switch any more');

  // The welcome on/off lives on each exhibition and only accepts on or off.
  assert.equal((await send('PUT', '/api/exhibitions/1', { wa_welcome_enabled: 'maybe' })).status, 400);
  assert.equal((await send('PUT', '/api/exhibitions/1', { email_welcome_enabled: 3 })).status, 400);
  assert.equal((await send('PUT', '/api/exhibitions/1', { wa_welcome_enabled: false, email_welcome_enabled: true })).status, 200);
  const ex1 = (await (await send('GET', '/api/exhibitions')).json()).exhibitions.find((e) => e.id === 1);
  assert.equal(Number(ex1.wa_welcome_enabled), 0);
  assert.equal(Number(ex1.email_welcome_enabled), 1);
  assert.equal((await send('PUT', '/api/exhibitions/1', { wa_welcome_enabled: true })).status, 200);

  // Email templates: unknown {{fields}} (which could leak other columns) and over-long text are refused.
  assert.equal((await send('POST', '/api/channels/email-templates', { label: 'X', subject: 'Hi {{password_hash}}', body: 'Body' })).status, 400);
  assert.equal((await send('POST', '/api/channels/email-templates', { label: 'X', subject: 'Hi', body: 'b'.repeat(8001) })).status, 400);
  assert.equal((await send('POST', '/api/channels/email-templates', { label: '', subject: 'Hi', body: 'Body' })).status, 400);
  const created = await send('POST', '/api/channels/email-templates', { label: 'Expo', subject: 'Hi {{customer_name}}', body: 'Thanks for visiting {{exhibition_name}}' });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  assert.equal((await send('DELETE', `/api/channels/email-templates/${id}`)).status, 200);

  // Saved replies and labels: odd short codes and colours are refused.
  assert.equal((await send('POST', '/api/inbox/canned', { shortCode: 'two words', content: 'x' })).status, 400);
  assert.equal((await send('POST', '/api/inbox/labels', { name: 'vip', color: 'red' })).status, 400);
});
