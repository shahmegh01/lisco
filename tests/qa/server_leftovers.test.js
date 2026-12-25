// QA SERVER LEFTOVERS: API checks (no browser) for the last server fixes of this round:
//   SL1 a salesperson's own customer is linked on a new document by its GSTIN, even when an older
//       customer of another salesperson has the same GSTIN (both saved before GSTINs were unique)
//   SL2 prices with 2 decimals are accepted at any size and 3 decimals refused: product create,
//       edit and import
//   SL3 the printed GST-by-rate table adds up to the document's saved CGST and SGST, also on
//       documents saved before the rounding change
//   SL4 label names in Hindi or Gujarati (letters with vowel signs)
//   SL5 the unknown-assignee message names the screen's "Unassigned" choice
//   SL6 a welcome message's template is checked with Meta even before "Refresh from Meta"; when
//       it can't be, the entry is saved with a warning
//   SL7 WhatsApp that can't be reached, or answers too late, is reported in plain words (replies,
//       welcomes, template refresh, the Integrations page); the reason goes to the server log only
//   SL8 the bell leaves out alerts about chats the person can no longer open, and counts only
//       what it lists
//
// It runs its own app on a throwaway SQLite database, with a fake WhatsApp (Meta) server where one
// is needed, so nothing is ever sent:
//   NODE_ENV=test node --test tests/qa/server_leftovers.test.js
process.env.NODE_TEST_CONTEXT = process.env.NODE_TEST_CONTEXT || '1';
const http = require('node:http');
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./helpers');
const { startFakeMeta, useFakeMeta, template } = require('../helpers/fakeMeta');

const SKIP = process.env.QA_BASE_URL ? 'needs its own app with a fake WhatsApp' : false;
const T = { skip: SKIP, timeout: 60000 };

let base; let c; let db; let inbox; let config; let print;
let admin; let rahul; let priya;
const uid = {};
const RUN = Date.now().toString(36).toUpperCase();
let seq = 0;

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------
const api = (method, url, token, body) => c.api(method, url, { token, body });
const newMobile = () => `96${String(Date.now()).slice(-5)}${String(seq += 1).padStart(3, '0')}`;
// A GSTIN of this state, different every time: 27AAACB0002K1Z7, 27AAACC0003K1Z7, ...
const newGstin = (state) => { seq += 1; return `${state}AAAC${String.fromCharCode(65 + (seq % 26))}${String(seq).padStart(4, '0')}K1Z7`; };
const money = (s) => Number(String(s).replace(/[^\d.]/g, '')) * (/^\u2212/.test(String(s)) ? -1 : 1);
const count = async (sql, params) => Number((await db.get(sql, params)).n);

async function enquiryFor(token, over = {}) {
  const ex = await qa.firstActiveExhibitionFor(c, token);
  assert.ok(ex, 'an active exhibition');
  const company = over.company_name || `SL Co ${RUN} ${seq += 1}`;
  const r = await api('POST', '/api/enquiries', token, { exhibition_id: ex, company_name: company, contact_name: 'Asha Menon', mobile: newMobile(), state: 'Maharashtra', products: [{ product_id: 1, quantity: 2 }], ...over });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { ...r.body.enquiry, company };
}

async function draftFor(token, enquiryId) {
  const r = await api('GET', `/api/documents/draft?${new URLSearchParams({ enquiryId, type: 'quotation' })}`, token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

async function newDoc(token, body) {
  const r = await api('POST', '/api/documents', token, body);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.document;
}

const item = (o = {}) => ({ name: 'Monoblock pump', quantity: 1, unit_price: 10000, discount_pct: 0, gst_rate: 18, hsn_code: '8413', unit_label: 'Nos', ...o });

// An address where nothing listens (connection refused): WhatsApp "can't be reached".
async function deadAddress() {
  const s = http.createServer();
  await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  const { port } = s.address();
  await new Promise((resolve) => s.close(resolve));
  return `http://127.0.0.1:${port}`;
}

// A server that takes the request and never answers: WhatsApp "takes too long".
async function hangingServer() {
  const s = http.createServer(() => {});
  await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${s.address().port}`,
    close: () => new Promise((resolve) => { s.closeAllConnections(); s.close(resolve); }),
  };
}

// What the server writes to its error log meanwhile (the app runs in this process).
function captureErrors() {
  const original = console.error;
  const lines = [];
  console.error = (...args) => { lines.push(args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : String(a))).join(' ')); };
  return { lines, stop: () => { console.error = original; } };
}

async function waitFor(fn, what) {
  for (let i = 0; i < 200; i += 1) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  return assert.fail(`timed out waiting for ${what}`);
}

// ---------------------------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------------------------
test.before(async () => {
  if (SKIP) return;
  base = await qa.start();
  c = qa.client(base);
  config = require('../../server/config');
  db = require('../../server/db');
  inbox = require('../../server/utils/inbox');
  print = require('../../server/utils/printTemplates');
  // Welcomes only where a test turns them on.
  await db.run('UPDATE exhibitions SET wa_welcome_enabled = 0, email_welcome_enabled = 0');
  admin = await c.admin();
  rahul = await c.rep('rahul');
  priya = await c.rep('priya');
  for (const [u, t] of Object.entries({ admin, rahul, priya })) uid[u] = (await api('GET', '/api/auth/me', t)).body.user.id;
  const r = await api('PUT', '/api/documents/settings', admin, {
    seller_name: 'Apex Pumps Pvt Ltd', seller_state: 'Gujarat', seller_gstin: '24ABCDE1234F1Z5', seller_address: 'GIDC, Ahmedabad',
    bank_name: 'HDFC Bank', bank_account_name: 'Apex Pumps', bank_account_number: '50200012345678', bank_ifsc: 'HDFC0001234',
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

test.after(async () => {
  if (!SKIP) await qa.stop();
});

// ---------------------------------------------------------------------------------------------
// SL1 Customers sharing a GSTIN from before it had to be unique
// ---------------------------------------------------------------------------------------------
test('SL1 A salesperson\'s own customer is linked by its GSTIN on a new document, though another salesperson\'s older customer has the same GSTIN', T, async () => {
  const g = newGstin('27');
  const x = await api('POST', '/api/customers', rahul, { company_name: `SL1 Rahul X ${RUN}`, gstin: g });
  assert.equal(x.status, 201, JSON.stringify(x.body));
  const xId = Number(x.body.customer.id);
  // Priya's customer with the same GSTIN was saved before GSTINs had to be unique (so straight into
  // the table, after Rahul's).
  const ins = await db.run(
    "INSERT INTO customers (company_name, gstin, billing_state, owner_id, created_by, created_at) VALUES (?, ?, 'Maharashtra', ?, ?, '2026-01-01 00:00:00')",
    [`SL1 Priya Y ${RUN}`, g, uid.priya, uid.priya]
  );
  const yId = Number(ins.lastInsertRowid);
  assert.ok(yId > xId, 'Rahul\'s customer is the older one');

  // Priya types the GSTIN on a new quotation: it goes to her own customer.
  const en = await enquiryFor(priya);
  const d = await draftFor(priya, en.id);
  let r = await api('POST', '/api/documents', priya, { type: 'quotation', enquiryId: en.id, customer: { ...d.customer, gstin: g, state: 'Maharashtra' }, items: d.items });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(Number(r.body.document.customerId), yId, 'linked to Priya\'s own customer');
  assert.equal(Number((await db.get('SELECT customer_id FROM enquiries WHERE id = ?', [en.id])).customer_id), yId);

  // Choosing another customer of hers and giving it that GSTIN names her customer that has it.
  const z = await api('POST', '/api/customers', priya, { company_name: `SL1 Priya Z ${RUN}` });
  assert.equal(z.status, 201, JSON.stringify(z.body));
  const en2 = await enquiryFor(priya);
  const d2 = await draftFor(priya, en2.id);
  r = await api('POST', '/api/documents', priya, { type: 'quotation', enquiryId: en2.id, customerId: z.body.customer.id, customer: { ...d2.customer, gstin: g, state: 'Maharashtra' }, items: d2.items });
  assert.deepEqual([r.status, r.body.error, r.body.existingCustomerId], [409, `Another customer already has this GSTIN: SL1 Priya Y ${RUN}`, yId]);

  // The Customers page says the same: a new customer, or an edit, with that GSTIN names her own
  // customer that has it (not "another salesperson", though Rahul's is the older one).
  r = await api('POST', '/api/customers', priya, { company_name: `SL1 Priya W ${RUN}`, gstin: g });
  assert.deepEqual([r.status, r.body.error, r.body.existingCustomerId], [409, `Another customer already has this GSTIN: SL1 Priya Y ${RUN}`, yId]);
  r = await api('PUT', `/api/customers/${z.body.customer.id}`, priya, { gstin: g });
  assert.deepEqual([r.status, r.body.error, r.body.existingCustomerId], [409, `Another customer already has this GSTIN: SL1 Priya Y ${RUN}`, yId]);

  // A GSTIN only another salesperson has is still refused, without saying whose it is.
  const g2 = newGstin('27');
  assert.equal((await api('POST', '/api/customers', rahul, { company_name: `SL1 Rahul only ${RUN}`, gstin: g2 })).status, 201);
  const en3 = await enquiryFor(priya);
  const d3 = await draftFor(priya, en3.id);
  r = await api('POST', '/api/documents', priya, { type: 'quotation', enquiryId: en3.id, customer: { ...d3.customer, gstin: g2, state: 'Maharashtra' }, items: d3.items });
  assert.deepEqual([r.status, r.body.error], [409, 'Another salesperson already has a customer with this GSTIN. Ask your admin for help.']);
  assert.ok(!JSON.stringify(r.body).includes('Rahul only'), 'the other salesperson\'s customer is not named');
  r = await api('POST', '/api/customers', priya, { company_name: `SL1 Priya V ${RUN}`, gstin: g2 });
  assert.deepEqual([r.status, r.body.error], [409, 'Another salesperson already has a customer with this GSTIN. Ask your admin for help.']);

  // An admin's document goes to the oldest customer with the GSTIN, as before.
  const en4 = await enquiryFor(rahul);
  const d4 = await draftFor(admin, en4.id);
  r = await api('POST', '/api/documents', admin, { type: 'quotation', enquiryId: en4.id, customer: { ...d4.customer, gstin: g, state: 'Maharashtra' }, items: d4.items });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(Number(r.body.document.customerId), xId);
});

// ---------------------------------------------------------------------------------------------
// SL2 Prices with paise, at any size
// ---------------------------------------------------------------------------------------------
test('SL2 A price with 2 decimals is accepted at any size and one with 3 refused: product create, edit and import', T, async () => {
  const make = (unitPrice) => api('POST', '/api/products', admin, { name: `SL2 press ${RUN} ${seq += 1}`, unit_price: unitPrice, gst_rate: 18 });
  for (const price of [555555555.55, '555555555.55', 99999999.99, 13000000.07, 123456789012.34, 0.01]) {
    const r = await make(price);
    assert.equal(r.status, 201, `${price}: ${JSON.stringify(r.body)}`);
    assert.equal(Number(r.body.product.unit_price), Number(price), String(price));
  }
  for (const price of [10.555, '10.555', 555555555.555, 0.001]) {
    const r = await make(price);
    assert.deepEqual([r.status, r.body.error], [400, 'Unit price can have at most 2 decimal places'], String(price));
  }
  const p = (await make(100)).body.product;
  let r = await api('PUT', `/api/products/${p.id}`, admin, { unit_price: 987654321.99 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(Number((await db.get('SELECT unit_price FROM products WHERE id = ?', [p.id])).unit_price), 987654321.99);
  r = await api('PUT', `/api/products/${p.id}`, admin, { unit_price: 987654321.999 });
  assert.deepEqual([r.status, r.body.error], [400, 'Unit price can have at most 2 decimal places']);

  // The product import: Indian commas, a spreadsheet's arithmetic (10.1 × 3), 3 decimals.
  const csv = [
    'Name,SKU,Price',
    `Big press,SL2-BIG-${RUN},555555555.55`,
    `Indian commas,SL2-COM-${RUN},"55,55,55,555.55"`,
    `Too fine,SL2-FINE-${RUN},10.555`,
    `Spreadsheet sum,SL2-SUM-${RUN},${10.1 * 3}`,
  ].join('\n');
  const form = new FormData();
  form.append('file', new Blob([csv], { type: 'text/csv' }), 'products.csv');
  r = await c.api('POST', '/api/import/products/preview', { token: admin, body: form });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.rows.map((x) => [x.action, x.errors]), [
    ['add', []], ['add', []], ['error', ['Price can have at most 2 decimal places']], ['add', []],
  ]);

  // Every 2-decimal price up to ₹1 lakh crore passes, and every 3-decimal one up to ₹10,000 crore is refused.
  const { hasPaiseOnly } = require('../../server/utils/sales');
  let rnd = 20261225;
  const next = () => { rnd = (rnd * 1103515245 + 12345) % 2147483648; return rnd / 2147483648; };
  for (let i = 0; i < 50000; i += 1) {
    const rupees = Math.floor(next() * 10 ** Math.floor(next() * 13));
    const paise = String(Math.floor(next() * 100)).padStart(2, '0');
    assert.equal(hasPaiseOnly(Number(`${rupees}.${paise}`)), true, `${rupees}.${paise}`);
    if (rupees < 1e11) assert.equal(hasPaiseOnly(Number(`${rupees}.${paise}${1 + Math.floor(next() * 9)}`)), false, `${rupees}.${paise}x`);
  }
});

// ---------------------------------------------------------------------------------------------
// SL3 The GST-by-rate table on reprints
// ---------------------------------------------------------------------------------------------
test('SL3 The printed GST-by-rate table adds up to the saved CGST and SGST, also on documents saved before the rounding change', T, async () => {
  const contextOf = async (id) => {
    const row = await db.get('SELECT * FROM sales_documents WHERE id = ?', [id]);
    const items = await db.query('SELECT * FROM sales_document_items WHERE document_id = ? ORDER BY id', [id]);
    return print.buildContext(row, items, {});
  };
  const table = (ctx) => ctx.taxSummary.map((t) => [t.rate, money(t.cgst), money(t.sgst), money(t.tax)]);
  const sums = (ctx) => ['cgst', 'sgst'].map((k) => Math.round(ctx.taxSummary.reduce((s, t) => s + money(t[k]), 0) * 100) / 100);
  // 5% of 169 is 8.45: its halves are 4.225, the odd paisa that rounding has to place.
  const docWith = async (items) => {
    const en = await enquiryFor(rahul, { state: 'Gujarat' });
    return newDoc(admin, { type: 'quotation', enquiryId: en.id, customer: { company: en.company, name: 'Asha Menon', state: 'Gujarat' }, items });
  };
  const seal = item({ name: 'Seal kit', unit_price: 169, gst_rate: 5 });
  const pump = item({ name: 'Pump', unit_price: 1000, gst_rate: 18 });

  // New documents print as they always did: each line's tax is twice its rounded half.
  const one = await docWith([seal]);
  const several = await docWith([seal, pump]);
  let ctx = await contextOf(one.id);
  assert.equal(ctx.doc.isIntra, true);
  assert.deepEqual(table(ctx), [['5', 4.23, 4.23, 8.46]]);
  assert.deepEqual([money(ctx.totals.cgst), money(ctx.totals.sgst)], [4.23, 4.23]);
  ctx = await contextOf(several.id);
  assert.deepEqual(table(ctx), [['5', 4.23, 4.23, 8.46], ['18', 90, 90, 180]]);
  assert.deepEqual(sums(ctx), [money(ctx.totals.cgst), money(ctx.totals.sgst)]);

  // The same documents as the rounding before the change saved them: the line's tax at the full
  // rate (8.45), its halves 4.22 (CGST) and 4.23 (SGST).
  const asBefore = async (doc, cgst, sgst) => {
    await db.run('UPDATE sales_document_items SET tax_amount = 8.45, line_total = 177.45 WHERE document_id = ? AND gst_rate = 5', [doc.id]);
    await db.run('UPDATE sales_documents SET cgst_total = ?, sgst_total = ? WHERE id = ?', [cgst, sgst, doc.id]);
  };
  await asBefore(one, 4.22, 4.23);
  await asBefore(several, 94.22, 94.23);
  ctx = await contextOf(one.id);
  assert.deepEqual(table(ctx), [['5', 4.22, 4.23, 8.45]], 'one rate: the saved totals');
  assert.deepEqual([money(ctx.totals.cgst), money(ctx.totals.sgst)], [4.22, 4.23]);
  ctx = await contextOf(several.id);
  assert.deepEqual(sums(ctx), [94.22, 94.23], 'several rates: the rows add up to the saved totals');
  assert.deepEqual(table(ctx), [['5', 4.23, 4.22, 8.45], ['18', 89.99, 90.01, 180]], 'the difference goes on the row with the most tax');

  // The print itself (a design previewed with the real document, filled as its PDF is).
  const r = await api('POST', '/api/sales-setup/print-templates/preview', admin, {
    documentId: one.id, docType: 'quotation', css: '',
    html: '{{#each taxSummary}}<i>{{rate}}|{{cgst}}|{{sgst}}</i>{{/each}}<b>{{totals.cgst}}|{{totals.sgst}}</b>',
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.html.includes('<i>5|4.22|4.23</i><b>4.22|4.23</b>'), r.body.html.slice(0, 400));
});

// ---------------------------------------------------------------------------------------------
// SL4, SL5 Labels and the assignee filter
// ---------------------------------------------------------------------------------------------
test('SL4 Label names can be Hindi or Gujarati (letters with vowel signs); other symbols are still refused', T, async () => {
  const labels = async () => (await api('GET', '/api/inbox/labels', admin)).body.labels;
  for (const name of ['हॉट लीड', 'ગરમ લીડ', 'Café visit']) {
    const r = await api('POST', '/api/inbox/labels', admin, { name, color: '#1F6FEB' });
    assert.equal(r.status, 201, `${name}: ${JSON.stringify(r.body)}`);
    assert.ok((await labels()).some((l) => l.name === name), `${name} kept as typed`);
  }
  // The same name typed again, or with its accent as a separate mark, is the same label.
  for (const name of ['हॉट  लीड', 'Cafe\u0301 visit']) {
    const r = await api('POST', '/api/inbox/labels', admin, { name });
    assert.deepEqual([r.status, r.body.error], [409, 'That label already exists'], name);
  }
  // A label can be renamed into Hindi.
  let r = await api('POST', '/api/inbox/labels', admin, { name: `Site Visit ${RUN}` });
  assert.equal(r.status, 201);
  const site = (await labels()).find((l) => l.name === `Site Visit ${RUN}`);
  r = await api('PUT', `/api/inbox/labels/${site.id}`, admin, { name: 'साइट विज़िट', color: '#B3261E' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok((await labels()).some((l) => l.id === site.id && l.name === 'साइट विज़िट'));
  // Still needs a letter or a number, and other symbols stay out.
  for (const name of ['ॉ', 'ॉ ी', 'हॉट 🔥', 'लीड!', 'Price?']) {
    r = await api('POST', '/api/inbox/labels', admin, { name });
    assert.deepEqual([r.status, r.body.error], [400, 'A label name can only have letters, numbers, spaces, - and _'], name);
  }
});

test('SL5 An unknown team member in the chat list\'s filter is refused in the screen\'s words ("Unassigned")', T, async () => {
  for (const bad of ['abc', '99999999', '-2']) {
    const r = await api('GET', `/api/inbox/conversations?assignee=${bad}`, admin);
    assert.deepEqual([r.status, r.body.error], [400, 'Choose a team member from the list, or "Unassigned"'], bad);
  }
  assert.equal((await api('GET', '/api/inbox/conversations?assignee=none', admin)).status, 200);
});

// ---------------------------------------------------------------------------------------------
// SL6 Welcome template names before "Refresh from Meta"
// ---------------------------------------------------------------------------------------------
test('SL6 A welcome message\'s template is checked with Meta before "Refresh from Meta" ever ran; when it can\'t be, it is saved with a warning', T, async () => {
  const whatsapp = require('../../server/utils/whatsapp');
  const post = (templateName, params = []) => api('POST', '/api/welcome-templates', admin, { label: `SL6 ${templateName} ${seq += 1}`, templateName, params });
  const NOT_SET_UP = 'Saved, but the template name could not be checked with Meta yet: the WhatsApp Business account is not set up.';
  const NOT_FETCHED = 'Saved, but the template name could not be checked with Meta yet: its list of templates could not be fetched. Try "Refresh from Meta" later.';

  // WhatsApp is not set up: nothing to check with, so it is saved, with a warning.
  await db.run('DELETE FROM whatsapp_message_templates');
  assert.equal(whatsapp.canManageTemplates(), false);
  let r = await post('no_such_template');
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.warning, NOT_SET_UP);

  // Set up, but the list was never fetched: it is fetched from Meta first, then the name checked.
  const fake = await startFakeMeta({ templates: [template('sl6_hello', 'Hello {{1}}, thanks for visiting our stall.')] });
  let restore = useFakeMeta(config, fake);
  try {
    r = await post('no_such_template');
    assert.deepEqual([r.status, r.body.error], [400, 'Meta has no template called "no_such_template". Check the name, or click "Refresh from Meta" if it was just made.']);
    assert.ok(fake.state.calls.some((x) => x.method === 'GET' && /\/message_templates$/.test(x.path)), 'the list was fetched from Meta');
    assert.equal(await count('SELECT COUNT(*) AS n FROM whatsapp_message_templates'), 1, 'and kept, as "Refresh from Meta" does');
    r = await post('sl6_hello', []);
    assert.deepEqual([r.status, r.body.error], [400, 'Template "sl6_hello" has 1 blank, so choose 1 field to fill it (you chose 0).']);
    r = await post('sl6_hello', ['customer_name']);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.warning, undefined, 'checked, so no warning');
  } finally {
    restore();
    await fake.close();
  }

  // Set up, but Meta can't be reached: saved with a warning, also when an entry's template changes.
  await db.run('DELETE FROM whatsapp_message_templates');
  restore = useFakeMeta(config, { url: await deadAddress() });
  const log = captureErrors();
  try {
    r = await post('no_such_template');
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.warning, NOT_FETCHED);
    const id = r.body.id;
    r = await api('PUT', `/api/welcome-templates/${id}`, admin, { templateName: 'another_template' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.warning, NOT_FETCHED);
    r = await api('PUT', `/api/welcome-templates/${id}`, admin, { label: `SL6 renamed ${RUN}` });
    assert.equal(r.status, 200);
    assert.equal(r.body.warning, undefined, 'a new name alone is not checked');
  } finally {
    log.stop();
    restore();
  }
});

// ---------------------------------------------------------------------------------------------
// SL7 WhatsApp out of reach
// ---------------------------------------------------------------------------------------------
test('SL7 WhatsApp that can\'t be reached, or answers too late, is reported in plain words; the reason goes to the server log', T, async () => {
  const UNREACHABLE = 'Could not reach WhatsApp. Check the internet connection and try again.';
  const TOO_SLOW = 'WhatsApp took too long to answer. Try again.';
  const phone = '919700000701';
  const chat = Number((await inbox.createConversation({ channel: 'whatsapp', name: 'SL7 Visitor', phone, assigneeId: uid.rahul })).id);
  await db.run('UPDATE conversations SET last_inbound_at = ? WHERE id = ?', [inbox.nowStr(), chat]); // inside the 24 hours
  const reply = (text) => api('POST', `/api/inbox/conversations/${chat}/messages`, rahul, { text });

  const log = captureErrors();
  let restore = useFakeMeta(config, { url: await deadAddress() });
  const hang = await hangingServer();
  try {
    // A chat reply.
    let r = await reply('Price list coming up');
    assert.equal(r.status, 502, JSON.stringify(r.body));
    assert.equal(r.body.error, UNREACHABLE);
    assert.equal(r.body.messages[0].error, UNREACHABLE, 'kept on the message as its reason');
    // "Refresh from Meta", on the welcome page and under Settings > Channels; the Integrations page.
    r = await api('POST', '/api/welcome-templates/refresh', admin);
    assert.deepEqual([r.status, r.body.error], [502, UNREACHABLE]);
    r = await api('POST', '/api/channels/whatsapp/templates/sync', admin);
    assert.deepEqual([r.status, r.body.error], [502, UNREACHABLE]);
    r = await api('GET', '/api/channels/status', admin);
    assert.equal(r.status, 200);
    assert.equal(r.body.whatsapp.error, UNREACHABLE);

    // A welcome message for a new visitor.
    await db.run("INSERT INTO whatsapp_message_templates (name, language, status, category, body, header_format, components, synced_at) VALUES ('sl7_welcome', 'en', 'APPROVED', 'UTILITY', 'Hello {{1}}, thanks for visiting.', '', '[]', ?)", [inbox.nowStr()]);
    r = await api('POST', '/api/welcome-templates', admin, { label: `SL7 welcome ${RUN}`, templateName: 'sl7_welcome', params: ['customer_name'], isDefault: true });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    await db.run('UPDATE exhibitions SET wa_welcome_enabled = 1');
    let en;
    try {
      en = await enquiryFor(rahul, { contact_name: `Kiran SL7 ${RUN}`, whatsapp_consent: true });
      const row = await waitFor(async () => {
        const x = await db.get('SELECT wa_status, wa_error FROM enquiries WHERE id = ?', [en.id]);
        return x && x.wa_status !== 'pending' && x;
      }, 'the welcome');
      assert.deepEqual([row.wa_status, row.wa_error], ['failed', UNREACHABLE]);
    } finally {
      await db.run('UPDATE exhibitions SET wa_welcome_enabled = 0');
    }
    const alert = (await api('GET', '/api/inbox/notifications?limit=100', admin)).body.notifications
      .find((n) => n.type === 'welcome_failed' && n.body.includes(`Kiran SL7 ${RUN}`));
    assert.ok(alert, 'the admins are told');
    assert.ok(alert.body.endsWith(`could not be sent: ${UNREACHABLE}`), alert.body);

    // WhatsApp answering too late.
    restore();
    restore = useFakeMeta(config, { url: hang.url });
    config.whatsapp.timeoutMs = 300;
    r = await reply('Are you there?');
    assert.deepEqual([r.status, r.body.error], [502, TOO_SLOW]);
    r = await api('POST', '/api/welcome-templates/refresh', admin);
    assert.deepEqual([r.status, r.body.error], [502, TOO_SLOW]);
  } finally {
    delete config.whatsapp.timeoutMs;
    restore();
    log.stop();
    await hang.close();
  }
  // Nothing low-level was shown to anyone...
  const shown = await db.query('SELECT error FROM messages WHERE conversation_id = ? AND direction = ?', [chat, 'out']);
  assert.deepEqual(shown.map((m) => m.error).sort(), [UNREACHABLE, TOO_SLOW].sort());
  // ...the server log has the reason, and no access token, phone number or WhatsApp account id.
  const lines = log.lines.filter((l) => l.startsWith('[whatsapp]'));
  assert.ok(lines.some((l) => /POST messages: no answer from WhatsApp \(TypeError: fetch failed: ECONNREFUSED\)/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /GET message_templates: no answer from WhatsApp \(TimeoutError/.test(l)), lines.join('\n'));
  for (const l of log.lines) assert.doesNotMatch(l, /fake-token|Bearer|919700000701|1500000000001|2800000000001/, l);
});

// ---------------------------------------------------------------------------------------------
// SL8 Alerts about chats that were handed on
// ---------------------------------------------------------------------------------------------
test('SL8 The bell leaves out alerts about chats the person can no longer open, and counts only what it lists', T, async () => {
  const notes = async (token, query = '') => {
    const r = await api('GET', `/api/inbox/notifications?limit=100${query}`, token);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  const summaryCount = async (token) => (await api('GET', '/api/inbox/summary', token)).body.notifications;
  const chat = Number((await inbox.createConversation({ channel: 'whatsapp', name: 'SL8 Visitor', phone: '919700000801', assigneeId: uid.rahul })).id);
  const wamid = `wamid.SL8${RUN}`;
  // While the chat is Rahul's he hears about it: the visitor writes; Rahul answers.
  await inbox.addMessage({ conversationId: chat, direction: 'in', kind: 'text', body: 'SL8 price please', status: 'received' });
  await inbox.addMessage({ conversationId: chat, direction: 'out', kind: 'text', body: 'SL8 coming up', status: 'sent', senderUserId: uid.rahul, externalId: wamid });
  await inbox.notify([uid.rahul], 'account', null, null, `SL8 notice not about a chat ${RUN}`);
  let mine = await notes(rahul);
  assert.ok(mine.notifications.some((n) => n.conversationId === chat && n.type === 'message'));

  // An admin hands the chat to Priya. Alerts about it can still come for Rahul (one raised just
  // before, or Meta reporting his reply as not delivered).
  assert.equal((await api('PATCH', `/api/inbox/conversations/${chat}`, admin, { assigneeId: uid.priya })).status, 200);
  await inbox.notify([uid.rahul], 'mention', await inbox.getConversation(chat), null, `SL8 late mention ${RUN}`);
  await inbox.updateMessageStatus(wamid, 'failed', 'Message undeliverable (code 131026)');

  mine = await notes(rahul);
  assert.deepEqual(mine.notifications.filter((n) => n.conversationId === chat), [], 'nothing about a chat Rahul can no longer open');
  assert.ok(mine.notifications.some((n) => n.type === 'account' && n.body === `SL8 notice not about a chat ${RUN}`), 'alerts not about a chat stay');
  assert.equal(mine.unread, mine.notifications.filter((n) => !n.read).length, 'the unread number is what the list shows');
  assert.equal(await summaryCount(rahul), mine.unread, 'and the summary\'s number too');
  const unreadOnly = await notes(rahul, '&unread=1');
  assert.deepEqual(unreadOnly.notifications.map((n) => n.id), mine.notifications.filter((n) => !n.read).map((n) => n.id));
  for (const n of mine.notifications.filter((x) => x.conversationId)) {
    assert.equal((await api('GET', `/api/inbox/conversations/${n.conversationId}`, rahul)).status, 200, `alert ${n.id} opens its chat`);
  }
  // The failed reply is reported to Priya, who has the chat now, and not to Rahul at all.
  assert.ok((await notes(priya)).notifications.some((n) => n.conversationId === chat && n.type === 'failed'));
  assert.equal(await count("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND conversation_id = ? AND type = 'failed'", [uid.rahul, chat]), 0);

  // An admin opens any chat, so sees alerts about all of them, but not about one that is gone.
  await inbox.notify([uid.admin], 'mention', await inbox.getConversation(chat), null, `SL8 admin mention ${RUN}`);
  const before = await notes(admin);
  await db.run('INSERT INTO notifications (user_id, type, conversation_id, body, created_at) VALUES (?, ?, ?, ?, ?)', [uid.admin, 'message', 987654321, `SL8 gone ${RUN}`, inbox.nowStr()]);
  const theirs = await notes(admin);
  assert.ok(theirs.notifications.some((n) => n.body === `SL8 admin mention ${RUN}`));
  assert.ok(!theirs.notifications.some((n) => n.body === `SL8 gone ${RUN}`));
  assert.equal(theirs.unread, before.unread, 'nor counts it');
  assert.equal(await summaryCount(admin), theirs.unread);

  // When the chat is Rahul's again, its alerts are his to see again.
  assert.equal((await api('PATCH', `/api/inbox/conversations/${chat}`, admin, { assigneeId: uid.rahul })).status, 200);
  mine = await notes(rahul);
  assert.ok(mine.notifications.some((n) => n.conversationId === chat && n.type === 'message'));
  assert.equal(await summaryCount(rahul), mine.unread);
});
