// Database structure and data integrity: the clean-up in migration 013, consent records in the
// activity log, a salesperson's main exhibition staying on their exhibition list, products used on
// sales documents, and a whole-database consistency check after a full sales flow.
// The queries are plain SQL, so the file also runs against PostgreSQL (DB_CLIENT=postgres).
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const testDbPath = path.join(__dirname, '..', 'data', `p16-test-${Date.now()}.db`);
process.env.SQLITE_PATH = testDbPath;
process.env.DB_CLIENT = 'sqlite';
process.env.INITIAL_ADMIN_PASSWORD = 'admin123';
process.env.INITIAL_SALES_PASSWORD = 'sales123';
process.env.PORT = '0';

const db = require('../server/db');
const config = require('../server/config');
const { createApp } = require('../server/index');
const print = require('../server/utils/printTemplates');

let server;
let baseUrl;
let admin;
let rahul;
let priya;
const ids = {};

const call = async (method, url, token, body) => {
  const r = await fetch(`${baseUrl}${url}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const type = r.headers.get('content-type') || '';
  return { status: r.status, body: type.includes('json') ? await r.json() : null };
};
const login = async (identifier, password) => (await (await fetch(`${baseUrl}/api/auth/login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identifier, password }),
})).json()).token;
const today = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
const item = (over = {}) => ({ name: 'Centrifugal pump', hsn_code: '8413', quantity: 2, unit_label: 'Nos', unit_price: 10000, discount_pct: 0, gst_rate: 18, ...over });
const customer = { name: 'Asha Menon', company: 'Menon Agro', state: 'Maharashtra', phone: '+919833445566' };
const pg = () => config.dbClient === 'postgres';

async function tableNames() {
  const rows = pg()
    ? await db.query('SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()')
    : await db.query("SELECT name FROM sqlite_master WHERE type = 'table'");
  return rows.map((r) => r.name);
}
async function columnNames(table) {
  const rows = pg()
    ? await db.query('SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?', [table])
    : await db.query(`PRAGMA table_info(${table})`);
  return rows.map((r) => r.name);
}
async function indexColumns(table, index) {
  const rows = pg()
    ? await db.query(`SELECT a.attname AS name FROM pg_index i
        JOIN pg_class ix ON ix.oid = i.indexrelid
        JOIN pg_class t ON t.oid = i.indrelid
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(i.indkey)
        WHERE t.relname = ? AND ix.relname = ?`, [table, index])
    : await db.query(`PRAGMA index_info(${index})`);
  return rows.map((r) => r.name);
}
const count = async (sql, params = []) => Number((await db.get(sql, params)).n);

test.before(async () => {
  await db.initDb({ seed: true });
  const app = createApp();
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
  admin = await login('admin', 'admin123');
  rahul = await login('rahul', 'sales123');
  priya = await login('priya', 'sales123');
  ids.rahul = (await db.get("SELECT id FROM users WHERE username = 'rahul'")).id;
  ids.priya = (await db.get("SELECT id FROM users WHERE username = 'priya'")).id;
  const s = await call('PUT', '/api/documents/settings', admin, { seller_name: 'Demo Pumps Pvt Ltd', seller_state: 'Gujarat', seller_gstin: '24ABCDE1234F1Z5' });
  assert.equal(s.status, 200);
});

test.after(async () => {
  await print.closeBrowser();
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.closeDb();
  if (fs.existsSync(testDbPath)) {
    try { fs.unlinkSync(testDbPath); } catch {}
  }
});

test('P16-1: unused tables and Chatwoot columns are gone; the lookups LISCO makes are indexed', async () => {
  const done = await db.get("SELECT version FROM schema_migrations WHERE version = '013'");
  assert.ok(done, 'migration 013 ran');
  const tables = await tableNames();
  for (const gone of ['roles', 'customer_consents', 'whatsapp_logs', 'whatsapp_templates']) {
    assert.ok(!tables.includes(gone), `${gone} was removed`);
  }
  for (const table of ['enquiries', 'sales_documents', 'users']) {
    const left = (await columnNames(table)).filter((c) => c.startsWith('chatwoot'));
    assert.deepEqual(left, [], `${table} has no Chatwoot columns`);
  }
  assert.deepEqual(await indexColumns('sales_documents', 'idx_sales_documents_message'), ['message_id']);
  assert.deepEqual(await indexColumns('sales_documents', 'idx_sales_documents_conversation'), ['conversation_id']);
  assert.deepEqual(await indexColumns('exhibition_salespeople', 'idx_exhibition_salespeople_user'), ['user_id']);
  // Starting again changes nothing and runs no migration twice.
  const before = await count('SELECT COUNT(*) AS n FROM schema_migrations');
  await db.initDb();
  assert.equal(await count('SELECT COUNT(*) AS n FROM schema_migrations'), before);
});

test('P16-2: every new enquiry records the WhatsApp consent in the activity log', async () => {
  const yes = await call('POST', '/api/enquiries', rahul, {
    exhibition_id: 1, company_name: 'Consent Yes Ltd', contact_name: 'Asha', mobile: '+919811100001', whatsapp_consent: true,
    products: [{ product_id: 1, quantity: 1 }],
  });
  assert.equal(yes.status, 201, JSON.stringify(yes.body));
  const no = await call('POST', '/api/enquiries', rahul, {
    exhibition_id: 1, company_name: 'Consent No Ltd', contact_name: 'Ravi', mobile: '+919811100002', whatsapp_consent: false,
    products: [{ product_id: 1, quantity: 1 }],
  });
  assert.equal(no.status, 201, JSON.stringify(no.body));
  const rec = async (id) => db.get(
    "SELECT actor_user_id, details_json, created_at FROM activity_logs WHERE action = 'consent.recorded' AND entity_type = 'enquiry' AND entity_id = ?", [id]
  );
  const a = await rec(yes.body.enquiry.id);
  const b = await rec(no.body.enquiry.id);
  assert.ok(a && b, 'one consent record per enquiry');
  assert.equal(Number(a.actor_user_id), Number(ids.rahul));
  assert.deepEqual(JSON.parse(a.details_json), { phone: '+919811100001', granted: true, source: 'stall_form' });
  assert.equal(JSON.parse(b.details_json).granted, false);
  assert.ok(a.created_at, 'with the time it was captured');
  ids.enquiry = yes.body.enquiry.id;
});

test('P16-3: taking a salesperson off an exhibition also takes away their access to it', async () => {
  // Seeded: rahul is on exhibitions 1 and 2 (main 1); priya only on 1 (main 1).
  const mine = async (token) => (await call('GET', '/api/exhibitions', token)).body.exhibitions.map((e) => e.id).sort();
  assert.deepEqual(await mine(rahul), [1, 2]);
  assert.deepEqual(await mine(priya), [1]);

  const r = await call('PUT', '/api/exhibitions/1', admin, { salesperson_ids: [] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const main = async (id) => (await db.get('SELECT assigned_exhibition_id AS m FROM users WHERE id = ?', [id])).m;
  assert.equal(Number(await main(ids.rahul)), 2, 'rahul keeps exhibition 2 as main');
  assert.equal(await main(ids.priya), null, 'priya has no exhibition left');
  assert.deepEqual(await mine(rahul), [2]);
  assert.deepEqual(await mine(priya), []);
  const capture = await call('POST', '/api/enquiries', priya, {
    exhibition_id: 1, company_name: 'Late Visitor', contact_name: 'X', mobile: '+919811100003', products: [{ product_id: 1, quantity: 1 }],
  });
  assert.equal(capture.status, 403, 'priya cannot save visitors to exhibition 1 any more');
  const list = (await call('GET', '/api/enquiries?exhibitionId=1', rahul)).body;
  assert.equal((list.enquiries || list.items || []).length, 0, 'rahul no longer lists exhibition 1');

  // Put them back the way the admin would.
  assert.equal((await call('PUT', '/api/exhibitions/1', admin, { salesperson_ids: [ids.rahul, ids.priya] })).status, 200);
  assert.deepEqual(await mine(priya), [1]);
  assert.equal(await main(ids.priya), null, 'adding someone does not pick a main exhibition for them');
  assert.equal((await call('PUT', `/api/salespeople/${ids.priya}`, admin, { exhibition_ids: [1], assigned_exhibition_id: 1 })).status, 200);
  assert.equal(Number(await main(ids.priya)), 1);
});

test('P16-4: a salesperson\'s main exhibition is always on their exhibition list', async () => {
  // All exhibitions removed: the main one goes too.
  assert.equal((await call('PUT', `/api/salespeople/${ids.priya}`, admin, { exhibition_ids: [] })).status, 200);
  assert.equal((await db.get('SELECT assigned_exhibition_id AS m FROM users WHERE id = ?', [ids.priya])).m, null);
  assert.deepEqual((await call('GET', '/api/exhibitions', priya)).body.exhibitions, []);
  // A main exhibition chosen on its own joins the list.
  assert.equal((await call('PUT', `/api/salespeople/${ids.priya}`, admin, { assigned_exhibition_id: 1 })).status, 200);
  assert.equal(await count('SELECT COUNT(*) AS n FROM exhibition_salespeople WHERE user_id = ? AND exhibition_id = 1', [ids.priya]), 1);
  // Everyone's main exhibition is on their list.
  assert.equal(await count(
    `SELECT COUNT(*) AS n FROM users u WHERE u.role = 'salesperson' AND u.assigned_exhibition_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM exhibition_salespeople es WHERE es.user_id = u.id AND es.exhibition_id = u.assigned_exhibition_id)`
  ), 0);
});

test('P16-5: a product used only on a quotation is switched off, not deleted', async () => {
  const made = await call('POST', '/api/products', admin, { name: 'Test valve', sku: 'TV-16', unit_price: 500, gst_rate: 18, hsn_code: '8481' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const pid = made.body.product.id;
  const q = await call('POST', '/api/documents', rahul, { type: 'quotation', enquiryId: ids.enquiry, customer, items: [item({ product_id: pid, name: 'Test valve', unit_price: 500 })] });
  assert.equal(q.status, 201, JSON.stringify(q.body));
  const del = await call('DELETE', `/api/products/${pid}`, admin);
  assert.equal(del.status, 200);
  assert.equal(del.body.deactivated, true);
  const row = await db.get('SELECT is_active FROM products WHERE id = ?', [pid]);
  assert.ok(row, 'the product is still there');
  assert.equal(Number(row.is_active), 0);
  // An unused product is really deleted.
  const spare = (await call('POST', '/api/products', admin, { name: 'Spare part', sku: 'SP-16', unit_price: 10 })).body.product.id;
  assert.equal((await call('DELETE', `/api/products/${spare}`, admin)).body.deactivated, false);
  assert.ok(!(await db.get('SELECT id FROM products WHERE id = ?', [spare])), 'the unused product is gone');
});

test('P16-6: after a full sales flow every stored total, link and number in the database agrees', async () => {
  const make = async (token, body) => {
    const r = await call('POST', '/api/documents', token, { enquiryId: ids.enquiry, customer, items: [item()], ...body });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.document;
  };
  const q = await make(rahul, { type: 'quotation', items: [item(), item({ name: 'Motor', hsn_code: '8501', quantity: 3, unit_price: 3333.33, discount_pct: 7.5, gst_rate: 12 })] });
  const pi = await make(rahul, { type: 'proforma', fromId: q.id });
  assert.equal((await call('POST', '/api/payments', admin, { documentId: pi.id, amount: 5000, mode: 'cash', paidOn: today() })).status, 201);
  const inv = await make(rahul, { type: 'invoice', fromId: pi.id });
  assert.equal((await call('POST', '/api/payments', admin, { documentId: inv.id, amount: 1234.56, mode: 'bank', reference: 'NEFT16', paidOn: today() })).status, 201);
  await make(admin, { type: 'credit_note', fromId: inv.id, reason: 'One pump returned', items: [item({ quantity: 1 })] });

  const problems = [];
  const check = async (label, sql) => {
    const rows = await db.query(sql);
    if (rows.length) problems.push(`${label}: ${JSON.stringify(rows.slice(0, 3))}`);
  };
  // Links that point at nothing.
  await check('enquiry without exhibition', 'SELECT e.id FROM enquiries e LEFT JOIN exhibitions x ON x.id = e.exhibition_id WHERE x.id IS NULL');
  await check('enquiry with missing customer', 'SELECT e.id FROM enquiries e WHERE e.customer_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM customers c WHERE c.id = e.customer_id)');
  await check('enquiry line without enquiry', 'SELECT p.id FROM enquiry_products p WHERE NOT EXISTS (SELECT 1 FROM enquiries e WHERE e.id = p.enquiry_id)');
  await check('document line without document', 'SELECT i.id FROM sales_document_items i WHERE NOT EXISTS (SELECT 1 FROM sales_documents d WHERE d.id = i.document_id)');
  await check('document line with missing product', 'SELECT i.id FROM sales_document_items i WHERE i.product_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM products p WHERE p.id = i.product_id)');
  await check('document with missing source', 'SELECT d.id FROM sales_documents d WHERE d.source_document_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sales_documents s WHERE s.id = d.source_document_id)');
  await check('document with missing branch, bank or design', `SELECT d.id FROM sales_documents d WHERE
    (d.company_branch_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM company_branches b WHERE b.id = d.company_branch_id))
    OR (d.bank_account_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM bank_accounts a WHERE a.id = d.bank_account_id))
    OR (d.print_template_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM print_templates t WHERE t.id = d.print_template_id))`);
  await check('payment without document', 'SELECT p.id FROM payments p WHERE NOT EXISTS (SELECT 1 FROM sales_documents d WHERE d.id = p.document_id)');
  await check('message without conversation', 'SELECT m.id FROM messages m WHERE NOT EXISTS (SELECT 1 FROM conversations c WHERE c.id = m.conversation_id)');
  await check('conversation with missing enquiry', 'SELECT c.id FROM conversations c WHERE c.enquiry_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM enquiries e WHERE e.id = c.enquiry_id)');
  await check('notification for missing user', 'SELECT n.id FROM notifications n WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = n.user_id)');
  await check('assignment to missing exhibition or user', `SELECT es.user_id FROM exhibition_salespeople es
    WHERE NOT EXISTS (SELECT 1 FROM exhibitions x WHERE x.id = es.exhibition_id) OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = es.user_id)`);
  // Stored totals against their lines (the grand total is rounded to the rupee, so allow under 1).
  await check('taxable total differs from lines', `SELECT d.id FROM sales_documents d
    JOIN (SELECT document_id, SUM(taxable_amount) AS s FROM sales_document_items GROUP BY document_id) i ON i.document_id = d.id
    WHERE ABS(d.taxable_total - i.s) > 0.01`);
  await check('tax total differs from lines', `SELECT d.id FROM sales_documents d
    JOIN (SELECT document_id, SUM(tax_amount) AS s FROM sales_document_items GROUP BY document_id) i ON i.document_id = d.id
    WHERE ABS(d.cgst_total + d.sgst_total + d.igst_total - i.s) > 0.01`);
  await check('grand total differs from lines', `SELECT d.id FROM sales_documents d
    JOIN (SELECT document_id, SUM(line_total) AS s FROM sales_document_items GROUP BY document_id) i ON i.document_id = d.id
    WHERE ABS(d.grand_total - i.s) >= 1`);
  await check('document without lines', 'SELECT d.id FROM sales_documents d WHERE NOT EXISTS (SELECT 1 FROM sales_document_items i WHERE i.document_id = d.id)');
  // Payments made against a proforma also count towards the tax invoice made from it.
  await check('amount paid differs from payments', `SELECT d.id FROM sales_documents d
    WHERE d.doc_type IN ('proforma', 'invoice') AND ABS(COALESCE(d.amount_paid, 0) - (
      SELECT COALESCE(SUM(p.amount), 0) FROM payments p
      WHERE p.document_id = d.id
         OR (d.doc_type = 'invoice' AND p.document_id = d.source_document_id
             AND EXISTS (SELECT 1 FROM sales_documents s WHERE s.id = d.source_document_id AND s.doc_type = 'proforma'))
    )) > 0.01`);
  await check('rupee total differs from total x rate', `SELECT id FROM sales_documents
    WHERE ABS(COALESCE(grand_total_inr, 0) - grand_total * COALESCE(exchange_rate, 1)) > 0.05`);
  // Numbers that must be unique, and exactly one default where there is a default.
  await check('enquiry code used twice', 'SELECT enquiry_code FROM enquiries GROUP BY enquiry_code HAVING COUNT(*) > 1');
  await check('document number used twice', 'SELECT doc_number FROM sales_documents WHERE doc_number IS NOT NULL GROUP BY doc_number HAVING COUNT(*) > 1');
  await check('receipt number used twice', 'SELECT receipt_number FROM payments GROUP BY receipt_number HAVING COUNT(*) > 1');
  for (const t of ['tax_templates', 'company_branches', 'bank_accounts']) {
    await check(`${t}: not exactly one default`, `SELECT COUNT(*) AS n FROM ${t}
      HAVING COUNT(*) > 0 AND SUM(CASE WHEN is_default = 1 THEN 1 ELSE 0 END) <> 1`);
  }
  await check('print design type without exactly one default', `SELECT doc_type FROM print_templates GROUP BY doc_type
    HAVING SUM(CASE WHEN is_default = 1 THEN 1 ELSE 0 END) <> 1`);
  assert.deepEqual(problems, []);

  // And the totals the documents report are the ones stored.
  const shown = (await call('GET', `/api/documents/${inv.id}`, admin)).body;
  const stored = await db.get('SELECT grand_total, amount_paid FROM sales_documents WHERE id = ?', [inv.id]);
  assert.equal(shown.document.totals.grand, Number(stored.grand_total));
  assert.equal(shown.document.amountPaid, Number(stored.amount_paid));
  assert.equal(Number(stored.amount_paid), 6234.56);
});
