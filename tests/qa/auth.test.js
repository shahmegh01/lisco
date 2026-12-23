// QA AUTH: sign-in, sign-out, session revocation, role checks and cross-salesperson isolation.
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./helpers');

let base;
let c;

test.before(async () => {
  base = await qa.start();
  c = qa.client(base);
});
test.after(() => qa.stop());

test('AUTH01 valid admin and salesperson sign-in; email works as identifier, any case', async () => {
  const admin = await c.api('POST', '/api/auth/login', { body: { identifier: 'admin', password: qa.ADMIN_PASSWORD } });
  assert.equal(admin.status, 200);
  assert.equal(admin.body.user.role, 'admin');
  assert.ok(!('password_hash' in admin.body.user), 'no password hash in the response');
  const rep = await c.api('POST', '/api/auth/login', { body: { identifier: 'RAHUL@apexindustrial.com', password: qa.SALES_PASSWORD } });
  assert.equal(rep.status, 200);
  assert.equal(rep.body.user.username, 'rahul');
});

test('AUTH02 wrong, unknown, empty, injected and non-text credentials are refused', async () => {
  const cases = [
    [{ identifier: 'admin', password: 'wrong-password' }, 401],
    [{ identifier: 'nobody-here', password: 'x' }, 401],
    [{}, 400],
    [{ identifier: "admin' OR '1'='1", password: "' OR '1'='1" }, 401],
    [{ identifier: 'admin', password: { $ne: 1 } }, 400],
    [{ identifier: 'a'.repeat(300), password: 'x' }, 400],
  ];
  for (const [body, status] of cases) {
    const r = await c.api('POST', '/api/auth/login', { body });
    assert.equal(r.status, status, JSON.stringify(body).slice(0, 60));
    assert.ok(!r.body.token);
  }
});

test('AUTH03 malformed JSON gets a clean 400 without parser internals', async () => {
  const r = await c.api('POST', '/api/auth/login', { body: '{bad json', headers: { 'Content-Type': 'application/json' } });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'Request body is not valid JSON');
});

test('AUTH04 missing, forged and alg:none tokens are refused', async () => {
  assert.equal((await c.api('GET', '/api/auth/me')).status, 401);
  assert.equal((await c.api('GET', '/api/auth/me', { token: 'abc.def.ghi' })).status, 401);
  const none = 'eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJpZCI6MSwicm9sZSI6ImFkbWluIiwianRpIjoieCJ9.';
  assert.equal((await c.api('GET', '/api/auth/me', { token: none })).status, 401);
});

test('AUTH05 logout revokes the token', async () => {
  const token = await c.rep('arjun');
  assert.equal((await c.api('GET', '/api/auth/me', { token })).status, 200);
  assert.equal((await c.api('POST', '/api/auth/logout', { token })).status, 200);
  assert.equal((await c.api('GET', '/api/auth/me', { token })).status, 401);
});

test('AUTH06 salespeople get 403 on every admin endpoint', async () => {
  const token = await c.rep();
  const calls = [
    ['GET', '/api/salespeople'], ['POST', '/api/salespeople'], ['GET', '/api/reports/dashboard'],
    ['GET', '/api/reports/analytics'], ['GET', '/api/reports/export/excel'], ['GET', '/api/enquiries/export/csv'],
    ['GET', '/api/enquiries/export/excel'], ['GET', '/api/channels/status'], ['PUT', '/api/channels/settings'],
    ['POST', '/api/channels/whatsapp/templates/sync'], ['POST', '/api/channels/email/test'], ['POST', '/api/channels/email/poll'],
    ['GET', '/api/channels/email-templates'], ['POST', '/api/channels/email-templates'], ['POST', '/api/products'],
    ['POST', '/api/categories'], ['POST', '/api/exhibitions'], ['PATCH', '/api/enquiries/1/status'],
  ];
  for (const [m, u] of calls) {
    const r = await c.api(m, u, { token, body: m === 'GET' ? undefined : {} });
    assert.equal(r.status, 403, `${m} ${u}`);
  }
});

test('AUTH07 a salesperson cannot read or change another salesperson\'s enquiry', async () => {
  const admin = await c.admin();
  const all = (await c.api('GET', '/api/enquiries', { token: admin })).body.enquiries;
  const other = all.find((e) => e.salesperson_username !== 'rahul');
  assert.ok(other, 'seed data has an enquiry from another rep');
  const token = await c.rep('rahul');
  for (const [m, u, body] of [
    ['GET', `/api/enquiries/${other.id}`], ['PUT', `/api/enquiries/${other.id}`, { notes: 'x' }],
    ['PUT', `/api/enquiries/${other.id}/products`, { products: [{ product_id: 1 }] }],
    ['GET', `/api/enquiries/${other.id}/notes`], ['POST', `/api/enquiries/${other.id}/notes`, { note: 'x' }],
    ['GET', `/api/enquiries/${other.id}/followups`], ['POST', `/api/enquiries/${other.id}/followups`, {}],
  ]) {
    assert.equal((await c.api(m, u, { token, body })).status, 403, `${m} ${u}`);
  }
  const mine = (await c.api('GET', '/api/enquiries?salespersonId=999', { token })).body.enquiries;
  assert.ok(mine.every((e) => e.salesperson_username === 'rahul'), 'list is scoped to the caller');
});

test('AUTH08 a salesperson cannot file an enquiry at an exhibition they are not assigned to', async () => {
  const admin = await c.admin();
  const neha = await c.rep('neha');
  const nehaEx = (await c.api('GET', '/api/auth/me', { token: neha })).body.exhibitions.map((e) => e.id);
  const notHers = (await c.api('GET', '/api/exhibitions', { token: admin })).body.exhibitions
    .find((e) => !nehaEx.includes(e.id) && e.status === 'active');
  if (!notHers) return;
  const r = await c.api('POST', '/api/enquiries', {
    token: neha,
    body: { exhibition_id: notHers.id, company_name: 'X', contact_name: 'Y', mobile: qa.uniqueMobile(), products: [{ product_id: 1 }] },
  });
  assert.equal(r.status, 403);
});

test('AUTH09 deactivated accounts are signed out and cannot sign in', async () => {
  const admin = await c.admin();
  const uname = `qa.deact${Date.now()}`;
  const created = await c.api('POST', '/api/salespeople', {
    token: admin,
    body: { name: 'QA Deactivate', email: `${uname}@example.com`, username: uname, password: 'Deactivate2026' },
  });
  assert.equal(created.status, 201);
  const token = await c.login(uname, 'Deactivate2026');
  await c.api('PATCH', `/api/salespeople/${created.body.salesperson.id}/toggle`, { token: admin });
  assert.equal((await c.api('GET', '/api/auth/me', { token })).status, 401);
  const again = await c.api('POST', '/api/auth/login', { body: { identifier: uname, password: 'Deactivate2026' } });
  assert.equal(again.status, 403);
});

test('AUTH10 change-password enforces the policy and checks the current password', async () => {
  const token = await c.rep('priya');
  const short = await c.api('POST', '/api/auth/change-password', { token, body: { current_password: qa.SALES_PASSWORD, new_password: 'abc1' } });
  assert.equal(short.status, 400);
  const noDigit = await c.api('POST', '/api/auth/change-password', { token, body: { current_password: qa.SALES_PASSWORD, new_password: 'abcdefghijkl' } });
  assert.equal(noDigit.status, 400);
  const wrong = await c.api('POST', '/api/auth/change-password', { token, body: { current_password: 'nope', new_password: 'Abcdefgh1234' } });
  assert.equal(wrong.status, 401);
});
