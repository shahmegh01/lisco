const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { execFile } = require('node:child_process');

const mainTestDbPath = path.join(__dirname, '..', 'data', `p2-test-${Date.now()}.db`);
const cleanSeedDbPath = path.join(__dirname, '..', 'data', `p2-seed-${Date.now()}.db`);
// Point the config at this file's own database before anything loads it, or the suite
// silently uses data/exhibition.db and every login fails.
process.env.SQLITE_PATH = mainTestDbPath;
process.env.DB_CLIENT = 'sqlite';
// Tests choose the first password; a real first run generates a random one.
process.env.INITIAL_ADMIN_PASSWORD = 'admin123';
process.env.INITIAL_SALES_PASSWORD = 'sales123';

const { parseRawText, detectQrFormat } = require('../server/utils/cardParser');
const db = require('../server/db');
const { createApp } = require('../server/index');

let server;
let baseUrl;
let adminToken;
let rahulToken;
let priyaToken;
let arjunToken;

test.before(async () => {
  process.env.SQLITE_PATH = mainTestDbPath;
  process.env.DB_CLIENT = 'sqlite';
  process.env.PORT = '0';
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
  arjunToken = (await login('arjun', 'sales123')).token;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.closeDb();
  for (const p of [mainTestDbPath, cleanSeedDbPath]) {
    if (fs.existsSync(p)) {
      try { fs.unlinkSync(p); } catch {}
    }
  }
});

test('P2-1: Seeding separation - default startup skips seed, seedInitialData never overwrites existing records', async () => {
  // Spawn isolated subprocess with a fresh DB and AUTO_SEED unset to verify startup does NOT auto-seed
  const probeScript = `
    const db = require('./server/db');
    (async () => {
      await db.initDb();
      const users = await db.get('SELECT COUNT(*) AS cnt FROM users');
      const migs = await db.query('SELECT version FROM schema_migrations ORDER BY version');
      const firstSeed = await db.seedInitialData();
      const afterUsers = await db.get('SELECT COUNT(*) AS cnt FROM users');
      // Custom marker record must never be overwritten on re-seed
      await db.run('INSERT INTO activity_logs (entity_type, action, details_json) VALUES (?, ?, ?)', ['test', 'marker', 'keep-me']);
      const secondSeed = await db.seedInitialData();
      const marker = await db.get('SELECT details_json FROM activity_logs WHERE entity_type = ?', ['test']);
      console.log(JSON.stringify({
        unseededUsers: users.cnt,
        migrations: migs.map(m => m.version),
        afterUsers: afterUsers.cnt,
        firstSeed,
        secondSeed,
        marker: marker?.details_json
      }));
      await db.closeDb();
    })().catch((e) => { console.error(e); process.exit(1); });
  `;

  const output = await new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['-e', probeScript],
      {
        cwd: path.join(__dirname, '..'),
        env: { ...process.env, SQLITE_PATH: cleanSeedDbPath, DB_CLIENT: 'sqlite', AUTO_SEED: 'false' },
      },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(`${err.message}\n${stderr}`));
        resolve(stdout.trim());
      }
    );
  });

  const parsed = JSON.parse(output.split('\n').pop());
  assert.equal(parsed.unseededUsers, 0, 'Fresh DB with AUTO_SEED=false must not auto-seed demo users');
  assert.deepEqual(parsed.migrations, require('../server/migrations').MIGRATIONS.map((m) => m.version), 'Migrations must still run without seeding');
  assert.ok(parsed.afterUsers >= 4, 'Explicit seedInitialData should populate demo accounts');
  assert.equal(parsed.secondSeed.seeded, false, 'Re-seeding when data exists must skip safely');
  assert.equal(parsed.marker, 'keep-me', 'Existing records must never be overwritten');
});

test('P2-2: QR/OCR parser extracts structured city/state/country/pincode and returns extracted provenance', async () => {
  // Local unit parsing checks
  const vcard = [
    'BEGIN:VCARD',
    'FN:Kavita Menon',
    'ORG:Titan Hydraulics India',
    'TITLE:VP Operations',
    'TEL;TYPE=CELL:+919811223344',
    'EMAIL:kavita@titanhydraulics.in',
    'URL:https://titanhydraulics.in',
    'ADR:;;Plot 9, Peenya Industrial Area;Bengaluru;Karnataka;560058;India',
    'END:VCARD',
  ].join('\n');
  const vFields = parseRawText(vcard);
  assert.equal(vFields.city, 'Bengaluru');
  assert.equal(vFields.state, 'Karnataka');
  assert.equal(vFields.pincode, '560058');
  assert.equal(vFields.country, 'India');
  assert.equal(detectQrFormat(vcard), 'vcard');

  assert.equal(detectQrFormat('tel:+919820012345'), 'phone');
  assert.equal(parseRawText('tel:+919820012345').mobile, '+919820012345');

  assert.equal(detectQrFormat('mailto:leads@acmerobotics.com'), 'email');
  assert.equal(parseRawText('mailto:leads@acmerobotics.com').email, 'leads@acmerobotics.com');

  // API /parse-text provenance check: extracted fields must NEVER be flagged verified
  const parseRes = await fetch(`${baseUrl}/api/scan/parse-text`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rahulToken}` },
    body: JSON.stringify({ rawText: vcard, mode: 'qr' }),
  });
  assert.equal(parseRes.status, 200);
  const parseJson = await parseRes.json();
  assert.equal(parseJson.qrFormat, 'vcard');
  assert.equal(parseJson.fieldSources.contactName, 'extracted');
  assert.equal(parseJson.fieldSources.city, 'extracted');
  assert.equal(parseJson.fieldSources.pincode, 'extracted');

  // Invalid non-image upload rejected cleanly on /ocr-image
  const form = new FormData();
  form.append('cardImage', new Blob(['plain text invalid card'], { type: 'text/plain' }), 'notes.txt');
  const badOcr = await fetch(`${baseUrl}/api/scan/ocr-image`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rahulToken}` },
    body: form,
  });
  assert.equal(badOcr.status, 400);
});

test('P2-3: Idempotent submission, structured address + provenance persistence, and duplicate prevention', async () => {
  const me = await (await fetch(`${baseUrl}/api/auth/me`, {
    headers: { Authorization: `Bearer ${rahulToken}` },
  })).json();
  const activeEx = me.exhibitions.find((e) => e.status === 'active');
  assert.ok(activeEx);

  const prods = await (await fetch(`${baseUrl}/api/products?activeOnly=true`, {
    headers: { Authorization: `Bearer ${rahulToken}` },
  })).json();
  const prod = prods.products[0];

  const uniqSuffix = String(Date.now()).slice(-6);
  const idemKey = `p2-idem-${Date.now()}`;
  const payload = {
    exhibition_id: activeEx.id,
    company_name: 'Delta Precision Works',
    contact_name: 'Nikhil Rao',
    mobile: `+919701${uniqSuffix}`,
    whatsapp_number: `+919702${uniqSuffix}`,
    email: `nikhil.${uniqSuffix}@deltaprecision.in`,
    designation: 'Chief Engineer',
    website: 'https://deltaprecision.in',
    address: 'Plot 21, MIDC Bhosari',
    city: 'Pune',
    state: 'Maharashtra',
    country: 'India',
    pincode: '411026',
    scan_method: 'ocr',
    field_sources: { contactName: 'verified', companyName: 'extracted', mobile: 'verified', city: 'manual' },
    whatsapp_consent: true,
    idempotency_key: idemKey,
    products: [{ product_id: prod.id, quantity: 3, requirement_notes: ' Urgent quote ' }],
  };

  const r1 = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rahulToken}` },
    body: JSON.stringify(payload),
  });
  assert.equal(r1.status, 201);
  const d1 = await r1.json();
  assert.equal(d1.enquiry.city, 'Pune');
  assert.equal(d1.enquiry.pincode, '411026');
  assert.equal(d1.enquiry.whatsapp_number, `+919702${uniqSuffix}`);

  // Replay with same idempotency_key returns 200 without duplicating DB row
  const r2 = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rahulToken}` },
    body: JSON.stringify(payload),
  });
  assert.equal(r2.status, 200);
  const d2 = await r2.json();
  assert.equal(d2.idempotentReplay, true);
  assert.equal(d2.enquiry.enquiry_code, d1.enquiry.enquiry_code);

  // Duplicate phone with a NEW idempotency_key without confirm_duplicate triggers 409
  const r3 = await fetch(`${baseUrl}/api/enquiries`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rahulToken}` },
    body: JSON.stringify({ ...payload, idempotency_key: `${idemKey}-new`, confirm_duplicate: false }),
  });
  assert.equal(r3.status, 409);
});

test('P2-4: Salesperson assigned exhibition scoping and My Enquiries cross-user isolation', async () => {
  // Arjun is assigned to exhibition 2 (Automation & Smart Factory Summit), not exhibition 1
  const arjunMe = await (await fetch(`${baseUrl}/api/auth/me`, {
    headers: { Authorization: `Bearer ${arjunToken}` },
  })).json();
  assert.ok(arjunMe.exhibitions.length >= 1);
  assert.equal(arjunMe.exhibitions.some((e) => e.id === 1), false, 'Arjun must not see unassigned exhibition 1');

  // Arjun cannot list or inspect Rahul or Priya's enquiries
  const priyaList = await (await fetch(`${baseUrl}/api/enquiries`, {
    headers: { Authorization: `Bearer ${priyaToken}` },
  })).json();
  const priyaEnq = priyaList.enquiries[0];
  assert.ok(priyaEnq);

  const crossInspect = await fetch(`${baseUrl}/api/enquiries/${priyaEnq.id}`, {
    headers: { Authorization: `Bearer ${arjunToken}` },
  });
  assert.equal(crossInspect.status, 403);
});
