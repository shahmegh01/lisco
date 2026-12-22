// QA REG: one test per bug found in the December 2026 QA audit (qa-reports/QA_REPORT.md).
// Each test reproduces the original failure and asserts the fixed behaviour.
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./helpers');

let c;
let admin;
let rahul;
let neha;
let exId;

test.before(async () => {
  const base = await qa.start();
  c = qa.client(base);
  admin = await c.admin();
  rahul = await c.rep('rahul');
  neha = await c.rep('neha');
  exId = await qa.firstActiveExhibitionFor(c, rahul);
});
test.after(() => qa.stop());

function enquiry(extra = {}) {
  return {
    exhibition_id: exId,
    company_name: 'QA Regression Co',
    contact_name: 'QA Visitor',
    mobile: qa.uniqueMobile(),
    products: [{ product_id: 1, quantity: 1 }],
    scan_method: 'manual',
    ...extra,
  };
}

async function createEnquiry(token = rahul, extra = {}) {
  const r = await c.api('POST', '/api/enquiries', { token, body: enquiry(extra) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.enquiry;
}

test('QA-001 an idempotency key replay never returns another salesperson\'s enquiry', async () => {
  const key = `qa-idem-${Date.now()}`;
  const mine = await createEnquiry(rahul, { idempotency_key: key });
  const replay = await c.api('POST', '/api/enquiries', { token: rahul, body: enquiry({ idempotency_key: key }) });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.enquiry.id, mine.id, 'the owner still gets a safe replay');
  const nehaEx = await qa.firstActiveExhibitionFor(c, neha);
  const stolen = await c.api('POST', '/api/enquiries', { token: neha, body: enquiry({ exhibition_id: nehaEx, idempotency_key: key }) });
  assert.equal(stolen.status, 409);
  assert.ok(!stolen.body.enquiry, 'no visitor data in the response');
});

test('QA-002 admin-set passwords follow the password policy', async () => {
  const t = Date.now();
  for (const pw of ['1', 'short1', 'nodigitshere']) {
    const r = await c.api('POST', '/api/salespeople', {
      token: admin, body: { name: 'Weak', email: `weak${t}${pw.length}@example.com`, username: `weak${t}${pw.length}`, password: pw },
    });
    assert.equal(r.status, 400, pw);
  }
  const reset = await c.api('PUT', '/api/salespeople/2', { token: admin, body: { password: '123' } });
  assert.equal(reset.status, 400);
});

test('QA-003 an admin password reset signs the salesperson out everywhere', async () => {
  const t = Date.now();
  const sp = (await c.api('POST', '/api/salespeople', {
    token: admin, body: { name: 'Reset Me', email: `reset${t}@example.com`, username: `reset${t}`, password: 'FirstPass2026' },
  })).body.salesperson;
  const oldToken = await c.login(`reset${t}`, 'FirstPass2026');
  assert.equal((await c.api('GET', '/api/auth/me', { token: oldToken })).status, 200);
  assert.equal((await c.api('PUT', `/api/salespeople/${sp.id}`, { token: admin, body: { password: 'SecondPass2026' } })).status, 200);
  assert.equal((await c.api('GET', '/api/auth/me', { token: oldToken })).status, 401, 'old session revoked');
  assert.ok(await c.login(`reset${t}`, 'SecondPass2026'));
  const nameOnly = await c.api('PUT', `/api/salespeople/${sp.id}`, { token: admin, body: { name: 'Reset Me Renamed' } });
  assert.equal(nameOnly.status, 200, 'editing without a password keeps working');
});

test('QA-005 phone numbers with letters are refused on create and edit', async () => {
  for (const mobile of ['call me 9000000002 thanks', 'abc', 'nine 8 7 6 5 4 3 2 1 0']) {
    const r = await c.api('POST', '/api/enquiries', { token: rahul, body: enquiry({ mobile }) });
    assert.equal(r.status, 400, mobile);
  }
  const wa = await c.api('POST', '/api/enquiries', { token: rahul, body: enquiry({ whatsapp_number: 'WA 9876543210' }) });
  assert.equal(wa.status, 400);
  const en = await createEnquiry();
  const edit = await c.api('PUT', `/api/enquiries/${en.id}`, { token: rahul, body: { mobile: 'x9876543210' } });
  assert.equal(edit.status, 400);
  const ok = await c.api('POST', '/api/enquiries', { token: rahul, body: enquiry({ mobile: '+91 (98) 7654-3210'.replace('7654', String(Date.now()).slice(-4)) }) });
  assert.equal(ok.status, 201, 'separators are still fine');
});

test('QA-006 editing an enquiry enforces the same length limits as creating one', async () => {
  const en = await createEnquiry();
  const cases = [{ contact_name: 'B'.repeat(121) }, { company_name: 'C'.repeat(161) }, { notes: 'N'.repeat(2001) }, { website: 'w'.repeat(301) }, { contact_name: 123 }];
  for (const body of cases) {
    const r = await c.api('PUT', `/api/enquiries/${en.id}`, { token: rahul, body });
    assert.equal(r.status, 400, Object.keys(body)[0]);
  }
  const fine = await c.api('PUT', `/api/enquiries/${en.id}`, { token: rahul, body: { contact_name: 'B'.repeat(120) } });
  assert.equal(fine.status, 200);
});

test('QA-008 notes and follow-ups have limits and follow-up dates are validated', async () => {
  const en = await createEnquiry();
  assert.equal((await c.api('POST', `/api/enquiries/${en.id}/notes`, { token: rahul, body: { note: 'D'.repeat(2001) } })).status, 400);
  assert.equal((await c.api('POST', `/api/enquiries/${en.id}/notes`, { token: rahul, body: { note: 42 } })).status, 400);
  assert.equal((await c.api('POST', `/api/enquiries/${en.id}/notes`, { token: rahul, body: { note: 'Called, sending quote' } })).status, 201);
  assert.equal((await c.api('POST', `/api/enquiries/${en.id}/followups`, { token: rahul, body: { scheduled_at: 'not-a-date' } })).status, 400);
  const fu = await c.api('POST', `/api/enquiries/${en.id}/followups`, { token: rahul, body: { followup_type: 'call', scheduled_at: '2026-12-20T10:00' } });
  assert.equal(fu.status, 201);
  const patch = await c.api('PATCH', `/api/enquiries/${en.id}/followups/${fu.body.followup.id}`, { token: rahul, body: { outcome: 5 } });
  assert.equal(patch.status, 400);
  assert.doesNotMatch(patch.body.error, /is not a function/);
});

test('QA-009 a new enquiry refuses duplicate product lines, fractional quantities and oversized notes', async () => {
  const dup = await c.api('POST', '/api/enquiries', { token: rahul, body: enquiry({ products: [{ product_id: 1 }, { product_id: 1 }] }) });
  assert.equal(dup.status, 400);
  const frac = await c.api('POST', '/api/enquiries', { token: rahul, body: enquiry({ products: [{ product_id: 1, quantity: 1.5 }] }) });
  assert.equal(frac.status, 400);
  const longNote = await c.api('POST', '/api/enquiries', { token: rahul, body: enquiry({ products: [{ product_id: 1, requirement_notes: 'n'.repeat(501) }] }) });
  assert.equal(longNote.status, 400);
});

test('QA-010 CSV export neutralises formulas that start with + or -, but keeps phone numbers readable', async () => {
  const en = await createEnquiry(rahul, { designation: "-2+3+cmd|' /C calc'!A0", notes: '+SUM(1,2)', company_name: '=HYPERLINK("http://evil")' });
  const csv = await c.api('GET', `/api/enquiries/export/csv?search=${encodeURIComponent(en.enquiry_code)}`, { token: admin });
  assert.equal(csv.status, 200);
  const row = String(csv.body).split('\r\n')[1];
  assert.match(row, /'-2\+3\+cmd/);
  assert.match(row, /'\+SUM\(1,2\)/);
  assert.match(row, /'=HYPERLINK/);
  assert.match(row, new RegExp(`,${en.mobile},`), 'a plain phone number is left as is');
});

test('QA-011 salesperson accounts need a real email and a clean username that does not clash with another login', async () => {
  const t = Date.now();
  const base = { name: 'QA Person', password: 'GoodPass2026' };
  const bad = [
    { ...base, email: 'notanemail', username: `ok${t}` },
    { ...base, email: `a${t}@example.com`, username: 'has space <b>' },
    { ...base, email: `b${t}@example.com`, username: 'priya@apexindustrial.com' },
    { ...base, email: 'rahul', username: `c${t}` },
    { ...base, email: `d${t}@example.com`, username: `d${t}`, exhibition_ids: [999999] },
    { ...base, name: { first: 'x' }, email: `e${t}@example.com`, username: `e${t}` },
  ];
  for (const body of bad) {
    const r = await c.api('POST', '/api/salespeople', { token: admin, body });
    assert.ok([400, 409].includes(r.status), `${JSON.stringify(body)} -> ${r.status}`);
    assert.doesNotMatch(String(r.body.error), /constraint|is not a function/i);
  }
  assert.equal((await c.api('PUT', '/api/salespeople/2', { token: admin, body: { email: 'bad' } })).status, 400);
});

test('QA-012 non-text and empty names get a clear 400 on every admin form', async () => {
  const calls = [
    ['POST', '/api/categories', { name: ['a'] }],
    ['POST', '/api/exhibitions', { name: { a: 1 }, venue: 'v', start_date: '2026-12-01', end_date: '2026-12-02' }],
    ['PUT', '/api/chatwoot/settings', { companyName: ['x'] }],
    ['PUT', '/api/products/1', { name: '' }],
    ['PUT', '/api/products/1', { name: { a: 1 } }],
  ];
  for (const [m, u, body] of calls) {
    const r = await c.api(m, u, { token: admin, body });
    assert.equal(r.status, 400, `${m} ${u}`);
    assert.doesNotMatch(String(r.body.error), /is not a function/);
  }
  const cat = await c.api('POST', '/api/categories', { token: admin, body: { name: `QA Cat ${Date.now()}` } });
  assert.equal((await c.api('PUT', `/api/categories/${cat.body.category.id}`, { token: admin, body: { name: '  ' } })).status, 400);
});

test('QA-013 repeated query parameters do not crash list endpoints', async () => {
  assert.equal((await c.api('GET', '/api/enquiries?search=a&search=b', { token: admin })).status, 200);
  assert.equal((await c.api('GET', '/api/products?search=a&search=b', { token: admin })).status, 200);
});

test('QA-014 operations on records that do not exist answer 404', async () => {
  for (const [m, u, body] of [
    ['PATCH', '/api/enquiries/999999/status', { status: 'closed' }],
    ['DELETE', '/api/categories/999999'], ['DELETE', '/api/products/999999'], ['DELETE', '/api/exhibitions/999999'],
  ]) {
    assert.equal((await c.api(m, u, { token: admin, body })).status, 404, `${m} ${u}`);
  }
});

test('QA-015 exhibitions refuse dates that are not on the calendar', async () => {
  const r = await c.api('POST', '/api/exhibitions', { token: admin, body: { name: 'Feb 31', venue: 'v', start_date: '2026-02-31', end_date: '2026-03-01' } });
  assert.equal(r.status, 400);
  const ok = await c.api('POST', '/api/exhibitions', { token: admin, body: { name: `Leap ${Date.now()}`, venue: 'v', start_date: '2028-02-29', end_date: '2028-03-01', status: 'upcoming' } });
  assert.equal(ok.status, 201);
});

test('QA-016 Chatwoot settings only accept known template fields and sane company names', async () => {
  assert.equal((await c.api('PUT', '/api/chatwoot/settings', { token: admin, body: { params: ['garbage'] } })).status, 400);
  assert.equal((await c.api('PUT', '/api/chatwoot/settings', { token: admin, body: { companyName: 'Z'.repeat(121) } })).status, 400);
  assert.equal((await c.api('PUT', '/api/chatwoot/settings', { token: admin, body: { autoSend: 'maybe' } })).status, 400);
  const st = (await c.api('GET', '/api/chatwoot/status', { token: admin })).body;
  assert.ok(!st.welcome.params.includes('garbage'));
  assert.notEqual(st.companyName, 'Z'.repeat(121));
});

test('QA-017 duplicates get a friendly 409 instead of a raw database message', async () => {
  const name = `QA Dup ${Date.now()}`;
  await c.api('POST', '/api/categories', { token: admin, body: { name } });
  const dupCat = await c.api('POST', '/api/categories', { token: admin, body: { name } });
  assert.equal(dupCat.status, 409);
  assert.doesNotMatch(dupCat.body.error, /constraint/i);
  const sku = (await c.api('GET', '/api/products', { token: admin })).body.products[0].sku;
  const dupSku = await c.api('POST', '/api/products', { token: admin, body: { name: 'dup', sku } });
  assert.equal(dupSku.status, 409);
  const code = (await c.api('GET', '/api/exhibitions', { token: admin })).body.exhibitions[0].code;
  const dupEx = await c.api('POST', '/api/exhibitions', { token: admin, body: { name: 'dup', venue: 'v', code, start_date: '2026-12-01', end_date: '2026-12-02' } });
  assert.equal(dupEx.status, 409);
});

test('QA-018 product uploads must really be images', async () => {
  const fd = new FormData();
  fd.append('name', 'fake image');
  fd.append('image', new Blob(['<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'], { type: 'image/png' }), 'evil.png');
  const r = await c.api('POST', '/api/products', { token: admin, body: fd });
  assert.equal(r.status, 400);
  const png = Buffer.from('89504E470D0A1A0A0000000D49484452000000010000000108060000001F15C4890000000D4944415478DA63F8FFFF3F0005FE02FEA7D4A8D40000000049454E44AE426082', 'hex');
  const fd2 = new FormData();
  fd2.append('name', `real image ${Date.now()}`);
  fd2.append('image', new Blob([png], { type: 'image/png' }), 'ok.png');
  const ok = await c.api('POST', '/api/products', { token: admin, body: fd2 });
  assert.equal(ok.status, 201);
  assert.match(ok.body.product.image_url, /^\/uploads\/products\/.+\.png$/);
});

test('QA-019 change-password locks out after repeated wrong current passwords', async () => {
  const t = Date.now();
  await c.api('POST', '/api/salespeople', { token: admin, body: { name: 'Lock', email: `lock${t}@example.com`, username: `lock${t}`, password: 'LockPass2026' } });
  const token = await c.login(`lock${t}`, 'LockPass2026');
  let last;
  for (let i = 0; i < 11; i += 1) {
    last = await c.api('POST', '/api/auth/change-password', { token, body: { current_password: `guess${i}`, new_password: 'NewPass20266' } });
  }
  assert.equal(last.status, 429);
});

test('QA-020 scanned text is capped', async () => {
  const r = await c.api('POST', '/api/scan/parse-text', { token: rahul, body: { rawText: 'A '.repeat(6000) } });
  assert.equal(r.status, 400);
  const ok = await c.api('POST', '/api/scan/parse-text', { token: rahul, body: { rawText: 'BEGIN:VCARD\nFN:Asha Rao\nORG:Rao Tools\nTEL:+919812345678\nEND:VCARD' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.fields.contactName, 'Asha Rao');
});

test('QA-021 oversized bodies answer 413', async () => {
  const r = await c.api('POST', '/api/auth/login', {
    body: JSON.stringify({ identifier: 'a', password: 'x'.repeat(11 * 1024 * 1024) }),
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(r.status, 413);
});

test('QA-SEC SSRF: the QR link crawler refuses private and local addresses', async () => {
  for (const url of ['http://127.0.0.1/', 'http://169.254.169.254/latest/meta-data/', 'http://0x7f000001/', 'http://2130706433/', 'http://localhost:5432/']) {
    const r = await c.api('POST', '/api/scan/parse-text', { token: rahul, body: { rawText: url } });
    assert.equal(r.status, 200);
    assert.equal(r.body.crawled, false, url);
  }
});

test('QA-SEC sorting and searching cannot inject SQL', async () => {
  const before = (await c.api('GET', '/api/enquiries', { token: admin })).body.pagination.total;
  const r = await c.api('GET', `/api/enquiries?sortBy=${encodeURIComponent('id; DROP TABLE users;--')}&sortDir=${encodeURIComponent('asc;--')}&search=${encodeURIComponent("' OR 1=1--")}`, { token: admin });
  assert.equal(r.status, 200);
  assert.equal(r.body.pagination.total, 0);
  assert.equal((await c.api('GET', '/api/enquiries', { token: admin })).body.pagination.total, before);
  assert.equal((await c.api('GET', '/api/salespeople', { token: admin })).status, 200, 'users table still there');
});
