// QA ENQUIRY AND MESSAGING SERVER: API checks (no browser) for the enquiry and messaging fixes that the
// screen tests don't cover: India calendar days in the enquiry filters and exports, the welcome filter,
// the exports' order, columns and words, ids in the address, plain messages, the history in words,
// duplicate warnings that keep other salespeople's visitors private, the WhatsApp number following a
// corrected mobile, the conversation search, counts per channel, who wrote a chat's last message, the
// assignee filter, stale "assigned" alerts, labels kept as typed, welcome template checks and Meta's
// reasons for a failed message.
//
// It runs its own app on a throwaway SQLite database with a fake WhatsApp (Meta) server, so nothing is
// ever sent:
//   NODE_ENV=test node --test tests/qa/enquiries_server.test.js
// The same checks run on PostgreSQL with TEST_DATABASE_URL set to a throwaway database whose name
// contains "test" (it is wiped first):
//   TEST_DATABASE_URL=postgres://user:password@127.0.0.1:5432/lisco_x_test NODE_ENV=test node --test tests/qa/enquiries_server.test.js
process.env.NODE_TEST_CONTEXT = process.env.NODE_TEST_CONTEXT || '1';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const qa = require('./helpers');
const { startFakeMeta, useFakeMeta, template } = require('../helpers/fakeMeta');

const PG_URL = process.env.TEST_DATABASE_URL || '';
let SKIP = false;
if (process.env.QA_BASE_URL) SKIP = 'needs its own app with a fake WhatsApp';
else if (PG_URL && !/test/i.test(new URL(PG_URL).pathname)) SKIP = 'TEST_DATABASE_URL must name a database with "test" in it, because the test wipes it';
const T = { skip: SKIP, timeout: 60000 };

let base; let c; let db; let inbox; let config; let fake; let restoreMeta;
let pgServer = null; let pgBranding = null;
let admin; let rahul; let priya;
const uid = {};
let EX; // the exhibition Rahul and Priya both work at
const RUN = Date.now().toString(36).toUpperCase();
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------
let seq = 0;
const newMobile = () => `97${String(seq += 1).padStart(8, '0')}`;
const digits = (s) => String(s || '').replace(/\D/g, '');

async function startPg() {
  const { Client } = require('pg');
  const pg = new Client({ connectionString: PG_URL });
  await pg.connect();
  try { await pg.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;'); } finally { await pg.end(); }
  process.env.DB_CLIENT = 'postgres';
  process.env.DATABASE_URL = PG_URL;
  process.env.INITIAL_ADMIN_PASSWORD = qa.ADMIN_PASSWORD;
  process.env.INITIAL_SALES_PASSWORD = qa.SALES_PASSWORD;
  pgBranding = fs.mkdtempSync(path.join(os.tmpdir(), `lisco-enq-branding-${process.pid}-`));
  process.env.BRANDING_DIR = pgBranding;
  require('../../server/config').brandingDir = pgBranding;
  const pgDb = require('../../server/db');
  await pgDb.initDb({ seed: true });
  const app = require('../../server/index').createApp();
  await new Promise((resolve) => { pgServer = app.listen(0, resolve); });
  return `http://127.0.0.1:${pgServer.address().port}`;
}

async function stopPg() {
  if (pgServer) await new Promise((resolve) => pgServer.close(resolve));
  await require('../../server/db').closeDb().catch(() => {});
  if (pgBranding) fs.rmSync(pgBranding, { recursive: true, force: true });
}

// Waits until the welcome job of a new enquiry has finished (welcomes are switched off here).
async function settled(id) {
  for (let i = 0; i < 100; i += 1) {
    const row = await db.get('SELECT wa_status, email_status FROM enquiries WHERE id = ?', [id]);
    if (row && row.wa_status !== 'pending' && row.email_status !== 'pending') return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`the welcome of enquiry ${id} never finished`);
}

async function makeEnquiry(token, over = {}) {
  const r = await c.api('POST', '/api/enquiries', {
    token,
    body: { exhibition_id: EX, contact_name: 'Test Visitor', company_name: `Test Co ${RUN}`, mobile: newMobile(), whatsapp_consent: true, products: [{ product_id: 1 }], ...over },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  await settled(r.body.enquiry.id);
  return r.body.enquiry;
}

async function listOf(token, query) {
  const r = await c.api('GET', `/api/enquiries?${new URLSearchParams({ limit: '100', ...query })}`, { token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}
const codesOf = (body) => body.enquiries.map((e) => e.enquiry_code);

async function getEnquiry(id, token = admin) {
  const r = await c.api('GET', `/api/enquiries/${id}`, { token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.enquiry;
}

async function download(url, token = admin) {
  const res = await fetch(base + url, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200, url);
  return Buffer.from(await res.arrayBuffer());
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i += 1; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; } else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; } else if (ch !== '\r') cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

async function csvOf(query) {
  const buf = await download(`/api/enquiries/export/csv?${new URLSearchParams(query)}`);
  return { bom: [...buf.subarray(0, 3)], rows: parseCsv(buf.subarray(3).toString('utf8')) };
}

async function excelOf(query) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await download(`/api/enquiries/export/excel?${new URLSearchParams(query)}`));
  const ws = wb.worksheets[0];
  const values = ws.getSheetValues().filter(Boolean).map((r) => r.slice(1));
  const width = (values[0] || []).length;
  // Empty cells come back as holes: read every row to the header's width.
  const cells = (r) => Array.from({ length: width }, (_, i) => (r[i] === undefined || r[i] === null ? '' : String(r[i])));
  return { autoFilter: ws.autoFilter, header: cells(values[0] || []), rows: values.slice(1).map(cells) };
}

async function conversations(token, query = {}) {
  const r = await c.api('GET', `/api/inbox/conversations?${new URLSearchParams({ status: 'all', tab: 'all', limit: '100', ...query })}`, { token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}
const idsOf = (rows) => rows.map((x) => x.id).sort((a, b) => a - b);
const sorted = (arr) => [...arr].sort((a, b) => a - b);

async function notificationsOf(token) {
  const r = await c.api('GET', '/api/inbox/notifications?limit=100', { token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.notifications;
}

// Messages shown to people: no database field names or log codes.
function assertPlain(message, what) {
  assert.equal(typeof message, 'string', what);
  assert.doesNotMatch(message, /\b[a-z]+_[a-z_]+\b/, `"${message}" shows a field name (${what})`);
  assert.doesNotMatch(message, /SQLITE|syntax|relation|column|bigint|invalid input|constraint/i, `"${message}" shows a database error (${what})`);
}

// ---------------------------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------------------------
const conv = {};

test.before(async () => {
  if (SKIP) return;
  base = PG_URL ? await startPg() : await qa.start();
  c = qa.client(base);
  config = require('../../server/config');
  db = require('../../server/db');
  inbox = require('../../server/utils/inbox');
  fake = await startFakeMeta({
    templates: [
      template('two_blanks', 'Hello {{1}}, thanks for visiting us at {{2}}.'),
      template('no_blanks', 'Hello! Thanks for visiting our stall.'),
      template('pending_tpl', 'Pending {{1}} text', { status: 'PENDING' }),
      template('rejected_tpl', 'Rejected {{1}} text', { status: 'REJECTED' }),
      template('doc_tpl', 'Your quotation {{1}} is attached.', { documentHeader: true }),
      { name: 'img_tpl', language: 'en', status: 'APPROVED', category: 'MARKETING', components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'See our stall {{1}}' }] },
      { name: 'vid_tpl', language: 'en', status: 'APPROVED', category: 'MARKETING', components: [{ type: 'HEADER', format: 'VIDEO' }, { type: 'BODY', text: 'Watch the demo {{1}}' }] },
      template('hindi_only', 'Namaste {{1}}', { language: 'hi' }),
    ],
  });
  restoreMeta = useFakeMeta(config, fake);
  await db.run('UPDATE exhibitions SET wa_welcome_enabled = 0, email_welcome_enabled = 0');

  admin = await c.admin();
  rahul = await c.rep('rahul');
  priya = await c.rep('priya');
  for (const [u, t] of Object.entries({ admin, rahul, priya })) uid[u] = (await c.api('GET', '/api/auth/me', { token: t })).body.user.id;
  EX = await qa.firstActiveExhibitionFor(c, priya);
  assert.ok(EX);

  // Conversations for the messaging checks (none come from enquiries: welcomes are off).
  const make = (o) => inbox.createConversation(o).then((x) => Number(x.id));
  conv.percent = await make({ channel: 'whatsapp', name: 'Percent 100% Pumps', phone: '919700000001', assigneeId: uid.rahul });
  conv.under = await make({ channel: 'whatsapp', name: 'Under_score Ltd', phone: '919700000002', assigneeId: uid.priya });
  conv.bang = await make({ channel: 'whatsapp', name: 'Bang! Industries', phone: '919700000003' });
  conv.plain = await make({ channel: 'whatsapp', name: 'Plain Name', phone: '919700000004', assigneeId: uid.rahul });
  conv.mailA = await make({ channel: 'email', name: 'Email Buyer', email: 'buyer@plain.test', assigneeId: uid.admin });
  conv.mailB = await make({ channel: 'email', name: 'Second Buyer', email: 'second@plain.test', assigneeId: uid.rahul });
  conv.mailC = await make({ channel: 'email', name: 'Third Buyer', email: 'third@plain.test' });
  conv.mailD = await make({ channel: 'email', name: 'Closed Buyer', email: 'closed@plain.test', assigneeId: uid.priya });
  await db.run("UPDATE conversations SET status = 'resolved' WHERE id = ?", [conv.mailD]);
  await db.run("UPDATE conversations SET status = 'pending' WHERE id = ?", [conv.under]);
});

test.after(async () => {
  if (restoreMeta) restoreMeta();
  if (fake) await fake.close();
  if (PG_URL) await stopPg(); else await qa.stop();
});

// ---------------------------------------------------------------------------------------------
// Enquiries
// ---------------------------------------------------------------------------------------------
test('ENQ-S1 Date filters, counts and exports use India days: 01:00 India time on the 18th is the 18th', T, async () => {
  const tag = `IST ${RUN}`;
  const at = {
    early18: '2026-03-17 19:30:00', // 01:00 on the 18th in India
    late18: '2026-03-18 18:29:59', // 23:59:59 on the 18th
    first19: '2026-03-18 18:30:00', // 00:00 on the 19th
    late17: '2026-03-17 18:29:59', // 23:59:59 on the 17th
  };
  const e = {};
  for (const [k, stamp] of Object.entries(at)) {
    e[k] = await makeEnquiry(rahul, { company_name: `${tag} ${k}` });
    await db.run('UPDATE enquiries SET created_at = ? WHERE id = ?', [stamp, e[k].id]);
  }
  const on18 = await listOf(admin, { search: tag, dateFrom: '2026-03-18', dateTo: '2026-03-18' });
  assert.deepEqual(codesOf(on18).sort(), [e.early18.enquiry_code, e.late18.enquiry_code].sort());
  assert.equal(on18.pagination.total, 2, 'the count agrees');
  assert.deepEqual(codesOf(await listOf(admin, { search: tag, dateFrom: '2026-03-19' })), [e.first19.enquiry_code]);
  assert.deepEqual(codesOf(await listOf(admin, { search: tag, dateTo: '2026-03-17' })), [e.late17.enquiry_code]);
  assert.deepEqual(codesOf(await listOf(rahul, { search: tag, dateFrom: '2026-03-18', dateTo: '2026-03-18' })).sort(), codesOf(on18).sort(), 'the same for a salesperson');

  // The exports hold the same visitors and show the time in India.
  const { rows } = await csvOf({ search: tag, dateFrom: '2026-03-18', dateTo: '2026-03-18' });
  const csv = new Map(rows.slice(1).map((r) => [r[0], r]));
  assert.deepEqual([...csv.keys()].sort(), codesOf(on18).sort());
  assert.equal(csv.get(e.early18.enquiry_code)[1], '2026-03-18 01:00');
  assert.equal(csv.get(e.late18.enquiry_code)[1], '2026-03-18 23:59');
  const xl = await excelOf({ search: tag, dateFrom: '2026-03-18', dateTo: '2026-03-18' });
  assert.deepEqual(xl.rows.map((r) => r[0]).sort(), codesOf(on18).sort());

  for (const [query, re] of [[{ dateFrom: '2026-02-30' }, /^The From date is not a real date$/], [{ dateTo: 'soon' }, /^The To date is not a real date$/], [{ dateFrom: '0001-01-01' }, /between the years 1900 and 2999/]]) {
    const r = await c.api('GET', `/api/enquiries?${new URLSearchParams(query)}`, { token: admin });
    assert.equal(r.status, 400, JSON.stringify(query));
    assert.match(r.body.error, re);
  }
});

test('ENQ-S2 The welcome filter goes by each visitor\'s best result: "Not sent" means neither channel got it through', T, async () => {
  const tag = `WEL ${RUN}`;
  const cases = {
    waDelivered: ['delivered', 'skipped'],
    neither: ['skipped', 'skipped'],
    emailSent: ['failed', 'sent'],
    bothFailed: ['failed', 'skipped'],
    never: ['not_sent', ''],
  };
  const e = {};
  for (const [k, [wa, mail]] of Object.entries(cases)) {
    e[k] = (await makeEnquiry(rahul, { company_name: `${tag} ${k}` })).enquiry_code;
    await db.run('UPDATE enquiries SET wa_status = ?, email_status = ? WHERE enquiry_code = ?', [wa, mail, e[k]]);
  }
  const by = async (welcomeStatus) => codesOf(await listOf(admin, { search: tag, welcomeStatus })).sort();
  assert.deepEqual(await by('skipped,not_sent'), [e.neither, e.never].sort(), 'Not sent');
  assert.deepEqual(await by('sent,delivered,read'), [e.waDelivered, e.emailSent].sort(), 'Sent');
  assert.deepEqual(await by('failed'), [e.emailSent, e.bothFailed].sort(), 'Welcome not delivered: a failure on either channel, so it can be sent again');
  assert.deepEqual(await by('pending'), []);
  const all = (await listOf(admin, { search: tag })).pagination.total;
  assert.ok((await by('skipped,not_sent')).length + (await by('sent,delivered,read')).length <= all, '"Sent" and "Not sent" never overlap');
});

test('ENQ-S3 Exports: the list\'s order, filter arrows on every column, the same columns in the CSV, and the screens\' words', T, async () => {
  const tag = `EXP ${RUN}`;
  const charlie = await makeEnquiry(rahul, { company_name: `${tag} Charlie`, scan_method: 'qr' });
  const alphaWa = newMobile();
  const alpha = await makeEnquiry(rahul, { company_name: `${tag} Alpha`, whatsapp_number: `+91 ${alphaWa}` });
  const bravo = await makeEnquiry(rahul, { company_name: `${tag} Bravo` });
  assert.equal((await c.api('PATCH', `/api/enquiries/${bravo.id}/status`, { token: admin, body: { status: 'contacted' } })).status, 200);

  const query = { search: tag, sortBy: 'company_name', sortDir: 'asc' };
  const onScreen = codesOf(await listOf(admin, query));
  assert.deepEqual(onScreen, [alpha.enquiry_code, bravo.enquiry_code, charlie.enquiry_code]);
  const xl = await excelOf(query);
  assert.deepEqual(xl.rows.map((r) => r[0]), onScreen, 'the Excel file is in the order on screen');
  assert.equal(xl.header.length, 17);
  assert.equal(xl.autoFilter, 'A1:Q1', 'every column has a filter arrow');
  const desc = { ...query, sortDir: 'desc' };
  assert.deepEqual((await excelOf(desc)).rows.map((r) => r[0]), [...onScreen].reverse());
  assert.deepEqual((await csvOf(desc)).rows.slice(1).map((r) => r[0]), [...onScreen].reverse());
  // Newest first when no order is given, as on screen.
  assert.deepEqual((await excelOf({ search: tag })).rows.map((r) => r[0]), codesOf(await listOf(admin, { search: tag })));
  // An unknown order is the default order, never an error.
  for (const sortBy of ['constructor', 'password_hash', '__proto__']) {
    assert.deepEqual((await excelOf({ search: tag, sortBy })).rows.map((r) => r[0]), codesOf(await listOf(admin, { search: tag })), sortBy);
  }

  const csv = await csvOf(query);
  assert.deepEqual(csv.bom, [0xef, 0xbb, 0xbf], 'the CSV starts with a UTF-8 byte order mark');
  assert.deepEqual(csv.rows[0], xl.header, 'the CSV has the Excel sheet\'s columns');
  assert.deepEqual(csv.rows.slice(1), xl.rows, 'and the same rows');

  const col = (name) => xl.header.indexOf(name);
  const row = (code) => xl.rows.find((r) => r[0] === code);
  assert.equal(row(alpha.enquiry_code)[col('Mobile / WhatsApp')], `Mobile: ${alpha.mobile} / WhatsApp: +91 ${alphaWa}`);
  assert.equal(row(bravo.enquiry_code)[col('Mobile / WhatsApp')], bravo.mobile, 'one number when the WhatsApp number is the mobile');
  assert.equal(row(charlie.enquiry_code)[col('Scan Method')], 'QR scan');
  assert.equal(row(alpha.enquiry_code)[col('Scan Method')], 'Typed by hand');
  assert.equal(row(bravo.enquiry_code)[col('Lead Status')], 'Contacted');
  assert.equal(row(alpha.enquiry_code)[col('Lead Status')], 'New');
  assert.equal(row(alpha.enquiry_code)[col('WhatsApp welcome')], 'Not sent');
});

test('ENQ-S4 An id in the address that is not a whole number is "Enquiry not found", on every enquiry route', T, async () => {
  const probes = [];
  for (const id of ['abc', '99999999999999999999', '1.5', '0', '-3', '1e3']) {
    probes.push(['GET', `/api/enquiries/${id}`], ['PUT', `/api/enquiries/${id}`, { company_name: 'X' }], ['PUT', `/api/enquiries/${id}/products`, { products: [{ product_id: 1 }] }],
      ['GET', `/api/enquiries/${id}/notes`], ['POST', `/api/enquiries/${id}/notes`, { note: 'Hello' }], ['PATCH', `/api/enquiries/${id}/status`, { status: 'closed' }],
      ['GET', `/api/enquiries/${id}/followups`], ['POST', `/api/enquiries/${id}/followups`, { followup_type: 'call' }]);
  }
  for (const [method, url, body] of probes) {
    const r = await c.api(method, url, { token: admin, body });
    assert.equal(r.status, 404, `${method} ${url}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.error, 'Enquiry not found', `${method} ${url}`);
  }
  for (const [query, message] of [[{ exhibitionId: 'abc' }, 'Choose an exhibition from the list'], [{ exhibitionId: '99999999999999999999' }, 'Choose an exhibition from the list'], [{ salespersonId: '1e20' }, 'Choose a salesperson from the list'], [{ productId: '-1' }, 'Choose a product from the list']]) {
    const r = await c.api('GET', `/api/enquiries?${new URLSearchParams(query)}`, { token: admin });
    assert.deepEqual([r.status, r.body.error], [400, message], JSON.stringify(query));
  }
});

test('ENQ-S5 Messages name the field the way the form does and never show a product id', T, async () => {
  const en = await makeEnquiry(rahul, { company_name: `MSG ${RUN}` });
  const put = [
    [{ company_name: '   ' }, "Company name can't be empty"],
    [{ company_name: 'x'.repeat(200) }, 'Company name is too long (160 characters at most)'],
    [{ contact_name: '' }, "Contact person can't be empty"],
    [{ pincode: '1'.repeat(30) }, 'PIN code is too long (20 characters at most)'],
    [{ notes: 'n'.repeat(2001) }, 'Notes are too long (2000 characters at most)'],
    [{ notes: 5 }, 'Notes must be text'],
    [{ whatsapp_number: 'call me' }, "WhatsApp number can't contain letters"],
    [{ mobile: '12345' }, 'Mobile number needs 7 to 15 digits'],
    [{ email: 'meera@x' }, 'Enter a valid email address'],
    [{ status: 'won' }, 'Choose a status from the list: New, Contacted, Qualified or Closed'],
  ];
  for (const [body, message] of put) {
    const r = await c.api('PUT', `/api/enquiries/${en.id}`, { token: admin, body });
    assert.deepEqual([r.status, r.body.error], [400, message], JSON.stringify(body).slice(0, 60));
    assertPlain(r.body.error, 'PUT');
  }
  const status = await c.api('PATCH', `/api/enquiries/${en.id}/status`, { token: admin, body: { status: 'WON' } });
  assert.deepEqual([status.status, status.body.error], [400, 'Choose a status from the list: New, Contacted, Qualified or Closed']);

  const post = (over) => c.api('POST', '/api/enquiries', { token: rahul, body: { exhibition_id: EX, contact_name: 'P', company_name: 'P Co', mobile: newMobile(), products: [{ product_id: 1 }], ...over } });
  for (const products of [[{ product_id: 987654 }], [{ product_id: 'abc' }], [{ product_id: 2 ** 60 }]]) {
    const r = await post({ products });
    assert.equal(r.status, 400, JSON.stringify(products));
    assert.equal(r.body.error, 'One of the chosen products is no longer in the catalogue. Choose it again.');
  }
  const archived = await db.get('SELECT id, name FROM products WHERE is_active = 1 ORDER BY id DESC LIMIT 1');
  await db.run('UPDATE products SET is_active = 0 WHERE id = ?', [archived.id]);
  try {
    const r = await post({ products: [{ product_id: archived.id }] });
    assert.deepEqual([r.status, r.body.error], [400, `${archived.name} is no longer in the catalogue. Remove it and choose the products again.`]);
  } finally {
    await db.run('UPDATE products SET is_active = 1 WHERE id = ?', [archived.id]);
  }
  for (const [body, message] of [
    [{ company_name: 'x'.repeat(161) }, 'Company name is too long (160 characters at most)'],
    [{ contact_name: '  ' }, "Enter the contact person's name"],
    [{ designation: 7 }, 'Designation must be text'],
    [{ whatsapp_number: '123' }, 'WhatsApp number needs 7 to 15 digits'],
    [{ products: [] }, 'Choose at least one product the visitor is interested in'],
  ]) {
    const r = await post(body);
    assert.deepEqual([r.status, r.body.error], [400, message], JSON.stringify(body).slice(0, 60));
  }
  const products = await c.api('PUT', `/api/enquiries/${en.id}/products`, { token: rahul, body: { products: [{ product_id: 987654 }] } });
  assert.equal(products.status, 400);
  assert.doesNotMatch(products.body.error, /987654|ID/);
  assertPlain(products.body.error, 'products');
});

test('ENQ-S6 The history says in words what happened, including the visitor\'s quotations, newest first', T, async () => {
  const en = await makeEnquiry(rahul, { company_name: `HIS ${RUN}`, mobile: `+91 ${newMobile()}` });
  const fixed = newMobile();
  assert.equal((await c.api('PATCH', `/api/enquiries/${en.id}/status`, { token: admin, body: { status: 'closed' } })).status, 200);
  assert.equal((await c.api('PUT', `/api/enquiries/${en.id}`, { token: rahul, body: { mobile: fixed } })).status, 200);
  assert.equal((await c.api('POST', `/api/enquiries/${en.id}/notes`, { token: rahul, body: { note: 'Wants a demo at the plant' } })).status, 201);
  const day = new Date(Date.now() + 330 * 60000 + 3 * 86400000).toISOString().slice(0, 10);
  const fu = await c.api('POST', `/api/enquiries/${en.id}/followups`, { token: rahul, body: { followup_type: 'call', date: day, time: '10:30', title: 'Call about the price' } });
  assert.equal(fu.status, 201, JSON.stringify(fu.body));
  assert.equal((await c.api('PUT', `/api/enquiries/${en.id}/products`, { token: rahul, body: { products: [{ product_id: 1 }, { product_id: 2, quantity: 3 }] } })).status, 200);
  const doc = await c.api('POST', '/api/documents', {
    token: rahul,
    body: { type: 'quotation', enquiryId: en.id, customer: { name: 'Test Visitor', company: `HIS ${RUN}`, state: 'Maharashtra', phone: `+91${fixed}` }, items: [{ name: 'Centrifugal pump', hsn_code: '8413', quantity: 2, unit_label: 'Nos', unit_price: 10000, discount_pct: 0, gst_rate: 18 }] },
  });
  assert.equal(doc.status, 201, JSON.stringify(doc.body));
  const number = doc.body.document.number;

  const history = (await getEnquiry(en.id)).edit_history;
  const texts = history.map((h) => h.text);
  const [y, m, d] = day.split('-').map(Number);
  const thisYear = new Date(Date.now() + 330 * 60000).getUTCFullYear();
  const product2 = (await db.get('SELECT name FROM products WHERE id = 2')).name;
  for (const want of [
    `Enquiry ${en.enquiry_code} created`,
    'Agreed to receive messages',
    'Status changed from New to Closed',
    `Mobile changed from ${en.mobile} to ${fixed}; WhatsApp number changed from ${en.mobile} to ${fixed} along with the mobile`,
    'Note added: Wants a demo at the plant',
    `Follow-up added: Call on ${d} ${MONTHS[m - 1]}${y === thisYear ? '' : ` ${y}`} at 10:30`,
    `Products changed: added ${product2} (quantity 3)`,
    `Quotation ${number} created`,
  ]) assert.ok(texts.includes(want), `"${want}" is not in the history: ${JSON.stringify(texts, null, 1)}`);
  for (const h of history) {
    assert.equal(typeof h.text, 'string');
    assert.ok(h.text && !h.text.includes(h.action), `a log code in "${h.text}"`);
    assert.doesNotMatch(h.text, /\b[a-z]+_[a-z_]+\b|undefined|null|NaN|\[object/, h.text);
    for (const key of ['action', 'details_json', 'created_at', 'actor_name']) assert.ok(key in h, key);
  }
  const quote = history.find((h) => h.text === `Quotation ${number} created`);
  assert.equal(quote.document_number, number);
  assert.equal(quote.actor_name, 'Rahul Sharma');
  for (let i = 1; i < history.length; i += 1) {
    const [a, b] = [history[i - 1], history[i]];
    assert.ok(a.created_at > b.created_at || (a.created_at === b.created_at && a.id > b.id), 'newest first');
  }
});

test('ENQ-S7 A corrected mobile moves the WhatsApp number only when it was a copy of the old mobile', T, async () => {
  const mob = newMobile();
  // The same number written two ways still counts as a copy.
  const copy = await makeEnquiry(rahul, { mobile: `+91 ${mob.slice(0, 5)} ${mob.slice(5)}`, whatsapp_number: mob });
  const fixed = newMobile();
  let r = await c.api('PUT', `/api/enquiries/${copy.id}`, { token: rahul, body: { mobile: fixed } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.enquiry.mobile, r.body.enquiry.whatsapp_number], [fixed, fixed]);
  // Correcting only the way the mobile is written leaves the WhatsApp number alone.
  r = await c.api('PUT', `/api/enquiries/${copy.id}`, { token: rahul, body: { mobile: `+91 ${fixed}` } });
  assert.deepEqual([r.body.enquiry.mobile, r.body.enquiry.whatsapp_number], [`+91 ${fixed}`, fixed]);

  const own = newMobile();
  const separate = await makeEnquiry(rahul, { whatsapp_number: own });
  r = await c.api('PUT', `/api/enquiries/${separate.id}`, { token: rahul, body: { mobile: newMobile() } });
  assert.equal(r.body.enquiry.whatsapp_number, own, 'a separate WhatsApp number stays');

  const sent = await makeEnquiry(rahul);
  const wa = newMobile();
  r = await c.api('PUT', `/api/enquiries/${sent.id}`, { token: rahul, body: { mobile: newMobile(), whatsapp_number: wa } });
  assert.equal(r.body.enquiry.whatsapp_number, wa, 'a WhatsApp number sent with the change wins');

  const nothing = await c.api('PUT', `/api/enquiries/${sent.id}`, { token: rahul, body: { company_name: sent.company_name } });
  assert.equal(nothing.status, 200);
  const updates = (await getEnquiry(sent.id)).edit_history.filter((h) => h.action === 'enquiry.update');
  assert.equal(updates.length, 1, 'saving without a change adds nothing to the history');
});

test('ENQ-S8 Duplicate warnings show another salesperson\'s visitor only as its code', T, async () => {
  const mob = newMobile();
  const mail = `dup${RUN.toLowerCase()}@visitor.test`;
  const theirs = await makeEnquiry(priya, { contact_name: 'Private Person', company_name: 'Secret Works', mobile: mob, email: mail });
  const probe = (token, over) => c.api('POST', '/api/enquiries', { token, body: { exhibition_id: EX, contact_name: 'Probe', company_name: 'Probe Co', mobile: newMobile(), products: [{ product_id: 1 }], ...over } });

  for (const over of [{ mobile: mob }, { email: mail.toUpperCase() }]) {
    const r = await probe(rahul, over);
    assert.equal(r.status, 409);
    assert.equal(r.body.requiresConfirmation, true);
    assert.deepEqual(r.body.duplicate, { enquiry_code: theirs.enquiry_code, registered_by_other: true });
    assert.match(r.body.error, new RegExp(`already registered at this exhibition by another salesperson \\(${theirs.enquiry_code}\\)`));
    assert.doesNotMatch(r.body.error, /Private Person|Secret Works|@/);
  }
  for (const token of [admin, priya]) {
    const r = await probe(token, { mobile: mob });
    assert.equal(r.status, 409);
    assert.deepEqual([r.body.duplicate.id, r.body.duplicate.contact_name, r.body.duplicate.company_name, r.body.duplicate.email], [theirs.id, 'Private Person', 'Secret Works', mail]);
    assert.match(r.body.error, /^A visitor with the same mobile number is already registered at this exhibition \(/);
  }
  // Rahul's own visitor with the same number comes first for him, with its details.
  const mine = await makeEnquiry(rahul, { contact_name: 'Own Visitor', mobile: mob, confirm_duplicate: true });
  const again = await probe(rahul, { mobile: mob });
  assert.deepEqual([again.body.duplicate.id, again.body.duplicate.contact_name], [mine.id, 'Own Visitor']);

  // The enquiry's possible duplicates: the same rule.
  assert.deepEqual((await getEnquiry(mine.id, rahul)).duplicates, [{ enquiry_code: theirs.enquiry_code, registered_by_other: true }]);
  const forAdmin = (await getEnquiry(mine.id, admin)).duplicates;
  assert.deepEqual(forAdmin.map((x) => [x.id, x.contact_name]), [[theirs.id, 'Private Person']]);
  assert.deepEqual((await getEnquiry(theirs.id, priya)).duplicates, [{ enquiry_code: mine.enquiry_code, registered_by_other: true }]);
});

// ---------------------------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------------------------
test('ENQ-S9 Conversation search finds %, _ and ! literally; names, case and phone numbers still work', T, async () => {
  const find = async (q, token = admin) => idsOf((await conversations(token, { q })).conversations);
  assert.deepEqual(await find('%'), [conv.percent]);
  assert.deepEqual(await find('100%'), [conv.percent]);
  assert.deepEqual(await find('_'), [conv.under]);
  assert.deepEqual(await find('!'), [conv.bang]);
  assert.deepEqual(await find('%_'), []);
  assert.deepEqual(await find('PLAIN NAME'), [conv.plain]);
  assert.deepEqual(await find('plain.test'), sorted([conv.mailA, conv.mailB, conv.mailC, conv.mailD]));
  assert.deepEqual(await find('+91 97000 00002'), [conv.under]);
  assert.deepEqual(await find('097000-00003'), [conv.bang]);
  assert.deepEqual(await find('%', rahul), [conv.percent], 'within the salesperson\'s own chats');
  assert.deepEqual(await find('_', rahul), []);
});

test('ENQ-S10 Open counts per channel follow the same rules as the lists', T, async () => {
  for (const [token, isAdmin] of [[admin, true], [rahul, false], [priya, false]]) {
    const r = await c.api('GET', '/api/inbox/summary', { token });
    assert.equal(r.status, 200);
    const s = r.body;
    for (const channel of ['whatsapp', 'email']) {
      for (const tab of ['mine', 'unassigned', 'all']) {
        const n = (await conversations(token, { channel, status: 'open', tab })).conversations.length;
        const want = !isAdmin && tab === 'unassigned' ? 0 : n;
        assert.equal(s.openByChannel[channel][tab], want, `${channel} ${tab}`);
      }
    }
    for (const tab of ['mine', 'unassigned', 'all']) assert.equal(s.open[tab], s.openByChannel.whatsapp[tab] + s.openByChannel.email[tab], `open.${tab}`);
  }
  const s = (await c.api('GET', '/api/inbox/summary', { token: admin })).body;
  assert.notDeepEqual(s.openByChannel.whatsapp, s.openByChannel.email, 'the two channels are counted apart');
});

test('ENQ-S11 Each chat says who wrote its latest message (a team member, an automatic message or the visitor) and whether it failed', T, async () => {
  const add = (o) => inbox.addMessage({ conversationId: conv.plain, kind: 'text', status: 'sent', ...o });
  const item = async () => {
    const fromList = (await conversations(admin)).conversations.find((x) => x.id === conv.plain);
    const fromDetail = (await c.api('GET', `/api/inbox/conversations/${conv.plain}`, { token: admin })).body.conversation;
    const pick = (x) => ({ lastAuthorId: x.lastAuthorId, lastAuthorName: x.lastAuthorName, lastAuto: x.lastAuto, lastFailed: x.lastFailed });
    assert.deepEqual(pick(fromDetail), pick(fromList), 'the chat itself says the same');
    return pick(fromList);
  };
  await add({ direction: 'in', body: 'Is the pump in stock', status: 'received' });
  assert.deepEqual(await item(), { lastAuthorId: null, lastAuthorName: null, lastAuto: false, lastFailed: false });
  await add({ direction: 'out', body: 'Yes it is', senderUserId: uid.rahul });
  assert.deepEqual(await item(), { lastAuthorId: uid.rahul, lastAuthorName: 'Rahul Sharma', lastAuto: false, lastFailed: false });
  await add({ direction: 'out', isPrivate: true, body: 'Call him tomorrow', senderUserId: uid.admin });
  assert.deepEqual(await item(), { lastAuthorId: uid.rahul, lastAuthorName: 'Rahul Sharma', lastAuto: false, lastFailed: false }, 'a private note is not the latest message');
  await add({ direction: 'out', body: 'Thanks for visiting our stall', senderUserId: null });
  assert.deepEqual(await item(), { lastAuthorId: null, lastAuthorName: null, lastAuto: true, lastFailed: false });
  await add({ direction: 'out', body: 'Here is the price list', senderUserId: uid.admin, status: 'failed', error: 'Message undeliverable (code 131026)' });
  assert.deepEqual(await item(), { lastAuthorId: uid.admin, lastAuthorName: 'Vikram Mehta', lastAuto: false, lastFailed: true });
  const fresh = (await conversations(admin)).conversations.find((x) => x.id === conv.bang);
  assert.deepEqual([fresh.lastAuthorId, fresh.lastAuthorName, fresh.lastAuto, fresh.lastFailed], [null, null, false, false], 'a chat with no messages yet');

  // One query for the whole page, not one per conversation.
  const counted = async (limit) => {
    const original = db.query;
    let n = 0;
    db.query = (sql, ...rest) => {
      if (/\bFROM (messages|conversation_labels|conversations)\b/.test(String(sql))) n += 1;
      return original.call(db, sql, ...rest);
    };
    try { await conversations(admin, { limit: String(limit) }); } finally { db.query = original; }
    return n;
  };
  assert.equal(await counted(100), await counted(1));
});

test('ENQ-S12 Admins can list one team member\'s chats or nobody\'s; salespeople keep their own list', T, async () => {
  const all = (await conversations(admin)).conversations;
  let r = await conversations(admin, { assignee: String(uid.rahul) });
  assert.equal(r.assignee, uid.rahul);
  assert.deepEqual(idsOf(r.conversations), idsOf(all.filter((x) => x.assignee && x.assignee.id === uid.rahul)));
  r = await conversations(admin, { assignee: 'none' });
  assert.equal(r.assignee, 'none');
  assert.deepEqual(idsOf(r.conversations), idsOf(all.filter((x) => !x.assignee)));
  assert.ok(r.conversations.length > 0);
  r = await conversations(admin, { assignee: String(uid.priya), channel: 'email', status: 'open' });
  assert.deepEqual(idsOf(r.conversations), [], 'combined with the other filters');
  for (const bad of ['abc', '99999999', '1.5', '-2', '99999999999999999999']) {
    const res = await c.api('GET', `/api/inbox/conversations?assignee=${bad}`, { token: admin });
    assert.deepEqual([res.status, res.body.error], [400, 'Choose a team member from the list, or "Unassigned"'], bad);
  }
  const own = idsOf((await conversations(rahul)).conversations);
  assert.deepEqual(idsOf((await conversations(rahul, { assignee: String(uid.priya) })).conversations), own, 'ignored for a salesperson');
  assert.deepEqual(idsOf((await conversations(rahul, { assignee: 'none' })).conversations), own);
  assert.equal((await c.api('GET', '/api/inbox/conversations?assignee=abc', { token: rahul })).status, 200);
});

test('ENQ-S13 Reassigning or unassigning a chat marks the previous owner\'s alerts about it as read', T, async () => {
  const pick = async (token, convId) => (await notificationsOf(token)).filter((n) => n.conversationId === convId);
  const patch = (assigneeId) => c.api('PATCH', `/api/inbox/conversations/${conv.bang}`, { token: admin, body: { assigneeId } });
  assert.equal((await patch(uid.rahul)).status, 200);
  let rahulAlerts = await pick(rahul, conv.bang);
  assert.deepEqual(rahulAlerts.map((n) => [n.type, n.read]), [['assigned', false]]);
  const fresh = await inbox.getConversation(conv.bang);
  await inbox.notify([uid.rahul], 'mention', fresh, null, 'Vikram mentioned you in a note');

  assert.equal((await patch(uid.priya)).status, 200);
  assert.deepEqual(await pick(rahul, conv.bang), [], 'the bell no longer lists alerts about a chat Rahul cannot open');
  const stored = (userId) => db.query('SELECT read_at FROM notifications WHERE user_id = ? AND conversation_id = ?', [userId, conv.bang]);
  rahulAlerts = await stored(uid.rahul);
  assert.ok(rahulAlerts.length >= 2 && rahulAlerts.every((n) => n.read_at), `Rahul's alerts are marked read: ${JSON.stringify(rahulAlerts)}`);
  assert.deepEqual((await pick(priya, conv.bang)).map((n) => [n.type, n.read]), [['assigned', false]]);

  assert.equal((await patch(null)).status, 200);
  assert.deepEqual(await pick(priya, conv.bang), [], 'unassigned: Priya can no longer open it');
  assert.ok((await stored(uid.priya)).every((n) => n.read_at), 'unassigning marks them read too');

  // An admin can still open the chat, so only the "assigned you" alert goes.
  await db.run('UPDATE conversations SET assignee_id = ? WHERE id = ?', [uid.admin, conv.bang]);
  const asAdmin = await inbox.getConversation(conv.bang);
  await inbox.notify([uid.admin], 'assigned', asAdmin, null, 'You were assigned the chat');
  await inbox.notify([uid.admin], 'mention', asAdmin, null, 'Rahul mentioned you in a note');
  assert.equal((await patch(uid.rahul)).status, 200);
  const adminAlerts = await pick(admin, conv.bang);
  assert.deepEqual(adminAlerts.filter((n) => !n.read).map((n) => n.type), ['mention']);
});

test('ENQ-S14 Labels keep their name as typed and stay unique whatever the capitals or spaces', T, async () => {
  const labels = async () => (await c.api('GET', '/api/inbox/labels', { token: admin })).body.labels;
  let r = await c.api('POST', '/api/inbox/labels', { token: admin, body: { name: '  Site   Visit ', color: '#1F6FEB' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const site = (await labels()).find((l) => l.name === 'Site Visit');
  assert.ok(site, 'kept as typed (spaces tidied)');
  for (const name of ['site visit', 'SITE-VISIT', 'Site  visit']) {
    r = await c.api('POST', '/api/inbox/labels', { token: admin, body: { name } });
    assert.deepEqual([r.status, r.body.error], [409, 'That label already exists'], name);
  }
  r = await c.api('POST', '/api/inbox/labels', { token: admin, body: { name: 'Hot Lead 2026' } });
  assert.equal(r.status, 201);
  const hot = (await labels()).find((l) => l.name === 'Hot Lead 2026');
  r = await c.api('PUT', `/api/inbox/labels/${hot.id}`, { token: admin, body: { name: 'site-visit', color: '#B3261E' } });
  assert.deepEqual([r.status, r.body.error], [409, 'That label already exists'], 'renaming onto another label');
  r = await c.api('PUT', `/api/inbox/labels/${site.id}`, { token: admin, body: { name: 'SITE VISIT', color: '#B3261E' } });
  assert.equal(r.status, 200, 'a label can change its own capitals');
  assert.ok((await labels()).some((l) => l.id === site.id && l.name === 'SITE VISIT' && l.color === '#B3261E'));
  r = await c.api('POST', '/api/inbox/labels', { token: admin, body: { name: 'Price?' } });
  assert.deepEqual([r.status, r.body.error], [400, 'A label name can only have letters, numbers, spaces, - and _']);
  for (const id of ['abc', '99999999', '99999999999999999999']) {
    r = await c.api('PUT', `/api/inbox/labels/${id}`, { token: admin, body: { name: 'Anything' } });
    assert.deepEqual([r.status, r.body.error], [404, 'Label not found'], id);
  }
  // Chats show the label as typed and are found by it.
  assert.equal((await c.api('PATCH', `/api/inbox/conversations/${conv.percent}`, { token: admin, body: { labelIds: [site.id] } })).status, 200);
  const listed = await conversations(admin, { label: String(site.id) });
  assert.deepEqual(idsOf(listed.conversations), [conv.percent]);
  assert.deepEqual(listed.conversations[0].labels.map((l) => l.name), ['SITE VISIT']);
});

test('ENQ-S15 A welcome message can only use an approved template without a media header, with one field per blank', T, async () => {
  const sync = await c.api('POST', '/api/channels/whatsapp/templates/sync', { token: admin });
  assert.equal(sync.status, 200, JSON.stringify(sync.body));
  const problems = Object.fromEntries(sync.body.templates.map((t) => [t.name, t.welcomeProblem]));
  assert.equal(problems.two_blanks, '');
  assert.match(problems.doc_tpl, /needs a document/);

  const post = (templateName, params, language) => c.api('POST', '/api/welcome-templates', { token: admin, body: { label: `Welcome ${templateName}`, templateName, params, language } });
  const refused = [
    ['two_blanks', ['customer_name'], 'Template "two_blanks" has 2 blanks, so choose 2 fields to fill them (you chose 1).'],
    ['no_blanks', ['customer_name'], 'Template "no_blanks" has no blanks, so choose no fields (you chose 1).'],
    ['pending_tpl', ['customer_name'], 'Template "pending_tpl" is still waiting for Meta\'s approval, so WhatsApp will not send it.'],
    ['rejected_tpl', ['customer_name'], 'Template "rejected_tpl" was rejected by Meta, so WhatsApp will not send it.'],
    ['doc_tpl', ['customer_name'], 'Template "doc_tpl" needs a document with every message, so it can\'t be a welcome message.'],
    ['img_tpl', ['customer_name'], 'Template "img_tpl" needs a picture with every message, so it can\'t be a welcome message.'],
    ['vid_tpl', ['customer_name'], 'Template "vid_tpl" needs a video with every message, so it can\'t be a welcome message.'],
    ['nope_tpl', [], 'Meta has no template called "nope_tpl". Check the name, or click "Refresh from Meta" if it was just made.'],
    ['hindi_only', ['customer_name'], 'Template "hindi_only" is at Meta in hi, not in en. Choose that language.'],
  ];
  for (const [name, params, message] of refused) {
    const r = await post(name, params);
    assert.deepEqual([r.status, r.body.error], [400, message], name);
  }
  assert.equal((await post('hindi_only', ['customer_name'], 'hi')).status, 201, 'in its own language');
  const ok = await post('two_blanks', ['customer_name', 'exhibition_name']);
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const id = ok.body.id;
  const put = (body) => c.api('PUT', `/api/welcome-templates/${id}`, { token: admin, body });
  let r = await put({ templateName: 'img_tpl', params: ['customer_name'] });
  assert.deepEqual([r.status, r.body.error], [400, 'Template "img_tpl" needs a picture with every message, so it can\'t be a welcome message.']);
  r = await put({ params: ['customer_name'] });
  assert.deepEqual([r.status, r.body.error], [400, 'Template "two_blanks" has 2 blanks, so choose 2 fields to fill them (you chose 1).']);
  r = await put({ params: ['customer_name', 'not_a_field'] });
  assert.deepEqual([r.status, r.body.error], [400, 'Choose each field from the list of visitor details']);
  assert.equal((await put({ label: 'Renamed welcome' })).status, 200);
  for (const bad of ['abc', '99999999999999999999']) {
    r = await c.api('PUT', `/api/welcome-templates/${bad}`, { token: admin, body: { label: 'X' } });
    assert.deepEqual([r.status, r.body.error], [404, 'Welcome message not found'], bad);
    r = await c.api('DELETE', `/api/welcome-templates/${bad}`, { token: admin });
    assert.equal(r.status, 404, bad);
  }
});

test('ENQ-S16 Meta\'s reason for a failure reads as words: title, message and details, each once, then the code', T, async () => {
  const { describeMetaError } = require('../../server/utils/whatsapp');
  assert.equal(describeMetaError({ code: 131026, title: 'Message undeliverable' }, ''), 'Message undeliverable (code 131026)');
  assert.equal(
    describeMetaError({ code: 131047, title: 'Re-engagement message', message: 'Re-engagement message', error_data: { details: 'More than 24 hours have passed since the recipient last replied to the sender number.' } }, ''),
    'Re-engagement message: More than 24 hours have passed since the recipient last replied to the sender number. (code 131047)'
  );
  assert.equal(
    describeMetaError({ code: 131030, message: '(#131030) Recipient phone number not in allowed list', error_data: { details: 'Recipient phone number not in allowed list: Add recipient phone number to recipient list and try again.' } }, 400),
    'Recipient phone number not in allowed list: Add recipient phone number to recipient list and try again. (code 131030)'
  );
  assert.equal(describeMetaError({ code: 100, error_user_title: 'Invalid parameter', error_user_msg: 'The number is not a WhatsApp number.', message: 'Invalid parameter' }, 400), 'Invalid parameter: The number is not a WhatsApp number. (code 100)');
  assert.equal(describeMetaError({}, 400), 'WhatsApp refused the request without saying why (error 400)');
  assert.equal(describeMetaError(null, ''), 'WhatsApp did not say why');
  assert.equal(describeMetaError({ code: 131026 }, ''), 'WhatsApp did not say why (code 131026)');
  for (const e of [{ code: 1, title: '' }, { code: 2, message: '  ' }, { title: 'Spam rate limit hit', code: 131048 }]) {
    const s = describeMetaError(e, '');
    assert.doesNotMatch(s, / {2}|WhatsApp answered|\(\s*\)|: \(/, s);
  }

  // Through the webhook: a failed status with no reason at all still says something.
  const { signWebhook } = require('../helpers/fakeMeta');
  const msgId = await inbox.addMessage({ conversationId: conv.percent, direction: 'out', kind: 'text', body: 'Price list attached', status: 'sent', senderUserId: uid.rahul, externalId: `wamid.ENQS16-${RUN}` });
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { statuses: [{ id: `wamid.ENQS16-${RUN}`, status: 'failed' }] } }] }] });
  const res = await fetch(`${base}/api/whatsapp/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': signWebhook(config.whatsapp.appSecret, body) }, body });
  assert.equal(res.status, 200);
  let row;
  for (let i = 0; i < 50 && !(row && row.status === 'failed'); i += 1) {
    row = await db.get('SELECT status, error FROM messages WHERE id = ?', [msgId]);
    if (row.status !== 'failed') await new Promise((r) => setTimeout(r, 20));
  }
  assert.deepEqual([row.status, row.error], ['failed', 'WhatsApp did not say why']);
});
