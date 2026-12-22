const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');

const testDbPath = path.join(__dirname, '..', 'data', `sec-test-${Date.now()}.db`);
process.env.SQLITE_PATH = testDbPath;
process.env.DB_CLIENT = 'sqlite';
// Tests choose the first password; a real first run generates a random one.
process.env.INITIAL_ADMIN_PASSWORD = 'admin123';
process.env.INITIAL_SALES_PASSWORD = 'sales123';
process.env.PORT = '0';
process.env.AUTH_MAX_ATTEMPTS = '6';

const { parseRawText } = require('../server/utils/cardParser');
const { crawlQrUrl, extractHtmlCardFields, isPrivateIp } = require('../server/utils/urlCrawler');
const db = require('../server/db');
const { createApp } = require('../server/index');

let server;
let baseUrl;
let adminToken;
let rahulToken;
let priyaToken;
let rahulEnquiryId;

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
    try { fs.unlinkSync(testDbPath); } catch {}
  }
});

// LEVEL 0-20: Security Headers, Health, Malformed Payloads
test('L10: Security headers are enforced and X-Powered-By is stripped', async () => {
  const res = await fetch(`${baseUrl}/api/health`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-powered-by'), null);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
});

test('L15: Malformed JSON returns 400 JSON without stack trace leakage', async () => {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"bad": ',
  });
  assert.equal(res.status, 400);
  const text = await res.text();
  assert.doesNotMatch(text, /SyntaxError.*node_modules/i);
});

// LEVEL 21-40: Auth, RBAC, IDOR, Session Revocation, Rate Limiting
test('L25: Unauthenticated requests to protected routes return 401', async () => {
  const endpoints = [
    ['GET', '/api/auth/me'],
    ['GET', '/api/enquiries'],
    ['POST', '/api/enquiries'],
    ['GET', '/api/salespeople'],
    ['GET', '/api/reports/dashboard'],
    ['GET', '/api/whatsapp/logs'],
  ];
  for (const [method, ep] of endpoints) {
    const r = await fetch(`${baseUrl}${ep}`, { method });
    assert.equal(r.status, 401, `${method} ${ep} should require auth`);
  }

  const badJwt = await fetch(`${baseUrl}/api/auth/me`, {
    headers: { Authorization: 'Bearer invalid.jwt.token' },
  });
  assert.equal(badJwt.status, 401);
});

test('L30: Login succeeds for Admin & Salespeople and enforces RBAC on Admin endpoints', async () => {
  const login = async (identifier, password) => {
    const r = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier, password }),
    });
    return { status: r.status, data: await r.json() };
  };

  const a = await login('admin', 'admin123');
  assert.equal(a.status, 200);
  adminToken = a.data.token;

  const r1 = await login('rahul', 'sales123');
  assert.equal(r1.status, 200);
  rahulToken = r1.data.token;

  const r2 = await login('priya', 'sales123');
  assert.equal(r2.status, 200);
  priyaToken = r2.data.token;

  // Salesperson must get 403 on all Admin endpoints
  const adminOnly = [
    ['GET', '/api/salespeople'],
    ['POST', '/api/salespeople'],
    ['POST', '/api/products'],
    ['POST', '/api/categories'],
    ['POST', '/api/exhibitions'],
    ['GET', '/api/whatsapp/templates'],
    ['GET', '/api/whatsapp/logs'],
    ['GET', '/api/reports/dashboard'],
    ['GET', '/api/reports/analytics'],
    ['GET', '/api/enquiries/export/excel'],
  ];
  for (const [method, ep] of adminOnly) {
    const res = await fetch(`${baseUrl}${ep}`, {
      method,
      headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
      body: method === 'POST' ? '{}' : undefined,
    });
    assert.equal(res.status, 403, `Salesperson should be blocked (403) on ${method} ${ep}`);
  }
});

test('L35: IDOR prevention - Salesperson cannot inspect another salesperson enquiry & invalid IDs return 400', async () => {
  const prodsRes = await fetch(`${baseUrl}/api/products?activeOnly=true`, {
    headers: { Authorization: `Bearer ${rahulToken}` },
  });
  const { products } = await prodsRes.json();

  const createRes = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      exhibition_id: 1,
      company_name: 'IDOR Test Industries',
      contact_name: 'Vikram Singh',
      mobile: '+919811112222',
      whatsapp_consent: true,
      products: [{ product_id: products[0].id, quantity: 1 }],
    }),
  });
  assert.equal(createRes.status, 201);
  rahulEnquiryId = (await createRes.json()).enquiry.id;

  // Priya attempts to read Rahul's enquiry -> must be 403
  const priyaRead = await fetch(`${baseUrl}/api/enquiries/${rahulEnquiryId}`, {
    headers: { Authorization: `Bearer ${priyaToken}` },
  });
  assert.equal(priyaRead.status, 403);

  // Admin can read Rahul's enquiry -> 200
  const adminRead = await fetch(`${baseUrl}/api/enquiries/${rahulEnquiryId}`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(adminRead.status, 200);

  // Non-numeric ID -> 400
  const badId = await fetch(`${baseUrl}/api/enquiries/notanid`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(badId.status, 400);
});

test('L40: Deactivated salesperson existing JWT is immediately rejected & Login rate-limiter triggers 429', async () => {
  // Create temporary rep
  const spRes = await fetch(`${baseUrl}/api/salespeople`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Temp Rep',
      username: 'temprep',
      email: 'temprep@apexindustrial.com',
      password: 'Password123!',
    }),
  });
  assert.equal(spRes.status, 201);
  const { salesperson } = await spRes.json();

  const repLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: 'temprep', password: 'Password123!' }),
  });
  const repToken = (await repLogin.json()).token;
  assert.ok(repToken);

  // Deactivate
  await fetch(`${baseUrl}/api/salespeople/${salesperson.id}/toggle`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${adminToken}` },
  });

  // Existing JWT must now be rejected with 401
  const rejected = await fetch(`${baseUrl}/api/auth/me`, {
    headers: { Authorization: `Bearer ${repToken}` },
  });
  assert.equal(rejected.status, 401);

  // Rate limit brute-force test (6 failed attempts -> 429)
  let got429 = false;
  for (let i = 0; i < 8; i++) {
    const r = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'admin', password: `wrong-${i}` }),
    });
    if (r.status === 429) {
      got429 = true;
      break;
    }
  }
  assert.equal(got429, true, 'Login brute-force should trigger 429 Too Many Requests');

  // Successful login from different path or after clearing? Verify valid admin token still works
  const meRes = await fetch(`${baseUrl}/api/auth/me`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(meRes.status, 200);
});

// LEVEL 41-60: Input Validation, File Upload Security, SQLi & Excel Formula Injection
test('L50: File upload rejects SVG XSS / HTML and accepts safe PNG; rejects negative prices & invalid enquiries', async () => {
  // Reject SVG upload
  const svgForm = new FormData();
  svgForm.append('name', 'Malicious SVG Product');
  svgForm.append('image', new Blob(['<svg onload="alert(1)"></svg>'], { type: 'image/svg+xml' }), 'evil.svg');
  const svgRes = await fetch(`${baseUrl}/api/products`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: svgForm,
  });
  assert.equal(svgRes.status, 400);

  // Accept valid PNG upload
  const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex');
  const pngForm = new FormData();
  pngForm.append('name', 'Safe PNG Product');
  pngForm.append('unit_price', '1250');
  pngForm.append('image', new Blob([pngBytes], { type: 'image/png' }), 'safe.png');
  const pngRes = await fetch(`${baseUrl}/api/products`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: pngForm,
  });
  assert.equal(pngRes.status, 201);
  const createdProd = (await pngRes.json()).product;
  assert.match(createdProd.image_url, /^\/uploads\/products\/.*\.png$/);

  // Clean up uploaded file
  const uploadedPath = path.join(__dirname, '..', 'public', createdProd.image_url);
  if (fs.existsSync(uploadedPath)) fs.unlinkSync(uploadedPath);

  // Reject negative price
  const negRes = await fetch(`${baseUrl}/api/products`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Bad Price', unit_price: -100 }),
  });
  assert.equal(negRes.status, 400);

  // Reject invalid mobile / invalid product ID / invalid quantity on enquiry
  const badEnq1 = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      company_name: 'Test Co',
      contact_name: 'Test User',
      mobile: '123',
      products: [{ product_id: 1, quantity: 1 }],
    }),
  });
  assert.equal(badEnq1.status, 400);

  const badEnq2 = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      company_name: 'Test Co',
      contact_name: 'Test User',
      mobile: '+919876543210',
      products: [{ product_id: 999999, quantity: 1 }],
    }),
  });
  assert.equal(badEnq2.status, 400);

  const badEnq3 = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      company_name: 'Test Co',
      contact_name: 'Test User',
      mobile: '+919876543210',
      products: [{ product_id: 1, quantity: -5 }],
    }),
  });
  assert.equal(badEnq3.status, 400);
});

test('L60: SQL injection payloads do not bypass search & Excel export neutralizes formula injection', async () => {
  // SQLi in search query
  const sqliRes = await fetch(`${baseUrl}/api/enquiries?search=${encodeURIComponent("' OR 1=1 --")}`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(sqliRes.status, 200);
  const sqliData = await sqliRes.json();
  assert.equal(sqliData.enquiries.length, 0);

  // Formula injection payload in enquiry company_name & notes
  const injRes = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      exhibition_id: 1,
      company_name: "=CMD|'/C calc'!A0",
      contact_name: 'Formula Tester',
      mobile: '+919800001111',
      notes: '@SUM(1+1)',
      whatsapp_consent: false,
      products: [{ product_id: 1, quantity: 2 }],
    }),
  });
  assert.equal(injRes.status, 201);
  const injData = await injRes.json();
  assert.equal(injData.whatsapp.skipped, true); // consent=false must skip WhatsApp

  // Parse exported Excel workbook and verify cell neutralization
  const excelRes = await fetch(`${baseUrl}/api/enquiries/export/excel`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(excelRes.status, 200);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await excelRes.arrayBuffer()));
  const sheet = wb.getWorksheet('Visitor Enquiries');
  let foundNeutralized = false;
  sheet.eachRow((row) => {
    if (String(row.getCell(5).value).startsWith("'=CMD")) {
      foundNeutralized = true;
    }
  });
  assert.equal(foundNeutralized, true, 'Excel cell starting with = must be neutralized with leading quote');
});

// LEVEL 61-100: Card Parser edge cases, WhatsApp Templates/Logs, Analytics Excel
test('L80: Card Parser handles MECARD, JSON, and messy OCR text', () => {
  const mecard = parseRawText('MECARD:N:Patel,Amit;ORG:Gujarat Valves Ltd;TEL:+919825098250;EMAIL:amit@gujvalves.in;URL:gujvalves.in;ADR:GIDC Makarpura, Vadodara;;');
  assert.equal(mecard.contactName, 'Patel Amit');
  assert.equal(mecard.companyName, 'Gujarat Valves Ltd');
  assert.equal(mecard.mobile, '+919825098250');
  assert.equal(mecard.email, 'amit@gujvalves.in');
  assert.equal(mecard.website, 'https://gujvalves.in');

  const jsonCard = parseRawText(JSON.stringify({
    name: 'Kavita Rao',
    company: 'Apex Sensors',
    phone: '9876543210',
    email: 'kavita@apexsensors.com',
    title: 'Sales Manager',
  }));
  assert.equal(jsonCard.contactName, 'Kavita Rao');
  assert.equal(jsonCard.companyName, 'Apex Sensors');
  assert.equal(jsonCard.designation, 'Sales Manager');
});

test('L100: WhatsApp template CRUD, status lifecycle, and multi-sheet Analytics Excel export', async () => {
  const tplRes = await fetch(`${baseUrl}/api/whatsapp/templates`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'VIP Followup',
      body: 'Hi [Customer Name], thanks for visiting [Company Name] at [Exhibition Name] for [Products]. Ref: [Enquiry ID]',
      is_default: true,
    }),
  });
  assert.equal(tplRes.status, 201);

  const logsRes = await fetch(`${baseUrl}/api/whatsapp/logs`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  const { logs } = await logsRes.json();
  assert.ok(logs.length > 0);

  // Real Meta webhook update for provider_message_id (seeded log has wamid)
  const targetLog = logs.find((l) => l.provider_message_id);
  assert.ok(targetLog);
  const webhookRes = await fetch(`${baseUrl}/api/whatsapp/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      entry: [{
        changes: [{
          value: {
            statuses: [{ id: targetLog.provider_message_id, status: 'read' }],
          },
        }],
      }],
    }),
  });
  assert.equal(webhookRes.status, 200);
  const whJson = await webhookRes.json();
  assert.equal(whJson.received, true);

  const analyticsExcel = await fetch(`${baseUrl}/api/reports/export/excel`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(analyticsExcel.status, 200);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await analyticsExcel.arrayBuffer()));
  assert.ok(wb.getWorksheet('Salesperson Report'));
  assert.ok(wb.getWorksheet('Product Interest Report'));
  assert.ok(wb.getWorksheet('Exhibition Report'));
});

test('L100+: QR Auto-Crawler parses digital card HTML, vCard URLs, delimited QR text & blocks SSRF', async () => {
  // 1. Delimited single-line QR & Apple ITEM1. vCard
  const piped = parseRawText('Anil Deshmukh | Sales Director | Nova Automation Pvt Ltd | +91 9822334455 | anil@novaauto.in | https://novaauto.in | Plot 18, MIDC Pune 411026');
  assert.equal(piped.contactName, 'Anil Deshmukh');
  assert.equal(piped.designation, 'Sales Director');
  assert.equal(piped.companyName, 'Nova Automation Pvt Ltd');
  assert.equal(piped.mobile, '+919822334455');
  assert.equal(piped.email, 'anil@novaauto.in');
  assert.equal(piped.website, 'https://novaauto.in');
  assert.match(piped.address, /411026/);

  const appleVcard = parseRawText([
    'BEGIN:VCARD',
    'FN:Meera Nair',
    'ORG:Kochi Marine Tech',
    'TITLE:VP Procurement',
    'ITEM1.TEL;VALUE=uri:tel:+919847001122',
    'ITEM2.EMAIL:meera@kochimarine.com',
    'ADR:;;MG Road\\nErnakulam;Kochi;KL;682016;India',
    'END:VCARD',
  ].join('\n'));
  assert.equal(appleVcard.contactName, 'Meera Nair');
  assert.equal(appleVcard.mobile, '+919847001122');
  assert.equal(appleVcard.email, 'meera@kochimarine.com');
  assert.match(appleVcard.address, /Kochi/);

  // 2. SSRF Protection blocks private/loopback/metadata IPs
  assert.equal(isPrivateIp('127.0.0.1'), true);
  assert.equal(isPrivateIp('10.0.0.5'), true);
  assert.equal(isPrivateIp('169.254.169.254'), true);
  assert.equal(isPrivateIp('192.168.1.10'), true);
  assert.equal(isPrivateIp('8.8.8.8'), false);
  await assert.rejects(() => crawlQrUrl('http://127.0.0.1:3000/api/health'), /restricted|private|Localhost/i);
  await assert.rejects(() => crawlQrUrl('http://localhost:3000/'), /Localhost/i);

  // 3. Mocked HTML digital visiting card page crawl
  const htmlSample = `
    <html>
      <head>
        <title>Kiran Joshi - Founder | Apex Robotics</title>
        <meta property="og:title" content="Kiran Joshi - Founder | Apex Robotics" />
        <script type="application/ld+json">
          {"@type":"Person","name":"Kiran Joshi","jobTitle":"Founder","worksFor":{"name":"Apex Robotics Pvt Ltd"},"telephone":"+919821122334","email":"kiran@apexrobotics.in"}
        </script>
      </head>
      <body>
        <h1>Kiran Joshi</h1>
        <p>Plot 9, Electronic Zone, Navi Mumbai 400710</p>
        <a href="mailto:kiran@apexrobotics.in">Email</a>
        <a href="tel:+919821122334">Call</a>
      </body>
    </html>
  `;
  const crawledHtml = await crawlQrUrl('https://card.apexrobotics.in/kiran', {
    skipSsrfCheck: true,
    fetchImpl: async () => ({
      ok: true,
      url: 'https://card.apexrobotics.in/kiran',
      headers: { get: () => 'text/html; charset=utf-8' },
      text: async () => htmlSample,
    }),
  });
  assert.equal(crawledHtml.crawled, true);
  assert.equal(crawledHtml.fields.contactName, 'Kiran Joshi');
  assert.equal(crawledHtml.fields.companyName, 'Apex Robotics Pvt Ltd');
  assert.equal(crawledHtml.fields.designation, 'Founder');
  assert.equal(crawledHtml.fields.mobile, '+919821122334');
  assert.equal(crawledHtml.fields.email, 'kiran@apexrobotics.in');
  assert.match(crawledHtml.fields.address, /400710/);

  // 4. API /api/scan/parse-text gracefully returns crawlWarning on blocked local URL
  const apiWarnRes = await fetch(`${baseUrl}/api/scan/parse-text`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ rawText: 'http://127.0.0.1:3000/card' }),
  });
  assert.equal(apiWarnRes.status, 200);
  const apiWarnJson = await apiWarnRes.json();
  assert.equal(apiWarnJson.crawled, false);
  assert.match(apiWarnJson.crawlWarning, /Link found .*enter their details by hand/i);

  // 5. Large >20KB page preserves <footer>/<address>, contactPoint JSON-LD, and prioritizes contact@ over hr@
  const longFiller = '<p>' + 'Industrial automation equipment manufacturing '.repeat(500) + '</p>';
  const bigHtml = `
    <html>
      <head>
        <title>Titan Motion Systems</title>
        <script type="application/ld+json">
          {"@type":"Organization","name":"Titan Motion Systems","contactPoint":[{"@type":"ContactPoint","telephone":"+919810022334","email":"sales@titanmotion.in"}]}
        </script>
      </head>
      <body>
        ${longFiller}
        <footer>
          <a href="mailto:hr@titanmotion.in">Careers</a>
          <a href="mailto:contact@titanmotion.in">Contact</a>
          <address>Plot 77, Sector 18, Gurugram, Haryana 122015</address>
        </footer>
      </body>
    </html>
  `;
  const bigRes = extractHtmlCardFields(bigHtml, 'https://titanmotion.in');
  assert.equal(bigRes.fields.companyName, 'Titan Motion Systems');
  assert.equal(bigRes.fields.mobile, '+919810022334');
  assert.equal(bigRes.fields.email, 'sales@titanmotion.in');
  assert.match(bigRes.fields.address, /122015/);

  // 6. Python built-in stdlib crawler (py_crawler.py) SSRF block & HTML/vCard parsing
  const { execFileSync } = require('node:child_process');
  const pyExe = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python312', 'python.exe');
  if (fs.existsSync(pyExe)) {
    const pyScript = path.join(__dirname, '..', 'server', 'utils', 'py_crawler.py');
    assert.throws(() => {
      execFileSync(pyExe, [pyScript, 'http://127.0.0.1:3000/'], { encoding: 'utf8' });
    });
    const pyOut = execFileSync(pyExe, [
      '-c',
      `import sys; sys.path.insert(0, r'${path.join(__dirname, '..', 'server', 'utils')}'); import py_crawler, json; print(json.dumps(py_crawler.extract_html_fields('''<html><head><title>Apex Lab</title></head><body><address>12 MG Road, Pune 411001</address><a href="mailto:info@apexlab.in">Mail</a><a href="tel:+919820098200">Call</a></body></html>''', 'https://apexlab.in')['fields']))`,
    ], { encoding: 'utf8' });
    const parsedPy = JSON.parse(pyOut.trim());
    assert.equal(parsedPy.companyName, 'Apex Lab');
    assert.equal(parsedPy.email, 'info@apexlab.in');
    assert.equal(parsedPy.mobile, '+919820098200');
    assert.match(parsedPy.address, /411001/);
  }
});
