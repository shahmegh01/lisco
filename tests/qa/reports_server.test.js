'use strict';
// QA REPORTS (server): the Reports, Dashboard and Exhibitions API, checked at the API.
//   - every figure that goes by day uses the India calendar day (IST, UTC+5:30)
//   - money received in a period lands in the Exhibitions and Salespeople tables
//   - anyone who captured enquiries (an admin too) has a Salespeople row, so the rows add up
//   - an archived exhibition stays in the reports and can still be listed
//   - open conversations per channel, for the dashboard's exhibition and dates
//   - the Excel export keeps to the chosen exhibition and has the Sales figures
//   - editing an exhibition with Code emptied, archiving that keeps the status, restoring
//
// It back-dates records in its own throwaway database, so it is skipped when QA_BASE_URL points
// at a running site.
//
//   NODE_ENV=test node --test tests/qa/reports_server.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const qa = require('./helpers');

const SKIP = process.env.QA_BASE_URL ? 'needs its own throwaway database (it back-dates records)' : false;
const apiTest = (name, fn) => test(name, { skip: SKIP }, fn);

let c;
let db;
const tok = {};
const U = {};
const NAME = {};
let PRODUCT;

// ---------------------------------------------------------------- India days
const IST = 330 * 60000;
const DAY = 86400000;
const istDay = (ms = Date.now()) => new Date(ms + IST).toISOString().slice(0, 10);
const istStart = (day) => Date.parse(`${day}T00:00:00Z`) - IST; // 00:00 India time on `day`
const stamp = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const istDayOf = (stored) => istDay(Date.parse(`${String(stored).replace(' ', 'T')}Z`));

// ---------------------------------------------------------------- API helpers
async function get(url, token = tok.admin) {
  const r = await c.api('GET', url, { token });
  assert.equal(r.status, 200, `${url}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
let exSeq = 0;
async function newExhibition(extra = {}) {
  exSeq += 1;
  const r = await c.api('POST', '/api/exhibitions', {
    token: tok.admin,
    body: {
      name: `RPT Expo ${exSeq} ${Date.now().toString(36)}`, venue: 'Hall 1', city: 'Pune', start_date: '2026-01-01', end_date: '2027-12-31',
      status: 'active', salesperson_ids: [U.rahul], wa_welcome_enabled: false, email_welcome_enabled: false, ...extra,
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.exhibition;
}
let mobileSeq = 0;
const newMobile = () => {
  mobileSeq += 1;
  return `9${String((Number(qa.uniqueMobile().slice(1)) + mobileSeq * 7919) % 1e9).padStart(9, '0')}`;
};
// Captures a visitor; `at` (a UTC 'YYYY-MM-DD HH:MM:SS' or a time in ms) back-dates it.
async function capture(who, exhibitionId, at, extra = {}) {
  const r = await c.api('POST', '/api/enquiries', {
    token: tok[who],
    body: {
      confirm_duplicate: true, exhibition_id: exhibitionId, company_name: 'RPT Visitor Co', contact_name: 'RPT Visitor',
      mobile: newMobile(), scan_method: 'manual', products: [{ product_id: PRODUCT, quantity: 1 }], ...extra,
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const en = r.body.enquiry;
  if (at !== undefined) await db.run('UPDATE enquiries SET created_at = ? WHERE id = ?', [typeof at === 'string' ? at : stamp(at), en.id]);
  return en;
}
async function makeDocument(type, enquiryId) {
  const d = await c.api('GET', `/api/documents/draft?type=${type}&enquiryId=${enquiryId}`, { token: tok.admin });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  const draft = d.body.data || d.body;
  const r = await c.api('POST', '/api/documents', {
    token: tok.admin,
    body: { type, enquiryId, items: draft.items, customer: draft.customer, supplyType: 'auto', currency: 'INR', validUntil: draft.validUntil, notes: '', terms: draft.terms || '' },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return (r.body.data || r.body).document;
}
async function pay(documentId, amount, paidOn) {
  const r = await c.api('POST', '/api/payments', { token: tok.admin, body: { documentId, amount, mode: 'cash', paidOn } });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
}
async function workbook(url) {
  const r = await fetch(c.base + url, { headers: { Authorization: `Bearer ${tok.admin}` } });
  assert.equal(r.status, 200, `${url}: ${r.status}`);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await r.arrayBuffer()));
  return {
    disposition: r.headers.get('content-disposition'),
    sheets: wb.worksheets.map((ws) => {
      const values = ws.getSheetValues().filter(Boolean).map((row) => row.slice(1));
      return { name: ws.name, header: values[0] || [], rows: values.slice(1) };
    }),
  };
}
const sum = (rows, key) => rows.reduce((n, r) => n + Number(r[key] || 0), 0);
const round2 = (n) => Math.round(n * 100) / 100;

test.before(async () => {
  if (SKIP) return;
  const base = await qa.start();
  c = { ...qa.client(base), base };
  db = require('../../server/db'); // the throwaway database the app above is using
  tok.admin = await c.admin();
  tok.rahul = await c.rep('rahul');
  for (const k of Object.keys(tok)) {
    const me = (await c.api('GET', '/api/auth/me', { token: tok[k] })).body.user;
    U[k] = me.id;
    NAME[k] = me.name;
  }
  PRODUCT = (await get('/api/products')).products.find((p) => p.is_active).id;
});
test.after(async () => {
  if (!SKIP) await qa.stop();
});

// =================================================================== B4: India days

apiTest('RPT01 B4 filters and day groups use the India day: 01:00 India time on the 18th counts on the 18th', async () => {
  const ex = await newExhibition();
  await capture('rahul', ex.id, '2026-03-17 18:29:59'); // 17 March, 23:59:59 in India
  await capture('rahul', ex.id, '2026-03-17 19:30:00'); // 18 March, 01:00 in India
  await capture('rahul', ex.id, '2026-03-18 12:00:00'); // 18 March, 17:30 in India
  await capture('rahul', ex.id, '2026-03-18 18:30:00'); // 19 March, 00:00 in India
  await capture('rahul', ex.id, '2026-03-31 19:00:00'); // 1 April, 00:30 in India
  const q = (s) => `/api/reports/analytics?exhibitionId=${ex.id}${s}`;

  const day18 = await get(q('&dateFrom=2026-03-18&dateTo=2026-03-18'));
  assert.equal(day18.kpis.totalEnquiries, 2, '18 March in India');
  assert.equal((await get(q('&dateFrom=2026-03-17&dateTo=2026-03-17'))).kpis.totalEnquiries, 1, '17 March in India');
  assert.equal((await get(q('&dateFrom=2026-03-19'))).kpis.totalEnquiries, 2, 'from 19 March');
  assert.equal((await get(q('&dateTo=2026-03-31'))).kpis.totalEnquiries, 4, 'up to 31 March');
  const rahul = day18.bySalesperson.find((s) => Number(s.id) === U.rahul);
  assert.equal(Number(rahul.enquiry_count), 2, 'the Salespeople row for that day');
  assert.equal(Number(day18.byExhibition.find((x) => Number(x.id) === ex.id).enquiry_count), 2, 'the Exhibitions row for that day');

  const all = await get(q(''));
  assert.deepEqual(all.dailyStats.map((d) => [d.day, Number(d.enquiry_count)]), [['2026-03-17', 1], ['2026-03-18', 2], ['2026-03-19', 1], ['2026-04-01', 1]]);
  assert.deepEqual(all.monthlyStats.map((m) => [m.month, Number(m.enquiry_count)]), [['2026-03', 4], ['2026-04', 1]]);

  // The dashboard's 14-day chart ends on the To date, in India days, with the empty days.
  const dash = await get(`/api/reports/dashboard?exhibitionId=${ex.id}&dateFrom=2026-03-10&dateTo=2026-03-19`);
  assert.equal(dash.kpis.totalEnquiries, 4);
  assert.equal(dash.last14Days.length, 14);
  assert.deepEqual(dash.last14Days.slice(-3).map((d) => [d.day, d.enquiry_count]), [['2026-03-17', 1], ['2026-03-18', 2], ['2026-03-19', 1]]);
  assert.equal(dash.last14Days[0].day, '2026-03-06');
  assert.deepEqual(dash.dateRange, { from: '2026-03-10', to: '2026-03-19' });
  assert.equal(dash.recentEnquiries.length, 4);
});

apiTest('RPT02 B4 "Today" is today in India: a visitor captured just after midnight India time counts today', async () => {
  const today = istDay();
  const ex = await newExhibition();
  const midnight = istStart(today);
  // 00:00:30 India time today (still yesterday in UTC), and one second before midnight.
  await capture('rahul', ex.id, midnight + 30000);
  await capture('rahul', ex.id, midnight - 1000);
  const dash = await get(`/api/reports/dashboard?exhibitionId=${ex.id}`);
  assert.equal(dash.today, today, 'the server says which day it is in India');
  assert.equal(dash.kpis.todayEnquiries, 1, 'Today tile');
  // From and To that leave today out don't change what "Today" counts (the exhibition still does).
  const past = await get(`/api/reports/dashboard?exhibitionId=${ex.id}&dateFrom=2026-03-10&dateTo=2026-03-19`);
  assert.equal(past.kpis.todayEnquiries, 1, 'Today tile with dates before today');
  assert.equal(past.kpis.totalEnquiries, 0, 'the dates still pick the other figures');
  const other = await newExhibition();
  assert.equal((await get(`/api/reports/dashboard?exhibitionId=${other.id}&dateFrom=2026-03-10&dateTo=2026-03-19`)).kpis.todayEnquiries, 0, 'another exhibition');
  assert.equal(dash.last14Days[13].day, today, 'the chart ends today');
  assert.equal(dash.last14Days[13].enquiry_count, 1);
  assert.equal(dash.last14Days[12].enquiry_count, 1, 'the one before midnight is yesterday');
  const rep = await get(`/api/reports/analytics?exhibitionId=${ex.id}`);
  assert.equal(Number(rep.bySalesperson.find((s) => Number(s.id) === U.rahul).today_enquiries), 1, 'the salesperson\'s today');
  const chip = await get(`/api/reports/analytics?exhibitionId=${ex.id}&dateFrom=${today}&dateTo=${today}`);
  assert.equal(chip.kpis.totalEnquiries, 1, 'From = To = today');
  // A period instead of dates is worked out on India days too.
  const period = await get(`/api/reports/analytics?exhibitionId=${ex.id}&period=today`);
  assert.deepEqual(period.dateRange, { from: today, to: today });
  assert.equal(period.kpis.totalEnquiries, 1, 'period=today');
  const week = await get(`/api/reports/analytics?exhibitionId=${ex.id}&period=7d`);
  assert.equal(week.dateRange.to, today);
  assert.equal(week.kpis.totalEnquiries, 2, 'period=7d');
  const [y, m] = today.split('-').map(Number);
  const fyStart = `${m >= 4 ? y : y - 1}-04-01`;
  assert.deepEqual((await get('/api/reports/analytics?period=fy')).dateRange, { from: fyStart, to: today });
  assert.deepEqual((await get('/api/reports/analytics?period=all')).dateRange, { from: '', to: '' });
});

apiTest('RPT03 B4 Sales: a quotation made at 01:00 India time counts on that India day', async () => {
  const ex = await newExhibition();
  const en = await capture('rahul', ex.id);
  const q = await makeDocument('quotation', en.id);
  await db.run('UPDATE sales_documents SET created_at = ? WHERE id = ?', ['2026-03-17 19:30:00', q.id]); // 18 March, 01:00 in India
  const on = (day) => get(`/api/reports/sales?exhibitionId=${ex.id}&from=${day}&to=${day}`);
  assert.equal((await on('2026-03-18')).totals.quotations, 1, '18 March');
  assert.equal((await on('2026-03-17')).totals.quotations, 0, '17 March');
  const s = await on('2026-03-18');
  assert.equal(s.today, istDay());
  assert.deepEqual(s.dateRange, { from: '2026-03-18', to: '2026-03-18' });
  // The Reports page sends dateFrom/dateTo to the other reports; the Sales report takes them too.
  assert.equal((await get(`/api/reports/sales?exhibitionId=${ex.id}&dateFrom=2026-03-18&dateTo=2026-03-18`)).totals.quotations, 1);
});

apiTest('RPT04 B4 a date or exhibition that cannot be right is refused with a plain message', async () => {
  for (const url of [
    '/api/reports/analytics?dateFrom=2026-02-31',
    '/api/reports/dashboard?dateTo=yesterday',
    '/api/reports/sales?from=2026-13-01',
    '/api/reports/analytics?exhibitionId=abc',
    '/api/reports/analytics?period=fortnight',
    '/api/reports/export/excel?dateFrom=31-12-2026',
  ]) {
    const r = await c.api('GET', url, { token: tok.admin });
    assert.equal(r.status, 400, url);
    assert.match(r.body.error, /^(The (From|To) date is not a real date|Choose an exhibition from the list|Choose a period from the list)$/, url);
  }
  // A real date far outside any business range is refused too, not answered with an error page.
  const far = await c.api('GET', '/api/reports/dashboard?dateTo=9999-12-31', { token: tok.admin });
  assert.equal(far.status, 400);
  assert.equal(far.body.error, 'Choose a To date between the years 1900 and 2999');
  assert.equal((await c.api('GET', '/api/reports/sales?from=1899-12-31', { token: tok.admin })).status, 400);
});

// =================================================================== B7: money in the period's tables

apiTest('RPT05 B7 a payment in the period is in the Exhibitions and Salespeople tables, even with nothing else in the period', async () => {
  const ex = await newExhibition();
  const en = await capture('rahul', ex.id, Date.now() - 40 * DAY);
  const pf = await makeDocument('proforma', en.id);
  await db.run('UPDATE sales_documents SET created_at = ? WHERE id = ?', [stamp(Date.now() - 40 * DAY), pf.id]);
  await pay(pf.id, pf.totals.grand, '2026-02-10');
  for (const qs of [`exhibitionId=${ex.id}&from=2026-02-10&to=2026-02-10`, 'from=2026-02-10&to=2026-02-10', `exhibitionId=${ex.id}`]) {
    const s = await get(`/api/reports/sales?${qs}`);
    assert.ok(s.totals.received >= round2(pf.totals.grand), `${qs}: the Received figure`);
    assert.equal(round2(sum(s.byExhibition, 'received')), s.totals.received, `${qs}: the Exhibitions rows add up to Received`);
    assert.equal(round2(sum(s.bySalesperson, 'received')), s.totals.received, `${qs}: the Salespeople rows add up to Received`);
    const row = s.byExhibition.find((x) => Number(x.id) === ex.id);
    assert.equal(row.name, ex.name, qs);
    assert.equal(row.received, round2(pf.totals.grand), `${qs}: this exhibition's row`);
    assert.equal(s.bySalesperson.find((x) => Number(x.id) === U.rahul).name, NAME.rahul, qs);
  }
  const only = await get(`/api/reports/sales?exhibitionId=${ex.id}&from=2026-02-10&to=2026-02-10`);
  assert.equal(only.totals.received, round2(pf.totals.grand));
  assert.equal(only.totals.quotations, 0, 'nothing else happened that day');
});

// =================================================================== B8: everyone who captured enquiries

apiTest('RPT06 B8 enquiries an admin captured have their own Salespeople row, so the rows add up to the Total', async () => {
  const ex = await newExhibition();
  await capture('admin', ex.id);
  await capture('admin', ex.id);
  await capture('rahul', ex.id);
  for (const qs of ['', `?exhibitionId=${ex.id}`]) {
    const a = await get(`/api/reports/analytics${qs}`);
    const mine = a.bySalesperson.find((s) => Number(s.id) === U.admin);
    assert.ok(mine, `${qs || 'no filter'}: the admin has a row`);
    assert.equal(mine.role, 'admin');
    assert.equal(sum(a.bySalesperson, 'enquiry_count'), a.kpis.totalEnquiries, `${qs || 'no filter'}: the rows add up to the Total`);
  }
  const a = await get(`/api/reports/analytics?exhibitionId=${ex.id}`);
  assert.equal(Number(a.bySalesperson.find((s) => Number(s.id) === U.admin).enquiry_count), 2);
  assert.equal(a.bySalesperson.find((s) => Number(s.id) === U.rahul).role, 'salesperson');
  // A filter where the admin captured nothing: no empty admin row (salespeople are always listed).
  const none = await get('/api/reports/analytics?dateFrom=2001-01-01&dateTo=2001-01-01');
  assert.ok(!none.bySalesperson.some((s) => s.role !== 'salesperson'));
  assert.ok(none.bySalesperson.some((s) => Number(s.id) === U.rahul));
  // The Excel sheet has the admin's row too.
  const { sheets } = await workbook(`/api/reports/export/excel?exhibitionId=${ex.id}`);
  const sp = sheets.find((s) => s.name === 'Salesperson Report');
  const row = sp.rows.find((r) => r[0] === NAME.admin);
  assert.ok(row, 'the admin is in the Salesperson sheet');
  assert.equal(Number(row[2]), 2);
  assert.equal(sp.rows.reduce((n, r) => n + Number(r[2] || 0), 0), a.kpis.totalEnquiries, 'the sheet adds up');
  // The people who can be picked in a Salesperson filter: every salesperson, and the admin who captured.
  const { people } = await get('/api/reports/people');
  assert.ok(people.some((p) => Number(p.id) === U.admin && p.role === 'admin' && Number(p.enquiry_count) >= 2));
  assert.ok(people.some((p) => Number(p.id) === U.rahul));
  assert.equal((await c.api('GET', '/api/reports/people', { token: tok.rahul })).status, 403);
});

// =================================================================== B22: archived exhibitions

apiTest('RPT07 B22 an archived exhibition stays in the reports, marked archived, and can be listed for the filters', async () => {
  const ex = await newExhibition();
  await capture('rahul', ex.id);
  await capture('rahul', ex.id);
  assert.equal((await c.api('PATCH', `/api/exhibitions/${ex.id}/archive`, { token: tok.admin })).status, 200);

  const a = await get('/api/reports/analytics');
  const row = a.byExhibition.find((x) => Number(x.id) === ex.id);
  assert.ok(row, 'the archived exhibition has a row');
  assert.equal(row.archived, true);
  assert.equal(Number(row.enquiry_count), 2);
  assert.equal(sum(a.byExhibition, 'enquiry_count'), a.kpis.totalEnquiries, 'the Exhibitions rows add up to the total');
  assert.ok(a.byExhibition.every((x) => typeof x.archived === 'boolean'), 'every row says whether it is archived');
  const d = await get('/api/reports/dashboard');
  assert.equal(sum(d.exhibitionStats, 'enquiry_count'), d.kpis.totalEnquiries);

  // An archived exhibition nobody captured for is left out of the reports.
  const empty = await newExhibition();
  await c.api('PATCH', `/api/exhibitions/${empty.id}/archive`, { token: tok.admin });
  assert.ok(!(await get('/api/reports/analytics')).byExhibition.some((x) => Number(x.id) === empty.id));

  // The lists: archived ones only when asked for, each row saying whether it is archived.
  const plain = (await get('/api/exhibitions')).exhibitions;
  assert.ok(!plain.some((x) => x.id === ex.id), 'left out by default');
  assert.ok(plain.every((x) => x.archived === false));
  for (const flag of ['1', 'true']) {
    const withArchived = (await get(`/api/exhibitions?includeArchived=${flag}`)).exhibitions;
    assert.equal(withArchived.find((x) => x.id === ex.id).archived, true, `includeArchived=${flag}`);
    assert.ok(withArchived.length > plain.length);
    assert.ok(withArchived.findIndex((x) => x.archived) >= plain.length, 'archived ones come after the others');
  }
  const archivedOnly = (await get('/api/exhibitions?archivedOnly=1')).exhibitions;
  assert.ok(archivedOnly.length >= 2 && archivedOnly.every((x) => x.archived && x.archived_at));
  assert.ok(archivedOnly.some((x) => x.id === ex.id));
  // A salesperson never gets archived exhibitions.
  const rep = (await get('/api/exhibitions?includeArchived=1&archivedOnly=1', tok.rahul)).exhibitions;
  assert.ok(!rep.some((x) => x.id === ex.id || x.archived));

  // The exported Exhibition sheet marks it.
  const { sheets } = await workbook(`/api/reports/export/excel?exhibitionId=${ex.id}`);
  const exSheet = sheets.find((s) => s.name === 'Exhibition Report');
  assert.deepEqual(exSheet.rows.map((r) => r[0]), [ex.name]);
  const statusCol = exSheet.header.indexOf('Status');
  assert.ok(statusCol >= 0, 'a Status column');
  assert.match(String(exSheet.rows[0][statusCol]), /archived/i);
});

// =================================================================== B23: open conversations

apiTest('RPT08 B23 open conversations per channel, for the dashboard\'s exhibition and dates', async () => {
  const ex = await newExhibition();
  const other = await newExhibition();
  const a = await capture('rahul', ex.id, '2026-03-17 19:30:00'); // 18 March, 01:00 in India
  const b = await capture('rahul', ex.id, '2026-03-18 10:00:00'); // 18 March in India
  const d = await capture('rahul', other.id, '2026-03-20 06:00:00');
  const conv = (channel, enquiryId, status, direction) => db.run(
    `INSERT INTO conversations (channel, enquiry_id, contact_name, status, last_message_direction, last_message_at, created_at, updated_at)
     VALUES (?, ?, 'RPT chat', ?, ?, ?, ?, ?)`,
    [channel, enquiryId, status, direction, stamp(Date.now()), stamp(Date.now()), stamp(Date.now())]
  );
  await conv('whatsapp', a.id, 'open', 'in');
  await conv('email', a.id, 'open', 'out');
  await conv('whatsapp', b.id, 'resolved', 'in');
  await conv('email', b.id, 'open', 'in');
  await conv('whatsapp', null, 'open', 'in'); // someone who wrote in, not a visitor
  await conv('email', d.id, 'open', 'out');

  const k = (await get(`/api/reports/dashboard?exhibitionId=${ex.id}`)).kpis;
  assert.deepEqual(k.openConversationsByChannel, { whatsapp: 1, email: 2, total: 3 });
  assert.equal(k.openConversations, 3);
  assert.deepEqual(k.awaitingReplyByChannel, { whatsapp: 1, email: 1, total: 2 });
  assert.equal(k.awaitingReply, 2);
  const day = (from, to) => get(`/api/reports/dashboard?exhibitionId=${ex.id}&dateFrom=${from}&dateTo=${to}`);
  assert.deepEqual((await day('2026-03-18', '2026-03-18')).kpis.openConversationsByChannel, { whatsapp: 1, email: 2, total: 3 }, 'visitors captured on 18 March in India');
  assert.deepEqual((await day('2026-03-17', '2026-03-17')).kpis.openConversationsByChannel, { whatsapp: 0, email: 0, total: 0 }, '17 March: none');
  assert.deepEqual((await get(`/api/reports/analytics?exhibitionId=${other.id}`)).kpis.openConversationsByChannel, { whatsapp: 0, email: 1, total: 1 });

  // No filter: every open conversation, visitor or not. A date alone: those of the visitors captured then.
  const rows = await db.query('SELECT c.channel, c.status, en.created_at AS en_at FROM conversations c LEFT JOIN enquiries en ON en.id = c.enquiry_id');
  const expect = (pick) => {
    const open = rows.filter((r) => r.status === 'open' && pick(r));
    return { whatsapp: open.filter((r) => r.channel === 'whatsapp').length, email: open.filter((r) => r.channel === 'email').length, total: open.length };
  };
  assert.deepEqual((await get('/api/reports/dashboard')).kpis.openConversationsByChannel, expect(() => true));
  assert.deepEqual(
    (await get('/api/reports/dashboard?dateFrom=2026-03-20&dateTo=2026-03-20')).kpis.openConversationsByChannel,
    expect((r) => r.en_at && istDayOf(r.en_at) === '2026-03-20')
  );
});

// =================================================================== B26: the Excel export

apiTest('RPT09 B26 export: one exhibition chosen keeps the Exhibition sheet to it, and a Sales sheet has the Sales tab figures', async () => {
  const ex = await newExhibition();
  const en = await capture('rahul', ex.id);
  const q = await makeDocument('quotation', en.id);
  const r = await c.api('POST', `/api/documents/${q.id}/stage`, { token: tok.admin, body: { action: 'reject', reason: 'Price too high' } });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
  await makeDocument('quotation', (await capture('rahul', ex.id)).id);

  const { sheets, disposition } = await workbook(`/api/reports/export/excel?exhibitionId=${ex.id}`);
  assert.match(disposition, new RegExp(`exhibition-analytics-${istDay()}\\.xlsx`), 'named with today\'s India date');
  assert.deepEqual(sheets.slice(0, 3).map((s) => s.name), ['Salesperson Report', 'Product Interest Report', 'Exhibition Report'], 'the first sheets keep their place');
  assert.deepEqual(sheets.find((s) => s.name === 'Exhibition Report').rows.map((row) => row[0]), [ex.name], 'only the chosen exhibition');

  const sales = sheets.find((s) => s.name === 'Sales Report');
  assert.ok(sales, 'a Sales sheet');
  const s = await get(`/api/reports/sales?exhibitionId=${ex.id}`);
  const fig = (label) => {
    const row = sales.rows.find((x) => x[0] === label);
    assert.ok(row, `the Sales sheet has "${label}"`);
    return row[1];
  };
  assert.equal(fig('Exhibition'), ex.name);
  assert.equal(fig('Period'), 'All dates');
  assert.equal(Number(fig('Quoted (\u20b9)')), s.totals.quoted);
  assert.equal(Number(fig('Won (\u20b9)')), s.totals.acceptedValue);
  assert.equal(Number(fig('Invoiced (\u20b9)')), s.totals.invoiced);
  assert.equal(Number(fig('Received (\u20b9)')), s.totals.received);
  assert.equal(Number(fig('Due (\u20b9)')), s.totals.outstanding);
  assert.equal(Number(fig('Quotations')), 2);
  assert.equal(Number(fig('Rejected')), 1);
  assert.equal(Number(fig('Open, waiting for an answer')), s.totals.open);
  assert.equal(Number(fig('Price too high')), 1, 'the rejection reasons');

  // Without an exhibition every exhibition is listed, and the period is named.
  const allEx = await workbook('/api/reports/export/excel?dateFrom=2026-03-01&dateTo=2026-03-31');
  assert.ok(allEx.sheets.find((x) => x.name === 'Exhibition Report').rows.length >= 2);
  assert.equal(allEx.sheets.find((x) => x.name === 'Sales Report').rows.find((x) => x[0] === 'Period')[1], '2026-03-01 to 2026-03-31');
  assert.equal(allEx.sheets.find((x) => x.name === 'Sales Report').rows.find((x) => x[0] === 'Exhibition')[1], 'All exhibitions');
});

// =================================================================== SHELL-L4, SHELL-L5: editing and archiving exhibitions

apiTest('RPT10 SHELL-L4 editing an exhibition with Code emptied keeps its code; one with no code gets one', async () => {
  const ex = await newExhibition({ code: `rpt-${Date.now().toString(36)}` });
  assert.equal(ex.code, ex.code.toUpperCase());
  const put = (body) => c.api('PUT', `/api/exhibitions/${ex.id}`, { token: tok.admin, body: { name: ex.name, venue: ex.venue, start_date: ex.start_date, end_date: ex.end_date, status: ex.status, ...body } });
  for (const code of ['', '   ', null]) {
    const r = await put({ code });
    assert.equal(r.status, 200, `code ${JSON.stringify(code)}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.exhibition.code, ex.code, 'the code is kept');
  }
  const typed = await put({ code: 'new-code-1' });
  assert.equal(typed.body.exhibition.code, 'NEW-CODE-1');
  await db.run("UPDATE exhibitions SET code = '' WHERE id = ?", [ex.id]);
  const made = await put({ code: '' });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.match(made.body.exhibition.code, /^EXH-[0-9A-Z]+$/, 'a code made the way create makes one');
  const created = await newExhibition({ code: '' });
  assert.match(created.code, /^EXH-[0-9A-Z]+$/);
});

apiTest('RPT11 SHELL-L5 archiving keeps the exhibition\'s status; an archived exhibition can be listed and restored', async () => {
  const cancelled = await newExhibition({ status: 'cancelled' });
  const upcoming = await newExhibition({ status: 'upcoming' });
  for (const ex of [cancelled, upcoming]) {
    const r = await c.api('PATCH', `/api/exhibitions/${ex.id}/archive`, { token: tok.admin });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.archived_at);
    assert.equal(r.body.exhibition.status, ex.status, 'the status is kept');
  }
  const first = (await get('/api/exhibitions?archivedOnly=1')).exhibitions.find((x) => x.id === cancelled.id);
  assert.equal(first.status, 'cancelled');
  // Archiving twice keeps the first date.
  const again = await c.api('PATCH', `/api/exhibitions/${cancelled.id}/archive`, { token: tok.admin });
  assert.equal(again.status, 200);
  assert.equal(again.body.archived_at, first.archived_at);

  const restored = await c.api('POST', `/api/exhibitions/${cancelled.id}/restore`, { token: tok.admin });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.equal(restored.body.exhibition.archived_at, null);
  assert.equal(restored.body.exhibition.archived, false);
  assert.equal(restored.body.exhibition.status, 'cancelled');
  const listed = (await get('/api/exhibitions')).exhibitions.find((x) => x.id === cancelled.id);
  assert.ok(listed && listed.archived === false, 'back in the list');
  assert.ok(!(await get('/api/exhibitions?archivedOnly=1')).exhibitions.some((x) => x.id === cancelled.id));
  const logged = await db.query("SELECT action FROM activity_logs WHERE entity_type = 'exhibition' AND entity_id = ? ORDER BY id", [cancelled.id]);
  assert.deepEqual(logged.map((l) => l.action).slice(-2), ['exhibition.archive', 'exhibition.restore']);

  // Restoring one that is not archived changes nothing; unknown ids and salespeople are refused.
  const twice = await c.api('POST', `/api/exhibitions/${cancelled.id}/restore`, { token: tok.admin });
  assert.equal(twice.status, 200);
  assert.equal(twice.body.exhibition.archived_at, null);
  assert.equal((await c.api('POST', '/api/exhibitions/99999999/restore', { token: tok.admin })).status, 404);
  assert.equal((await c.api('POST', '/api/exhibitions/abc/restore', { token: tok.admin })).status, 400);
  assert.equal((await c.api('POST', `/api/exhibitions/${upcoming.id}/restore`, { token: tok.rahul })).status, 403);
  assert.equal((await c.api('PATCH', '/api/exhibitions/99999999/archive', { token: tok.admin })).status, 404);
});
