// Editing the product lines on an enquiry: add, remove, change quantity, totals and permissions.
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const testDbPath = path.join(__dirname, '..', 'data', `p5-test-${Date.now()}.db`);
process.env.SQLITE_PATH = testDbPath;
process.env.DB_CLIENT = 'sqlite';
// Tests choose the first password; a real first run generates a random one.
process.env.INITIAL_ADMIN_PASSWORD = 'admin123';
process.env.INITIAL_SALES_PASSWORD = 'sales123';
process.env.PORT = '0';

const db = require('../server/db');
const { createApp } = require('../server/index');

let server;
let baseUrl;
let adminToken;
let rahulToken;
let priyaToken;
let enquiryId;
let products;

const put = (id, body, token) => fetch(`${baseUrl}/api/enquiries/${id}/products`, {
  method: 'PUT',
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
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
  priyaToken = (await login('priya', 'sales123')).token;

  const catalog = await (await fetch(`${baseUrl}/api/products`, { headers: { Authorization: `Bearer ${rahulToken}` } })).json();
  products = catalog.products.filter((p) => p.is_active);

  const created = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      exhibition_id: 1,
      company_name: 'Line Item Corp',
      contact_name: 'Asha Menon',
      mobile: '+919833445566',
      products: [{ product_id: products[0].id, quantity: 2 }],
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

test('P5-1: a rep can add, change quantity and remove products on their own enquiry', async () => {
  // Add a second line.
  const added = await put(enquiryId, {
    products: [
      { product_id: products[0].id, quantity: 2 },
      { product_id: products[1].id, quantity: 5, requirement_notes: 'Needs the 4-wire version' },
    ],
  }, rahulToken);
  assert.equal(added.status, 200);
  const afterAdd = (await added.json()).enquiry;
  assert.equal(afterAdd.products.length, 2);
  const expectedValue = Number(products[0].unit_price) * 2 + Number(products[1].unit_price) * 5;
  assert.equal(afterAdd.products_total_value, expectedValue, 'total value recalculates from the current catalog price');
  assert.equal(afterAdd.products_total_quantity, 7, 'total quantity recalculates');
  assert.equal(afterAdd.products.find((p) => p.product_id === products[1].id).requirement_notes, 'Needs the 4-wire version');

  // Change a quantity.
  const requantified = await put(enquiryId, {
    products: [
      { product_id: products[0].id, quantity: 9 },
      { product_id: products[1].id, quantity: 5, requirement_notes: 'Needs the 4-wire version' },
    ],
  }, rahulToken);
  assert.equal(requantified.status, 200);
  const afterQty = (await requantified.json()).enquiry;
  assert.equal(afterQty.products_total_quantity, 14);
  assert.equal(afterQty.products_total_value, Number(products[0].unit_price) * 9 + Number(products[1].unit_price) * 5);

  // Remove a line.
  const removed = await put(enquiryId, { products: [{ product_id: products[1].id, quantity: 5, requirement_notes: 'Needs the 4-wire version' }] }, rahulToken);
  assert.equal(removed.status, 200);
  const afterRemove = (await removed.json()).enquiry;
  assert.equal(afterRemove.products.length, 1);
  assert.equal(afterRemove.products[0].product_id, products[1].id);
  assert.equal(afterRemove.products_total_quantity, 5);

  // The stored rows and the activity log agree.
  const stored = await db.query('SELECT product_id, quantity FROM enquiry_products WHERE enquiry_id = ?', [enquiryId]);
  assert.equal(stored.length, 1);
  assert.equal(Number(stored[0].product_id), products[1].id);
  const logs = await db.query(
    "SELECT action, details_json FROM activity_logs WHERE entity_type = 'enquiry' AND entity_id = ? AND action = 'enquiry.products.update' ORDER BY id",
    [enquiryId]
  );
  assert.equal(logs.length, 3, 'each change writes one activity entry');
  const lastDetails = JSON.parse(logs[2].details_json);
  assert.equal(lastDetails.products.to.length, 1);
  assert.equal(lastDetails.products.from.length, 2);
});

test('P5-2: permissions - own enquiry yes, another rep no, admin yes', async () => {
  const byOtherRep = await put(enquiryId, { products: [{ product_id: products[0].id, quantity: 1 }] }, priyaToken);
  assert.equal(byOtherRep.status, 403, 'another salesperson cannot change the lines');

  const byOwner = await put(enquiryId, { products: [{ product_id: products[0].id, quantity: 1 }] }, rahulToken);
  assert.equal(byOwner.status, 200);

  const byAdmin = await put(enquiryId, { products: [{ product_id: products[0].id, quantity: 4 }] }, adminToken);
  assert.equal(byAdmin.status, 200);
  assert.equal((await byAdmin.json()).enquiry.products_total_quantity, 4);

  const noAuth = await fetch(`${baseUrl}/api/enquiries/${enquiryId}/products`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ products: [{ product_id: products[0].id, quantity: 1 }] }),
  });
  assert.equal(noAuth.status, 401);
});

test('P5-3: bad input is rejected and leaves the lines untouched', async () => {
  const before = await db.query('SELECT product_id, quantity FROM enquiry_products WHERE enquiry_id = ?', [enquiryId]);

  const cases = [
    [{ products: [] }, /at least one product/],
    [{ products: [{ product_id: products[0].id, quantity: 0 }] }, /Quantity/],
    [{ products: [{ product_id: products[0].id, quantity: 2.5 }] }, /Quantity/],
    [{ products: [{ product_id: 999999, quantity: 1 }] }, /does not exist/],
    [{ products: [{ product_id: products[0].id, quantity: 1 }, { product_id: products[0].id, quantity: 3 }] }, /appears twice/],
    [{ products: [{ product_id: products[0].id, quantity: 1, requirement_notes: 'x'.repeat(501) }] }, /too long/],
    [{ products: Array.from({ length: 51 }, (_, i) => ({ product_id: products[i % products.length].id, quantity: 1 })) }, /Too many products/],
    [{}, /must be a list/],
  ];
  for (const [body, pattern] of cases) {
    const res = await put(enquiryId, body, rahulToken);
    assert.equal(res.status, 400, `rejects ${JSON.stringify(body).slice(0, 80)}`);
    assert.match((await res.json()).error, pattern);
  }

  const missing = await put(999999, { products: [{ product_id: products[0].id, quantity: 1 }] }, rahulToken);
  assert.equal(missing.status, 404);

  const after = await db.query('SELECT product_id, quantity FROM enquiry_products WHERE enquiry_id = ?', [enquiryId]);
  assert.deepEqual(after.map((r) => [Number(r.product_id), Number(r.quantity)]), before.map((r) => [Number(r.product_id), Number(r.quantity)]));
});

test('P5-4: an archived product cannot be added, and the snapshot price follows the catalog', async () => {
  const target = products[products.length - 1];
  const archive = await fetch(`${baseUrl}/api/products/${target.id}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ is_active: false }),
  });
  assert.equal(archive.status, 200);

  const blocked = await put(enquiryId, { products: [{ product_id: target.id, quantity: 1 }] }, rahulToken);
  assert.equal(blocked.status, 400);
  assert.match((await blocked.json()).error, /archived/);

  // A catalog price change is picked up the next time the lines are saved.
  const priced = products[0];
  const reprice = await fetch(`${baseUrl}/api/products/${priced.id}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ unit_price: Number(priced.unit_price) + 100 }),
  });
  assert.equal(reprice.status, 200);
  const saved = await put(enquiryId, { products: [{ product_id: priced.id, quantity: 2 }] }, rahulToken);
  assert.equal(saved.status, 200);
  const enq = (await saved.json()).enquiry;
  assert.equal(enq.products_total_value, (Number(priced.unit_price) + 100) * 2);

  // Put the catalog back so later tests in this file are unaffected.
  await fetch(`${baseUrl}/api/products/${priced.id}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ unit_price: Number(priced.unit_price) }),
  });
});
