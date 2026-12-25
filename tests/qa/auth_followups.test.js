// QA AUTH follow-ups: sign-in and account fixes found when the first round was checked.
//   AUTHF01 changing your password counts and ends only live sessions on other devices
//   AUTHF02 a sign-in made while an admin deactivates the account does not come back on Activate
//   AUTHF03 a phone number pasted with invisible characters (as WhatsApp copies it) is accepted
//   AUTHF04 guesses from outside do not lock a salesperson out where they have signed in before
//   AUTHF05 a lock on a username says nothing about the account's email, and the other way round
//   AUTHF06 two saves racing into the database's own duplicate check get the right message
//   AUTHF07 "Your account" refuses a taken email with the same sentence as the salesperson form
//   AUTHF08 "today" on the Salespeople page is the India day
//
// Runs only on its own throwaway server (tests/qa/helpers.js), with small wrong-password limits, and
// signs in from made-up addresses (the app trusts X-Forwarded-For from a proxy on this machine).
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./helpers');

const LOCAL = !process.env.QA_BASE_URL;
// 4 per address and name typed, 8 per name from any address, 10 per address over all names.
const LIMITS = { pair: 4, account: 8, address: 10 };
if (LOCAL) {
  process.env.AUTH_MAX_ATTEMPTS = String(LIMITS.pair);
  process.env.AUTH_MAX_ATTEMPTS_ACCOUNT = String(LIMITS.account);
  process.env.AUTH_MAX_ATTEMPTS_ADDRESS = String(LIMITS.address);
}

let c;
let db;
let adminToken;

test.before(async () => {
  c = qa.client(await qa.start());
  if (LOCAL) db = require('../../server/db');
});
test.after(() => qa.stop());

const DAY = 86400000;
const WRONG = [401, 'Invalid login credentials'];
const LOCKED = [429, 'Too many wrong passwords. Try again in 15 minutes.'];
const USERNAME_TAKEN = 'Another user already has this username.';
const EMAIL_TAKEN = 'Another user already has this email address.';

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const stamp = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const said = (r) => [r.status, r.body && r.body.error];
let seq = 0;
const fakeIp = () => { seq += 1; return `10.${(process.pid % 200) + 20}.${Math.floor(seq / 250)}.${(seq % 250) + 1}`; };
const admin = async () => { adminToken = adminToken || await c.admin(); return adminToken; };
const signIn = (identifier, password, ip) => c.api('POST', '/api/auth/login', {
  body: { identifier, password },
  headers: ip ? { 'X-Forwarded-For': ip } : {},
});
const meStatus = async (token) => (await c.api('GET', '/api/auth/me', { token })).status;
const openSessions = async (userId) => Number((await db.get(
  'SELECT COUNT(*) AS n FROM authentication_sessions WHERE user_id = ? AND revoked_at IS NULL', [userId]
)).n);
const createRep = (body) => c.api('POST', '/api/salespeople', { token: adminToken, body: { name: 'QA Follow-up', password: 'RepPass2026x', ...body } });
// A throwaway salesperson, so the seeded accounts are never locked or changed.
async function newRep(tag, extra = {}) {
  seq += 1;
  const username = `qa.${tag}.${Date.now().toString(36)}${seq}`;
  await admin();
  const body = { name: `QA ${tag}`, username, email: `${username}@example.com`, password: 'RepPass2026x', ...extra };
  const r = await createRep(body);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { ...body, id: r.body.salesperson.id };
}
// Wrong passwords for one name, each from its own new address (none reaches a per-address limit).
async function guessFromOutside(name, n) {
  for (let i = 0; i < n; i += 1) assert.deepEqual(said(await signIn(name, `outside-guess-${i}`, fakeIp())), WRONG, `guess ${i + 1}`);
}

// ---- AUTHF-1 ----------------------------------------------------------------------------------------

test('AUTHF01 changing your password counts and ends only live sessions on other devices; expired ones are left alone', { skip: !LOCAL }, async () => {
  const rep = await newRep('expired');
  const here = await c.login(rep.username, rep.password);
  const phone = await c.login(rep.username, rep.password);
  // Sessions from earlier days that expired and were never ended (every day's sign-in leaves one).
  const expired = [`qa-expired-a-${Date.now()}`, `qa-expired-b-${Date.now()}`];
  for (const [i, jti] of expired.entries()) {
    await db.run(
      "INSERT INTO authentication_sessions (jti, user_id, ip_address, user_agent, expires_at, created_at) VALUES (?, ?, '10.9.9.9', 'old phone', ?, ?)",
      [jti, rep.id, stamp(Date.now() - (i + 1) * DAY - 60000), stamp(Date.now() - (i + 2) * DAY)]
    );
  }
  const change = (next) => c.api('POST', '/api/auth/change-password', { token: here, body: { current_password: rep.password, new_password: next } });
  const lastLog = async () => db.get(
    "SELECT details_json FROM activity_logs WHERE action = 'auth.password_change' AND actor_user_id = ? ORDER BY id DESC LIMIT 1", [rep.id]
  );

  const r = await change('NewRepPass2026');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.other_sessions_ended, 1, 'only the phone was still signed in');
  assert.equal(await meStatus(here), 200, 'this device stays signed in');
  assert.equal(await meStatus(phone), 401, 'the phone is signed out');
  assert.equal(JSON.parse((await lastLog()).details_json).other_sessions_ended, 1, 'the activity log has the same number');
  const old = await db.query('SELECT revoked_at FROM authentication_sessions WHERE jti IN (?, ?)', expired);
  assert.deepEqual(old.map((s) => s.revoked_at), [null, null], 'expired sessions are not touched');

  // Now only expired sessions are left on other devices: nobody is signed out, and the log says nothing.
  rep.password = 'NewRepPass2026';
  const again = await change('NewerRepPass2026');
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.other_sessions_ended, 0);
  assert.equal((await lastLog()).details_json, null);
  assert.equal(await meStatus(here), 200);
});

// ---- AUTHF-2 ----------------------------------------------------------------------------------------

test('AUTHF02 a sign-in made while an admin deactivates the account leaves no session that works after Activate', { skip: !LOCAL }, async () => {
  await admin();
  const ways = {
    'Deactivate button': (rep, on) => c.api('PATCH', `/api/salespeople/${rep.id}/toggle`, { token: adminToken }).then((r) => {
      assert.equal(r.body.is_active, on ? 1 : 0, JSON.stringify(r.body));
    }),
    'edit form': (rep, on) => c.api('PUT', `/api/salespeople/${rep.id}`, { token: adminToken, body: { is_active: on } }).then((r) => {
      assert.equal(r.body.salesperson && r.body.salesperson.is_active, on ? 1 : 0, JSON.stringify(r.body));
    }),
  };
  for (const [how, setActive] of Object.entries(ways)) {
    const rep = await newRep('intx');
    // Hold the deactivation after it has ended the sessions and before it is saved: moving the
    // conversations to Unassigned is its last step.
    const run = db.run;
    let release;
    const gate = new Promise((r) => { release = r; });
    let entered;
    const inside = new Promise((r) => { entered = r; });
    db.run = async (sql, params) => {
      if (/^UPDATE conversations SET assignee_id = NULL WHERE assignee_id = \?/.test(sql)) { entered(); await gate; }
      return run.call(db, sql, params);
    };
    let login;
    try {
      const deactivated = setActive(rep, false);
      await inside;
      const pending = signIn(rep.username, rep.password, fakeIp());
      // On PostgreSQL this sign-in waits until the deactivation is saved; on SQLite it runs inside it.
      await Promise.race([pending, sleep(1500)]);
      release();
      await deactivated;
      login = await pending;
    } finally {
      db.run = run;
      release();
    }
    assert.ok([200, 403].includes(login.status), `${how}: ${JSON.stringify(login.body)}`);
    await setActive(rep, true);
    if (login.body.token) assert.equal(await meStatus(login.body.token), 401, `${how}: the session from that sign-in stays ended`);
    assert.equal(await openSessions(rep.id), 0, `${how}: no session is left open`);
    const fresh = await signIn(rep.username, rep.password, fakeIp());
    assert.equal(fresh.status, 200, `${how}: signing in again works`);
    assert.equal(await meStatus(fresh.body.token), 200);
  }
});

// ---- AUTHF-3 ----------------------------------------------------------------------------------------

test('AUTHF03 a phone number pasted with invisible characters is accepted and saved without them', { skip: !LOCAL }, async () => {
  const rep = await newRep('paste');
  const token = await c.login(rep.username, rep.password);
  const save = (phone) => c.api('PUT', '/api/auth/me', { token, body: { name: rep.name, email: rep.email, phone } });
  const edit = (phone) => c.api('PUT', `/api/salespeople/${rep.id}`, { token: adminToken, body: { phone } });
  const make = (phone) => { seq += 1; const u = `qa.pastenew.${Date.now().toString(36)}${seq}`; return createRep({ username: u, email: `${u}@example.com`, phone }); };
  const pasted = [
    ['\u202a+91 98250 12345\u202c', '+91 98250 12345'], // direction marks around a number copied from WhatsApp
    ['98250\u200b12345', '9825012345'], // a zero-width space
    ['\u200e098250 12345\u200f', '098250 12345'], // left-to-right and right-to-left marks
    ['\u2066+1 (415) 555-0134\u2069', '+1 (415) 555-0134'], // direction isolates
    ['\ufeff+44 20 7946 0958\u00ad', '+44 20 7946 0958'], // a byte order mark and a soft hyphen
  ];
  for (const [typed, kept] of pasted) {
    const mine = await save(typed);
    assert.deepEqual([mine.status, mine.body.user && mine.body.user.phone], [200, kept], `your account: ${JSON.stringify(typed)} ${JSON.stringify(mine.body)}`);
    const theirs = await edit(typed);
    assert.deepEqual([theirs.status, theirs.body.salesperson && theirs.body.salesperson.phone], [200, kept], `salesperson edit: ${JSON.stringify(typed)} ${JSON.stringify(theirs.body)}`);
    const created = await make(typed);
    assert.deepEqual([created.status, created.body.salesperson && created.body.salesperson.phone], [201, kept], `new salesperson: ${JSON.stringify(typed)} ${JSON.stringify(created.body)}`);
  }
  // A number that is wrong apart from them is still refused, and nothing is saved.
  const bad = await save('\u202a98250abc11\u202c');
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /^A phone number cannot contain letters\./);
  assert.equal((await c.api('GET', '/api/auth/me', { token })).body.user.phone, '+44 20 7946 0958');
});

// ---- AUTHF-4 ----------------------------------------------------------------------------------------

test('AUTHF04 guesses from outside do not lock a salesperson out where they signed in before; the other limits still hold there', { skip: !LOCAL }, async () => {
  const rep = await newRep('stall');
  const stall = fakeIp();
  assert.equal((await signIn(rep.username, rep.password, stall)).status, 200, 'an earlier sign-in from the stall\'s Wi-Fi');
  // Someone outside spreads wrong passwords over several addresses until the name is capped.
  await guessFromOutside(rep.username, LIMITS.account);
  const elsewhere = await signIn(rep.username, rep.password, fakeIp());
  assert.deepEqual(said(elsewhere), LOCKED, 'a new address is refused');
  assert.ok(Number(elsewhere.headers.get('retry-after')) > 14 * 60, `Retry-After ${elsewhere.headers.get('retry-after')}`);
  const atStall = await signIn(rep.username, rep.password, stall);
  assert.equal(atStall.status, 200, `the stall's Wi-Fi is not: ${JSON.stringify(atStall.body)}`);
  assert.equal(await meStatus(atStall.body.token), 200);
  assert.deepEqual(said(await signIn(rep.username, rep.password, fakeIp())), LOCKED, 'that sign-in does not lift the cap elsewhere');
  // At the stall, the limit per address and name still applies ...
  for (let i = 0; i < LIMITS.pair; i += 1) assert.deepEqual(said(await signIn(rep.username, `typo-${i}`, stall)), WRONG);
  assert.deepEqual(said(await signIn(rep.username, rep.password, stall)), LOCKED, 'the stall\'s own typos still count there');

  // ... and so does the limit per address.
  const rep2 = await newRep('stall-net');
  const stall2 = fakeIp();
  assert.equal((await signIn(rep2.username, rep2.password, stall2)).status, 200);
  await guessFromOutside(rep2.username, LIMITS.account);
  const tag = Date.now().toString(36);
  for (let i = 0; i < LIMITS.address; i += 1) assert.deepEqual(said(await signIn(`qa-nobody-${i % 4}-${tag}`, 'wrong-1', stall2)), WRONG);
  assert.deepEqual(said(await signIn(rep2.username, rep2.password, stall2)), [429, 'Too many wrong passwords from this network. Try again in 15 minutes.']);

  // A name without an account has no address of its own: it is refused everywhere, with the same answer.
  const ghost = `qa-ghost-${tag}`;
  await guessFromOutside(ghost, LIMITS.account);
  assert.deepEqual(said(await signIn(ghost, 'whatever-1', fakeIp())), LOCKED);
});

test('AUTHF04b an address is the account\'s own for 30 days after a sign-in there, only for that account, and only as req.ip reads it', { skip: !LOCAL }, async () => {
  const rep = await newRep('oldstall');
  const other = await newRep('neighbour');
  const stall = fakeIp();
  const neighbours = fakeIp();
  assert.equal((await signIn(rep.username, rep.password, stall)).status, 200);
  assert.equal((await signIn(other.username, other.password, neighbours)).status, 200, 'another salesperson signs in at the next stall');
  await guessFromOutside(rep.username, LIMITS.account);
  // Only this account's own sign-ins count: the next stall's address is new to it.
  assert.deepEqual(said(await signIn(rep.username, rep.password, neighbours)), LOCKED, 'another account\'s address');
  // A made-up X-Forwarded-For entry in front does not help: req.ip is the address the proxy on this
  // machine added (the last one), the same address the sessions are stored with.
  assert.deepEqual(said(await signIn(rep.username, rep.password, `${stall}, ${fakeIp()}`)), LOCKED, 'a forged address in front');
  // A sign-in there 31 days ago is too old; 29 days ago is recent enough.
  const moveSignIn = (ms) => db.run('UPDATE authentication_sessions SET created_at = ? WHERE user_id = ? AND ip_address = ?', [stamp(ms), rep.id, stall]);
  await moveSignIn(Date.now() - 31 * DAY);
  assert.deepEqual(said(await signIn(rep.username, rep.password, stall)), LOCKED, 'last signed in there 31 days ago');
  await moveSignIn(Date.now() - 29 * DAY);
  assert.equal((await signIn(rep.username, rep.password, stall)).status, 200, 'last signed in there 29 days ago');
});

// ---- AUTHF-5 ----------------------------------------------------------------------------------------

test('AUTHF05 a lock on a username says nothing about the account\'s email, and the other way round', { skip: !LOCAL }, async () => {
  const rep = await newRep('oracle');
  const unrelated = () => `someone.else.${Date.now().toString(36)}${(seq += 1)}@example.com`;
  // Locked at one address by the username: the account's email answers like any other email there.
  const ip = fakeIp();
  for (let i = 0; i < LIMITS.pair; i += 1) assert.deepEqual(said(await signIn(rep.username, `w-${i}`, ip)), WRONG);
  const locked = await signIn(rep.username, 'w-x', ip);
  assert.deepEqual(said(locked), LOCKED);
  assert.ok(Number(locked.headers.get('retry-after')) > 14 * 60);
  assert.deepEqual(said(await signIn(rep.email, 'w-x', ip)), WRONG, 'the account\'s own email');
  assert.deepEqual(said(await signIn(unrelated(), 'w-x', ip)), WRONG, 'an unrelated email');
  // The other way round: locked by the email, the username answers like any other name.
  const ip2 = fakeIp();
  for (let i = 0; i < LIMITS.pair; i += 1) assert.deepEqual(said(await signIn(rep.email.toUpperCase(), `w-${i}`, ip2)), WRONG);
  assert.deepEqual(said(await signIn(rep.email, 'w-x', ip2)), LOCKED);
  assert.deepEqual(said(await signIn(rep.username, 'w-x', ip2)), WRONG, 'the account\'s own username');
  // The same over all addresses.
  const rep2 = await newRep('oracle-wide');
  await guessFromOutside(rep2.username, LIMITS.account);
  assert.deepEqual(said(await signIn(rep2.username, 'w-x', fakeIp())), LOCKED);
  assert.deepEqual(said(await signIn(rep2.email, 'w-x', fakeIp())), WRONG, 'the account\'s own email, from a new address');
  assert.deepEqual(said(await signIn(unrelated(), 'w-x', fakeIp())), WRONG, 'an unrelated email, from a new address');
});

test('AUTHF05b a name counts the same however it is typed; a sign-in clears only that name\'s count, only at that address', { skip: !LOCAL }, async () => {
  // Upper case and spaces around the name are one count.
  const rep = await newRep('case');
  const ip = fakeIp();
  for (const typed of [rep.username.toUpperCase(), `  ${rep.username}  `, rep.username, ` ${rep.username.toUpperCase()}`]) {
    assert.deepEqual(said(await signIn(typed, 'wrong-pass-1', ip)), WRONG, JSON.stringify(typed));
  }
  assert.deepEqual(said(await signIn(rep.username, rep.password, ip)), LOCKED);

  // A sign-in with the username clears the username's count here, not the email's.
  const rep2 = await newRep('clear');
  const ip2 = fakeIp();
  for (let i = 0; i < LIMITS.pair - 1; i += 1) assert.deepEqual(said(await signIn(rep2.email, `e-${i}`, ip2)), WRONG);
  for (let i = 0; i < LIMITS.pair - 1; i += 1) assert.deepEqual(said(await signIn(rep2.username, `u-${i}`, ip2)), WRONG);
  assert.equal((await signIn(rep2.username, rep2.password, ip2)).status, 200);
  for (let i = 0; i < LIMITS.pair - 1; i += 1) assert.deepEqual(said(await signIn(rep2.username, `u-again-${i}`, ip2)), WRONG);
  assert.equal((await signIn(rep2.username, rep2.password, ip2)).status, 200, 'the username starts again at this address');
  assert.deepEqual(said(await signIn(rep2.email, 'e-last', ip2)), WRONG);
  assert.deepEqual(said(await signIn(rep2.email, rep2.password, ip2)), LOCKED, 'the email\'s wrong passwords still count');

  // A sign-in at one address does not clear the guesses at the name from other addresses.
  const rep3 = await newRep('elsewhere');
  await guessFromOutside(rep3.username, LIMITS.account - 1);
  assert.equal((await signIn(rep3.username, rep3.password, fakeIp())).status, 200);
  await guessFromOutside(rep3.username, 1);
  assert.deepEqual(said(await signIn(rep3.username, rep3.password, fakeIp())), LOCKED, 'the guesses from outside still count');
});

// ---- AUTHF-6 ----------------------------------------------------------------------------------------

test('AUTHF06 when two saves race into the database\'s own duplicate check, the message names the field that clashed', { skip: !LOCAL }, async () => {
  const t = `${Date.now().toString(36)}${(seq += 1)}`;
  // An email with the word "username" in it, and a username with the word "email" in it.
  const first = await newRep('x', { username: `email.first.${t}`, email: `username.first.${t}@example.com` });
  const second = await newRep('race-dup');
  const get = db.get;
  // The app's own check is skipped, as when the other save lands between that check and the write.
  db.get = async (sql, params) => (/^SELECT id FROM users WHERE id != \?/.test(sql) ? null : get.call(db, sql, params));
  try {
    const make = (username, email) => createRep({ username, email });
    const edit = (body) => c.api('PUT', `/api/salespeople/${second.id}`, { token: adminToken, body });
    assert.deepEqual(said(await make(`qa.fresh.${t}`, first.email)), [409, EMAIL_TAKEN], 'new: the same email');
    assert.deepEqual(said(await make(first.username, `qa.fresh.${t}@example.com`)), [409, USERNAME_TAKEN], 'new: the same username');
    assert.deepEqual(said(await edit({ email: first.email })), [409, EMAIL_TAKEN], 'edit: the same email');
    assert.deepEqual(said(await edit({ username: first.username })), [409, USERNAME_TAKEN], 'edit: the same username');
  } finally {
    db.get = get;
  }
});

// ---- AUTHF-7 ----------------------------------------------------------------------------------------

test('AUTHF07 "Your account" refuses an email another user has, with the same sentence as the salesperson form', { skip: !LOCAL }, async () => {
  const rep = await newRep('mine');
  const token = await c.login(rep.username, rep.password);
  const r = await c.api('PUT', '/api/auth/me', { token, body: { name: rep.name, email: 'RAHUL@apexindustrial.com', phone: '' } });
  assert.deepEqual(said(r), [409, EMAIL_TAKEN]);
});

// ---- AUTHF-8 ----------------------------------------------------------------------------------------

test('AUTHF08 "today" on the Salespeople list and a salesperson\'s page is the India day', { skip: !LOCAL }, async () => {
  // India is UTC+5:30 all year; times are stored in UTC.
  const IST = 330 * 60000;
  const todayInIndia = new Date(Date.now() + IST).toISOString().slice(0, 10);
  const todayStarts = Date.parse(`${todayInIndia}T00:00:00Z`) - IST; // 00:00 India time, as UTC
  const ex = (await c.api('GET', '/api/exhibitions', { token: await admin() })).body.exhibitions.find((e) => e.status === 'active');
  assert.ok(ex, 'the seed has an active exhibition');
  const rep = await newRep('today', { exhibition_ids: [ex.id] });
  const token = await c.login(rep.username, rep.password);
  const capture = async (i) => {
    const r = await c.api('POST', '/api/enquiries', {
      token,
      body: { exhibition_id: ex.id, company_name: `QA Today ${i} Pvt Ltd`, contact_name: 'QA Visitor', mobile: `9${String(Date.now() % 1e8).padStart(8, '0')}${i}`, products: [{ product_id: 1 }], confirm_duplicate: true },
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.enquiry.id;
  };
  const early = await capture(1);
  const lateYesterday = await capture(2);
  await capture(3); // now
  await db.run('UPDATE enquiries SET created_at = ? WHERE id = ?', [stamp(todayStarts + 3600000), early]); // 01:00 India time today
  await db.run('UPDATE enquiries SET created_at = ? WHERE id = ?', [stamp(todayStarts - 60000), lateYesterday]); // 23:59 India time yesterday
  const listed = (await c.api('GET', '/api/salespeople', { token: adminToken })).body.salespeople.find((p) => p.id === rep.id);
  assert.deepEqual([Number(listed.total_enquiries), Number(listed.today_enquiries)], [3, 2], 'the list');
  const perf = (await c.api('GET', `/api/salespeople/${rep.id}`, { token: adminToken })).body.salesperson.performance;
  assert.deepEqual([perf.total_enquiries, perf.today_enquiries], [3, 2], 'the salesperson\'s page');
});
