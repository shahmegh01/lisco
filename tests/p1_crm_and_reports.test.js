const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const testDbPath = path.join(__dirname, '..', 'data', `p1-test-${Date.now()}.db`);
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
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.closeDb();
  if (fs.existsSync(testDbPath)) {
    try { fs.unlinkSync(testDbPath); } catch {}
  }
});

test('P1-1: Migration 002 applied and catalog PUT negative-price validation + GET /products/:id work', async () => {
  const { MIGRATIONS } = require('../server/migrations');
  const migs = await db.query('SELECT version, name FROM schema_migrations ORDER BY version');
  assert.deepEqual(migs.map((m) => m.version), MIGRATIONS.map((m) => m.version));

  const prodRes = await fetch(`${baseUrl}/api/products/1`, {
    headers: { Authorization: `Bearer ${rahulToken}` },
  });
  assert.equal(prodRes.status, 200);
  const { product } = await prodRes.json();
  assert.equal(product.id, 1);

  const badUpdate = await fetch(`${baseUrl}/api/products/1`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ unit_price: -50 }),
  });
  assert.equal(badUpdate.status, 400);
});

test('P1-2: Enquiry pagination, sorting, welcome status filter, and RFC-4180 CSV export', async () => {
  const page1Res = await fetch(`${baseUrl}/api/enquiries?page=1&limit=3&sortBy=enquiry_code&sortDir=ASC`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(page1Res.status, 200);
  const p1 = await page1Res.json();
  assert.equal(p1.enquiries.length, 3);
  assert.equal(p1.pagination.page, 1);
  assert.equal(p1.pagination.limit, 3);
  assert.ok(p1.pagination.total >= 7);
  assert.ok(p1.enquiries[0].enquiry_code < p1.enquiries[1].enquiry_code);

  const firstId = p1.enquiries[0].id;
  await db.run("UPDATE enquiries SET wa_status = 'delivered' WHERE id = ?", [firstId]);
  const welcomeRes = await fetch(`${baseUrl}/api/enquiries?welcomeStatus=sent,delivered,read`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  const welcomed = await welcomeRes.json();
  assert.ok(welcomed.enquiries.some((e) => e.id === firstId));
  assert.ok(welcomed.enquiries.every((e) => ['sent', 'delivered', 'read'].includes(e.welcome.whatsapp.status) || ['sent', 'delivered', 'read'].includes(e.welcome.email.status)));
  await db.run("UPDATE enquiries SET email_status = 'failed', email_error = 'Mailbox full' WHERE id = ?", [firstId]);
  const failedRes = await (await fetch(`${baseUrl}/api/enquiries?welcomeStatus=failed`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  })).json();
  assert.ok(failedRes.enquiries.some((e) => e.id === firstId && e.welcome.email.error === 'Mailbox full'));
  assert.ok(failedRes.enquiries.every((e) => e.welcome.whatsapp.status === 'failed' || e.welcome.email.status === 'failed'));
  await db.run("UPDATE enquiries SET wa_status = 'not_sent', email_status = 'not_sent', email_error = '' WHERE id = ?", [firstId]);

  const csvRes = await fetch(`${baseUrl}/api/enquiries/export/csv`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers.get('content-type'), /text\/csv/);
  const csvText = await csvRes.text();
  assert.match(csvText, /^Enquiry ID,Date & Time,Exhibition,/);
  assert.match(csvText, /ENQ-2026-1001/);
});

test('P1-3: Enquiry editing, follow-ups, internal notes, edit history & cross-salesperson authorization', async () => {
  // Rahul creates an enquiry
  const createRes = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      exhibition_id: 1,
      company_name: 'CRM Flow Corp',
      contact_name: 'Nitin Gadkari',
      mobile: '+919866778899',
      products: [{ product_id: 1, quantity: 2 }],
    }),
  });
  assert.equal(createRes.status, 201);
  const { enquiry } = await createRes.json();

  // Priya (different salesperson) cannot edit, add followup, or add note to Rahul's enquiry -> 403
  const priyaEdit = await fetch(`${baseUrl}/api/enquiries/${enquiry.id}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${priyaToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ designation: 'Hacked' }),
  });
  assert.equal(priyaEdit.status, 403);

  const priyaFu = await fetch(`${baseUrl}/api/enquiries/${enquiry.id}/followups`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${priyaToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ followup_type: 'call', notes: 'Unauthorized' }),
  });
  assert.equal(priyaFu.status, 403);

  // Admin updates visitor fields -> logged in edit_history
  const editRes = await fetch(`${baseUrl}/api/enquiries/${enquiry.id}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      designation: 'VP Engineering',
      city: 'Pune',
      status: 'contacted',
    }),
  });
  assert.equal(editRes.status, 200);

  // Admin adds follow-up and completes it
  const fuRes = await fetch(`${baseUrl}/api/enquiries/${enquiry.id}/followups`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ followup_type: 'demo', status: 'pending', notes: 'Schedule product demo' }),
  });
  assert.equal(fuRes.status, 201);
  const { followup } = await fuRes.json();

  const fuPatch = await fetch(`${baseUrl}/api/enquiries/${enquiry.id}/followups/${followup.id}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'completed', outcome: 'Demo completed on call' }),
  });
  assert.equal(fuPatch.status, 200);

  // Rahul adds internal note to his own enquiry
  const noteRes = await fetch(`${baseUrl}/api/enquiries/${enquiry.id}/notes`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ note: 'Hot lead, budget approved for Q2' }),
  });
  assert.equal(noteRes.status, 201);

  // Empty note rejected
  const emptyNote = await fetch(`${baseUrl}/api/enquiries/${enquiry.id}/notes`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ note: '   ' }),
  });
  assert.equal(emptyNote.status, 400);

  // Inspect enquiry details verifies followups, notes_list, and edit_history
  const detailRes = await fetch(`${baseUrl}/api/enquiries/${enquiry.id}`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  const detail = (await detailRes.json()).enquiry;
  assert.equal(detail.designation, 'VP Engineering');
  assert.equal(detail.city, 'Pune');
  assert.equal(detail.status, 'contacted');
  assert.equal(detail.followups.length, 1);
  assert.equal(detail.followups[0].status, 'completed');
  assert.equal(detail.notes_list.length, 1);
  assert.ok(detail.edit_history.some((h) => h.action === 'enquiry.update'));
});

test('P1-4: Salesperson detail API & Dashboard/Reports SQL consistency check', async () => {
  const spDetailRes = await fetch(`${baseUrl}/api/salespeople/2`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(spDetailRes.status, 200);
  const { salesperson } = await spDetailRes.json();
  assert.ok(salesperson.last_login_at);
  assert.ok(salesperson.performance.total_enquiries >= 1);
  assert.ok(salesperson.activity.length >= 1);

  // Verify Dashboard & Analytics numbers match independent direct SQL queries (filtered by exhibition 1)
  const [dashRes, repRes] = await Promise.all([
    fetch(`${baseUrl}/api/reports/dashboard?exhibitionId=1`, { headers: { Authorization: `Bearer ${adminToken}` } }),
    fetch(`${baseUrl}/api/reports/analytics?exhibitionId=1`, { headers: { Authorization: `Bearer ${adminToken}` } }),
  ]);
  const dash = await dashRes.json();
  const rep = await repRes.json();

  const sqlTotal = (await db.get('SELECT COUNT(*) AS c FROM enquiries WHERE exhibition_id = 1')).c;
  const sqlQr = (await db.get("SELECT COUNT(*) AS c FROM enquiries WHERE exhibition_id = 1 AND scan_method = 'qr'")).c;
  const sqlFailed = (await db.get("SELECT COUNT(*) AS c FROM enquiries WHERE exhibition_id = 1 AND (wa_status = 'failed' OR email_status = 'failed')")).c;

  assert.equal(dash.kpis.totalEnquiries, sqlTotal);
  assert.equal(rep.kpis.totalEnquiries, sqlTotal);
  assert.equal(dash.scanBreakdown.qr, sqlQr);
  assert.equal(rep.scanBreakdown.qr, sqlQr);
  assert.equal(dash.kpis.welcomeFailed, sqlFailed);
  // Zero-enquiry products must still appear in byProduct when filtered
  assert.equal(rep.byProduct.length, (await db.get('SELECT COUNT(*) AS c FROM products')).c);
  // Lead status counts (Reports > Enquiries) add up to the enquiries
  const sqlNew = (await db.get("SELECT COUNT(*) AS c FROM enquiries WHERE exhibition_id = 1 AND status = 'new'")).c;
  assert.equal(rep.statusBreakdown.new, sqlNew);
  assert.equal(Object.values(rep.statusBreakdown).reduce((a, b) => a + b, 0), sqlTotal);
  // Over-time figures run oldest to newest and end on the latest day with an enquiry
  const days = rep.dailyStats.map((d) => d.day);
  assert.deepEqual(days, [...days].sort());
  const lastDay = (await db.get('SELECT MAX(substr(created_at, 1, 10)) AS d FROM enquiries WHERE exhibition_id = 1')).d;
  if (lastDay) assert.equal(days[days.length - 1], lastDay);
});
