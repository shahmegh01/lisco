// Welcome-message library: admins keep several WhatsApp welcome templates, one is the default, and
// each exhibition can choose its own. The visitor gets the one chosen for their exhibition.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const test = require('node:test');
const assert = require('node:assert/strict');

const testDbPath = path.join(__dirname, '..', 'data', `p13-test-${Date.now()}.db`);
process.env.SQLITE_PATH = testDbPath;
process.env.DB_CLIENT = 'sqlite';
process.env.INITIAL_ADMIN_PASSWORD = 'admin123';
process.env.INITIAL_SALES_PASSWORD = 'sales123';
process.env.PORT = '0';

const db = require('../server/db');
const config = require('../server/config');
const { createApp } = require('../server/index');
const chatwoot = require('../server/utils/chatwoot');
const { numberPlaceholders } = require('../server/routes/welcomeTemplates');
const migration007 = require('../server/migrations/007_welcome_templates');

let server;
let baseUrl;
let adminToken;
let rahulToken;

const call = (method, url, token, body) => fetch(`${baseUrl}${url}`, {
  method,
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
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
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.closeDb();
  if (fs.existsSync(testDbPath)) {
    try { fs.unlinkSync(testDbPath); } catch {}
  }
});

test('P13-1: the library is admin-only, validates fields, and always keeps exactly one default', async () => {
  assert.equal((await call('GET', '/api/welcome-templates', rahulToken)).status, 403);
  assert.equal((await call('POST', '/api/welcome-templates', rahulToken, { label: 'x', templateName: 'y' })).status, 403);

  let r = await call('POST', '/api/welcome-templates', adminToken, { label: 'Bad', templateName: 't', params: ['password'] });
  assert.equal(r.status, 400);
  r = await call('POST', '/api/welcome-templates', adminToken, { label: '', templateName: 't' });
  assert.equal(r.status, 400);

  // The first entry becomes the default even when not asked.
  r = await call('POST', '/api/welcome-templates', adminToken, { label: 'Standard', templateName: 'std_welcome', language: 'en', params: ['customer_name', 'company_name'] });
  assert.equal(r.status, 201);
  const std = (await r.json()).id;
  r = await call('POST', '/api/welcome-templates', adminToken, { label: 'Pharma', templateName: 'pharma_welcome', language: 'en', params: ['customer_name', 'exhibition_name', 'salesperson_name'] });
  const pharma = (await r.json()).id;

  let list = (await (await call('GET', '/api/welcome-templates', adminToken)).json()).templates;
  assert.deepEqual(list.filter((w) => w.isDefault).map((w) => w.id), [std]);
  assert.deepEqual(list.find((w) => w.id === pharma).params, ['customer_name', 'exhibition_name', 'salesperson_name']);

  r = await call('PUT', `/api/welcome-templates/${pharma}`, adminToken, { isDefault: true });
  list = (await r.json()).templates;
  assert.deepEqual(list.filter((w) => w.isDefault).map((w) => w.id), [pharma]);

  // Removing the default hands it to the remaining entry.
  const tmp = (await (await call('POST', '/api/welcome-templates', adminToken, { label: 'Temp', templateName: 'tmp', isDefault: true })).json()).id;
  list = (await (await call('DELETE', `/api/welcome-templates/${tmp}`, adminToken)).json()).templates;
  assert.deepEqual(list.filter((w) => w.isDefault).map((w) => w.id), [std]);
  assert.equal(list.length, 2);

  // Without Meta credentials, writing a new template in LISCO is refused clearly.
  r = await call('POST', '/api/welcome-templates/meta', adminToken, { label: 'New', body: 'Hello {{customer_name}}, welcome.' });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /META_ACCESS_TOKEN/);
});

test('P13-2: exhibitions store their welcome message; an unknown one is refused; removing it falls back to default', async () => {
  const list = (await (await call('GET', '/api/welcome-templates', adminToken)).json()).templates;
  const std = list.find((w) => w.label === 'Standard');

  let r = await call('PUT', '/api/exhibitions/1', adminToken, { welcome_template_id: 99999 });
  assert.equal(r.status, 400);
  r = await call('PUT', '/api/exhibitions/1', adminToken, { welcome_template_id: std.id });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).exhibition.welcome_template_id, std.id);

  let exs = (await (await call('GET', '/api/exhibitions', adminToken)).json()).exhibitions;
  assert.equal(exs.find((e) => e.id === 1).welcome_template_label, 'Standard');

  // An update that does not mention it leaves it alone.
  r = await call('PUT', '/api/exhibitions/1', adminToken, { hall_stall: 'Hall 2' });
  assert.equal((await r.json()).exhibition.welcome_template_id, std.id);

  r = await call('POST', '/api/exhibitions', adminToken, { name: 'Temp Expo', venue: 'Pune', start_date: '2026-12-01', end_date: '2026-12-03', welcome_template_id: std.id });
  assert.equal(r.status, 201);
  const tempEx = (await r.json()).exhibition.id;
  const tmp = (await (await call('POST', '/api/welcome-templates', adminToken, { label: 'Short lived', templateName: 'short' })).json()).id;
  await call('PUT', `/api/exhibitions/${tempEx}`, adminToken, { welcome_template_id: tmp });
  await call('DELETE', `/api/welcome-templates/${tmp}`, adminToken);
  exs = (await (await call('GET', '/api/exhibitions', adminToken)).json()).exhibitions;
  assert.equal(exs.find((e) => e.id === tempEx).welcome_template_id, null);

  // '' means "use the default".
  r = await call('PUT', '/api/exhibitions/1', adminToken, { welcome_template_id: '' });
  assert.equal((await r.json()).exhibition.welcome_template_id, null);
});

test('P13-3: a visitor gets the welcome chosen for their exhibition, else the default', async () => {
  const list = (await (await call('GET', '/api/welcome-templates', adminToken)).json()).templates;
  const std = list.find((w) => w.label === 'Standard');
  const pharma = list.find((w) => w.label === 'Pharma');
  await call('PUT', `/api/welcome-templates/${pharma.id}`, adminToken, { isDefault: true });

  const conversations = [];
  const fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      const p = req.url.replace('/api/v1/accounts/1', '');
      if (p.startsWith('/contacts/search')) return send(200, { payload: [] });
      if (req.method === 'POST' && p === '/contacts') return send(200, { payload: { contact: { id: 601 } } });
      if (p.startsWith('/contacts/')) return send(200, { payload: [] });
      if (p === '/inboxes/9') {
        return send(200, {
          id: 9,
          message_templates: [
            { name: 'std_welcome', language: 'en', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Hi {{1}}, thanks from {{2}}.' }] },
            { name: 'pharma_welcome', language: 'en', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Dear {{1}}, welcome to {{2}}. {{3}} will call you.' }] },
          ],
        });
      }
      if (req.method === 'POST' && p === '/conversations') { conversations.push(JSON.parse(body)); return send(200, { id: 900 + conversations.length }); }
      return send(404, { error: 'not found' });
    });
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const saved = config.chatwoot;
  config.chatwoot = { ...saved, url: `http://127.0.0.1:${fake.address().port}`, platformToken: 'platform-fake' };
  await chatwoot.setSetting('chatwoot_account_id', '1');
  await chatwoot.setSetting('chatwoot_api_token', 'fake-token');
  await chatwoot.setSetting('chatwoot_whatsapp_inbox_id', '9');
  await chatwoot.setSetting('chatwoot_auto_send', 'true');
  await db.run("UPDATE users SET chatwoot_user_id = 31 WHERE username = 'rahul'");

  let seq = 0;
  const capture = async () => {
    seq += 1;
    const r = await call('POST', '/api/enquiries', rahulToken, {
      exhibition_id: 1, company_name: `Welcome Corp ${seq}`, contact_name: 'Meera Joshi',
      mobile: `98444${String(5500 + seq).padStart(5, '0')}`, whatsapp_consent: true, products: [{ product_id: 1, quantity: 1 }],
    });
    assert.equal(r.status, 201);
    await new Promise((resolve) => setTimeout(resolve, 200));
  };

  try {
    // Exhibition 1 has no choice: the default (Pharma) goes out, with Pharma's own placeholder mapping.
    await capture();
    assert.equal(conversations.length, 1);
    assert.equal(conversations[0].message.template_params.name, 'pharma_welcome');
    const exName = (await db.get('SELECT name FROM exhibitions WHERE id = 1')).name;
    assert.deepEqual(conversations[0].message.template_params.processed_params.body, { 1: 'Meera Joshi', 2: exName, 3: 'Rahul Sharma' });
    assert.equal(conversations[0].message.content, `Dear Meera Joshi, welcome to ${exName}. Rahul Sharma will call you.`);

    // Exhibition 1 chooses Standard: the next visitor gets Standard.
    await call('PUT', '/api/exhibitions/1', adminToken, { welcome_template_id: std.id });
    await capture();
    assert.equal(conversations.length, 2);
    assert.equal(conversations[1].message.template_params.name, 'std_welcome');
    assert.equal(conversations[1].message.content.startsWith('Hi Meera Joshi, thanks from '), true);
  } finally {
    config.chatwoot = saved;
    await chatwoot.setSetting('chatwoot_api_token', '');
    await chatwoot.setSetting('chatwoot_account_id', '');
    await call('PUT', '/api/exhibitions/1', adminToken, { welcome_template_id: '' });
    await new Promise((r) => fake.close(r));
  }
});

test('P13-4: placeholders written by name become Meta\'s numbered form; bad bodies are refused', () => {
  const out = numberPlaceholders('Hello {{customer_name}}, thanks for visiting {{ company_name }} at {{exhibition_name}}.');
  assert.equal(out.numbered, 'Hello {{1}}, thanks for visiting {{2}} at {{3}}.');
  assert.deepEqual(out.params, ['customer_name', 'company_name', 'exhibition_name']);
  assert.throws(() => numberPlaceholders('Hello {{password}} there'), /Unknown placeholder/);
  assert.throws(() => numberPlaceholders('{{customer_name}}, welcome'), /starts or ends/);
  assert.throws(() => numberPlaceholders('Hi {{1}} there'), /field buttons/);
});

test('P13-5: the welcome template chosen before the library existed becomes its default entry', async () => {
  const ctx = { query: db.query, get: db.get, run: db.run, execRaw: db.execRaw, dbClient: 'sqlite' };
  await db.run('UPDATE exhibitions SET welcome_template_id = NULL');
  await db.run('DELETE FROM welcome_templates');
  await chatwoot.setSetting('chatwoot_welcome_template', 'legacy_welcome');
  await chatwoot.setSetting('chatwoot_welcome_language', 'en_US');
  await chatwoot.setSetting('chatwoot_welcome_params', 'customer_name,company_name');
  await migration007.up(ctx);
  const rows = await db.query('SELECT * FROM welcome_templates');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].template_name, 'legacy_welcome');
  assert.equal(rows[0].language, 'en_US');
  assert.equal(rows[0].params, 'customer_name,company_name');
  assert.equal(Number(rows[0].is_default), 1);
  // Running it again adds nothing.
  await migration007.up(ctx);
  assert.equal((await db.query('SELECT * FROM welcome_templates')).length, 1);
});
