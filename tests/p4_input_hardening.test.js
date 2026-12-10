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
  for (const u of ['/api/salespeople', '/api/reports/dashboard', '/api/enquiries/export/csv', '/api/whatsapp/templates']) {
    assert.equal((await fetch(base + u, { headers: { authorization: `Bearer ${repToken}` } })).status, 403, u);
  }
});

test('whatsapp templates: default cannot be deleted, others delete once, repeat/unknown give 404', async () => {
  const adminToken = (await (await post('/api/auth/login', { username: 'admin', password: 'admin123' })).json()).token;
  const h = { authorization: `Bearer ${adminToken}` };
  const list = async () => (await (await fetch(base + '/api/whatsapp/templates', { headers: h })).json()).templates;
  const def = (await list()).find((t) => t.is_default);
  assert.equal((await fetch(base + `/api/whatsapp/templates/${def.id}`, { method: 'DELETE', headers: h })).status, 400);
  const created = await post('/api/whatsapp/templates', { name: 'Tmp delete me', body: 'Hi {{customer_name}}' }, adminToken);
  assert.equal(created.status, 201);
  const tmp = (await list()).find((t) => t.name === 'Tmp delete me');
  assert.equal((await fetch(base + `/api/whatsapp/templates/${tmp.id}`, { method: 'DELETE', headers: h })).status, 200);
  assert.equal((await fetch(base + `/api/whatsapp/templates/${tmp.id}`, { method: 'DELETE', headers: h })).status, 404);
  assert.equal((await fetch(base + '/api/whatsapp/templates/99999', { method: 'DELETE', headers: h })).status, 404);
});
