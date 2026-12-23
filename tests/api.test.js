const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const testDbPath = path.join(__dirname, '..', 'data', `test-${Date.now()}.db`);
process.env.SQLITE_PATH = testDbPath;
process.env.DB_CLIENT = 'sqlite';
// Tests choose the first password; a real first run generates a random one.
process.env.INITIAL_ADMIN_PASSWORD = 'admin123';
process.env.INITIAL_SALES_PASSWORD = 'sales123';
process.env.PORT = '0';

const { parseRawText } = require('../server/utils/cardParser');
const db = require('../server/db');
const { createApp } = require('../server/index');

let server;
let baseUrl;
let adminToken;
let salesToken;

test.before(async () => {
  await db.initDb({ seed: true });
  const app = createApp();
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await db.closeDb();
  if (fs.existsSync(testDbPath)) {
    try {
      fs.unlinkSync(testDbPath);
    } catch {
      // Ignore Windows handle release delay
    }
  }
});

test('Card Parser extracts vCard QR and raw OCR visiting card fields accurately', () => {
  const vcard = [
    'BEGIN:VCARD',
    'FN:Sneha Deshpande',
    'ORG:Mechatronix Automation Systems',
    'TITLE:Director of Engineering',
    'TEL;TYPE=CELL:+919845112299',
    'EMAIL:sneha@mechatronix.co.in',
    'URL:https://mechatronix.co.in',
    'ADR:;;Unit 12, Electronic City;Bengaluru;KA;560100;India',
    'END:VCARD',
  ].join('\n');

  const qrFields = parseRawText(vcard);
  assert.equal(qrFields.contactName, 'Sneha Deshpande');
  assert.equal(qrFields.companyName, 'Mechatronix Automation Systems');
  assert.equal(qrFields.designation, 'Director of Engineering');
  assert.equal(qrFields.mobile, '+919845112299');
  assert.equal(qrFields.email, 'sneha@mechatronix.co.in');
  assert.equal(qrFields.website, 'https://mechatronix.co.in');
  assert.match(qrFields.address, /Electronic City/);

  const ocrRaw = [
    'VORTEX PRECISION INDUSTRIES PVT LTD',
    'Rohan Kulkarni',
    'Head of Procurement',
    'Mobile: +91 9820554321',
    'Email: rohan@vortexind.in',
    'Web: www.vortexind.in',
    'Plot 44, Chakan MIDC Phase 2, Pune 410501',
  ].join('\n');

  const ocrFields = parseRawText(ocrRaw);
  assert.equal(ocrFields.companyName, 'Vortex Precision Industries Pvt Ltd');
  assert.equal(ocrFields.contactName, 'Rohan Kulkarni');
  assert.equal(ocrFields.designation, 'Head of Procurement');
  assert.equal(ocrFields.mobile, '+919820554321');
  assert.equal(ocrFields.email, 'rohan@vortexind.in');
  assert.equal(ocrFields.website, 'https://www.vortexind.in');
  assert.match(ocrFields.address, /410501/);
});

test('Admin and Salesperson authentication works and enforces role & active state', async () => {
  const adminRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: 'admin', password: 'admin123' }),
  });
  assert.equal(adminRes.status, 200);
  const adminJson = await adminRes.json();
  assert.equal(adminJson.user.role, 'admin');
  adminToken = adminJson.token;

  const salesRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: 'rahul', password: 'sales123' }),
  });
  assert.equal(salesRes.status, 200);
  const salesJson = await salesRes.json();
  assert.equal(salesJson.user.role, 'salesperson');
  salesToken = salesJson.token;

  // Salesperson cannot access admin salespeople endpoint
  const forbiddenRes = await fetch(`${baseUrl}/api/salespeople`, {
    headers: { Authorization: `Bearer ${salesToken}` },
  });
  assert.equal(forbiddenRes.status, 403);
});

test('Admin can create category, product, salesperson, and deactivate salesperson', async () => {
  const catRes = await fetch(`${baseUrl}/api/categories`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Robotics', description: 'Industrial arms' }),
  });
  assert.equal(catRes.status, 201);
  const { category } = await catRes.json();

  const prodRes = await fetch(`${baseUrl}/api/products`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Apex 6-Axis Cobot',
      sku: 'APX-RBT-06',
      category_id: category.id,
      unit_price: 450000,
      unit_label: 'Unit',
    }),
  });
  assert.equal(prodRes.status, 201);
  const { product } = await prodRes.json();
  assert.equal(product.sku, 'APX-RBT-06');

  const spRes = await fetch(`${baseUrl}/api/salespeople`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Test Rep',
      username: 'testrep',
      email: 'testrep@apexindustrial.com',
      password: 'password123',
      assigned_exhibition_id: 1,
    }),
  });
  assert.equal(spRes.status, 201);
  const { salesperson } = await spRes.json();

  // Deactivate Test Rep
  const toggleRes = await fetch(`${baseUrl}/api/salespeople/${salesperson.id}/toggle`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(toggleRes.status, 200);

  // Deactivated salesperson cannot log in
  const blockedLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: 'testrep', password: 'password123' }),
  });
  assert.equal(blockedLogin.status, 403);
});

test('Salesperson submits enquiry -> queues welcome messages -> Admin filters & exports Excel', async () => {
  const prodListRes = await fetch(`${baseUrl}/api/products?activeOnly=true`, {
    headers: { Authorization: `Bearer ${salesToken}` },
  });
  const { products } = await prodListRes.json();
  assert.ok(products.length >= 2);

  const enqRes = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${salesToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      exhibition_id: 1,
      company_name: 'Delta Robotics Corp',
      contact_name: 'Amitabh Rao',
      mobile: '+919819001122',
      email: 'amitabh@deltarobotics.in',
      designation: 'CTO',
      website: 'https://deltarobotics.in',
      address: 'Hinjewadi Phase 1, Pune',
      notes: 'Urgent Q1 deployment',
      scan_method: 'ocr',
      whatsapp_consent: true,
      products: [
        { product_id: products[0].id, quantity: 3, requirement_notes: 'With EtherCAT module' },
      ],
    }),
  });
  assert.equal(enqRes.status, 201);
  const created = await enqRes.json();
  assert.match(created.enquiry.enquiry_code, /^ENQ-\d{4}-\d+$/);
  assert.equal(created.whatsapp, undefined, 'LISCO no longer sends WhatsApp itself');
  assert.equal(created.chatwoot, undefined, 'Chatwoot is gone');
  assert.equal(typeof created.welcome.whatsapp.status, 'string');
  assert.equal(typeof created.welcome.email.status, 'string');

  // Verify dashboard & reports reflect new enquiry
  const dashRes = await fetch(`${baseUrl}/api/reports/dashboard`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(dashRes.status, 200);
  const dash = await dashRes.json();
  assert.ok(dash.kpis.totalEnquiries >= 8);

  // Verify Excel export returns valid XLSX zip header (PK)
  const excelRes = await fetch(`${baseUrl}/api/enquiries/export/excel`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(excelRes.status, 200);
  const buf = Buffer.from(await excelRes.arrayBuffer());
  assert.equal(buf.slice(0, 2).toString(), 'PK');
});
