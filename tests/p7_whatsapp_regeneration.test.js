// Editing an enquiry rewrites its WhatsApp message, and the text that was actually sent is kept.
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const testDbPath = path.join(__dirname, '..', 'data', `p7-test-${Date.now()}.db`);
process.env.SQLITE_PATH = testDbPath;
process.env.DB_CLIENT = 'sqlite';
process.env.INITIAL_ADMIN_PASSWORD = 'admin123';
process.env.INITIAL_SALES_PASSWORD = 'sales123';
process.env.PORT = '0';

const db = require('../server/db');
const { createApp } = require('../server/index');

let server;
let baseUrl;
let adminToken;
let rahulToken;
let enquiryId;
let products;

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
  products = (await (await fetch(`${baseUrl}/api/products`, { headers: { Authorization: `Bearer ${rahulToken}` } })).json()).products.filter((p) => p.is_active);

  const created = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      exhibition_id: 1,
      company_name: 'Message Rewrite Co',
      contact_name: 'Rohit Desai',
      mobile: '+919812345678',
      products: [
        { product_id: products[0].id, quantity: 1 },
        { product_id: products[1].id, quantity: 2 },
      ],
    }),
  });
  assert.equal(created.status, 201);
  enquiryId = (await created.json()).enquiry.id;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.closeDb();
  if (fs.existsSync(testDbPath)) {
    try { fs.unlinkSync(testDbPath); } catch {}
  }
});

const latestLog = () => db.get('SELECT * FROM whatsapp_logs WHERE enquiry_id = ? ORDER BY id DESC LIMIT 1', [enquiryId]);

test('P7-1: changing the product lines rewrites the message and keeps the sent text', async () => {
  const first = await latestLog();
  assert.ok(first, 'creating an enquiry logs a message');
  assert.match(first.message_body, new RegExp(products[0].name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(first.body_superseded, null);

  const res = await fetch(`${baseUrl}/api/enquiries/${enquiryId}/products`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ products: [{ product_id: products[2].id, quantity: 4 }] }),
  });
  assert.equal(res.status, 200);

  const after = await latestLog();
  assert.equal(after.id, first.id, 'the same message record is updated, not a new one');
  assert.match(after.message_body, new RegExp(products[2].name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'new product is in the message');
  assert.equal(after.message_body.includes(products[0].name), false, 'removed product is gone from the message');
  assert.equal(after.body_superseded, first.message_body, 'the text that was sent is kept');
  assert.ok(after.regenerated_at, 'the rewrite is timestamped');
  assert.equal(after.delivery_status, first.delivery_status, 'delivery state is untouched');

  const activity = await db.get(
    "SELECT details_json FROM activity_logs WHERE entity_type = 'enquiry' AND entity_id = ? AND action = 'enquiry.whatsapp.regenerated' ORDER BY id DESC LIMIT 1",
    [enquiryId],
  );
  assert.ok(activity, 'the rewrite is logged');
  const details = JSON.parse(activity.details_json);
  assert.equal(details.reason, 'product_lines');
  assert.match(details.from, new RegExp(products[0].name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(details.to, new RegExp(products[2].name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('P7-2: changing the visitor name rewrites the greeting, other edits leave the message alone', async () => {
  const before = await latestLog();

  const renamed = await fetch(`${baseUrl}/api/enquiries/${enquiryId}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contact_name: 'Rohit N. Desai' }),
  });
  assert.equal(renamed.status, 200);
  const afterRename = await latestLog();
  assert.match(afterRename.message_body, /Rohit N\. Desai/);
  assert.equal(afterRename.body_superseded, before.message_body);

  // A field the message does not mention leaves it untouched.
  const notesOnly = await fetch(`${baseUrl}/api/enquiries/${enquiryId}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ notes: 'Interested in a site visit' }),
  });
  assert.equal(notesOnly.status, 200);
  const afterNotes = await latestLog();
  assert.equal(afterNotes.message_body, afterRename.message_body, 'message text unchanged');
  assert.equal(afterNotes.regenerated_at, afterRename.regenerated_at, 'no rewrite recorded');

  // The API hands both versions to the admin UI.
  const logsRes = await fetch(`${baseUrl}/api/whatsapp/logs?limit=50`, { headers: { Authorization: `Bearer ${adminToken}` } });
  assert.equal(logsRes.status, 200);
  const logs = (await logsRes.json()).logs || [];
  const row = logs.find((l) => Number(l.enquiry_id) === Number(enquiryId));
  assert.ok(row, 'the message appears in the WhatsApp log list');
  assert.equal(row.body_superseded, before.message_body);
  assert.ok(row.regenerated_at);
});

test('P7-3: an enquiry with no message log is left alone', async () => {
  const enquiry = await db.get('SELECT id FROM enquiries WHERE id = ?', [enquiryId]);
  assert.ok(enquiry);
  await db.run('DELETE FROM whatsapp_logs WHERE enquiry_id = ?', [enquiryId]);
  const res = await fetch(`${baseUrl}/api/enquiries/${enquiryId}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contact_name: 'Rohit Desai' }),
  });
  assert.equal(res.status, 200, 'the edit itself still succeeds');
  const logs = await db.query('SELECT id FROM whatsapp_logs WHERE enquiry_id = ?', [enquiryId]);
  assert.equal(logs.length, 0, 'no message is invented for an enquiry that never had one');
});
