// QA AUTH hardening: the wrong-password limits hold however a name is typed and however many requests
// arrive at once, and the salesperson form takes a pasted phone number as "Your account" does.
//   AUTHH01  every way of typing a name that reaches an account shares that name's count; the username
//            and the email are still counted apart
//   AUTHH01b a name without an account is counted the same way, and signing in with it runs the same
//            steps, so neither says which names exist
//   AUTHH02  wrong passwords sent all at once meet the same limits as ones sent one after another
//   AUTHH02b a right password, a refused right password, a check that fails and a request the client
//            gives up on leave nothing counted
//   AUTHH02c wrong current passwords sent all at once to change-password meet its limit too
//   AUTHH03  the salesperson form takes a long pasted phone number with invisible marks
//   AUTHH04  an account turned off while signed in is told so ("inactive"), not "signed out"; a
//            session that simply ended still says it ended
//
// Runs only on its own throwaway server (tests/qa/helpers.js), with small wrong-password limits, and
// signs in from made-up addresses (the app trusts X-Forwarded-For from a proxy on this machine). On
// SQLite or PostgreSQL: which ways of typing a name reach an account is up to the database's own
// LOWER() (PostgreSQL's turns 'İ' into 'i' and 'Σ' into 'σ'; SQLite's changes only A to Z), so the
// checks ask the database.
const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const qa = require('./helpers');

const LOCAL = !process.env.QA_BASE_URL;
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
let adminToken;

test.before(async () => {
  base = await qa.start();
  c = qa.client(base);
  if (LOCAL) db = require('../../server/db');
});
test.after(() => qa.stop());

const WRONG = [401, 'Invalid login credentials'];
const LOCKED = [429, 'Too many wrong passwords. Try again in 15 minutes.'];
const NETWORK_LOCKED = [429, 'Too many wrong passwords from this network. Try again in 15 minutes.'];
const CANNOT_SIGN_IN = [500, 'Could not sign in right now. Please try again.'];
const ADMIN_PORTAL_ONLY = [403, 'This portal requires an Admin account. Salespeople sign in to the stall app.'];

const said = (r) => [r.status, r.body && r.body.error];
let seq = 0;
const fakeIp = () => { seq += 1; return `10.${(process.pid % 200) + 20}.${Math.floor(seq / 250)}.${(seq % 250) + 1}`; };
const admin = async () => { adminToken = adminToken || await c.admin(); return adminToken; };
const signIn = (identifier, password, ip, extra = {}) => c.api('POST', '/api/auth/login', {
  body: { identifier, password, ...extra },
  headers: ip ? { 'X-Forwarded-For': ip } : {},
});
const meStatus = async (token) => (await c.api('GET', '/api/auth/me', { token })).status;
// n requests sent at the same moment. Each password check takes a while longer, as on a busy server, so
// all of them arrive while the first ones are still being checked.
async function burst(n, send) {
  const { compare } = bcrypt;
  bcrypt.compare = async (...args) => {
    await new Promise((r) => { setTimeout(r, 300); });
    return compare.apply(bcrypt, args);
  };
  try {
    return await Promise.all(Array.from({ length: n }, (_, i) => send(i)));
  } finally {
    bcrypt.compare = compare;
  }
}
const tally = (answers) => answers.reduce((m, r) => ({ ...m, [r.status]: (m[r.status] || 0) + 1 }), {});
const isPostgres = () => require('../../server/config').dbClient === 'postgres';

// A throwaway salesperson, so the seeded accounts are never locked or changed. Only digits follow the
// word, so the letters in the username and the email are known.
async function newRep(word, extra = {}) {
  seq += 1;
  const username = `qa.${word}.${Date.now()}${seq}`;
  const body = { name: `QA ${word}`, username, email: `${username}@example.com`, password: 'RepPass2026x', ...extra };
  const r = await c.api('POST', '/api/salespeople', { token: await admin(), body });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { ...body, id: r.body.salesperson.id };
}
// Wrong passwords for one name, each from its own new address (none reaches a per-address limit).
async function guessFromOutside(name, n) {
  for (let i = 0; i < n; i += 1) {
    assert.deepEqual(said(await signIn(name, `outside-guess-${i}`, fakeIp())), WRONG, `${JSON.stringify(name)}: guess ${i + 1}`);
  }
}
// The account a sign-in with this name finds, looked up the way the sign-in does (null: none).
async function accountFor(typed) {
  const row = await db.get('SELECT id FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?) LIMIT 1', [typed, typed]);
  return row ? Number(row.id) : null;
}
// Whether the database's LOWER() makes the two names the same.
async function sameToDatabase(a, b) {
  const row = await db.get('SELECT LOWER(?) AS a, LOWER(?) AS b', [a, b]);
  return row.a === row.b;
}

// Ways of typing a name that a database may take for the same name: upper case, and letters that
// PostgreSQL's LOWER() and JavaScript's toLowerCase() handle differently.
const SPELLINGS = {
  'upper case': (s) => s.toUpperCase(),
  'every i as a dotted capital I (U+0130)': (s) => s.replace(/i/g, '\u0130'),
  'one i as a dotted capital I': (s) => s.replace('i', '\u0130'),
  'every i as a dotless i (U+0131)': (s) => s.replace(/i/g, '\u0131'),
  'k as the Kelvin sign (U+212A)': (s) => s.replace(/k/g, '\u212a'),
  's as a long s (U+017F)': (s) => s.replace(/s/g, '\u017f'),
  'upper case with a dotted capital I': (s) => s.toUpperCase().replace(/I/g, '\u0130'),
};
// For an email ending in a Greek sigma: typed as a capital sigma, JavaScript lower-cases it to the
// final sigma (ς) while PostgreSQL's LOWER() gives σ.
const SIGMA_SPELLINGS = {
  'capital sigma': (s) => s.replace('\u03c3', '\u03a3'),
  'upper case': (s) => s.toUpperCase(),
  'final sigma (U+03C2)': (s) => s.replace('\u03c3', '\u03c2'),
};
async function spellingsOf(name, spellings, accountId) {
  const out = [];
  for (const [how, spell] of Object.entries(spellings)) {
    const typed = spell(name);
    out.push({ how, typed, reaches: (await accountFor(typed)) === accountId });
  }
  return out;
}
// The right password typed in a way that reaches the account, once the account's name is capped: the
// wait. Typed in a way that does not reach it, it is another name, which cannot sign in to it: the
// ordinary answer, or a wait if that other name is counted with it (both are fine).
function assertCapped(r, reaches, what) {
  if (reaches) assert.deepEqual(said(r), LOCKED, what);
  else assert.ok([JSON.stringify(WRONG), JSON.stringify(LOCKED)].includes(JSON.stringify(said(r))), `${what}: ${JSON.stringify(r.body)}`);
}

// ---- AUTHH-1 ----------------------------------------------------------------------------------------

test('AUTHH01 every way of typing a name that reaches an account shares its count; the username and the email are still counted apart', { skip: !LOCAL }, async () => {
  const rep = await newRep('kis');
  const ways = await spellingsOf(rep.username, SPELLINGS, rep.id);
  // On PostgreSQL (LOWER() under en_US.utf8) the dotted capital I reaches the account: the spelling
  // whose guesses used to be counted apart.
  if (isPostgres() && await sameToDatabase('\u0130', 'i')) {
    assert.ok(ways.find((w) => w.how.startsWith('every i as a dotted')).reaches, 'the dotted capital I reaches the account here');
  }

  // Capped under the username as stored: no other way of typing it gets a password checked.
  await guessFromOutside(rep.username, LIMITS.account);
  for (const { how, typed, reaches } of ways) {
    assertCapped(await signIn(typed, rep.password, fakeIp()), reaches, `the right password, ${how}: ${JSON.stringify(typed)}`);
  }
  // The email still has its own count, however it is typed.
  const emailWays = (await spellingsOf(rep.email, SPELLINGS, rep.id)).filter((w) => w.reaches);
  assert.ok(emailWays.length < LIMITS.account);
  for (const { how, typed } of emailWays) assert.deepEqual(said(await signIn(typed, 'not-the-password-1', fakeIp())), WRONG, `email, ${how}`);
  assert.equal((await signIn(rep.email, rep.password, fakeIp())).status, 200, 'the email signs in');

  // The same for an email whose capital sigma JavaScript lower-cases differently from PostgreSQL.
  seq += 1;
  const greek = await newRep('sig', { email: `qa.${Date.now()}${seq}.o\u03c3@example.com` });
  const greekWays = await spellingsOf(greek.email, SIGMA_SPELLINGS, greek.id);
  if (isPostgres() && await sameToDatabase('\u03a3', '\u03c3')) assert.ok(greekWays[0].reaches, 'the capital sigma reaches the account here');
  await guessFromOutside(greek.email, LIMITS.account);
  for (const { how, typed, reaches } of greekWays) {
    assertCapped(await signIn(typed, greek.password, fakeIp()), reaches, `the right password, ${how}: ${JSON.stringify(typed)}`);
  }
  assert.equal((await signIn(greek.username, greek.password, fakeIp())).status, 200, 'the username signs in');

  // Capped through another way of typing it: the username as stored is capped too, if that way
  // reaches the account (otherwise it was another name all along).
  const rep2 = await newRep('kis');
  const dotted = SPELLINGS['every i as a dotted capital I (U+0130)'](rep2.username);
  await guessFromOutside(dotted, LIMITS.account);
  const plain = await signIn(rep2.username, rep2.password, fakeIp());
  if ((await accountFor(dotted)) === rep2.id) assert.deepEqual(said(plain), LOCKED, 'capped through the dotted capital I');
  else assert.equal(plain.status, 200, `a name that does not reach the account does not cap it: ${JSON.stringify(plain.body)}`);

  // At one address, the limit per address and name counts every way of typing it.
  const rep3 = await newRep('kis');
  const here = fakeIp();
  const reaching = [rep3.username, ...(await spellingsOf(rep3.username, SPELLINGS, rep3.id)).filter((w) => w.reaches).map((w) => w.typed)];
  for (let i = 0; i < LIMITS.pair; i += 1) {
    const typed = reaching[i % reaching.length];
    assert.deepEqual(said(await signIn(typed, `typo-${i}`, here)), WRONG, JSON.stringify(typed));
  }
  assert.deepEqual(said(await signIn(rep3.username, rep3.password, here)), LOCKED, `typed as ${reaching.slice(0, LIMITS.pair).map((t) => JSON.stringify(t)).join(', ')}`);
});

test('AUTHH01b a name without an account is counted the same way, and signing in with it runs the same steps', { skip: !LOCAL }, async () => {
  const rep = await newRep('kis');
  seq += 1;
  const ghost = `qa.kis.${Date.now()}${seq}0`;
  assert.equal(await accountFor(ghost), null, 'no account has this name');
  // Capped from outside, every other way of typing the name that the database takes for the same name
  // is capped too, and each way answers the same with or without an account.
  const capped = async (name) => {
    await guessFromOutside(name, LIMITS.account);
    const answers = {};
    for (const [how, spell] of Object.entries(SPELLINGS)) {
      const typed = spell(name);
      const r = await signIn(typed, 'not-the-password-1', fakeIp());
      assertCapped(r, await sameToDatabase(typed, name), `${name === ghost ? 'no account' : 'an account'}, ${how}`);
      answers[how] = r.status;
    }
    return answers;
  };
  assert.deepEqual(await capped(ghost), await capped(rep.username), 'a name with an account and one without answer alike');

  // The same queries and one password check either way, for a wrong password and for a capped name.
  const steps = async (name) => {
    const seen = [];
    const { get, query, run } = db;
    const { compare } = bcrypt;
    db.get = (sql, params) => { seen.push(sql); return get.call(db, sql, params); };
    db.query = (sql, params) => { seen.push(sql); return query.call(db, sql, params); };
    db.run = (sql, params) => { seen.push(sql); return run.call(db, sql, params); };
    bcrypt.compare = (...args) => { seen.push('password check'); return compare.apply(bcrypt, args); };
    try {
      const r = await signIn(name, 'not-the-password-2', fakeIp());
      return [r.status, seen];
    } finally {
      Object.assign(db, { get, query, run });
      bcrypt.compare = compare;
    }
  };
  const rep2 = await newRep('kis');
  seq += 1;
  const ghost2 = `qa.kis.${Date.now()}${seq}0`;
  const wrongPassword = await steps(rep2.username);
  assert.deepEqual(wrongPassword[0], 401);
  assert.ok(wrongPassword[1].includes('password check'));
  assert.deepEqual(await steps(ghost2), wrongPassword, 'a wrong password');
  const cappedName = await steps(rep.username);
  assert.deepEqual(cappedName[0], 429);
  assert.deepEqual(await steps(ghost), cappedName, 'a capped name');
});

// ---- AUTHH-2 ----------------------------------------------------------------------------------------

test('AUTHH02 wrong passwords sent all at once meet the same limits as ones sent one after another', { skip: !LOCAL }, async () => {
  // One name from one address.
  const rep = await newRep('burst');
  const ip = fakeIp();
  const one = await burst(25, (i) => signIn(rep.username, `burst-guess-${i}`, ip));
  assert.deepEqual(tally(one), { 401: LIMITS.pair, 429: 25 - LIMITS.pair }, 'one name, one address');
  for (const r of one.filter((x) => x.status === 429)) {
    assert.deepEqual(said(r), LOCKED);
    assert.ok(Number(r.headers.get('retry-after')) > 14 * 60, `Retry-After ${r.headers.get('retry-after')}`);
    assert.ok(r.body.retry_after_seconds > 14 * 60);
  }
  assert.deepEqual(said(await signIn(rep.username, rep.password, ip)), LOCKED, 'the right password waits there too');

  // One name from many addresses.
  const rep2 = await newRep('burstwide');
  const wide = await burst(20, (i) => signIn(rep2.username, `wide-guess-${i}`, fakeIp()));
  assert.deepEqual(tally(wide), { 401: LIMITS.account, 429: 20 - LIMITS.account }, 'one name, many addresses');
  for (const r of wide.filter((x) => x.status === 429)) assert.deepEqual(said(r), LOCKED);
  assert.deepEqual(said(await signIn(rep2.username, rep2.password, fakeIp())), LOCKED);

  // Many names from one address.
  const ip3 = fakeIp();
  const tag = Date.now();
  const many = await burst(20, (i) => signIn(`qa-nobody-${i}-${tag}`, 'wrong-1', ip3));
  assert.deepEqual(tally(many), { 401: LIMITS.address, 429: 20 - LIMITS.address }, 'many names, one address');
  for (const r of many.filter((x) => x.status === 429)) assert.deepEqual(said(r), NETWORK_LOCKED);
  assert.deepEqual(said(await signIn('rahul', qa.SALES_PASSWORD, ip3)), NETWORK_LOCKED);

  // Where the salesperson has signed in before, a burst from outside still does not lock them out,
  // and a burst there meets the limit per address and name.
  const rep4 = await newRep('burststall');
  const stall = fakeIp();
  assert.equal((await signIn(rep4.username, rep4.password, stall)).status, 200);
  const outside = await burst(20, (i) => signIn(rep4.username, `stall-guess-${i}`, fakeIp()));
  assert.deepEqual(tally(outside), { 401: LIMITS.account, 429: 20 - LIMITS.account }, 'from outside');
  const atStall = await signIn(rep4.username, rep4.password, stall);
  assert.equal(atStall.status, 200, `the stall's Wi-Fi: ${JSON.stringify(atStall.body)}`);
  const inside = await burst(10, (i) => signIn(rep4.username, `stall-typo-${i}`, stall));
  assert.deepEqual(tally(inside), { 401: LIMITS.pair, 429: 10 - LIMITS.pair }, 'at the stall');
  for (const r of inside.filter((x) => x.status === 429)) assert.deepEqual(said(r), LOCKED);
  assert.deepEqual(said(await signIn(rep4.username, rep4.password, stall)), LOCKED);
  assert.deepEqual(said(await signIn(rep4.username, rep4.password, fakeIp())), LOCKED);
});

// Holds the password check of one sign-in (by the password sent) until released; then it fails, or
// goes on as usual. finished: settles once the sign-in has dealt with the outcome of the check.
function holdCheck(password, outcome) {
  const { compare } = bcrypt;
  let entered;
  let release;
  let finished;
  const hold = {
    inCheck: new Promise((r) => { entered = r; }),
    finished: new Promise((r) => { finished = r; }),
    release: () => release(),
    restore: () => { bcrypt.compare = compare; release(); },
  };
  const gate = new Promise((r) => { release = r; });
  bcrypt.compare = async (pw, hash) => {
    if (pw !== password) return compare.call(bcrypt, pw, hash);
    entered();
    await gate;
    // setImmediate runs after the sign-in has handled what this returns (that happens in microtasks).
    if (outcome === 'fails') {
      setImmediate(finished);
      throw new Error('the password check failed');
    }
    const match = await compare.call(bcrypt, pw, hash);
    setImmediate(finished);
    return match;
  };
  return hold;
}

// A sign-in the client gives up on while its password is being checked.
async function givenUp(identifier, password, ip, outcome, extra = {}) {
  const hold = holdCheck(password, outcome);
  try {
    const ac = new AbortController();
    const sent = fetch(`${base}/api/auth/login`, {
      method: 'POST',
      signal: ac.signal,
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
      body: JSON.stringify({ identifier, password, ...extra }),
    }).then(() => 'answered', (err) => err.name);
    await hold.inCheck;
    ac.abort();
    assert.equal(await sent, 'AbortError');
    hold.release();
    await hold.finished;
  } finally {
    hold.restore();
  }
}

test('AUTHH02b a right password, a refused right password, a check that fails and a request the client gives up on leave nothing counted', { skip: !LOCAL }, async () => {
  // Right passwords sent all at once from different addresses: none of them stays counted.
  const rep = await newRep('burstright');
  const rights = await burst(LIMITS.account, () => signIn(rep.username, rep.password, fakeIp()));
  assert.deepEqual(tally(rights), { 200: LIMITS.account });
  await guessFromOutside(rep.username, LIMITS.account);
  assert.deepEqual(said(await signIn(rep.username, rep.password, fakeIp())), LOCKED);

  // One short of the limit at this address and name; nothing below brings it closer.
  const rep2 = await newRep('burstfail');
  const ip = fakeIp();
  for (let i = 0; i < LIMITS.pair - 1; i += 1) assert.deepEqual(said(await signIn(rep2.username, `typo-${i}`, ip)), WRONG);
  // The password check fails (the account's own sign-in, and a name without an account).
  const hold = holdCheck('check-fails-1', 'fails');
  hold.release();
  const consoleError = console.error;
  console.error = () => {};
  try {
    for (let i = 0; i < 3; i += 1) {
      assert.deepEqual(said(await signIn(rep2.username, 'check-fails-1', ip)), CANNOT_SIGN_IN, `the check fails, ${i + 1}`);
    }
    assert.deepEqual(said(await signIn(`qa-nobody-${Date.now()}`, 'check-fails-1', ip)), CANNOT_SIGN_IN);
    // The client gives up while the password is being checked, and the check then fails.
    await givenUp(rep2.username, 'check-fails-1', ip, 'fails');
  } finally {
    hold.restore();
    console.error = consoleError;
  }
  // The right password where it is refused: the admin sign-in, for a salesperson.
  for (let i = 0; i < 3; i += 1) {
    assert.deepEqual(said(await signIn(rep2.username, rep2.password, ip, { portal: 'admin' })), ADMIN_PORTAL_ONLY);
  }
  // ... also when the client gives up meanwhile.
  await givenUp(rep2.username, rep2.password, ip, 'goes on', { portal: 'admin' });
  // The next wrong password is the last one allowed here.
  assert.deepEqual(said(await signIn(rep2.username, 'typo-last', ip)), WRONG, 'none of the above was counted');
  assert.deepEqual(said(await signIn(rep2.username, rep2.password, ip)), LOCKED);

  // A right password whose client gave up still signs in, and leaves nothing counted: three more
  // wrong passwords and then the right one still work at that address.
  const rep3 = await newRep('burstgone');
  const ip3 = fakeIp();
  await givenUp(rep3.username, rep3.password, ip3, 'goes on');
  // That sign-in carries on without its client; it has finished once the last sign-in time is saved.
  const signedIn = async () => (await db.get('SELECT last_login_at FROM users WHERE id = ?', [rep3.id])).last_login_at;
  for (let waited = 0; !(await signedIn()); waited += 50) {
    assert.ok(waited < 10000, 'the sign-in finished');
    await new Promise((r) => { setTimeout(r, 50); });
  }
  for (let i = 0; i < LIMITS.pair - 1; i += 1) assert.deepEqual(said(await signIn(rep3.username, `typo-${i}`, ip3)), WRONG);
  assert.equal((await signIn(rep3.username, rep3.password, ip3)).status, 200);
});

test('AUTHH02c wrong current passwords sent all at once to change-password meet its limit too', { skip: !LOCAL }, async () => {
  const rep = await newRep('burstpw');
  const token = await c.login(rep.username, rep.password);
  const change = (current) => c.api('POST', '/api/auth/change-password', { token, body: { current_password: current, new_password: 'NewBurstPass2026' } });
  const answers = await burst(15, (i) => change(`not-it-${i}`));
  assert.deepEqual(tally(answers), { 400: 10, 429: 5 });
  for (const r of answers) {
    if (r.status === 400) assert.equal(r.body.error, 'The current password is incorrect.');
    else {
      assert.deepEqual(said(r), LOCKED);
      assert.ok(Number(r.headers.get('retry-after')) > 14 * 60);
    }
  }
  assert.deepEqual(said(await change(rep.password)), LOCKED, 'the right one waits too');
  assert.equal(await meStatus(token), 200, 'still signed in');

  // A right current password leaves nothing counted.
  const rep2 = await newRep('burstpwok');
  const token2 = await c.login(rep2.username, rep2.password);
  const change2 = (current, next) => c.api('POST', '/api/auth/change-password', { token: token2, body: { current_password: current, new_password: next } });
  for (let i = 0; i < 9; i += 1) assert.equal((await change2(`not-it-${i}`, 'NewBurstPass2026')).status, 400);
  assert.equal((await change2(rep2.password, 'NewBurstPass2026')).status, 200);
  for (let i = 0; i < 10; i += 1) assert.equal((await change2(`not-it-again-${i}`, 'NewerBurstPass2026')).status, 400, `wrong ${i + 1} after the change`);
  assert.deepEqual(said(await change2('NewBurstPass2026', 'NewerBurstPass2026')), LOCKED);
});

// ---- AUTHH-3 ----------------------------------------------------------------------------------------

test('AUTHH03 the salesperson form takes a long pasted phone number with invisible marks, as "Your account" does', { skip: !LOCAL }, async () => {
  const rep = await newRep('paste');
  const token = await c.login(rep.username, rep.password);
  const save = (phone) => c.api('PUT', '/api/auth/me', { token, body: { name: rep.name, email: rep.email, phone } });
  const edit = (phone) => c.api('PUT', `/api/salespeople/${rep.id}`, { token: adminToken, body: { phone } });
  const make = (phone) => {
    seq += 1;
    const username = `qa.pastenew.${Date.now()}${seq}`;
    return c.api('POST', '/api/salespeople', { token: adminToken, body: { name: 'QA Paste', username, email: `${username}@example.com`, password: 'RepPass2026x', phone } });
  };
  const everywhere = async (phone) => {
    const mine = await save(phone);
    const theirs = await edit(phone);
    const created = await make(phone);
    return [
      [mine.status, mine.status === 200 ? mine.body.user.phone : mine.body.error],
      [theirs.status, theirs.status === 200 ? theirs.body.salesperson.phone : theirs.body.error],
      [created.status, created.status === 201 ? created.body.salesperson.phone : created.body.error],
    ];
  };
  // 15 characters anyone can see, among invisible direction marks: 42 characters in all.
  const pasted = `\u202a${'\u200e'.repeat(20)}+91 98250 12345${'\u200f'.repeat(5)}\u202c`;
  assert.ok(pasted.length > 32);
  assert.deepEqual(await everywhere(pasted), [[200, '+91 98250 12345'], [200, '+91 98250 12345'], [201, '+91 98250 12345']]);
  // Runs of spaces are tidied before the length is checked, too.
  assert.deepEqual(await everywhere(`98250${' '.repeat(30)}12345`), [[200, '98250 12345'], [200, '98250 12345'], [201, '98250 12345']]);
  // Too long once the marks are gone: refused everywhere, and nothing is saved.
  for (const [status, error] of await everywhere(`\u200b${'9'.repeat(33)}`)) {
    assert.equal(status, 400);
    assert.match(error, /^(Phone is too long \(max 32 characters\)|The phone number is too long\.)$/);
  }
  // A phone that is not text is still refused.
  assert.deepEqual(said(await edit({ number: '98250 12345' })), [400, 'Phone must be text']);
  assert.deepEqual(said(await make(['98250 12345'])), [400, 'Phone must be text']);
  assert.equal((await c.api('GET', '/api/auth/me', { token })).body.user.phone, '98250 12345');
});

test('AUTHH04 an account turned off while signed in is told so, and an ended session still says it ended', { skip: !LOCAL }, async () => {
  const rep = await newRep('off');
  const token = await c.login(rep.username, rep.password);
  assert.equal((await c.api('GET', '/api/auth/me', { token })).status, 200);
  // Signed out on purpose: the same session is now refused as ended.
  const other = await c.login(rep.username, rep.password);
  assert.equal((await c.api('POST', '/api/auth/logout', { token: other })).status < 300, true);
  assert.deepEqual(said(await c.api('GET', '/api/auth/me', { token: other })), [401, 'Session has expired or been logged out']);
  // Turned off by the admin: its sessions end, and the app is told why.
  assert.equal((await c.api('PUT', `/api/salespeople/${rep.id}`, { token: adminToken, body: { is_active: false } })).status, 200);
  assert.deepEqual(said(await c.api('GET', '/api/auth/me', { token })), [401, 'Account is inactive or not found']);
  assert.deepEqual(said(await c.api('GET', '/api/enquiries', { token: other })), [401, 'Account is inactive or not found']);
  // Turned on again: the old sessions stay ended, and say so.
  assert.equal((await c.api('PUT', `/api/salespeople/${rep.id}`, { token: adminToken, body: { is_active: true } })).status, 200);
  assert.deepEqual(said(await c.api('GET', '/api/auth/me', { token })), [401, 'Session has expired or been logged out']);
  assert.equal((await c.api('GET', '/api/auth/me', { token: await c.login(rep.username, rep.password) })).status, 200);
});
