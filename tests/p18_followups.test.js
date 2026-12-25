// Follow-ups and the calendar: dates and times kept exactly as picked, month edges, who sees and
// changes what, follow-ups for an enquiry, a chat or nobody, and the older enquiry routes.
//
// Runs on SQLite. To run the same checks on PostgreSQL, give it an empty throwaway database whose
// name contains "test":
//   P18_DATABASE_URL=postgres://user:password@127.0.0.1:5432/lisco_followups_test node --test tests/p18_followups.test.js
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const PG_URL = process.env.P18_DATABASE_URL || '';
let testDbPath = '';
if (PG_URL) {
  if (!/test/i.test(new URL(PG_URL).pathname)) throw new Error('P18_DATABASE_URL must name a throwaway database with "test" in its name');
  process.env.DB_CLIENT = 'postgres';
  process.env.DATABASE_URL = PG_URL;
} else {
  testDbPath = path.join(__dirname, '..', 'data', `p18-test-${Date.now()}.db`);
  process.env.SQLITE_PATH = testDbPath;
  process.env.DB_CLIENT = 'sqlite';
}
process.env.INITIAL_ADMIN_PASSWORD = 'admin123';
process.env.INITIAL_SALES_PASSWORD = 'sales123';
process.env.PORT = '0';

const db = require('../server/db');
const { createApp } = require('../server/index');

let server;
let baseUrl;
const tok = {};
const ids = {};
let enR; // Rahul's visitor
let enP; // Priya's visitor

async function call(method, url, token, body) {
  const r = await fetch(`${baseUrl}${url}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

// Adds a follow-up and returns it (fails the test when it can't).
async function add(token, body) {
  const r = await call('POST', '/api/followups', token, body);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.followup;
}
const list = async (token, query = '') => {
  const r = await call('GET', `/api/followups${query ? `?${query}` : ''}`, token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.followups;
};
const idsOf = (arr) => arr.map((f) => f.id);

// A visitor (enquiry) added by this salesperson on their active exhibition.
async function newVisitor(who, company, contact, mobile, email) {
  const r = await call('POST', '/api/enquiries', tok[who], {
    exhibition_id: ids[`${who}Ex`], company_name: company, contact_name: contact, mobile, email, products: [{ product_id: 1 }],
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.enquiry;
}

test.before(async () => {
  if (PG_URL) {
    // A throwaway database: start empty every run, so a second run doesn't meet the first run's visitors.
    const { Client } = require('pg');
    const client = new Client({ connectionString: PG_URL });
    await client.connect();
    try { await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;'); } finally { await client.end(); }
  }
  await db.initDb({ seed: true });
  const app = createApp();
  await new Promise((resolve) => {
    server = app.listen(0, () => { baseUrl = `http://127.0.0.1:${server.address().port}`; resolve(); });
  });
  const login = async (identifier, password) => (await call('POST', '/api/auth/login', null, { identifier, password })).body.token;
  tok.admin = await login('admin', 'admin123');
  tok.rahul = await login('rahul', 'sales123');
  tok.priya = await login('priya', 'sales123');
  for (const who of ['admin', 'rahul', 'priya']) {
    const me = (await call('GET', '/api/auth/me', tok[who])).body;
    ids[who] = Number(me.user.id);
    ids[`${who}Ex`] = (me.exhibitions || []).find((e) => e.status === 'active')?.id;
  }
  enR = await newVisitor('rahul', 'Rahul Visitor Works', 'Ravi Kumar', '+919811100001', 'ravi.fu@example.com');
  enP = await newVisitor('priya', 'Priya Visitor Mills', 'Meena Shah', '+919811100002', 'meena.fu@example.com');
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.closeDb();
  if (testDbPath) for (const f of [testDbPath, `${testDbPath}-wal`, `${testDbPath}-shm`]) { try { fs.unlinkSync(f); } catch {} }
});

test('P18-1: a follow-up needs what to do and a real date; times, kinds and texts are checked', async () => {
  const bad = async (body, re) => {
    const r = await call('POST', '/api/followups', tok.admin, body);
    assert.equal(r.status, 400, `${JSON.stringify(body)} -> ${r.status} ${JSON.stringify(r.body)}`);
    if (re) assert.match(r.body.error, re);
  };
  await bad({}, /what needs to be done/);
  await bad({ title: '   ', date: '2031-01-05' }, /what needs to be done/);
  await bad({ title: 'Call' }, /Choose a date/);
  await bad({ title: 'Call', date: '' }, /Choose a date/);
  for (const date of ['2026-02-30', '2027-02-29', '2026-13-01', '2026-00-10', '2026-1-5', '31-12-2026', 'not-a-date', '2026-12-31T10:00']) {
    await bad({ title: 'Call', date }, /valid date/);
  }
  for (const time of ['24:00', '12:60', 'noon', '7pm', '1230', '-1:00']) {
    await bad({ title: 'Call', date: '2031-01-05', time }, /valid time/);
  }
  await bad({ title: 'x'.repeat(161), date: '2031-01-05' }, /too long/);
  await bad({ title: 'Call', date: '2031-01-05', notes: 'n'.repeat(2001) }, /too long/);
  await bad({ title: 42, date: '2031-01-05' }, /must be text/);
  await bad({ title: 'Call', date: '2031-01-05', followup_type: 'fax' }, /Choose call/);
  await bad({ title: 'Call', date: '2031-01-05', status: 'done' }, /Status/);
  await bad({ title: 'Call', date: '2031-01-05', enquiry_id: 'abc' }, /Visitor is not valid/);
  await bad({ title: 'Call', date: '2031-01-05', assigned_to: 999999 }, /active admin or salesperson/);
  assert.equal((await call('POST', '/api/followups', tok.admin, { title: 'Call', date: '2031-01-05', enquiry_id: 999999 })).status, 404);
  assert.equal((await call('POST', '/api/followups', null, { title: 'Call', date: '2031-01-05' })).status, 401);

  // The limits themselves are fine, and so are a leap day and every kind.
  assert.equal((await add(tok.admin, { title: 'x'.repeat(160), date: '2028-02-29' })).date, '2028-02-29');
  for (const t of ['call', 'whatsapp', 'email', 'meeting', 'demo', 'task']) {
    assert.equal((await add(tok.admin, { title: `Kind ${t}`, date: '2031-01-06', followup_type: t })).followup_type, t);
  }
});

test('P18-2: dates and times are stored exactly as picked, in any time zone, all day or at a time', async () => {
  const late = await add(tok.admin, { title: 'Year end call', date: '2026-12-31', time: '23:30' });
  assert.deepEqual([late.date, late.time, late.all_day, late.scheduled_at], ['2026-12-31', '23:30', false, '2026-12-31 23:30:00']);
  const allDay = await add(tok.admin, { title: 'New year visit', date: '2027-01-01' });
  assert.deepEqual([allDay.date, allDay.time, allDay.all_day, allDay.scheduled_at], ['2027-01-01', '', true, '2027-01-01 00:00:00']);
  const midnight = await add(tok.admin, { title: 'Midnight call', date: '2027-01-01', time: '00:00' });
  assert.deepEqual([midnight.time, midnight.all_day], ['00:00', false], 'a chosen 12 am is not "all day"');
  assert.equal((await add(tok.admin, { title: 'Short time', date: '2027-01-02', time: '9:05' })).time, '09:05');

  // Read back the same way from every route.
  const again = (await call('GET', `/api/followups/${late.id}`, tok.admin)).body.followup;
  assert.deepEqual([again.date, again.time], ['2026-12-31', '23:30']);
  const inRange = (await list(tok.admin, 'from=2026-12-31&to=2026-12-31')).find((f) => f.id === late.id);
  assert.deepEqual([inRange.date, inRange.time], ['2026-12-31', '23:30']);

  // The server's time zone never moves a follow-up, not even across a clock change (02:30 on
  // 14 March 2027 does not exist in California).
  const tzBefore = process.env.TZ;
  try {
    for (const tz of ['Asia/Kolkata', 'America/Los_Angeles', 'Pacific/Kiritimati', 'UTC']) {
      process.env.TZ = tz;
      const f = await add(tok.admin, { title: `Clock change ${tz}`, date: '2027-03-14', time: '02:30' });
      assert.equal(f.scheduled_at, '2027-03-14 02:30:00', tz);
      // The older route's ISO time keeps the written clock time too.
      const legacy = await call('POST', `/api/enquiries/${enR.id}/followups`, tok.admin, { notes: `ISO ${tz}`, scheduled_at: '2026-12-20T10:00:00.000Z' });
      assert.equal(legacy.status, 201);
      assert.deepEqual([legacy.body.followup.date, legacy.body.followup.time], ['2026-12-20', '10:00'], tz);
    }
  } finally {
    if (tzBefore === undefined) delete process.env.TZ; else process.env.TZ = tzBefore;
  }
});

test('P18-3: a date range includes both end days, nothing outside, in date and time order', async () => {
  const mk = (title, date, time) => add(tok.admin, { title, date, time, assigned_to: ids.admin });
  await mk('Jan 31 late', '2031-01-31', '23:59');
  const feb1Day = await mk('Feb 1 all day', '2031-02-01');
  const feb1Am = await mk('Feb 1 8 am', '2031-02-01', '08:00');
  const feb14 = await mk('Feb 14 noon', '2031-02-14', '12:00');
  const feb28 = await mk('Feb 28 late', '2031-02-28', '23:59');
  const feb28b = await mk('Feb 28 late, second', '2031-02-28', '23:59');
  await mk('Mar 1 all day', '2031-03-01');
  await mk('Mar 1 midnight', '2031-03-01', '00:00');

  const feb = await list(tok.admin, 'from=2031-02-01&to=2031-02-28');
  assert.deepEqual(idsOf(feb), [feb1Day.id, feb1Am.id, feb14.id, feb28.id, feb28b.id], 'all day first, then by time, then in the order added');

  // A leap February ends on the 29th.
  const leap = await mk('Leap day', '2032-02-29', '18:00');
  assert.deepEqual(idsOf(await list(tok.admin, 'from=2032-02-01&to=2032-02-29')), [leap.id]);
  assert.deepEqual(idsOf(await list(tok.admin, 'from=2032-03-01&to=2032-03-31')), []);
  // One day; open-ended ranges; a range written backwards is just empty.
  assert.deepEqual(idsOf(await list(tok.admin, 'from=2031-02-14&to=2031-02-14')), [feb14.id]);
  assert.ok(idsOf(await list(tok.admin, 'from=2031-02-28')).includes(feb28.id));
  assert.ok(!idsOf(await list(tok.admin, 'to=2031-02-27')).includes(feb28.id));
  assert.deepEqual(await list(tok.admin, 'from=2031-02-28&to=2031-02-01'), []);
  for (const q of ['from=2031-02-30', 'to=31-01-2031', 'from=yesterday']) {
    assert.equal((await call('GET', `/api/followups?${q}`, tok.admin)).status, 400, q);
  }

  // A follow-up without a date (only the older route makes one) stays out of date ranges.
  const undated = (await call('POST', `/api/enquiries/${enR.id}/followups`, tok.admin, { followup_type: 'call', notes: 'Ring back some day' })).body.followup;
  assert.deepEqual([undated.date, undated.title], ['', 'Ring back some day']);
  assert.ok(!idsOf(await list(tok.admin, 'from=2000-01-01&to=2099-12-31')).includes(undated.id));
  assert.ok(idsOf(await list(tok.admin, `enquiryId=${enR.id}&undated=1`)).includes(undated.id));
});

test('P18-4: a salesperson sees and changes only their own follow-ups; admins see and change all', async () => {
  const toRahul = await add(tok.admin, { title: 'Book the hall for Rahul', date: '2031-06-01', assigned_to: ids.rahul });
  const onRahulsVisitor = await add(tok.admin, { title: 'Send brochure', date: '2031-06-02', enquiry_id: enR.id });
  assert.equal(onRahulsVisitor.assigned_to, ids.rahul, 'defaults to the visitor\'s salesperson');
  const adminOwn = await add(tok.admin, { title: 'Admin to-do', date: '2031-06-03' });
  assert.equal(adminOwn.assigned_to, ids.admin, 'defaults to whoever adds it');
  const adminOnRahuls = await add(tok.admin, { title: 'Admin calls Ravi', date: '2031-06-04', enquiry_id: enR.id, assigned_to: ids.admin });
  const rahulOwn = await add(tok.rahul, { title: 'Rahul calls Ravi', date: '2031-06-05', enquiry_id: enR.id });
  assert.equal(rahulOwn.assigned_to, ids.rahul);
  const priyaOwn = await add(tok.priya, { title: 'Priya visits Meena', date: '2031-06-06', enquiry_id: enP.id });

  // A salesperson can't assign to someone else or use another salesperson's visitor.
  assert.equal((await call('POST', '/api/followups', tok.rahul, { title: 'x', date: '2031-06-07', assigned_to: ids.priya })).status, 403);
  assert.equal((await call('POST', '/api/followups', tok.rahul, { title: 'x', date: '2031-06-07', assigned_to: ids.rahul })).status, 201);
  assert.equal((await call('POST', '/api/followups', tok.rahul, { title: 'x', date: '2031-06-07', enquiry_id: enP.id })).status, 403);

  const june = 'from=2031-06-01&to=2031-06-30';
  const rahulSees = idsOf(await list(tok.rahul, june));
  for (const f of [toRahul, onRahulsVisitor, rahulOwn]) assert.ok(rahulSees.includes(f.id), f.title);
  for (const f of [adminOwn, adminOnRahuls, priyaOwn]) assert.ok(!rahulSees.includes(f.id), f.title);
  assert.deepEqual(idsOf(await list(tok.rahul, `${june}&assignee=${ids.priya}`)).filter((i) => i === priyaOwn.id), [], 'a salesperson cannot look at someone else\'s');

  const adminSees = idsOf(await list(tok.admin, june));
  for (const f of [toRahul, onRahulsVisitor, adminOwn, adminOnRahuls, rahulOwn, priyaOwn]) assert.ok(adminSees.includes(f.id), f.title);
  const adminMine = idsOf(await list(tok.admin, `${june}&assignee=me`));
  assert.ok(adminMine.includes(adminOwn.id) && adminMine.includes(adminOnRahuls.id) && !adminMine.includes(toRahul.id));
  const rahulsCalendar = idsOf(await list(tok.admin, `${june}&assignee=${ids.rahul}`));
  assert.ok(rahulsCalendar.includes(toRahul.id) && rahulsCalendar.includes(rahulOwn.id) && !rahulsCalendar.includes(priyaOwn.id));
  assert.equal((await call('GET', '/api/followups?assignee=abc', tok.admin)).status, 400);

  // Someone else's: not found for a salesperson.
  for (const [m, body] of [['GET'], ['PATCH', { status: 'completed' }], ['DELETE']]) {
    assert.equal((await call(m, `/api/followups/${priyaOwn.id}`, tok.rahul, body)).status, 404, m);
  }
  // Assigned to them by an admin: they may tick it off and edit it, not reassign or delete it.
  const done = await call('PATCH', `/api/followups/${toRahul.id}`, tok.rahul, { status: 'completed', outcome: 'Hall booked' });
  assert.equal(done.status, 200);
  assert.equal(done.body.followup.status, 'completed');
  assert.ok(done.body.followup.completed_at);
  assert.equal((await call('PATCH', `/api/followups/${toRahul.id}`, tok.rahul, { assigned_to: ids.priya })).status, 403);
  assert.equal((await call('DELETE', `/api/followups/${toRahul.id}`, tok.rahul)).status, 403);
  // On their own visitor, an admin's own follow-up shows (read-only) from the visitor.
  const fromVisitor = await list(tok.rahul, `enquiryId=${enR.id}`);
  const seen = fromVisitor.find((f) => f.id === adminOnRahuls.id);
  assert.ok(seen && seen.can_edit === false && seen.can_delete === false);
  assert.equal((await call('GET', `/api/followups/${adminOnRahuls.id}`, tok.rahul)).status, 200);
  assert.equal((await call('PATCH', `/api/followups/${adminOnRahuls.id}`, tok.rahul, { status: 'completed' })).status, 403);
  assert.equal((await call('GET', `/api/followups?enquiryId=${enR.id}`, tok.priya)).status, 403);
  // Their own: they can delete it.
  assert.equal((await call('DELETE', `/api/followups/${rahulOwn.id}`, tok.rahul)).status, 200);
  assert.equal((await call('GET', `/api/followups/${rahulOwn.id}`, tok.rahul)).status, 404);
  // An admin changes and deletes anyone's.
  const moved = await call('PATCH', `/api/followups/${priyaOwn.id}`, tok.admin, { assigned_to: ids.rahul });
  assert.equal(moved.body.followup.assignee_name, 'Rahul Sharma');
  assert.ok(idsOf(await list(tok.rahul, june)).includes(priyaOwn.id), 'reassigned: now on Rahul\'s list');
  assert.equal((await call('DELETE', `/api/followups/${priyaOwn.id}`, tok.admin)).status, 200);

  // Enquiry details carry the visitor's follow-ups in the new shape.
  const detail = (await call('GET', `/api/enquiries/${enR.id}`, tok.rahul)).body.enquiry;
  const inDetail = detail.followups.find((f) => f.id === onRahulsVisitor.id);
  assert.deepEqual([inDetail.title, inDetail.date, inDetail.assignee_name], ['Send brochure', '2031-06-02', 'Rahul Sharma']);

  // People to assign to: admins only. Visitors to pick: a salesperson only finds their own.
  assert.equal((await call('GET', '/api/followups/people', tok.rahul)).status, 403);
  const people = (await call('GET', '/api/followups/people', tok.admin)).body.people;
  assert.ok(people.some((p) => p.id === ids.admin && p.role === 'admin') && people.some((p) => p.id === ids.rahul));
  const find = async (token, q) => (await call('GET', `/api/followups/visitors?q=${encodeURIComponent(q)}`, token)).body.visitors.map((v) => v.id);
  assert.deepEqual(await find(tok.rahul, 'Priya Visitor Mills'), []);
  assert.deepEqual(await find(tok.rahul, 'Rahul Visitor Works'), [enR.id]);
  assert.deepEqual(await find(tok.admin, 'Priya Visitor Mills'), [enP.id]);
  assert.deepEqual(await find(tok.admin, enP.enquiry_code), [enP.id], 'by enquiry ID');
  assert.deepEqual(await find(tok.admin, '9811100002'), [enP.id], 'by phone');
});

test('P18-5: a follow-up can be for a chat; a visitor\'s chat shows the visitor\'s follow-ups', async () => {
  const conv = await call('POST', '/api/inbox/conversations', tok.rahul, { enquiryId: enR.id, channel: 'email' });
  assert.equal(conv.status, 200, JSON.stringify(conv.body));
  const convId = conv.body.id;
  const fromChat = await add(tok.admin, { title: 'Reply with prices', date: '2031-07-01', conversation_id: convId });
  assert.equal(fromChat.enquiry_id, enR.id, 'a chat with a visitor belongs to that visitor');
  assert.equal(fromChat.conversation_id, convId);
  assert.equal(fromChat.assigned_to, ids.rahul, 'defaults to the chat\'s person');
  const onVisitor = await add(tok.admin, { title: 'Visitor-wide note', date: '2031-07-02', enquiry_id: enR.id });
  const inChat = idsOf(await list(tok.rahul, `conversationId=${convId}`));
  assert.ok(inChat.includes(fromChat.id) && inChat.includes(onVisitor.id));
  assert.ok(idsOf(await list(tok.rahul, `enquiryId=${enR.id}`)).includes(fromChat.id), 'and the visitor shows the chat\'s follow-up');

  // Someone who isn't an enquiry: the follow-up is only for the chat.
  const other = await call('POST', '/api/inbox/conversations', tok.admin, { channel: 'email', email: 'new.buyer.fu@example.com', name: 'New Buyer' });
  assert.equal(other.status, 200, JSON.stringify(other.body));
  const forOther = await add(tok.admin, { title: 'Send catalogue', date: '2031-07-03', conversation_id: other.body.id });
  assert.deepEqual([forOther.enquiry_id, forOther.conversation_name], [null, 'New Buyer']);
  assert.deepEqual(idsOf(await list(tok.admin, `conversationId=${other.body.id}`)), [forOther.id]);
  assert.equal((await call('GET', `/api/followups?conversationId=${other.body.id}`, tok.rahul)).status, 404);
  assert.equal((await call('POST', '/api/followups', tok.rahul, { title: 'x', date: '2031-07-03', conversation_id: other.body.id })).status, 404);

  // Removing a chat keeps its follow-ups.
  await db.run('DELETE FROM conversations WHERE id = ?', [other.body.id]);
  const kept = (await call('GET', `/api/followups/${forOther.id}`, tok.admin)).body.followup;
  assert.deepEqual([kept.title, kept.conversation_id], ['Send catalogue', null]);
});

test('P18-6: moving keeps the time, re-timing keeps the date, and done / reopen keep their dates', async () => {
  const f = await add(tok.admin, { title: 'Demo at plant', date: '2031-05-10', time: '10:30', followup_type: 'demo' });
  const patch = async (body, status = 200) => {
    const r = await call('PATCH', `/api/followups/${f.id}`, tok.admin, body);
    assert.equal(r.status, status, `${JSON.stringify(body)} -> ${JSON.stringify(r.body)}`);
    return r.body.followup;
  };
  let x = await patch({ date: '2031-05-12' });
  assert.deepEqual([x.date, x.time, x.all_day], ['2031-05-12', '10:30', false], 'moved to another day: same time');
  x = await patch({ time: '' });
  assert.deepEqual([x.date, x.time, x.all_day], ['2031-05-12', '', true], 'time removed: all day, same day');
  x = await patch({ time: '16:45' });
  assert.deepEqual([x.date, x.time, x.all_day], ['2031-05-12', '16:45', false]);
  x = await patch({ date: '2031-06-01', time: '09:00' });
  assert.deepEqual([x.date, x.time], ['2031-06-01', '09:00']);
  await patch({ date: '2031-02-31' }, 400);
  await patch({ title: '' }, 400);

  x = await patch({ status: 'completed', outcome: 'Demo went well' });
  assert.ok(x.completed_at);
  assert.deepEqual([x.date, x.time, x.outcome], ['2031-06-01', '09:00', 'Demo went well']);
  x = await patch({ status: 'pending' });
  assert.equal(x.completed_at, null);
  x = await patch({ status: 'cancelled' });
  assert.equal(x.status, 'cancelled');
  assert.equal(x.completed_at, null);

  // The visitor can be removed (a plain to-do) and set again.
  x = await patch({ enquiry_id: enR.id });
  assert.equal(x.enquiry_id, enR.id);
  x = await patch({ enquiry_id: null, conversation_id: null });
  assert.equal(x.enquiry_id, null);
});

test('P18-7: the older enquiry routes still work, and search finds a follow-up by its words or visitor', async () => {
  const r = await call('POST', `/api/enquiries/${enR.id}/followups`, tok.rahul, { followup_type: 'whatsapp', status: 'pending', notes: 'Share the price list', scheduled_at: '2031-08-01 15:00:00' });
  assert.equal(r.status, 201);
  const f = r.body.followup;
  assert.deepEqual([f.title, f.notes, f.date, f.time, f.assigned_to], ['Share the price list', '', '2031-08-01', '15:00', ids.rahul]);
  const p = await call('PATCH', `/api/enquiries/${enR.id}/followups/${f.id}`, tok.rahul, { status: 'completed', outcome: 'Sent' });
  assert.equal(p.status, 200);
  assert.equal(p.body.followup.status, 'completed');
  assert.equal((await call('PATCH', `/api/enquiries/${enP.id}/followups/${f.id}`, tok.priya, { status: 'pending' })).status, 404);
  const old = (await call('GET', `/api/enquiries/${enR.id}/followups`, tok.rahul)).body.followups;
  assert.ok(old.some((x) => x.id === f.id && x.status === 'completed'));

  assert.ok(idsOf(await list(tok.admin, 'q=price%20list')).includes(f.id));
  assert.ok(idsOf(await list(tok.admin, 'q=rahul%20visitor%20works')).includes(f.id), 'by the visitor\'s company');
  assert.ok(idsOf(await list(tok.admin, `q=${enR.enquiry_code}`)).includes(f.id), 'by enquiry ID');

  // The report still counts follow-ups of visitors, and plain to-dos don't upset it.
  const rep = await call('GET', '/api/reports/analytics', tok.admin);
  assert.equal(rep.status, 200);
  assert.ok(rep.body.followupSummary.total >= 1);
  const logged = await db.query("SELECT action FROM activity_logs WHERE action LIKE 'followup.%'");
  assert.ok(['followup.added', 'followup.completed', 'followup.deleted'].every((a) => logged.some((l) => l.action === a)));
});

// What the editor sends when a follow-up is saved: everything, the visitor or chat included.
const editorBody = (f, extra = {}) => ({ title: f.title, followup_type: f.followup_type, date: f.date, time: f.time, notes: 'Spoke to them', ...extra });

test('P18-8: a follow-up still saves after its visitor or chat is handed on; a chat lets its holder add follow-ups for its visitor', async () => {
  // An admin gives Rahul a follow-up on Priya's visitor. Rahul may change it, so saving it from the
  // editor (which sends the visitor again) works.
  const cover = await add(tok.admin, { title: 'Cover for Priya: call Meena', date: '2031-09-10', enquiry_id: enP.id, assigned_to: ids.rahul });
  assert.equal((await list(tok.rahul, 'from=2031-09-10&to=2031-09-10')).find((f) => f.id === cover.id)?.can_edit, true);
  let r = await call('PATCH', `/api/followups/${cover.id}`, tok.rahul, editorBody(cover, { enquiry_id: enP.id, status: 'completed', outcome: 'Done' }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.followup.status, r.body.followup.enquiry_id], ['completed', enP.id]);
  // Moving one of his own onto Priya's visitor is still refused.
  const own = await add(tok.rahul, { title: 'Rahul to-do', date: '2031-09-11' });
  assert.equal((await call('PATCH', `/api/followups/${own.id}`, tok.rahul, { enquiry_id: enP.id })).status, 403);

  // A chat with no visitor: Rahul held it and added a follow-up, then it was handed to Priya. His
  // follow-up still saves; he can't put anything else on that chat now.
  const chat = await call('POST', '/api/inbox/conversations', tok.admin, { channel: 'email', email: 'handover.fu@example.com', name: 'Handover Buyer' });
  assert.equal(chat.status, 200, JSON.stringify(chat.body));
  const chatId = chat.body.id;
  const handTo = async (convId, userId) => {
    const x = await call('PATCH', `/api/inbox/conversations/${convId}`, tok.admin, { assigneeId: userId });
    assert.equal(x.status, 200, JSON.stringify(x.body));
  };
  await handTo(chatId, ids.rahul);
  const onChat = await add(tok.rahul, { title: 'Send the catalogue', date: '2031-09-12', conversation_id: chatId });
  await handTo(chatId, ids.priya);
  r = await call('PATCH', `/api/followups/${onChat.id}`, tok.rahul, editorBody(onChat, { conversation_id: chatId, status: 'completed' }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.followup.conversation_id, chatId);
  assert.equal((await call('PATCH', `/api/followups/${own.id}`, tok.rahul, { conversation_id: chatId })).status, 404);
  assert.equal((await call('POST', '/api/followups', tok.rahul, { title: 'x', date: '2031-09-12', conversation_id: chatId })).status, 404);

  // Rahul's WhatsApp chat with his visitor Ravi, handed to Priya: she adds a follow-up from the chat
  // (it is for Ravi) and saves it from the editor.
  const wa = await call('POST', '/api/inbox/conversations', tok.rahul, { enquiryId: enR.id, channel: 'whatsapp' });
  assert.equal(wa.status, 200, JSON.stringify(wa.body));
  const waId = wa.body.id;
  await handTo(waId, ids.priya);
  assert.equal((await call('GET', `/api/followups?conversationId=${waId}&undated=1`, tok.priya)).status, 200);
  const fromChat = await add(tok.priya, { title: 'Reply to Ravi', date: '2031-09-13', conversation_id: waId });
  assert.deepEqual([fromChat.enquiry_id, fromChat.conversation_id, fromChat.assigned_to], [enR.id, waId, ids.priya]);
  r = await call('PATCH', `/api/followups/${fromChat.id}`, tok.priya, editorBody(fromChat, { enquiry_id: enR.id, status: 'completed' }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // Her own to-do moved onto the chat takes the chat's visitor.
  const todo = await add(tok.priya, { title: 'Priya to-do', date: '2031-09-14' });
  r = await call('PATCH', `/api/followups/${todo.id}`, tok.priya, { conversation_id: waId });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.followup.enquiry_id, enR.id);
  // Without the chat, Ravi is still not her visitor, and the chat doesn't open Rahul's other visitors.
  assert.equal((await call('POST', '/api/followups', tok.priya, { title: 'x', date: '2031-09-14', enquiry_id: enR.id })).status, 403);
  const enR2 = await newVisitor('rahul', 'Rahul Second Works', 'Suresh Iyer', '+919811100003', 'suresh.fu@example.com');
  assert.equal((await call('POST', '/api/followups', tok.priya, { title: 'x', date: '2031-09-14', conversation_id: waId, enquiry_id: enR2.id })).status, 403);
  assert.equal((await call('PATCH', `/api/followups/${todo.id}`, tok.priya, { enquiry_id: enR2.id })).status, 403);
});

test('P18-9: open follow-ups of a salesperson who is no longer active stay theirs until an admin hands them on', async () => {
  const password = 'FollowUp2031x';
  const newRep = async (name, username) => {
    const x = await call('POST', '/api/salespeople', tok.admin, { name, email: `${username}@example.com`, username, password, assigned_exhibition_id: ids.rahulEx });
    assert.equal(x.status, 201, JSON.stringify(x.body));
    return Number(x.body.salesperson.id);
  };
  const kiran = await newRep('Kiran Desai', 'kiranfu');
  const tarun = await newRep('Tarun Bose', 'tarunfu');
  tok.kiran = (await call('POST', '/api/auth/login', null, { identifier: 'kiranfu', password })).body.token;
  ids.kiranEx = ids.rahulEx;
  const kiransVisitor = await newVisitor('kiran', 'Kiran Visitor Exports', 'Lata Joshi', '+919811100004', 'lata.fu@example.com');
  const open = await add(tok.admin, { title: 'Kiran: send the quote', date: '2031-10-01', assigned_to: kiran });
  const done = await add(tok.admin, { title: 'Tarun: done already', date: '2031-10-02', assigned_to: tarun, status: 'completed' });
  for (const id of [kiran, tarun]) assert.equal((await call('PATCH', `/api/salespeople/${id}/toggle`, tok.admin)).status, 200);

  // "Assigned to" and the person filter: everyone active as before (admins first), then Kiran, who
  // still has an open follow-up, marked inactive. Tarun has none open, so isn't listed.
  const people = (await call('GET', '/api/followups/people', tok.admin)).body.people;
  const at = people.findIndex((p) => p.id === kiran);
  assert.ok(at > 0, JSON.stringify(people));
  assert.deepEqual(people[at], { id: kiran, name: 'Kiran Desai', role: 'salesperson', active: false });
  assert.ok(people.slice(0, at).every((p) => p.active === true), 'after everyone active');
  assert.ok(people.some((p) => p.id === ids.admin && p.active) && people.some((p) => p.id === ids.rahul && p.active));
  const firstSales = people.findIndex((p) => p.role !== 'admin');
  assert.ok(people.slice(firstSales, at).every((p) => p.role !== 'admin'), 'admins first');
  assert.ok(!people.some((p) => p.id === tarun), 'no open follow-ups: not listed');

  // Saving with the person unchanged keeps it theirs; giving a follow-up to someone inactive is refused.
  let r = await call('PATCH', `/api/followups/${open.id}`, tok.admin, editorBody(open, { title: 'Kiran: send the revised quote', assigned_to: kiran, status: 'pending' }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.followup.title, r.body.followup.assigned_to], ['Kiran: send the revised quote', kiran]);
  assert.equal((await call('PATCH', `/api/followups/${done.id}`, tok.admin, { assigned_to: tarun, outcome: 'Order placed' })).status, 200);
  r = await call('PATCH', `/api/followups/${done.id}`, tok.admin, { assigned_to: kiran });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /active admin or salesperson/);
  assert.equal((await call('POST', '/api/followups', tok.admin, { title: 'x', date: '2031-10-03', assigned_to: kiran })).status, 400);
  assert.ok(idsOf(await list(tok.admin, `from=2031-10-01&to=2031-10-31&assignee=${kiran}`)).includes(open.id), 'the calendar can show theirs');

  // A new follow-up for Kiran's visitor goes to the admin adding it, not to Kiran.
  assert.equal((await add(tok.admin, { title: 'Call Lata', date: '2031-10-04', enquiry_id: kiransVisitor.id })).assigned_to, ids.admin);
  const legacy = await call('POST', `/api/enquiries/${kiransVisitor.id}/followups`, tok.admin, { notes: 'Ring Lata back' });
  assert.equal(legacy.status, 201, JSON.stringify(legacy.body));
  assert.equal(legacy.body.followup.assigned_to, ids.admin);

  // Handed on: with nothing open left, Kiran drops off the list.
  r = await call('PATCH', `/api/followups/${open.id}`, tok.admin, { assigned_to: ids.rahul });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(!(await call('GET', '/api/followups/people', tok.admin)).body.people.some((p) => p.id === kiran));
});

test('P18-10: the list says when it stops at its limit, and can start from the newest', async () => {
  const a = await add(tok.admin, { title: 'Limit check one', date: '2032-05-03', time: '09:00' });
  const b = await add(tok.admin, { title: 'Limit check two', date: '2032-05-04' });
  const c = await add(tok.admin, { title: 'Limit check three', date: '2032-05-05', time: '18:00' });
  const page = async (query) => {
    const r = await call('GET', `/api/followups?from=2032-05-01&to=2032-05-31&status=all&${query}`, tok.admin);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return [idsOf(r.body.followups), r.body.truncated];
  };
  assert.deepEqual(await page('limit=2'), [[a.id, b.id], true]);
  assert.deepEqual(await page('limit=3'), [[a.id, b.id, c.id], false]);
  assert.deepEqual(await page(''), [[a.id, b.id, c.id], false]);
  assert.deepEqual(await page('limit=5000'), [[a.id, b.id, c.id], false], 'more than allowed: the most allowed');
  // Newest first (the most recent overdue ones), when asked.
  assert.deepEqual(await page('order=desc&limit=2'), [[c.id, b.id], true]);
  assert.deepEqual(await page('order=desc'), [[c.id, b.id, a.id], false]);
  assert.deepEqual(await page('order=asc'), [[a.id, b.id, c.id], false]);
  assert.equal((await call('GET', '/api/followups?order=sideways', tok.admin)).status, 400);
  const mine = await call('GET', '/api/followups?status=open&assignee=me', tok.rahul);
  assert.deepEqual([mine.status, mine.body.truncated], [200, false]);
});

test('P18-11: ids, filters and limits that cannot be right answer 404 or 400, never 500, on both databases', async () => {
  const f = await add(tok.admin, { title: 'Id check', date: '2032-06-01', enquiry_id: enR.id });
  for (const bad of ['abc', '1.5', '-1', '0', '1e3', '99999999999999999999']) {
    for (const who of ['admin', 'rahul']) {
      for (const [m, body] of [['GET'], ['PATCH', { status: 'completed' }], ['DELETE']]) {
        const r = await call(m, `/api/followups/${bad}`, tok[who], body);
        assert.equal(r.status, 404, `${m} /api/followups/${bad} as ${who} -> ${r.status} ${JSON.stringify(r.body)}`);
      }
      for (const key of ['enquiryId', 'conversationId']) {
        const r = await call('GET', `/api/followups?${key}=${bad}`, tok[who]);
        assert.equal(r.status, 404, `${key}=${bad} as ${who} -> ${r.status} ${JSON.stringify(r.body)}`);
      }
    }
    // The older enquiry routes.
    for (const [m, url, body] of [
      ['GET', `/api/enquiries/${bad}/followups`],
      ['POST', `/api/enquiries/${bad}/followups`, { notes: 'x' }],
      ['PATCH', `/api/enquiries/${bad}/followups/${f.id}`, { status: 'completed' }],
      ['PATCH', `/api/enquiries/${enR.id}/followups/${bad}`, { status: 'completed' }],
    ]) {
      const r = await call(m, url, tok.rahul, body);
      assert.equal(r.status, 404, `${m} ${url} -> ${r.status} ${JSON.stringify(r.body)}`);
      assert.doesNotMatch(r.body.error, /syntax|bigint|NaN/);
    }
  }
  for (const bad of ['abc', '1.5', '-2', '99999999999999999999']) {
    assert.equal((await call('GET', `/api/followups?assignee=${bad}`, tok.admin)).status, 400, `assignee=${bad}`);
  }
  for (const bad of ['abc', '2.5', '0', '-5', '99999999999999999999']) {
    const r = await call('GET', `/api/followups?limit=${bad}`, tok.admin);
    assert.equal(r.status, 400, `limit=${bad} -> ${r.status} ${JSON.stringify(r.body)}`);
  }
  const one = await call('GET', '/api/followups?limit=1', tok.admin);
  assert.deepEqual([one.status, one.body.followups.length], [200, 1]);
  // A typed id has at most 16 digits, as everywhere else: a zero-padded one is not the same id.
  const padded = String(f.id).padStart(20, '0');
  assert.equal((await call('GET', `/api/followups/${padded}`, tok.admin)).status, 404, 'zero-padded follow-up id');
  assert.equal((await call('GET', `/api/followups/${String(f.id).padStart(4, '0')}`, tok.admin)).status, 200, 'a short zero-padded id is still the id');
  assert.equal((await call('GET', `/api/followups?assignee=${String(ids.rahul).padStart(20, '0')}`, tok.admin)).status, 400, 'zero-padded assignee');
  assert.equal((await call('GET', '/api/followups?limit=00000000000000000001', tok.admin)).status, 400, 'zero-padded limit');

  // In a follow-up itself.
  for (const [key, bad] of [['enquiry_id', 1e20], ['enquiry_id', 1.5], ['enquiry_id', true], ['conversation_id', '1.5'],
    ['conversation_id', 1e20], ['assigned_to', 1e20], ['assigned_to', '7a']]) {
    const r = await call('POST', '/api/followups', tok.admin, { title: 'x', date: '2032-06-02', [key]: bad });
    assert.equal(r.status, 400, `${key}=${bad} -> ${r.status} ${JSON.stringify(r.body)}`);
    assert.match(r.body.error, /is not valid/);
    assert.equal((await call('PATCH', `/api/followups/${f.id}`, tok.admin, { [key]: bad })).status, 400, `PATCH ${key}=${bad}`);
  }
  const still = (await call('GET', `/api/followups/${f.id}`, tok.admin)).body.followup;
  assert.deepEqual([still.status, still.enquiry_id, still.assigned_to], ['pending', enR.id, ids.rahul], 'none of it changed anything');
});

test('P18-12: a search finds %, _ and \\ as typed, and nothing else, on both databases', async () => {
  const mk = (title) => add(tok.admin, { title, date: '2032-07-10' });
  const pct = await mk('Offer 50% off on pumps');
  const pctLike = await mk('Offer 50 percent off on pumps');
  const under = await mk('Part code_x1 for Ravi');
  await mk('Part codeAx1 for Ravi');
  const slash = await mk('Folder a\\b on the drive');
  const bang = await mk('Wow! a big order');
  const search = async (q) => idsOf(await list(tok.admin, `from=2032-07-01&to=2032-07-31&q=${encodeURIComponent(q)}`)).sort((x, y) => x - y);
  assert.deepEqual(await search('%'), [pct.id]);
  assert.deepEqual(await search('50%'), [pct.id]);
  assert.deepEqual(await search('_'), [under.id]);
  assert.deepEqual(await search('code_x'), [under.id]);
  assert.deepEqual(await search('a\\b'), [slash.id]);
  assert.deepEqual(await search('a\\'), [slash.id]);
  assert.deepEqual(await search('!'), [bang.id]);
  assert.deepEqual(await search('OFFER 50'), [pct.id, pctLike.id], 'plain words, any case, as before');

  // Visitors (follow-up editor) and contacts (New chat) search the same way.
  const lit = await newVisitor('rahul', 'Ninety 7%_q Traders', 'Mohan Das', '+919811100005', 'mohan.fu@example.com');
  const look = await newVisitor('rahul', 'Ninety 7xxq Traders', 'Mohan Lal', '+919811100006', 'mohanlal.fu@example.com');
  const slashV = await newVisitor('rahul', 'Slash a\\b Traders', 'Gita Rao', '+919811100007', 'gita.fu@example.com');
  const visitors = async (token, q) => {
    const r = await call('GET', `/api/followups/visitors?q=${encodeURIComponent(q)}`, token);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.visitors.map((v) => v.id);
  };
  const contacts = async (q) => {
    const r = await call('GET', `/api/inbox/contacts?channel=email&q=${encodeURIComponent(q)}`, tok.admin);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.contacts.map((x) => x.enquiryId);
  };
  for (const token of [tok.admin, tok.rahul]) {
    assert.deepEqual(await visitors(token, '7%_q'), [lit.id]);
    assert.deepEqual(await visitors(token, 'a\\b'), [slashV.id]);
    assert.deepEqual(await visitors(token, 'ninety 7'), [look.id, lit.id], 'newest first');
  }
  assert.deepEqual(await contacts('7%_q'), [lit.id]);
  assert.deepEqual(await contacts('a\\b'), [slashV.id]);
  assert.deepEqual(await contacts('Ninety 7'), [look.id, lit.id]);
});

test('P18-13: the older scheduled_at field refuses a day or time that does not exist, and never moves one', async () => {
  for (const bad of ['2026-02-30', '2026-04-31', '2027-02-29', '2026-13-01', '2026-12-20 24:00', '2026-12-20T10:60',
    '2026-12-20T10:00:61', '2026-02-30T10:00:00.000Z', '2026-12-20T', '2026-12-20 10:00 PM', 'Dec 20 2026', '20/12/2026']) {
    const legacy = await call('POST', `/api/enquiries/${enR.id}/followups`, tok.admin, { notes: `Bad ${bad}`, scheduled_at: bad });
    assert.equal(legacy.status, 400, `${bad} -> ${legacy.status} ${JSON.stringify(legacy.body)}`);
    assert.equal(legacy.body.error, 'Choose a valid date and time for the follow-up');
    assert.equal((await call('POST', '/api/followups', tok.admin, { title: 'Bad date', scheduled_at: bad })).status, 400, bad);
  }
  const ok = async (scheduledAt) => {
    const r = await call('POST', `/api/enquiries/${enR.id}/followups`, tok.admin, { notes: `Good ${scheduledAt}`, scheduled_at: scheduledAt });
    assert.equal(r.status, 201, `${scheduledAt} -> ${JSON.stringify(r.body)}`);
    return [r.body.followup.date, r.body.followup.time, r.body.followup.all_day];
  };
  assert.deepEqual(await ok('2028-02-29'), ['2028-02-29', '', true], 'a date alone is all day: no time made up');
  assert.deepEqual(await ok('2026-12-20 9:05'), ['2026-12-20', '09:05', false]);
  assert.deepEqual(await ok('2026-12-20T23:59:59'), ['2026-12-20', '23:59', false]);
  assert.deepEqual(await ok('2026-12-20T10:00:00+05:30'), ['2026-12-20', '10:00', false]);
  assert.deepEqual(await ok('2026-12-31T23:30:00.000Z'), ['2026-12-31', '23:30', false], 'not moved into the next year');

  // Changing a follow-up with it: refused, and the follow-up keeps its day and time.
  const f = await add(tok.admin, { title: 'Legacy change', date: '2031-11-05', time: '11:00' });
  assert.equal((await call('PATCH', `/api/followups/${f.id}`, tok.admin, { scheduled_at: '2031-11-31 10:00' })).status, 400);
  const still = (await call('GET', `/api/followups/${f.id}`, tok.admin)).body.followup;
  assert.deepEqual([still.date, still.time], ['2031-11-05', '11:00']);
});
