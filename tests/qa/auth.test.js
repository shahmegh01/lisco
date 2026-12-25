// QA AUTH: sign-in, sign-out, session revocation, role checks and cross-salesperson isolation.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./helpers');

// Tests that lock accounts or make throwaway ones run only on this file's own server, never a live one.
const LOCAL = !process.env.QA_BASE_URL;
// This file's own server counts wrong passwords with small limits, so the limit tests stay quick:
// 4 per address and name typed, 8 per name from any address, 10 per address over all names.
const LIMITS = { pair: 4, account: 8, address: 10 };
if (LOCAL) {
  process.env.AUTH_MAX_ATTEMPTS = String(LIMITS.pair);
  process.env.AUTH_MAX_ATTEMPTS_ACCOUNT = String(LIMITS.account);
  process.env.AUTH_MAX_ATTEMPTS_ADDRESS = String(LIMITS.address);
}

let base;
let c;
let db;

test.before(async () => {
  base = await qa.start();
  c = qa.client(base);
  if (LOCAL) db = require('../../server/db');
});
test.after(() => qa.stop());

// Sign-ins from made-up addresses (the app trusts X-Forwarded-For from a proxy on this machine), so
// the wrong passwords below never lock the rest of the file out.
let seq = 0;
const fakeIp = () => { seq += 1; return `10.${(process.pid % 200) + 20}.${Math.floor(seq / 250)}.${(seq % 250) + 1}`; };
const signIn = (identifier, password, ip, extra = {}) => c.api('POST', '/api/auth/login', {
  body: { identifier, password, ...extra },
  headers: ip ? { 'X-Forwarded-For': ip } : {},
});
const meStatus = async (token) => (await c.api('GET', '/api/auth/me', { token })).status;
// A throwaway salesperson, so the seeded accounts are never locked or changed.
async function newRep(tag) {
  seq += 1;
  const username = `qa.${tag}.${Date.now().toString(36)}${seq}`;
  const body = { name: `QA ${tag}`, username, email: `${username}@example.com`, password: 'RepPass2026x' };
  const r = await c.api('POST', '/api/salespeople', { token: await c.admin(), body });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { ...body, id: r.body.salesperson.id };
}

test('AUTH01 valid admin and salesperson sign-in; email works as identifier, any case', async () => {
  const admin = await c.api('POST', '/api/auth/login', { body: { identifier: 'admin', password: qa.ADMIN_PASSWORD } });
  assert.equal(admin.status, 200);
  assert.equal(admin.body.user.role, 'admin');
  assert.ok(!('password_hash' in admin.body.user), 'no password hash in the response');
  const rep = await c.api('POST', '/api/auth/login', { body: { identifier: 'RAHUL@apexindustrial.com', password: qa.SALES_PASSWORD } });
  assert.equal(rep.status, 200);
  assert.equal(rep.body.user.username, 'rahul');
});

test('AUTH02 wrong, unknown, empty, injected and non-text credentials are refused', async () => {
  const cases = [
    [{ identifier: 'admin', password: 'wrong-password' }, 401],
    [{ identifier: 'nobody-here', password: 'x' }, 401],
    [{}, 400],
    [{ identifier: "admin' OR '1'='1", password: "' OR '1'='1" }, 401],
    [{ identifier: 'admin', password: { $ne: 1 } }, 400],
    [{ identifier: 'a'.repeat(300), password: 'x' }, 400],
  ];
  for (const [body, status] of cases) {
    const r = await c.api('POST', '/api/auth/login', { body });
    assert.equal(r.status, status, JSON.stringify(body).slice(0, 60));
    assert.ok(!r.body.token);
  }
});

test('AUTH03 malformed JSON gets a clean 400 without parser internals', async () => {
  const r = await c.api('POST', '/api/auth/login', { body: '{bad json', headers: { 'Content-Type': 'application/json' } });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'Request body is not valid JSON');
});

test('AUTH04 missing, forged and alg:none tokens are refused', async () => {
  assert.equal((await c.api('GET', '/api/auth/me')).status, 401);
  assert.equal((await c.api('GET', '/api/auth/me', { token: 'abc.def.ghi' })).status, 401);
  const none = 'eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJpZCI6MSwicm9sZSI6ImFkbWluIiwianRpIjoieCJ9.';
  assert.equal((await c.api('GET', '/api/auth/me', { token: none })).status, 401);
});

test('AUTH05 logout revokes the token', async () => {
  const token = await c.rep('arjun');
  assert.equal((await c.api('GET', '/api/auth/me', { token })).status, 200);
  assert.equal((await c.api('POST', '/api/auth/logout', { token })).status, 200);
  assert.equal((await c.api('GET', '/api/auth/me', { token })).status, 401);
});

test('AUTH06 salespeople get 403 on every admin endpoint', async () => {
  const token = await c.rep();
  const calls = [
    ['GET', '/api/salespeople'], ['POST', '/api/salespeople'], ['GET', '/api/reports/dashboard'],
    ['GET', '/api/reports/analytics'], ['GET', '/api/reports/export/excel'], ['GET', '/api/enquiries/export/csv'],
    ['GET', '/api/enquiries/export/excel'], ['GET', '/api/channels/status'], ['PUT', '/api/channels/settings'],
    ['POST', '/api/channels/whatsapp/templates/sync'], ['POST', '/api/channels/email/test'], ['POST', '/api/channels/email/poll'],
    ['GET', '/api/channels/email-templates'], ['POST', '/api/channels/email-templates'], ['POST', '/api/products'],
    ['POST', '/api/categories'], ['POST', '/api/exhibitions'], ['PATCH', '/api/enquiries/1/status'],
  ];
  for (const [m, u] of calls) {
    const r = await c.api(m, u, { token, body: m === 'GET' ? undefined : {} });
    assert.equal(r.status, 403, `${m} ${u}`);
  }
});

test('AUTH07 a salesperson cannot read or change another salesperson\'s enquiry', async () => {
  const admin = await c.admin();
  const all = (await c.api('GET', '/api/enquiries', { token: admin })).body.enquiries;
  const other = all.find((e) => e.salesperson_username !== 'rahul');
  assert.ok(other, 'seed data has an enquiry from another rep');
  const token = await c.rep('rahul');
  for (const [m, u, body] of [
    ['GET', `/api/enquiries/${other.id}`], ['PUT', `/api/enquiries/${other.id}`, { notes: 'x' }],
    ['PUT', `/api/enquiries/${other.id}/products`, { products: [{ product_id: 1 }] }],
    ['GET', `/api/enquiries/${other.id}/notes`], ['POST', `/api/enquiries/${other.id}/notes`, { note: 'x' }],
    ['GET', `/api/enquiries/${other.id}/followups`], ['POST', `/api/enquiries/${other.id}/followups`, {}],
  ]) {
    assert.equal((await c.api(m, u, { token, body })).status, 403, `${m} ${u}`);
  }
  const mine = (await c.api('GET', '/api/enquiries?salespersonId=999', { token })).body.enquiries;
  assert.ok(mine.every((e) => e.salesperson_username === 'rahul'), 'list is scoped to the caller');
});

test('AUTH08 a salesperson cannot file an enquiry at an exhibition they are not assigned to', async () => {
  const admin = await c.admin();
  const neha = await c.rep('neha');
  const nehaEx = (await c.api('GET', '/api/auth/me', { token: neha })).body.exhibitions.map((e) => e.id);
  const notHers = (await c.api('GET', '/api/exhibitions', { token: admin })).body.exhibitions
    .find((e) => !nehaEx.includes(e.id) && e.status === 'active');
  if (!notHers) return;
  const r = await c.api('POST', '/api/enquiries', {
    token: neha,
    body: { exhibition_id: notHers.id, company_name: 'X', contact_name: 'Y', mobile: qa.uniqueMobile(), products: [{ product_id: 1 }] },
  });
  assert.equal(r.status, 403);
});

test('AUTH09 deactivated accounts are signed out and cannot sign in', async () => {
  const admin = await c.admin();
  const uname = `qa.deact${Date.now()}`;
  const created = await c.api('POST', '/api/salespeople', {
    token: admin,
    body: { name: 'QA Deactivate', email: `${uname}@example.com`, username: uname, password: 'Deactivate2026' },
  });
  assert.equal(created.status, 201);
  const token = await c.login(uname, 'Deactivate2026');
  await c.api('PATCH', `/api/salespeople/${created.body.salesperson.id}/toggle`, { token: admin });
  assert.equal((await c.api('GET', '/api/auth/me', { token })).status, 401);
  const again = await c.api('POST', '/api/auth/login', { body: { identifier: uname, password: 'Deactivate2026' } });
  assert.equal(again.status, 403);
});

test('AUTH10 change-password enforces the policy and checks the current password', async () => {
  const token = await c.rep('priya');
  const short = await c.api('POST', '/api/auth/change-password', { token, body: { current_password: qa.SALES_PASSWORD, new_password: 'abc1' } });
  assert.equal(short.status, 400);
  const noDigit = await c.api('POST', '/api/auth/change-password', { token, body: { current_password: qa.SALES_PASSWORD, new_password: 'abcdefghijkl' } });
  assert.equal(noDigit.status, 400);
  // A wrong current password is a 400: the session is fine, and the apps read every 401 as "signed out".
  const wrong = await c.api('POST', '/api/auth/change-password', { token, body: { current_password: 'nope', new_password: 'Abcdefgh1234' } });
  assert.deepEqual([wrong.status, wrong.body.error], [400, 'The current password is incorrect.']);
  assert.equal(await meStatus(token), 200, 'still signed in');
});

// ---- Wrong-password limits (SHELL-H3) -------------------------------------------------------------

test('AUTH11 one person\'s wrong passwords on shared Wi-Fi lock only the name they typed, and only there; the wait is given in minutes', { skip: !LOCAL }, async () => {
  const typist = await newRep('typist');
  const colleague = await newRep('colleague');
  const wifi = fakeIp();
  for (let i = 0; i < LIMITS.pair; i += 1) assert.equal((await signIn(typist.username, `typo-${i}`, wifi)).status, 401);
  const locked = await signIn(typist.username, typist.password, wifi);
  assert.equal(locked.status, 429, 'even the right password waits now');
  assert.equal(locked.body.error, 'Too many wrong passwords. Try again in 15 minutes.');
  assert.ok(Number(locked.headers.get('retry-after')) > 14 * 60, `Retry-After ${locked.headers.get('retry-after')}`);
  assert.ok(locked.body.retry_after_seconds > 14 * 60);
  assert.ok(!locked.body.token);
  // The email is counted apart from the username, so the lock does not tell an outsider which email
  // belongs to this username: a wrong password with it gets the ordinary answer.
  const byEmail = await signIn(typist.email, 'typo-by-email', wifi);
  assert.deepEqual([byEmail.status, byEmail.body.error], [401, 'Invalid login credentials'], 'the email has its own count');
  assert.equal((await signIn(colleague.username, colleague.password, wifi)).status, 200, 'a colleague on the same Wi-Fi still signs in');
  assert.equal((await signIn(typist.username, typist.password, fakeIp())).status, 200, 'from another address the right password works');
});

test('AUTH12 a correct sign-in clears only that account\'s count, never the count of guesses at another account', { skip: !LOCAL }, async () => {
  const target = await newRep('target');
  const insider = await newRep('insider');
  const ip = fakeIp();
  for (let i = 0; i < LIMITS.pair - 1; i += 1) assert.equal((await signIn(target.username, `guess-${i}`, ip)).status, 401);
  for (let i = 0; i < LIMITS.pair - 1; i += 1) assert.equal((await signIn(insider.username, `typo-${i}`, ip)).status, 401);
  assert.equal((await signIn(insider.username, insider.password, ip)).status, 200);
  // The insider's own count starts again ...
  for (let i = 0; i < LIMITS.pair - 1; i += 1) assert.equal((await signIn(insider.username, `typo-again-${i}`, ip)).status, 401);
  assert.equal((await signIn(insider.username, insider.password, ip)).status, 200);
  // ... but the guesses at the other account still count: one more wrong one, then the wait.
  assert.equal((await signIn(target.username, 'guess-last', ip)).status, 401);
  assert.equal((await signIn(target.username, target.password, ip)).status, 429);
});

test('AUTH13 guesses at one account spread over many addresses are capped, but do not lock it out where it signed in before', { skip: !LOCAL }, async () => {
  const rep = await newRep('spread');
  const stall = fakeIp();
  assert.equal((await signIn(rep.username, rep.password, stall)).status, 200, 'an earlier sign-in from the stall\'s Wi-Fi');
  for (let i = 0; i < LIMITS.account; i += 1) assert.equal((await signIn(rep.username, `guess-${i}`, fakeIp())).status, 401);
  const r = await signIn(rep.username, rep.password, fakeIp());
  assert.equal(r.status, 429, 'a new address does not help');
  assert.match(r.body.error, /^Too many wrong passwords\. Try again in \d+ minutes?\.$/);
  // The cap over all addresses is left out where the account has signed in in the last 30 days, so
  // outsiders cannot lock the salesperson out of the stall.
  assert.equal((await signIn(rep.username, rep.password, stall)).status, 200, 'the right password from the stall\'s Wi-Fi works');
  assert.equal((await signIn(rep.username, rep.password, fakeIp())).status, 429, 'a new address is still refused');
});

test('AUTH14 one address trying many names meets a looser limit for the whole address, and is told so', { skip: !LOCAL }, async () => {
  const ip = fakeIp();
  const tag = Date.now().toString(36);
  // Spread so that no single name reaches its own limit.
  for (let i = 0; i < LIMITS.address; i += 1) assert.equal((await signIn(`qa-nobody-${i % 4}-${tag}`, 'wrong-1', ip)).status, 401);
  const r = await signIn('rahul', qa.SALES_PASSWORD, ip);
  assert.equal(r.status, 429);
  assert.equal(r.body.error, 'Too many wrong passwords from this network. Try again in 15 minutes.');
  assert.equal((await signIn('rahul', qa.SALES_PASSWORD, fakeIp())).status, 200, 'other addresses are not affected');
});

// ---- What a sign-in says about an account (SHELL-L1, SHELL-L2) --------------------------------------

test('AUTH15 a wrong password gets the same answer for a deactivated, an unknown and an active account', { skip: !LOCAL }, async () => {
  const admin = await c.admin();
  const rep = await newRep('quiet');
  assert.equal((await c.api('PATCH', `/api/salespeople/${rep.id}/toggle`, { token: admin })).status, 200);
  const ip = fakeIp();
  for (const name of [rep.username, `qa-nobody-${Date.now()}`, 'priya']) {
    const r = await signIn(name, 'not-the-password-1', ip);
    assert.deepEqual([r.status, r.body.error], [401, 'Invalid login credentials'], name);
  }
  const right = await signIn(rep.username, rep.password, ip);
  assert.deepEqual([right.status, right.body.error], [403, 'Your account has been deactivated by the Admin'], 'with the right password the reason is given');
  assert.ok(!right.body.token);
});

test('AUTH16 the admin sign-in (portal: "admin") refuses a salesperson before any session is made; without it nothing changes', { skip: !LOCAL }, async () => {
  const admin = await c.admin();
  const rep = await newRep('portal');
  const sessions = async () => Number((await db.get('SELECT COUNT(*) AS n FROM authentication_sessions WHERE user_id = ?', [rep.id])).n);
  const ip = fakeIp();
  const r = await signIn(rep.username, rep.password, ip, { portal: 'admin' });
  assert.deepEqual([r.status, r.body.error], [403, 'This portal requires an Admin account. Salespeople sign in to the stall app.']);
  assert.ok(!r.body.token, 'no token');
  assert.equal(await sessions(), 0, 'no session was made');
  assert.equal((await c.api('GET', `/api/salespeople/${rep.id}`, { token: admin })).body.salesperson.last_login_at, null, 'last sign-in not set');
  // A wrong password there says nothing about the account.
  const wrong = await signIn(rep.username, 'not-the-password-1', ip, { portal: 'admin' });
  assert.deepEqual([wrong.status, wrong.body.error], [401, 'Invalid login credentials']);
  // An admin signs in there as before; the stall app (no flag) signs the salesperson in as before.
  const adminIn = await signIn('admin', qa.ADMIN_PASSWORD, ip, { portal: 'admin' });
  assert.equal(adminIn.status, 200);
  assert.equal(adminIn.body.user.role, 'admin');
  const app = await signIn(rep.username, rep.password, ip);
  assert.equal(app.status, 200);
  assert.equal(await meStatus(app.body.token), 200);
  assert.equal(await sessions(), 1);
});

// ---- Sessions (SHELL-M1, SHELL-M2, STALL-H1) ----------------------------------------------------------

test('AUTH17 changing your password signs out your other devices but not this one; only a missing session is a 401', { skip: !LOCAL }, async () => {
  const rep = await newRep('pwchange');
  const here = await c.login(rep.username, rep.password);
  const phone = await c.login(rep.username, rep.password);
  const change = (token, current) => c.api('POST', '/api/auth/change-password', { token, body: { current_password: current, new_password: 'NewRepPass2026' } });
  const wrong = await change(here, 'not-my-password-1');
  assert.deepEqual([wrong.status, wrong.body.error], [400, 'The current password is incorrect.']);
  assert.deepEqual([await meStatus(here), await meStatus(phone)], [200, 200], 'a wrong current password signs nobody out');
  const ok = await change(here, rep.password);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.other_sessions_ended, 1);
  assert.equal(await meStatus(here), 200, 'this device stays signed in');
  assert.equal(await meStatus(phone), 401, 'the other device is signed out');
  assert.equal((await change(phone, 'NewRepPass2026')).status, 401, 'an ended session is a 401');
  assert.equal((await change(undefined, 'NewRepPass2026')).status, 401, 'no session is a 401');
  assert.equal((await signIn(rep.username, 'NewRepPass2026')).status, 200);
});

test('AUTH18 deactivating a salesperson signs them out everywhere, so reactivating does not bring an old session back', { skip: !LOCAL }, async () => {
  const admin = await c.admin();
  const rep = await newRep('reactivate');
  const toggle = async () => (await c.api('PATCH', `/api/salespeople/${rep.id}/toggle`, { token: admin })).body.is_active;
  const before = await c.login(rep.username, rep.password);
  assert.equal(await toggle(), 0);
  assert.equal(await meStatus(before), 401);
  assert.equal(await toggle(), 1);
  assert.equal(await meStatus(before), 401, 'the old session stays ended');
  const fresh = await c.login(rep.username, rep.password);
  assert.equal(await meStatus(fresh), 200, 'signing in again works');
  // The same when the account is switched off through the edit form's is_active.
  const put = (is_active) => c.api('PUT', `/api/salespeople/${rep.id}`, { token: admin, body: { is_active } });
  assert.equal((await put(false)).body.salesperson.is_active, 0);
  assert.equal((await put(true)).body.salesperson.is_active, 1);
  assert.equal(await meStatus(fresh), 401);
});

// ---- Phone numbers and duplicate accounts (SHELL-L3, shell UX) ----------------------------------------

test('AUTH19 phone numbers on "Your account" and the salesperson form are checked, and kept as typed', { skip: !LOCAL }, async () => {
  const admin = await c.admin();
  const rep = await newRep('phone');
  const token = await c.login(rep.username, rep.password);
  const save = (phone) => c.api('PUT', '/api/auth/me', { token, body: { name: rep.name, email: rep.email, phone } });
  const edit = (phone) => c.api('PUT', `/api/salespeople/${rep.id}`, { token: admin, body: { phone } });
  const make = (phone) => {
    seq += 1;
    const username = `qa.newphone.${Date.now().toString(36)}${seq}`;
    return c.api('POST', '/api/salespeople', { token: admin, body: { name: 'QA New Phone', username, email: `${username}@example.com`, password: 'RepPass2026x', phone } });
  };
  for (const good of ['98250 12345', '+91 98250 12345', '+91-98250-12345', '919825012345', '098250 12345', '(020) 2345 6789',
    '0091 98250 12345', '+971 50 123 4567', '+1 (415) 555-0134', '+44 20 7946 0958', '']) {
    const mine = await save(good);
    assert.deepEqual([mine.status, mine.body.user && mine.body.user.phone], [200, good], `your account: "${good}" ${JSON.stringify(mine.body)}`);
    const theirs = await edit(good);
    assert.deepEqual([theirs.status, theirs.body.salesperson && theirs.body.salesperson.phone], [200, good], `salesperson: "${good}" ${JSON.stringify(theirs.body)}`);
  }
  assert.equal((await save('  98250   12345 ')).body.user.phone, '98250 12345', 'spaces are tidied');
  await save('');
  await edit('');
  const bad = [
    ['98250abc11', /^A phone number cannot contain letters\./],
    ['not a phone', /^A phone number cannot contain letters\./],
    ['98250#12345', /^A phone number can only have digits, \+, spaces, dashes and brackets\.$/],
    ['98250+12345', /^Put the \+ only at the start of the phone number\.$/],
    ['12345', /^This number has 5 digits\. Enter a 10-digit mobile number, or \+ and the country code/],
    ['98250 1234', /^This number has 9 digits\./],
    ['+91 98250 1234', /^After \+91, an Indian number has 10 digits\.$/],
    ['+12 345', /^This number has 5 digits after \+\. A number with a country code has 7 to 15 digits\.$/],
    ['+1234 5678 9012 3456', /^This number has 16 digits after \+\./],
    ['9'.repeat(40), /^(Phone is too long|The phone number is too long)/],
  ];
  for (const [phone, message] of bad) {
    for (const [where, r] of [['your account', await save(phone)], ['salesperson edit', await edit(phone)], ['new salesperson', await make(phone)]]) {
      assert.equal(r.status, 400, `${where}: "${phone}" ${JSON.stringify(r.body)}`);
      assert.match(r.body.error, message, `${where}: "${phone}"`);
    }
  }
  const me = (await c.api('GET', '/api/auth/me', { token })).body.user;
  assert.equal(me.phone, '', 'nothing refused was stored');
});

test('AUTH20 a username or an email already in use each get their own message', { skip: !LOCAL }, async () => {
  const admin = await c.admin();
  const rep = await newRep('dup');
  const people = (await c.api('GET', '/api/salespeople', { token: admin })).body.salespeople;
  const rahul = people.find((p) => p.username === 'rahul');
  const priya = people.find((p) => p.username === 'priya');
  const fresh = `qa.dupnew.${Date.now().toString(36)}`;
  const make = (username, email) => c.api('POST', '/api/salespeople', { token: admin, body: { name: 'QA Dup', username, email, password: 'DupPass2026x' } });
  const USERNAME = [409, 'Another user already has this username.'];
  const EMAIL = [409, 'Another user already has this email address.'];
  const says = (r) => [r.status, r.body.error];
  assert.deepEqual(says(await make('rahul', `${fresh}@example.com`)), USERNAME);
  assert.deepEqual(says(await make(fresh, rahul.email.toUpperCase())), EMAIL);
  assert.deepEqual(says(await c.api('PUT', `/api/salespeople/${rep.id}`, { token: admin, body: { username: 'priya' } })), USERNAME);
  assert.deepEqual(says(await c.api('PUT', `/api/salespeople/${rep.id}`, { token: admin, body: { email: priya.email } })), EMAIL);
  assert.equal((await make(fresh, `${fresh}@example.com`)).status, 201, 'both free: created');
});

// ---- Test isolation (server/config.js, tests/qa/helpers.js) -----------------------------------------

test('AUTH21 under node --test the public address and the logo folder never come from .env; QA servers keep logos in a throwaway folder', async () => {
  const repo = path.join(__dirname, '..', '..');
  // A copy of config.js next to a made-up .env, so the real .env is never read here.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lisco-config-')));
  try {
    fs.mkdirSync(path.join(dir, 'server'));
    fs.copyFileSync(path.join(repo, 'server', 'config.js'), path.join(dir, 'server', 'config.js'));
    fs.writeFileSync(path.join(dir, '.env'), 'PUBLIC_BASE_URL=https://live.example.com\nBRANDING_DIR=/srv/live/branding\nWHATSAPP_ACCESS_TOKEN=made-up\n');
    const read = (env) => JSON.parse(execFileSync(process.execPath, ['-e',
      "const c = require('./server/config.js'); console.log(JSON.stringify({ url: c.publicBaseUrl, branding: c.brandingDir, wa: c.whatsapp.accessToken }))"], {
      cwd: dir, env: { PATH: process.env.PATH, NODE_PATH: path.join(repo, 'node_modules'), NODE_ENV: 'test', ...env }, encoding: 'utf8', timeout: 20000,
    }).trim().split('\n').pop());
    assert.deepEqual(read({ NODE_TEST_CONTEXT: 'child' }), { url: '', branding: path.join(dir, 'data', 'branding'), wa: '' }, 'under node --test');
    assert.deepEqual(read({ NODE_TEST_CONTEXT: 'child', PUBLIC_BASE_URL: 'https://lisco.example.test/', BRANDING_DIR: 'tmp/logos' }),
      { url: 'https://lisco.example.test', branding: path.join(dir, 'tmp', 'logos'), wa: '' }, 'what the test itself sets is kept');
    assert.equal(read({ NODE_TEST_CONTEXT: 'child', LISCO_TEST_CHANNELS: '1' }).url, 'https://live.example.com', 'LISCO_TEST_CHANNELS=1 lets it through');
    assert.deepEqual(read({}), { url: 'https://live.example.com', branding: '/srv/live/branding', wa: 'made-up' }, 'a normal start reads .env');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (LOCAL) {
    const config = require('../../server/config');
    assert.notEqual(config.brandingDir, path.join(repo, 'data', 'branding'));
    assert.ok(fs.existsSync(config.brandingDir), config.brandingDir);
    assert.ok([os.tmpdir(), fs.realpathSync(os.tmpdir())].some((t) => config.brandingDir.startsWith(t)), config.brandingDir);
  }
});

test('AUTH22 documents read and write the logo and signature in the configured folder', { skip: !LOCAL }, () => {
  // The print templates and the logo and signature uploads use config.brandingDir, which a QA server
  // points at its own throwaway folder, so a test never touches the live app's files.
  const config = require('../../server/config');
  assert.equal(require('../../server/utils/printTemplates').BRANDING_DIR, config.brandingDir);
});
