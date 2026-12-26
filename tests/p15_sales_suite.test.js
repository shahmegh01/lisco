// Sales suite: tax rates, currencies, print templates, customers, quotation outcomes and
// revisions, proforma -> tax invoice -> credit note, payments, imports and the sales report.
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const testDbPath = path.join(__dirname, '..', 'data', `p15-test-${Date.now()}.db`);
process.env.SQLITE_PATH = testDbPath;
process.env.DB_CLIENT = 'sqlite';
process.env.INITIAL_ADMIN_PASSWORD = 'admin123';
process.env.INITIAL_SALES_PASSWORD = 'sales123';
process.env.PORT = '0';

const db = require('../server/db');
const { createApp } = require('../server/index');
const docs = require('../server/utils/documents');
const print = require('../server/utils/printTemplates');

let server;
let baseUrl;
let admin;
let rahul;
let priya;
let enquiryId;

const call = async (method, url, token, body) => {
  const r = await fetch(`${baseUrl}${url}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const type = r.headers.get('content-type') || '';
  return { status: r.status, body: type.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()), type };
};
const upload = async (url, token, name, content) => {
  const form = new FormData();
  form.append('file', new Blob([content], { type: 'text/csv' }), name);
  const r = await fetch(`${baseUrl}${url}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
  return { status: r.status, body: await r.json() };
};

const FY = docs.financialYear();
const item = (over = {}) => ({ name: 'Centrifugal pump', hsn_code: '8413', quantity: 2, unit_label: 'Nos', unit_price: 10000, discount_pct: 0, gst_rate: 18, ...over });
const customer = (over = {}) => ({ name: 'Asha Menon', company: 'Menon Agro', state: 'Maharashtra', phone: '+919833445566', ...over });
const today = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);

async function make(token, body) {
  const r = await call('POST', '/api/documents', token, { enquiryId, customer: customer(), items: [item()], ...body });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.document;
}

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
  admin = await login('admin', 'admin123');
  rahul = await login('rahul', 'sales123');
  priya = await login('priya', 'sales123');
  const s = await call('PUT', '/api/documents/settings', admin, { seller_name: 'Demo Pumps Pvt Ltd', seller_state: 'Gujarat', seller_gstin: '24ABCDE1234F1Z5', bank_account_number: '50100012345678' });
  assert.equal(s.status, 200);
  const created = await call('POST', '/api/enquiries', rahul, {
    exhibition_id: 1, company_name: 'Menon Agro', contact_name: 'Asha Menon', mobile: '+919833445566', state: 'Maharashtra',
    products: [{ product_id: 1, quantity: 3 }],
  });
  assert.equal(created.status, 201);
  enquiryId = created.body.enquiry.id;
});

test.after(async () => {
  await print.closeBrowser();
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.closeDb();
  if (fs.existsSync(testDbPath)) {
    try { fs.unlinkSync(testDbPath); } catch {}
  }
});

test('P15-1: the setup is seeded: GST rates, currencies, one print template per document type, products linked', async () => {
  const taxes = (await call('GET', '/api/sales-setup/taxes', admin)).body.taxes;
  assert.deepEqual(taxes.map((t) => t.rate), [0, 0.25, 3, 5, 12, 18, 28, 40]);
  assert.equal(taxes.find((t) => t.isDefault).rate, 18);
  const cur = (await call('GET', '/api/sales-setup/currencies', admin)).body.currencies;
  assert.deepEqual(cur.map((c) => c.code), ['INR', 'AED', 'EUR', 'GBP', 'USD']);
  const tpl = (await call('GET', '/api/sales-setup/print-templates', admin)).body.templates;
  assert.deepEqual([...new Set(tpl.map((t) => t.docType))].sort(), ['credit_note', 'invoice', 'proforma', 'quotation', 'receipt', 'sales_order']);
  assert.ok(tpl.every((t) => t.isDefault && t.isSystem));
  const products = (await call('GET', '/api/products', admin)).body.products;
  assert.ok(products.every((p) => p.tax_template_id && p.tax_name === 'GST 18%'));
  assert.equal((await call('POST', '/api/sales-setup/taxes', rahul, { name: 'x', rate: 5 })).status, 403);
  assert.equal((await call('GET', '/api/sales-setup/print-templates', rahul)).status, 403);
});

test('P15-2: tax rates are added, edited and protected; a rate change moves the products using it', async () => {
  const bad = await call('POST', '/api/sales-setup/taxes', admin, { name: 'Odd', rate: 55 });
  assert.equal(bad.status, 400);
  const t = (await call('POST', '/api/sales-setup/taxes', admin, { name: 'GST 7.5% (test)', rate: 7.5 })).body.tax;
  assert.equal(t.rate, 7.5);
  assert.equal((await call('POST', '/api/sales-setup/taxes', admin, { name: 'GST 7.5% (test)', rate: 7.5 })).status, 409);
  // A product moved to it, then the rate changes: the product follows.
  assert.equal((await call('PUT', '/api/products/2', admin, { tax_template_id: t.id })).status, 200);
  assert.equal((await call('PUT', `/api/sales-setup/taxes/${t.id}`, admin, { rate: 8 })).status, 200);
  const p2 = (await call('GET', '/api/products/2', admin)).body.product;
  assert.equal(Number(p2.gst_rate), 8);
  assert.match((await call('PUT', `/api/sales-setup/taxes/${t.id}`, admin, { isActive: false })).body.error, /product/);
  assert.equal((await call('DELETE', `/api/sales-setup/taxes/${t.id}`, admin)).status, 409);
  const def = (await call('GET', '/api/sales-setup/taxes', admin)).body.taxes.find((x) => x.isDefault);
  assert.match((await call('PUT', `/api/sales-setup/taxes/${def.id}`, admin, { isActive: false })).body.error, /default/);
  // Back to 18% for the rest of the tests.
  assert.equal((await call('PUT', '/api/products/2', admin, { tax_template_id: def.id })).status, 200);
  assert.equal((await call('DELETE', `/api/sales-setup/taxes/${t.id}`, admin)).status, 200);
  // The old GST % field still works and finds the matching rate.
  assert.equal((await call('PUT', '/api/products/3', admin, { gst_rate: 12 })).status, 200);
  const p3 = (await call('GET', '/api/products/3', admin)).body.product;
  const twelve = (await call('GET', '/api/sales-setup/taxes', admin)).body.taxes.find((x) => x.rate === 12);
  assert.equal(p3.tax_template_id, twelve.id);
});

let q1;
test('P15-3: a quotation makes a customer record; the next draft fills in from it; customers are private to their salesperson', async () => {
  const draft0 = (await call('GET', `/api/documents/draft?type=quotation&enquiryId=${enquiryId}`, rahul)).body;
  assert.equal(draft0.customerId, null);
  assert.ok(draft0.taxes.length >= 8 && draft0.currencies.length === 5 && draft0.templates.length === 1);
  q1 = await make(rahul, { type: 'quotation', customer: customer({ gstin: '27AAACM1234K1Z5', address: 'Pune' }) });
  assert.equal(q1.stage, 'open');
  assert.ok(q1.customerId);
  const draft = (await call('GET', `/api/documents/draft?type=quotation&enquiryId=${enquiryId}`, rahul)).body;
  assert.equal(draft.customerId, q1.customerId);
  assert.equal(draft.customer.gstin, '27AAACM1234K1Z5');
  assert.equal((await call('GET', `/api/customers/${q1.customerId}`, priya)).status, 403);
  const mine = (await call('GET', '/api/customers', rahul)).body.customers;
  assert.ok(mine.some((c) => c.id === q1.customerId));
  assert.ok(!(await call('GET', '/api/customers', priya)).body.customers.some((c) => c.id === q1.customerId));
  const dup = await call('POST', '/api/customers', admin, { company_name: 'Copy', gstin: '27AAACM1234K1Z5' });
  assert.equal(dup.status, 409);
  assert.equal((await call('DELETE', `/api/customers/${q1.customerId}`, admin)).status, 409);
});

test('P15-4: quotation outcomes: reject needs a reason, reopen, accept; an old validity date expires it', async () => {
  let r = await call('POST', `/api/documents/${q1.id}/stage`, rahul, { action: 'reject' });
  assert.equal(r.status, 400);
  r = await call('POST', `/api/documents/${q1.id}/stage`, rahul, { action: 'reject', reason: 'Price too high' });
  assert.equal(r.body.document.stage, 'rejected');
  assert.equal((await call('POST', `/api/documents/${q1.id}/stage`, priya, { action: 'reopen' })).status, 403);
  // A rejected quotation cannot become a proforma until reopened.
  assert.match((await call('GET', `/api/documents/draft?type=proforma&fromId=${q1.id}`, rahul)).body.error, /Reopen/);
  r = await call('POST', `/api/documents/${q1.id}/stage`, rahul, { action: 'reopen' });
  assert.equal(r.body.document.stage, 'open');
  r = await call('POST', `/api/documents/${q1.id}/stage`, rahul, { action: 'accept' });
  assert.equal(r.body.document.stage, 'accepted');
  assert.equal((await call('POST', `/api/documents/${q1.id}/stage`, rahul, { action: 'accept' })).status, 400);

  // A past "valid until" date is refused on a new quotation; one whose date has passed since it
  // was made (moved back here in the test database) shows as expired.
  const past = await call('POST', '/api/documents', rahul, { enquiryId, customer: customer(), items: [item()], type: 'quotation', validUntil: '2020-01-01' });
  assert.equal(past.status, 400);
  assert.equal(past.body.error, 'Valid until date is in the past. Choose today or a later date.');
  const old = await make(rahul, { type: 'quotation' });
  await db.run('UPDATE sales_documents SET valid_until = ? WHERE id = ?', ['2020-01-01', old.id]);
  const detail = (await call('GET', `/api/documents/${old.id}`, rahul)).body;
  assert.equal(detail.document.stage, 'expired');
  assert.ok(detail.actions.includes('accept') && detail.actions.includes('revise'));
  assert.deepEqual(detail.history.map((h) => h.action), ['document_created']);
});

test('P15-5: revisions: QT-...-R1, R2; the original is marked revised; the number series has no gaps', async () => {
  const q = await make(rahul, { type: 'quotation' });
  const r1 = await make(rahul, { type: 'quotation', fromId: q.id, mode: 'revise', items: [item({ unit_price: 9500 })] });
  assert.equal(r1.number, `${q.number}-R1`);
  assert.equal(r1.revisionNo, 1);
  assert.equal((await call('GET', `/api/documents/${q.id}`, rahul)).body.document.stage, 'revised');
  const again = await call('POST', '/api/documents', rahul, { type: 'quotation', fromId: q.id, mode: 'revise', enquiryId, customer: customer(), items: [item()] });
  assert.match(again.body.error, /already revised/);
  const r2 = await make(rahul, { type: 'quotation', fromId: r1.id, mode: 'revise' });
  assert.equal(r2.number, `${q.number}-R2`);
  const next = await make(rahul, { type: 'quotation' });
  assert.equal(Number(next.number.slice(-4)), Number(q.number.slice(-4)) + 1);
  const detail = (await call('GET', `/api/documents/${r2.id}`, rahul)).body;
  assert.deepEqual(detail.revisions.map((d) => d.number), [q.number, r1.number, r2.number]);
  const list = (await call('GET', '/api/documents?type=quotation&current=1', rahul)).body.documents;
  assert.ok(!list.some((d) => d.id === q.id || d.id === r1.id));
});

let pi;
let inv;
test('P15-6: proforma from a quotation, payments (admin only, checked), then the tax invoice carries them', async () => {
  const q = await make(rahul, { type: 'quotation' });
  pi = await make(rahul, { type: 'proforma', fromId: q.id });
  assert.equal(pi.paymentStatus, 'unpaid');
  assert.equal((await call('GET', `/api/documents/${q.id}`, rahul)).body.document.stage, 'accepted');
  assert.equal(pi.totals.grand, 23600); // 20000 + 18% IGST (Maharashtra from Gujarat)

  assert.equal((await call('POST', '/api/payments', rahul, { documentId: pi.id, amount: 1000, mode: 'cash', paidOn: today() })).status, 403);
  assert.match((await call('POST', '/api/payments', admin, { documentId: pi.id, amount: 30000, mode: 'cash', paidOn: today() })).body.error, /more than the balance/);
  assert.match((await call('POST', '/api/payments', admin, { documentId: pi.id, amount: 1000, mode: 'upi', paidOn: today() })).body.error, /UTR/);
  assert.match((await call('POST', '/api/payments', admin, { documentId: pi.id, amount: 1000, mode: 'cash', paidOn: '2999-01-01' })).body.error, /future/);
  const paid = await call('POST', '/api/payments', admin, { documentId: pi.id, amount: 10000, mode: 'upi', reference: 'UTR123', paidOn: today() });
  assert.equal(paid.status, 201);
  assert.match(paid.body.payment.receiptNumber, new RegExp(`^RCPT-${FY}-0001$`));
  assert.equal(paid.body.balance.status, 'partial');
  assert.equal(paid.body.balance.balance, 13600);
  const pd = (await call('GET', `/api/documents/${pi.id}`, rahul)).body;
  assert.ok(!pd.actions.includes('cancel'), 'a paid proforma cannot be cancelled');
  assert.ok(!pd.actions.includes('recordPayment'), 'salespeople do not record payments');
  const receipt = await call('GET', `/api/payments/${paid.body.payment.id}/receipt`, admin);
  assert.equal(receipt.body.subarray(0, 5).toString(), '%PDF-');

  inv = await make(rahul, { type: 'invoice', fromId: pi.id });
  assert.match(inv.number, new RegExp(`^INV-${FY}-0001$`));
  assert.equal(inv.stage, 'issued');
  assert.equal(inv.amountPaid, 10000);
  assert.equal(inv.paymentStatus, 'partial');
  assert.equal((await call('GET', `/api/documents/${pi.id}`, admin)).body.document.stage, 'invoiced');
  assert.match((await call('POST', '/api/payments', admin, { documentId: pi.id, amount: 100, mode: 'cash', paidOn: today() })).body.error, /against the tax invoice/);
  const rest = await call('POST', '/api/payments', admin, { documentId: inv.id, amount: 13600, mode: 'bank', reference: 'NEFT9', paidOn: today() });
  assert.equal(rest.body.balance.status, 'paid');
  const idet = (await call('GET', `/api/documents/${inv.id}`, admin)).body;
  assert.equal(idet.payments.length, 2);
  assert.equal(idet.balance.balance, 0);
});

test('P15-7: a tax invoice is locked: no revision, cancel only by an admin and only without payments', async () => {
  assert.match((await call('GET', `/api/documents/draft?type=invoice&fromId=${inv.id}&mode=revise`, admin)).body.error, /cannot be revised/);
  assert.equal((await call('PUT', `/api/documents/${inv.id}`, admin, { notes: 'x' })).status, 404);
  assert.match((await call('POST', `/api/documents/${inv.id}/stage`, admin, { action: 'cancel', reason: 'Mistake' })).body.error, /payments/);
  const lone = await make(rahul, { type: 'invoice' });
  assert.equal((await call('POST', `/api/documents/${lone.id}/stage`, rahul, { action: 'cancel', reason: 'Mistake' })).status, 403);
  assert.equal((await call('POST', `/api/documents/${lone.id}/stage`, admin, { action: 'cancel' })).status, 400);
  const c = await call('POST', `/api/documents/${lone.id}/stage`, admin, { action: 'cancel', reason: 'Wrong customer' });
  assert.equal(c.body.document.stage, 'cancelled');
  assert.equal(c.body.document.stageReason, 'Wrong customer');
  const send = await call('POST', `/api/documents/${lone.id}/send`, admin, { channel: 'email' });
  assert.match(send.body.error, /cancelled/);
  // An invoice without a company GSTIN is refused.
  await call('PUT', '/api/documents/settings', admin, { seller_gstin: '' });
  const noGst = await call('POST', '/api/documents', rahul, { type: 'invoice', enquiryId, customer: customer(), items: [item()] });
  assert.match(noGst.body.error, /GSTIN/);
  await call('PUT', '/api/documents/settings', admin, { seller_gstin: '24ABCDE1234F1Z5' });
});

test('P15-8: credit notes: admin only, a reason, at most the invoice total; they reduce what is due', async () => {
  const fresh = await make(rahul, { type: 'invoice' });
  const base = { type: 'credit_note', fromId: fresh.id, enquiryId, customer: customer(), items: [item({ quantity: 1 })] };
  assert.equal((await call('POST', '/api/documents', rahul, { ...base, reason: 'Return' })).status, 403);
  assert.match((await call('POST', '/api/documents', admin, base)).body.error, /reason/);
  assert.match((await call('POST', '/api/documents', admin, { ...base, reason: 'Too much', items: [item({ quantity: 3 })] })).body.error, /at most/);
  const cn = await make(admin, { ...base, reason: 'One pump returned' });
  assert.match(cn.number, new RegExp(`^CN-${FY}-0001$`));
  assert.equal(cn.totals.grand, 11800);
  const after = (await call('GET', `/api/documents/${fresh.id}`, admin)).body;
  assert.equal(after.balance.credited, 11800);
  assert.equal(after.balance.balance, 11800);
  assert.equal(after.document.paymentStatus, 'partial');
  assert.deepEqual(after.derived.map((d) => d.number), [cn.number]);
  const draft = (await call('GET', `/api/documents/draft?type=credit_note&fromId=${fresh.id}`, admin)).body;
  assert.equal(draft.creditable, 11800);
  // Cancelling the credit note puts the amount back.
  await call('POST', `/api/documents/${cn.id}/stage`, admin, { action: 'cancel', reason: 'Entered twice' });
  assert.equal((await call('GET', `/api/documents/${fresh.id}`, admin)).body.balance.balance, 23600);
});

test('P15-9: a quotation in US dollars keeps cents, records the rate and shows the rupee total', async () => {
  await call('PUT', '/api/enquiries/' + enquiryId, rahul, { country: 'United Arab Emirates' });
  const usd = await make(rahul, { type: 'quotation', currency: 'USD', items: [item({ unit_price: 120.55, quantity: 3 })] });
  assert.equal(usd.currency, 'USD');
  assert.equal(usd.supplyType, 'export');
  assert.equal(usd.totals.grand, 361.65);
  assert.equal(usd.exchangeRate, 84);
  assert.equal(usd.totals.grandInr, docs.round2(361.65 * 84));
  assert.equal((await call('POST', '/api/documents', rahul, { type: 'quotation', enquiryId, customer: customer(), items: [item()], currency: 'XYZ' })).status, 400);
  const row = await db.get('SELECT * FROM sales_documents WHERE id = ?', [usd.id]);
  const items = await db.query('SELECT * FROM sales_document_items WHERE document_id = ?', [usd.id]);
  const ctx = print.buildContext(row, items, { currency: await docs.getCurrency('USD') });
  assert.equal(ctx.totals.grand, '$361.65');
  assert.equal(ctx.totals.inWords, 'US Dollars Three Hundred Sixty One and Sixty Five Cents Only');
  assert.ok(ctx.currency.isForeign && ctx.doc.isExport);
  await call('PUT', '/api/enquiries/' + enquiryId, rahul, { country: 'India' });
});

test('P15-10: print templates: copy, edit with checks, live preview, default per type; documents print with their template', async () => {
  const list = (await call('GET', '/api/sales-setup/print-templates', admin)).body.templates;
  const std = list.find((t) => t.docType === 'quotation');
  const copy = (await call('POST', '/api/sales-setup/print-templates', admin, { copyFromId: std.id, name: 'Export quotation' })).body.template;
  assert.equal(copy.isDefault, false);
  assert.match(copy.html, /doc\.title/);
  let r = await call('PUT', `/api/sales-setup/print-templates/${copy.id}`, admin, { html: '{{#if doc.title}}<h1>x' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /error/);
  r = await call('PUT', `/api/sales-setup/print-templates/${copy.id}`, admin, { html: '<script>alert(1)</script>' });
  assert.match(r.body.error, /script/);
  r = await call('PUT', `/api/sales-setup/print-templates/${copy.id}`, admin, { html: '<h1 class="t">{{doc.title}} {{doc.number}}</h1><p>{{customer.company}}</p>', css: '.t{color:red}' });
  assert.equal(r.status, 200);
  const prev = await call('POST', '/api/sales-setup/print-templates/preview', admin, { docType: 'quotation', html: r.body.template.html, css: r.body.template.css });
  assert.match(prev.body.html, /QUOTATION QT-/);
  assert.match(prev.body.html, /Sabarmati Textile Mills/);
  const real = await call('POST', '/api/sales-setup/print-templates/preview', admin, { docType: 'quotation', html: '{{customer.company}} {{totals.grand}}', documentId: q1.id });
  assert.match(real.body.html, /Menon Agro &#x20b9;|Menon Agro ₹/);
  // Escaping: customer text never becomes HTML.
  const ctx = print.sampleContext('quotation', {}, null);
  ctx.customer.company = '<img src=x onerror=alert(1)>';
  assert.doesNotMatch(print.documentHtml({ html: '{{customer.company}}', css: '' }, ctx), /<img src=x/);

  const q = await make(rahul, { type: 'quotation', templateId: copy.id });
  assert.equal(q.printTemplateId, copy.id);
  assert.equal((await call('POST', '/api/documents', rahul, { type: 'quotation', enquiryId, customer: customer(), items: [item()], templateId: list.find((t) => t.docType === 'invoice').id })).status, 400);
  const pdf = await call('GET', `/api/documents/${q.id}/pdf`, rahul);
  assert.equal(pdf.body.subarray(0, 5).toString(), '%PDF-');

  assert.match((await call('DELETE', `/api/sales-setup/print-templates/${std.id}`, admin)).body.error, /default/);
  assert.equal((await call('PUT', `/api/sales-setup/print-templates/${copy.id}`, admin, { isDefault: true })).status, 200);
  const after = (await call('GET', '/api/sales-setup/print-templates', admin)).body.templates.filter((t) => t.docType === 'quotation');
  assert.deepEqual(after.filter((t) => t.isDefault).map((t) => t.id), [copy.id]);
  r = await call('PUT', `/api/sales-setup/print-templates/${std.id}`, admin, { restoreOriginal: true });
  assert.equal(r.body.template.html, print.ORIGINAL.html('quotation'));
  await call('PUT', `/api/sales-setup/print-templates/${std.id}`, admin, { isDefault: true });
  assert.equal((await call('DELETE', `/api/sales-setup/print-templates/${copy.id}`, admin)).status, 200);
});

test('P15-11: without Chrome every PDF falls back to the built-in design', async () => {
  process.env.PDF_ENGINE = 'builtin';
  try {
    const pdf = await call('GET', `/api/documents/${inv.id}/pdf`, admin);
    assert.equal(pdf.body.subarray(0, 5).toString(), '%PDF-');
    const pay = await db.get('SELECT id FROM payments LIMIT 1');
    const receipt = await call('GET', `/api/payments/${pay.id}/receipt`, admin);
    assert.equal(receipt.body.subarray(0, 5).toString(), '%PDF-');
    const settings = (await call('GET', '/api/documents/settings', admin)).body;
    assert.equal(settings.printEngine, 'builtin');
  } finally {
    delete process.env.PDF_ENGINE;
  }
});

test('P15-12: importing products and customers: preview first, then only rows without errors are saved', async () => {
  const csv = [
    'Name,SKU,Category,Price,Unit,HSN code,GST %',
    'Diesel pump 10 HP,DP-10,New Pumps,"1,25,000",Nos,8413,18',
    'Broken row,,,abc,,12,18',
    'Seal kit,SEAL-1,Spares,450,Set,8484,99',
  ].join('\n');
  const prev = await upload('/api/import/products/preview', admin, 'products.csv', csv);
  assert.equal(prev.status, 200);
  assert.deepEqual(prev.body.summary, { add: 1, update: 0, error: 2, total: 3 });
  assert.match(prev.body.rows[1].errors.join(' '), /Price/);
  assert.match(prev.body.rows[1].errors.join(' '), /HSN/);
  assert.match(prev.body.rows[2].errors.join(' '), /No tax rate "99"/);
  assert.match(prev.body.notes.join(' '), /New Pumps/);
  assert.equal((await db.get("SELECT COUNT(*) AS n FROM products WHERE sku = 'DP-10'")).n, 0, 'preview saves nothing');
  const done = await upload('/api/import/products/commit', admin, 'products.csv', csv);
  assert.equal(done.body.imported, 1);
  const p = await db.get("SELECT * FROM products WHERE sku = 'DP-10'");
  assert.equal(Number(p.unit_price), 125000);
  assert.ok(p.tax_template_id && p.category_id);
  // Same SKU again updates it.
  const again = await upload('/api/import/products/preview', admin, 'p.csv', 'name,sku,price\nDiesel pump 10 HP,dp-10,120000');
  assert.deepEqual(again.body.summary, { add: 0, update: 1, error: 0, total: 1 });
  assert.equal((await upload('/api/import/products/preview', rahul, 'p.csv', 'name,price\nx,1')).status, 403);
  assert.match((await upload('/api/import/products/preview', admin, 'p.csv', 'sku\nX')).body.error, /Name, Price/);

  const cust = 'Company,Contact name,GSTIN,Phone,State,Currency\nKaveri Foods,Ravi,29AAACK1234K1Z5,9845012345,Karnataka,INR\nBad GST,,123,,,\nGulf LLC,Omar,,+971501234567,,AED';
  const cp = await upload('/api/import/customers/preview', admin, 'c.csv', cust);
  assert.deepEqual(cp.body.summary, { add: 2, update: 0, error: 1, total: 3 });
  const cc = await upload('/api/import/customers/commit', admin, 'c.csv', cust);
  assert.equal(cc.body.imported, 2);
  const k = await db.get("SELECT * FROM customers WHERE gstin = '29AAACK1234K1Z5'");
  assert.equal(k.billing_state, 'Karnataka');
  const sample = await fetch(`${baseUrl}/api/import/customers/sample.csv`, { headers: { Authorization: `Bearer ${admin}` } });
  assert.match(await sample.text(), /^\uFEFF?Company,Contact name,GSTIN/);
});

test('P15-13: the sales report adds up quoted, won, invoiced, received and due in rupees', async () => {
  const r = await call('GET', '/api/reports/sales', admin);
  assert.equal(r.status, 200);
  const t = r.body.totals;
  const quotes = await db.query("SELECT * FROM sales_documents WHERE doc_type = 'quotation' AND stage <> 'revised'");
  assert.equal(t.quotations, quotes.length);
  assert.equal(t.quoted, docs.round2(quotes.reduce((s, d) => s + Number(d.grand_total_inr), 0)));
  assert.equal(t.accepted, quotes.filter((d) => d.stage === 'accepted').length);
  const pays = await db.query('SELECT amount_inr FROM payments');
  assert.equal(t.received, docs.round2(pays.reduce((s, p) => s + Number(p.amount_inr), 0)));
  assert.ok(t.outstanding > 0);
  assert.ok(r.body.bySalesperson.some((s) => s.name === 'Rahul Sharma'));
  assert.ok(r.body.rejectionReasons.every((x) => x.count > 0));
  assert.equal((await call('GET', '/api/reports/sales', rahul)).status, 403);
  const summary = (await call('GET', '/api/documents/summary', rahul)).body.summary;
  assert.ok(summary.quotation.total > 0 && summary.invoice.total > 0);
});

test('P15-14: branches and bank accounts: the default mirrors the settings; a document uses the branch and account chosen', async () => {
  // Settings saved earlier made the default branch and account.
  let branches = (await call('GET', '/api/sales-setup/branches', admin)).body.branches;
  assert.equal(branches.length, 1);
  assert.equal(branches[0].gstin, '24ABCDE1234F1Z5');
  assert.ok(branches[0].isDefault);
  let banks = (await call('GET', '/api/sales-setup/banks', admin)).body.banks;
  assert.equal(banks.length, 1);
  assert.ok(banks[0].isDefault);
  assert.equal((await call('GET', '/api/sales-setup/banks', rahul)).body.banks[0].accountNumber, undefined, 'salespeople do not see account numbers');
  assert.equal((await call('POST', '/api/sales-setup/branches', rahul, { name: 'x', legalName: 'x' })).status, 403);

  // A second branch in Maharashtra, with its own account.
  assert.match((await call('POST', '/api/sales-setup/branches', admin, { name: 'Pune', legalName: 'Demo Pumps Pvt Ltd', gstin: '27ABCDE1234F1Z5', state: 'Gujarat' })).body.error, /registered in Maharashtra/);
  const pune = (await call('POST', '/api/sales-setup/branches', admin, { name: 'Pune', legalName: 'Demo Pumps Pvt Ltd', gstin: '27ABCDE1234F1Z5', address: 'Hinjewadi, Pune' })).body.branch;
  assert.equal(pune.state, 'Maharashtra');
  assert.equal(pune.isDefault, false);
  assert.match((await call('POST', '/api/sales-setup/banks', admin, { bankName: 'ICICI', accountNumber: '12', ifsc: 'ICIC0001234' })).body.error, /6 to 34/);
  const icici = (await call('POST', '/api/sales-setup/banks', admin, { bankName: 'ICICI Bank', accountName: 'Demo Pumps', accountNumber: '000405001234', ifsc: 'icic0000004', branchId: pune.id })).body.bank;
  assert.equal(icici.label, 'ICICI Bank 1234');
  assert.equal(icici.ifsc, 'ICIC0000004');

  // The draft offers both; choosing Pune makes a Maharashtra customer intra-state and picks Pune's account.
  const draft = (await call('GET', `/api/documents/draft?type=invoice&enquiryId=${enquiryId}`, rahul)).body;
  assert.equal(draft.branches.length, 2);
  assert.equal(draft.banks.length, 2);
  const inv2 = await make(rahul, { type: 'invoice', branchId: pune.id });
  assert.equal(inv2.supplyType, 'intra');
  const row = await db.get('SELECT * FROM sales_documents WHERE id = ?', [inv2.id]);
  assert.equal(row.company_branch_id, pune.id);
  assert.equal(row.bank_account_id, icici.id);
  const seller = JSON.parse(row.seller_json);
  assert.equal(seller.seller_gstin, '27ABCDE1234F1Z5');
  assert.equal(seller.seller_branch, 'Pune');
  assert.equal(seller.bank_account_number, '000405001234');
  // A quotation from the default branch keeps IGST and records no bank account.
  const q = await make(rahul, { type: 'quotation' });
  const qrow = await db.get('SELECT * FROM sales_documents WHERE id = ?', [q.id]);
  assert.equal(q.supplyType, 'inter');
  assert.equal(qrow.bank_account_id, null);
  // The proforma made from that invoice's family keeps the branch.
  const fromDraft = (await call('GET', `/api/documents/draft?type=credit_note&fromId=${inv2.id}`, admin)).body;
  assert.equal(fromDraft.branchId, pune.id);

  // Defaults: switching the default copies it into the settings; used rows cannot be deleted.
  assert.match((await call('PUT', `/api/sales-setup/branches/${branches[0].id}`, admin, { isActive: false })).body.error, /default/);
  assert.equal((await call('PUT', `/api/sales-setup/branches/${pune.id}`, admin, { isDefault: true })).status, 200);
  assert.equal((await call('GET', '/api/documents/settings', admin)).body.settings.seller_gstin, '27ABCDE1234F1Z5');
  assert.equal((await call('DELETE', `/api/sales-setup/branches/${pune.id}`, admin)).status, 400);
  assert.equal((await call('PUT', `/api/sales-setup/branches/${branches[0].id}`, admin, { isDefault: true })).status, 200);
  assert.equal((await call('DELETE', `/api/sales-setup/branches/${pune.id}`, admin)).status, 409);
  assert.equal((await call('DELETE', `/api/sales-setup/banks/${icici.id}`, admin)).status, 409);
  assert.equal((await call('PUT', `/api/sales-setup/banks/${icici.id}`, admin, { isActive: false })).status, 200);
  assert.match((await call('POST', '/api/documents', rahul, { type: 'invoice', enquiryId, customer: customer(), items: [item()], bankAccountId: icici.id })).body.error, /valid bank account/);
  // Saving the company in the old settings form updates the default branch too.
  await call('PUT', '/api/documents/settings', admin, { seller_address: 'GIDC, Ahmedabad' });
  branches = (await call('GET', '/api/sales-setup/branches', admin)).body.branches;
  assert.equal(branches.find((b) => b.isDefault).address, 'GIDC, Ahmedabad');
  banks = (await call('GET', '/api/sales-setup/banks', admin)).body.banks;
  assert.equal(banks.length, 2);
});
