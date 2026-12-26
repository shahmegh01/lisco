// Quotations and proforma invoices: GST maths, numbering, permissions, PDF, public link, sending.
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const testDbPath = path.join(__dirname, '..', 'data', `p12-test-${Date.now()}.db`);
process.env.SQLITE_PATH = testDbPath;
process.env.DB_CLIENT = 'sqlite';
process.env.INITIAL_ADMIN_PASSWORD = 'admin123';
process.env.INITIAL_SALES_PASSWORD = 'sales123';
process.env.PORT = '0';
process.env.PUBLIC_BASE_URL = 'https://lisco.example.test';

const db = require('../server/db');
const { createApp } = require('../server/index');
const docs = require('../server/utils/documents');
const config = require('../server/config');
const inbox = require('../server/utils/inbox');
const whatsapp = require('../server/utils/whatsapp');
const email = require('../server/utils/email');
const { startFakeMeta, useFakeMeta, template } = require('./helpers/fakeMeta');

let server;
let baseUrl;
let adminToken;
let rahulToken;
let priyaToken;
let enquiryId;
let products;

const call = (method, url, token, body) => fetch(`${baseUrl}${url}`, {
  method,
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});

const item = (over = {}) => ({ name: 'Centrifugal pump', hsn_code: '8413', quantity: 2, unit_label: 'Nos', unit_price: 10000, discount_pct: 10, gst_rate: 18, ...over });
const customer = (over = {}) => ({ name: 'Asha Menon', company: 'Menon Agro', state: 'Maharashtra', phone: '+919833445566', ...over });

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
  priyaToken = await login('priya', 'sales123');

  const catalog = await (await call('GET', '/api/products', rahulToken)).json();
  products = catalog.products.filter((p) => p.is_active);
  const created = await call('POST', '/api/enquiries', rahulToken, {
    exhibition_id: 1,
    company_name: 'Menon Agro',
    contact_name: 'Asha Menon',
    mobile: '+919833445566',
    state: 'Maharashtra',
    products: [{ product_id: products[0].id, quantity: 3 }],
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

test('P12-1: GST maths splits CGST/SGST within the state, IGST across states, none for export', () => {
  const lines = [item(), item({ name: 'Valve', quantity: 1, unit_price: 999.99, discount_pct: 0, gst_rate: 5 })];
  const intra = docs.calculate(lines, 'intra').totals;
  assert.equal(intra.subtotal, 20999.99);
  assert.equal(intra.discount_total, 2000);
  assert.equal(intra.taxable_total, 18999.99);
  // 18000 * 18% = 3240, 999.99 * 5% = 50.00
  assert.equal(intra.cgst_total + intra.sgst_total, 3290);
  assert.equal(intra.igst_total, 0);
  assert.equal(intra.grand_total, 22290);
  assert.equal(intra.round_off, 0.01);

  const inter = docs.calculate(lines, 'inter').totals;
  assert.equal(inter.igst_total, 3290);
  assert.equal(inter.cgst_total, 0);

  const exp = docs.calculate(lines, 'export').totals;
  assert.equal(exp.igst_total + exp.cgst_total + exp.sgst_total, 0);
  assert.equal(exp.grand_total, 19000);
});

test('P12-2: supply type, amount in words and financial year', () => {
  assert.equal(docs.resolveSupplyType('auto', 'Gujarat', { state: 'gujarat' }), 'intra');
  assert.equal(docs.resolveSupplyType('auto', 'Gujarat', { state: 'Maharashtra' }), 'inter');
  // The GSTIN's state code wins over a typed state.
  assert.equal(docs.resolveSupplyType('auto', 'Gujarat', { state: 'Maharashtra', gstin: '24ABCDE1234F1Z5' }), 'intra');
  assert.equal(docs.resolveSupplyType('auto', 'Gujarat', { state: 'Dubai', country: 'UAE' }), 'export');
  assert.equal(docs.resolveSupplyType('inter', 'Gujarat', { state: 'Gujarat' }), 'inter');
  assert.equal(docs.normaliseState('Orissa'), 'Odisha');
  assert.equal(docs.stateCode('Tamil Nadu'), '33');

  assert.equal(docs.amountInWords(123456.5), 'Rupees One Lakh Twenty Three Thousand Four Hundred Fifty Six and Fifty Paise Only');
  assert.equal(docs.amountInWords(25000000), 'Rupees Two Crore Fifty Lakh Only');
  assert.equal(docs.amountInWords(0), 'Rupees Zero Only');

  assert.equal(docs.financialYear(new Date('2027-03-31T10:00:00')), '2026-27');
  assert.equal(docs.financialYear(new Date('2026-04-01T10:00:00')), '2026-27');
});

test('P12-3: billing settings are admin-only and validated', async () => {
  assert.equal((await call('PUT', '/api/documents/settings', rahulToken, { seller_name: 'X' })).status, 403);
  const bad = await call('PUT', '/api/documents/settings', adminToken, { seller_gstin: 'NOT-A-GSTIN' });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /GSTIN/);
  assert.equal((await call('PUT', '/api/documents/settings', adminToken, { bank_ifsc: '12345' })).status, 400);
  const ok = await call('PUT', '/api/documents/settings', adminToken, {
    seller_name: 'Apex Pumps Pvt Ltd', seller_gstin: '24abcde1234f1z5', seller_state: 'gujarat', seller_address: 'Plot 12, GIDC, Ahmedabad',
    bank_name: 'HDFC Bank', bank_account_name: 'Apex Pumps Pvt Ltd', bank_account_number: '50200012345678', bank_ifsc: 'hdfc0001234',
  });
  assert.equal(ok.status, 200);
  const { settings } = await ok.json();
  assert.equal(settings.seller_gstin, '24ABCDE1234F1Z5');
  assert.equal(settings.seller_state, 'Gujarat');
  assert.equal(settings.bank_ifsc, 'HDFC0001234');
});

test('P12-4: the draft is filled from the enquiry, and only for its own salesperson or an admin', async () => {
  const r = await call('GET', `/api/documents/draft?type=quotation&enquiryId=${enquiryId}`, rahulToken);
  assert.equal(r.status, 200);
  const draft = await r.json();
  assert.equal(draft.customer.company, 'Menon Agro');
  assert.equal(draft.customer.state, 'Maharashtra');
  assert.equal(draft.items.length, 1);
  assert.equal(draft.items[0].quantity, 3);
  assert.equal(draft.sellerState, 'Gujarat');
  assert.ok(draft.validUntil, 'quotation gets a validity date');
  assert.equal((await call('GET', `/api/documents/draft?type=quotation&enquiryId=${enquiryId}`, priyaToken)).status, 403);
  assert.equal((await call('GET', `/api/documents/draft?type=quotation&enquiryId=${enquiryId}`, adminToken)).status, 200);
});

test('P12-5: input is validated', async () => {
  const base = { type: 'quotation', enquiryId, customer: customer() };
  const cases = [
    [{ ...base, items: [] }, /at least one item/],
    [{ ...base, items: [item({ discount_pct: 150 })] }, /discount/],
    [{ ...base, items: [item({ gst_rate: 50 })] }, /GST/],
    [{ ...base, items: [item({ quantity: 0 })] }, /quantity/],
    [{ ...base, items: [item()], customer: customer({ gstin: 'ABC' }) }, /GSTIN/],
    [{ ...base, items: [item()], customer: { name: '', company: '' } }, /customer name or company/],
    [{ ...base, type: 'receipt', items: [item()] }, /quotation, sales order, proforma invoice, tax invoice or credit note/],
  ];
  for (const [body, re] of cases) {
    const r = await call('POST', '/api/documents', rahulToken, body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match((await r.json()).error, re);
  }
  assert.equal((await call('POST', '/api/documents', priyaToken, { ...base, items: [item()] })).status, 403);
});

let quotation;

test('P12-6: a quotation gets the next number, IGST for another state, and a PDF', async () => {
  const r = await call('POST', '/api/documents', rahulToken, { type: 'quotation', enquiryId, customer: customer(), items: [item()], notes: 'Includes installation.' });
  assert.equal(r.status, 201);
  quotation = (await r.json()).document;
  assert.match(quotation.number, new RegExp(`^QT-${docs.financialYear()}-0001$`));
  assert.equal(quotation.supplyType, 'inter');
  assert.equal(quotation.totals.igst, 3240);
  assert.equal(quotation.totals.grand, 21240);
  assert.equal(quotation.status, 'created');

  const second = await (await call('POST', '/api/documents', rahulToken, { type: 'quotation', enquiryId, customer: customer({ state: 'Gujarat' }), items: [item()] })).json();
  assert.match(second.document.number, /-0002$/);
  assert.equal(second.document.supplyType, 'intra');
  assert.equal(second.document.totals.cgst, 1620);
  assert.equal(second.document.totals.sgst, 1620);

  const pdf = await call('GET', `/api/documents/${quotation.id}/pdf`, rahulToken);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  const bytes = Buffer.from(await pdf.arrayBuffer());
  assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
  assert.ok(bytes.length > 1500);
  assert.equal((await call('GET', `/api/documents/${quotation.id}/pdf`, priyaToken)).status, 403);
  assert.equal((await call('GET', `/api/documents/${quotation.id}/pdf`, adminToken)).status, 200);
});

test('P12-7: lists are separated by salesperson', async () => {
  const mine = await (await call('GET', '/api/documents', rahulToken)).json();
  assert.ok(mine.documents.length >= 2);
  assert.ok(mine.documents.every((d) => d.enquiryId === enquiryId));
  const priya = await (await call('GET', '/api/documents', priyaToken)).json();
  assert.equal(priya.documents.filter((d) => d.enquiryId === enquiryId).length, 0);
  const all = await (await call('GET', `/api/documents?type=quotation&search=${encodeURIComponent('Menon')}`, adminToken)).json();
  assert.ok(all.documents.length >= 2);
  assert.equal((await call('GET', `/api/documents/${quotation.id}`, priyaToken)).status, 403);
});

test('P12-8: a proforma invoice is made from a quotation in one step', async () => {
  const draft = await (await call('GET', `/api/documents/draft?type=proforma&fromId=${quotation.id}`, rahulToken)).json();
  assert.equal(draft.items.length, 1);
  assert.equal(draft.items[0].discount_pct, 10);
  assert.match(draft.notes, new RegExp(quotation.number));
  assert.match(draft.terms, /proforma/i);
  const r = await call('POST', '/api/documents', rahulToken, { type: 'proforma', fromId: quotation.id, customer: draft.customer, items: draft.items, notes: draft.notes, terms: draft.terms, supplyType: draft.supplyType });
  assert.equal(r.status, 201);
  const pi = (await r.json()).document;
  assert.match(pi.number, new RegExp(`^PI-${docs.financialYear()}-0001$`));
  assert.equal(pi.sourceDocumentId, quotation.id);
  assert.equal(pi.totals.grand, quotation.totals.grand);
  assert.equal((await call('POST', '/api/documents', priyaToken, { type: 'proforma', fromId: quotation.id, customer: draft.customer, items: draft.items })).status, 403);
});

test('P12-9: the public PDF link works only with the exact token', async () => {
  const row = await db.get('SELECT public_token, doc_number FROM sales_documents WHERE id = ?', [quotation.id]);
  assert.match(row.public_token, /^[a-f0-9]{48}$/);
  const ok = await fetch(`${baseUrl}/d/${row.public_token}/${row.doc_number}.pdf`);
  assert.equal(ok.status, 200);
  assert.equal(Buffer.from(await ok.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
  assert.equal((await fetch(`${baseUrl}/d/${'0'.repeat(48)}/x.pdf`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/d/not-a-token/x.pdf`)).status, 404);
  assert.equal(docs.publicPdfUrl({ public_token: row.public_token, doc_number: row.doc_number }), `https://lisco.example.test/d/${row.public_token}/${row.doc_number}.pdf`);
});

test('P12-10: sending without WhatsApp set up fails clearly and is recorded on the document', async () => {
  const r = await call('POST', `/api/documents/${quotation.id}/send`, rahulToken);
  assert.equal(r.status, 502);
  const body = await r.json();
  assert.match(body.error, /not set up|not found/i);
  assert.equal(body.document.status, 'failed');
  assert.equal((await call('POST', `/api/documents/${quotation.id}/send`, priyaToken)).status, 403);
});

test('P12-11: documents go out on WhatsApp (template outside 24h, file inside) and by email; delivery updates move forward, never back', async () => {
  const fake = await startFakeMeta({
    templates: [
      template('quotation_document', 'Dear {{1}}, please find quotation {{2}} from {{3}}.', { documentHeader: true }),
      template('proforma_invoice_document', 'Dear {{1}}, please find proforma invoice {{2}} from {{3}}.', { documentHeader: true }),
    ],
  });
  const restore = useFakeMeta(config, fake);
  const savedEmail = { ...config.email };
  Object.assign(config.email, { transport: 'json', fromAddress: 'sales@lisco.test' });
  try {
    await whatsapp.syncTemplates();
    // Outside the 24-hour window: the approved document template, with the PDF as its header.
    let r = await call('POST', `/api/documents/${quotation.id}/send`, rahulToken, { channel: 'whatsapp' });
    let body = await r.json();
    assert.equal(r.status, 200, body.error);
    assert.equal(body.send.via, 'template');
    let sent = fake.sends().at(-1);
    assert.equal(sent.template.name, 'quotation_document');
    const header = sent.template.components.find((c) => c.type === 'header');
    assert.match(header.parameters[0].document.link, /^https:\/\/lisco\.example\.test\/d\/[a-f0-9]{48}\//);
    assert.equal(body.document.status, 'sent');
    assert.equal(body.document.sentVia, 'whatsapp');

    // Delivery updates from Meta.
    const msgId = (await db.get('SELECT message_id FROM sales_documents WHERE id = ?', [quotation.id])).message_id;
    const wamid = (await db.get('SELECT external_id FROM messages WHERE id = ?', [msgId])).external_id;
    const update = (status, errors) => whatsapp.handleWebhook({
      object: 'whatsapp_business_account',
      entry: [{ changes: [{ field: 'messages', value: { statuses: [{ id: wamid, status, ...(errors ? { errors } : {}) }] } }] }],
    });
    const docStatus = async () => (await db.get('SELECT status, send_error FROM sales_documents WHERE id = ?', [quotation.id]));
    await update('delivered');
    assert.equal((await docStatus()).status, 'delivered');
    await update('read');
    assert.equal((await docStatus()).status, 'read');
    await update('delivered');
    assert.equal((await docStatus()).status, 'read');
    await update('failed', [{ code: 131031, message: 'Business Account locked' }]);
    const failed = await docStatus();
    assert.equal(failed.status, 'failed');
    assert.match(failed.send_error, /131031/);

    // The visitor writes: the window opens and the next document goes as a plain file.
    const conv = await inbox.conversationForEnquiry(enquiryId, 'whatsapp');
    await inbox.addMessage({ conversationId: conv.id, direction: 'in', body: 'Please send the price', externalId: 'wamid.IN1', status: 'received' });
    r = await call('POST', `/api/documents/${quotation.id}/send`, rahulToken, { channel: 'whatsapp' });
    body = await r.json();
    assert.equal(r.status, 200, body.error);
    assert.equal(body.send.via, 'attachment');
    sent = fake.sends().at(-1);
    assert.equal(sent.type, 'document');
    assert.equal(sent.document.filename, `${quotation.number}.pdf`);

    // By email: refused without an address, attached to an email once there is one.
    r = await call('POST', `/api/documents/${quotation.id}/send`, rahulToken, { channel: 'email' });
    assert.equal(r.status, 502);
    assert.match((await r.json()).error, /email/i);
    await call('PUT', `/api/enquiries/${enquiryId}`, rahulToken, { email: 'asha@menonagro.test' });
    r = await call('POST', `/api/documents/${quotation.id}/send`, rahulToken, { channel: 'email' });
    body = await r.json();
    assert.equal(r.status, 200, body.error);
    assert.equal(body.document.sentVia, 'email');
    const mail = email.recorded.at(-1);
    assert.equal(mail.to, 'asha@menonagro.test');
    assert.deepEqual(mail.attachments, [`${quotation.number}.pdf`]);
  } finally {
    restore();
    Object.assign(config.email, savedEmail);
    await fake.close();
  }
});

test('P12-12: products keep an HSN code and GST rate', async () => {
  const id = products[0].id;
  const put = (body) => fetch(`${baseUrl}/api/products/${id}`, {
    method: 'PUT', headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await put({ hsn_code: 'abc' })).status, 400);
  assert.equal((await put({ gst_rate: 55 })).status, 400);
  const ok = await put({ hsn_code: '84137010', gst_rate: 12 });
  assert.equal(ok.status, 200);
  const draft = await (await call('GET', `/api/documents/draft?type=quotation&enquiryId=${enquiryId}`, rahulToken)).json();
  assert.equal(draft.items[0].hsn_code, '84137010');
  assert.equal(draft.items[0].gst_rate, 12);
});
