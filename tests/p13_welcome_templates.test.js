// Welcome-message library: admins keep several WhatsApp welcome templates, one is the default, and
// each exhibition can choose its own. The visitor gets the one chosen for their exhibition.
const fs = require('node:fs');
const path = require('node:path');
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
const welcome = require('../server/utils/welcome');
const email = require('../server/utils/email');
const { startFakeMeta, useFakeMeta, template } = require('./helpers/fakeMeta');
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
  assert.match((await r.json()).error, /WHATSAPP_WABA_ID/);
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

  const fake = await startFakeMeta({
    templates: [
      template('std_welcome', 'Hi {{1}}, thanks from {{2}}.'),
      template('pharma_welcome', 'Dear {{1}}, welcome to {{2}}. {{3}} will call you.'),
    ],
  });
  const restore = useFakeMeta(config, fake);
  await db.run('UPDATE exhibitions SET wa_welcome_enabled = 1');

  let seq = 0;
  const capture = async () => {
    seq += 1;
    const r = await call('POST', '/api/enquiries', rahulToken, {
      exhibition_id: 1, company_name: `Welcome Corp ${seq}`, contact_name: 'Meera Joshi',
      mobile: `98444${String(5500 + seq).padStart(5, '0')}`, whatsapp_consent: true, products: [{ product_id: 1, quantity: 1 }],
    });
    assert.equal(r.status, 201);
    await new Promise((resolve) => setTimeout(resolve, 200));
    return (await r.json()).enquiry.id;
  };

  try {
    assert.equal((await call('POST', '/api/welcome-templates/refresh', adminToken)).status, 200);
    // Exhibition 1 has no choice: the default (Pharma) goes out, with Pharma's own placeholder mapping.
    const first = await capture();
    let sends = fake.sends();
    assert.equal(sends.length, 1);
    assert.equal(sends[0].template.name, 'pharma_welcome');
    const exName = (await db.get('SELECT name FROM exhibitions WHERE id = 1')).name;
    assert.deepEqual(sends[0].template.components[0].parameters.map((p) => p.text), ['Meera Joshi', exName, 'Rahul Sharma']);
    const firstMsg = await db.get('SELECT m.body FROM messages m JOIN enquiries e ON e.wa_message_id = m.id WHERE e.id = ?', [first]);
    assert.equal(firstMsg.body, `Dear Meera Joshi, welcome to ${exName}. Rahul Sharma will call you.`);

    // Exhibition 1 chooses Standard: the next visitor gets Standard.
    await call('PUT', '/api/exhibitions/1', adminToken, { welcome_template_id: std.id });
    await capture();
    sends = fake.sends();
    assert.equal(sends.length, 2);
    assert.equal(sends[1].template.name, 'std_welcome');

    // WhatsApp welcome switched off for exhibition 1: nothing goes out, and the reason is recorded.
    assert.equal((await call('PUT', '/api/exhibitions/1', adminToken, { wa_welcome_enabled: false })).status, 200);
    const off = await capture();
    assert.equal(fake.sends().length, 2, 'no welcome sent while switched off');
    const offRow = await db.get('SELECT wa_status, wa_error FROM enquiries WHERE id = ?', [off]);
    assert.equal(offRow.wa_status, 'skipped');
    assert.match(offRow.wa_error, /switched off for this exhibition/);
    // Back on: the next visitor gets it again.
    assert.equal((await call('PUT', '/api/exhibitions/1', adminToken, { wa_welcome_enabled: true })).status, 200);
    await capture();
    assert.equal(fake.sends().length, 3);
  } finally {
    restore();
    await db.run('UPDATE exhibitions SET wa_welcome_enabled = 1 WHERE id = 1');
    await call('PUT', '/api/exhibitions/1', adminToken, { welcome_template_id: '' });
    await fake.close();
  }
});

test('P13-3b: welcome emails: per-exhibition choice, default fallback, fields filled in', async () => {
  const savedEmail = { ...config.email };
  Object.assign(config.email, { transport: 'json', fromAddress: 'sales@lisco.test' });
  await db.run('UPDATE exhibitions SET email_welcome_enabled = 1');
  try {
    let r = await call('POST', '/api/channels/email-templates', adminToken, { label: 'Pharma mail', subject: 'Welcome {{customer_name}} to {{exhibition_name}}', body: 'Dear {{customer_name}},\n{{salesperson_name}} will call you about {{products}}.' });
    assert.equal(r.status, 201);
    const pharmaMail = (await r.json()).id;
    assert.equal((await call('PUT', '/api/exhibitions/1', adminToken, { email_template_id: 99999 })).status, 400);
    r = await call('PUT', '/api/exhibitions/1', adminToken, { email_template_id: pharmaMail });
    assert.equal(r.status, 200);
    let exs = (await (await call('GET', '/api/exhibitions', adminToken)).json()).exhibitions;
    assert.equal(exs.find((e) => e.id === 1).email_template_label, 'Pharma mail');

    r = await call('POST', '/api/enquiries', rahulToken, {
      exhibition_id: 1, company_name: 'Mail Corp', contact_name: 'Ravi Iyer', mobile: '9844466601', email: 'ravi@mailcorp.test',
      whatsapp_consent: true, products: [{ product_id: 1, quantity: 1 }],
    });
    assert.equal(r.status, 201);
    const id = (await r.json()).enquiry.id;
    await new Promise((resolve) => setTimeout(resolve, 200));
    const exName = (await db.get('SELECT name FROM exhibitions WHERE id = 1')).name;
    const mail = email.recorded.find((m) => m.to === 'ravi@mailcorp.test');
    assert.ok(mail);
    assert.equal(mail.subject, `Welcome Ravi Iyer to ${exName}`);
    assert.match(mail.text, /Rahul Sharma will call you about/);
    const en = await db.get('SELECT email_status FROM enquiries WHERE id = ?', [id]);
    assert.equal(en.email_status, 'sent');
    // The welcome starts an email conversation assigned to the salesperson.
    const conv = await db.get("SELECT * FROM conversations WHERE enquiry_id = ? AND channel = 'email'", [id]);
    assert.ok(conv);

    // Removing the exhibition's choice falls back to the default.
    await call('DELETE', `/api/channels/email-templates/${pharmaMail}`, adminToken);
    exs = (await (await call('GET', '/api/exhibitions', adminToken)).json()).exhibitions;
    assert.equal(exs.find((e) => e.id === 1).email_template_id, null);
  } finally {
    Object.assign(config.email, savedEmail);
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

// Migration 007 only ever runs on SQLite: a PostgreSQL database starts from database/schema.postgres.sql.
test('P13-5: the welcome template chosen before the library existed becomes its default entry', {
  skip: config.dbClient !== 'sqlite' && 'migration 007 is SQLite history; PostgreSQL starts after it',
}, async () => {
  const ctx = { query: db.query, get: db.get, run: db.run, execRaw: db.execRaw, dbClient: 'sqlite' };
  await db.run('UPDATE exhibitions SET welcome_template_id = NULL');
  await db.run('DELETE FROM welcome_templates');
  await welcome.setSetting('chatwoot_welcome_template', 'legacy_welcome');
  await welcome.setSetting('chatwoot_welcome_language', 'en_US');
  await welcome.setSetting('chatwoot_welcome_params', 'customer_name,company_name');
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
