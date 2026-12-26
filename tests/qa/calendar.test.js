// QA CALENDAR: the follow-up calendar in the admin, the follow-ups in an enquiry and in a chat, and
// the phone app's Follow-ups screen. The browser's clock is fixed (Wednesday 17 March 2027, 10:00
// in India), so "today", "overdue" and the month grid are the same on every run.
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./helpers');

let base;
let c;
let admin;
let rahul;
let ids = {};
let en; // Rahul's visitor
const NOW = new Date('2027-03-17T10:00:00+05:30');
const F = {}; // follow-ups made for the tests, by key

test.before(async () => {
  base = await qa.start();
  c = qa.client(base);
  admin = await c.admin();
  rahul = await c.rep('rahul');
  ids.admin = (await c.api('GET', '/api/auth/me', { token: admin })).body.user.id;
  ids.rahul = (await c.api('GET', '/api/auth/me', { token: rahul })).body.user.id;
  const ex = await qa.firstActiveExhibitionFor(c, rahul);
  const r = await c.api('POST', '/api/enquiries', {
    token: rahul,
    body: { exhibition_id: ex, company_name: 'Calendar Pumps Pvt Ltd', contact_name: 'Kavita Rao', mobile: qa.uniqueMobile(), email: 'kavita.cal@example.com', products: [{ product_id: 1 }] },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  en = r.body.enquiry;
  const add = async (key, body, status) => {
    const x = await c.api('POST', '/api/followups', { token: admin, body });
    assert.equal(x.status, 201, JSON.stringify(x.body));
    F[key] = x.body.followup;
    if (status) {
      const p = await c.api('PATCH', `/api/followups/${F[key].id}`, { token: admin, body: { status } });
      assert.equal(p.status, 200);
      F[key] = p.body.followup;
    }
  };
  await add('late', { title: 'Call Kavita about pumps', date: '2027-03-15', time: '11:00', followup_type: 'call', enquiry_id: en.id });
  await add('morning', { title: 'Send the revised quote', date: '2027-03-17', time: '09:00', followup_type: 'email', enquiry_id: en.id });
  await add('afternoon', { title: 'Plant visit at Calendar Pumps', date: '2027-03-17', time: '15:30', followup_type: 'meeting', enquiry_id: en.id });
  await add('allday', { title: 'Prepare the stall plan', date: '2027-03-17', followup_type: 'task', assigned_to: ids.admin });
  await add('lastnight', { title: 'Year-end call', date: '2027-03-31', time: '23:30', followup_type: 'demo', enquiry_id: en.id });
  await add('done', { title: 'Shared the catalogue', date: '2027-03-10', time: '10:00', followup_type: 'whatsapp', enquiry_id: en.id }, 'completed');
  await add('cancelled', { title: 'Dropped visit', date: '2027-03-12', followup_type: 'meeting', enquiry_id: en.id }, 'cancelled');
  await add('april', { title: 'April review', date: '2027-04-01', time: '10:00', followup_type: 'call', assigned_to: ids.admin });
});
test.after(() => qa.stop());

async function adminPage(browser, { width = 1440, height = 900, timezoneId = 'Asia/Kolkata' } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, timezoneId });
  const page = await ctx.newPage();
  await page.clock.setFixedTime(NOW);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/admin`);
  await page.fill('#adminUsername', 'admin');
  await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
  await page.click('#adminLoginBtn');
  await page.waitForSelector('#adminWorkspace:not(.hidden)');
  return { ctx, page, errors };
}
async function phonePage(browser, user = 'rahul') {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Kolkata', isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await page.clock.setFixedTime(NOW);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/app`);
  await page.fill('#loginIdentifier', user);
  await page.fill('#loginPassword', qa.SALES_PASSWORD);
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
  return { ctx, page, errors };
}
const get = async (id) => (await c.api('GET', `/api/followups/${id}`, { token: admin })).body.followup;
const addFu = async (body) => {
  const r = await c.api('POST', '/api/followups', { token: admin, body });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.followup;
};
const removeFu = async (...list) => { for (const f of list.filter(Boolean)) await c.api('DELETE', `/api/followups/${f.id}`, { token: admin }); };
const monthShown = (page) => page.evaluate(() => document.querySelector('[data-el="month"]')?.textContent.trim());
const loaded = (page) => page.waitForFunction(() => document.querySelector('[data-el="main"]') && !document.querySelector('[data-el="main"]').classList.contains('is-loading'));
const peopleListed = (page) => page.waitForFunction(() => document.querySelector('[data-cal="person"]')?.options.length > 2);
const chipTitles = (page, day) => page.$$eval(`.cal-day[data-day="${day}"] .cal-chip .cal-chip-title`, (els) => els.map((e) => e.textContent.trim()));
const chipClass = (page, id) => page.getAttribute(`.cal-chip[data-chip="${id}"]`, 'class');

test('CAL01 admin calendar: the month, today, overdue, adding, editing, moving and the address', async () => {
  if (!qa.browserExe) return;
  const browser = await qa.launchBrowser();
  const { ctx, page, errors } = await adminPage(browser);
  try {
    await page.click('.side-link[data-view="calendar"]');
    await page.waitForSelector('.cal-day');
    assert.equal(new URL(page.url()).pathname, '/admin/calendar', 'the sidebar opens the calendar');
    assert.equal((await page.textContent('[data-el="month"]')).trim(), 'March 2027');

    // March 2027: Monday 1 March to Sunday 4 April, five weeks; today is the 17th.
    const days = await page.$$eval('.cal-day', (els) => els.map((e) => e.dataset.day));
    assert.equal(days.length, 35);
    assert.deepEqual([days[0], days[34]], ['2027-03-01', '2027-04-04']);
    assert.match(await page.getAttribute('.cal-grid', 'style'), /--cal-weeks:\s*5/);
    assert.equal(await page.getAttribute('.cal-day.is-today', 'data-day'), '2027-03-17');
    assert.ok((await page.getAttribute('.cal-day[data-day="2027-04-01"]', 'class')).includes('is-other'));

    // A day lists all-day first, then by time. Past times are overdue, done is crossed out,
    // cancelled is hidden by default, and next month's first days show in the last week.
    assert.deepEqual(await chipTitles(page, '2027-03-17'), ['Prepare the stall plan', 'Send the revised quote', 'Plant visit at Calendar Pumps']);
    assert.ok((await chipClass(page, F.morning.id)).includes('is-overdue'), '9:00 has passed at 10:00');
    assert.ok(!(await chipClass(page, F.afternoon.id)).includes('is-overdue'));
    assert.ok(!(await chipClass(page, F.allday.id)).includes('is-overdue'), 'an all-day follow-up is due all day');
    assert.ok((await chipClass(page, F.late.id)).includes('is-overdue'));
    assert.ok((await chipClass(page, F.done.id)).includes('is-done'));
    assert.deepEqual(await chipTitles(page, '2027-03-12'), [], 'cancelled stays out of the default view');
    assert.deepEqual(await chipTitles(page, '2027-03-31'), ['Year-end call']);
    assert.deepEqual(await chipTitles(page, '2027-04-01'), ['April review']);

    // The side panel: overdue from earlier days, then today's list with its counts.
    const side = page.locator('[data-el="side"]');
    assert.match(await side.locator('.cal-side-late').innerText(), /Call Kavita about pumps/);
    assert.doesNotMatch(await side.locator('.cal-side-late').innerText(), /Send the revised quote/, 'today\'s items are in Today, not Overdue');
    assert.equal((await side.locator('.cal-side-title').innerText()).trim(), 'Today');
    assert.match(await side.locator('.cal-side-sub').innerText(), /Wednesday, 17 March.*3 to do/);

    // Add on the 18th from the day's "+": Save stays off until something is written; choosing the
    // visitor makes their salesperson the one it is for.
    await page.hover('.cal-day[data-day="2027-03-18"]');
    await page.click('.cal-day[data-day="2027-03-18"] .cal-day-add');
    await page.waitForSelector('.fu-sheet');
    assert.equal(await page.inputValue('.fu-sheet [data-k="date"]'), '2027-03-18');
    await page.waitForSelector('.fu-sheet [data-act="save"]:disabled', { timeout: 3000 });
    await page.fill('.fu-sheet [data-k="title"]', 'Email the pump datasheet');
    await page.click('.fu-sheet [data-type="email"]');
    await page.fill('.fu-sheet [data-el="vsearch"]', 'Kavita');
    await page.click('.fu-sheet .fu-vresult');
    assert.equal(await page.inputValue('.fu-sheet [data-k="assigned_to"]'), String(ids.rahul));
    assert.ok(await page.isEnabled('.fu-sheet [data-act="save"]'));
    await page.click('.fu-sheet [data-act="save"]');
    await page.waitForSelector('.fu-sheet', { state: 'detached' });
    await page.waitForFunction(() => [...document.querySelectorAll('.cal-day[data-day="2027-03-18"] .cal-chip-title')].some((e) => e.textContent.includes('Email the pump datasheet')));
    const made = (await c.api('GET', '/api/followups?from=2027-03-18&to=2027-03-18&status=all', { token: admin })).body.followups.find((f) => f.title === 'Email the pump datasheet');
    assert.deepEqual([made.date, made.time, made.all_day, made.followup_type, made.enquiry_id, made.assigned_to],
      ['2027-03-18', '', true, 'email', en.id, ids.rahul]);

    // Edit: mark the afternoon visit done; the chip shows it and the server keeps when it was done.
    await page.click(`.cal-chip[data-chip="${F.afternoon.id}"]`);
    await page.waitForSelector('.fu-sheet [data-act="save"]:disabled', { timeout: 3000 }); // nothing changed yet
    await page.click('.fu-sheet [data-status="completed"]');
    await page.fill('.fu-sheet [data-k="outcome"]', 'Saw the line, quote next week');
    await page.click('.fu-sheet [data-act="save"]');
    await page.waitForSelector('.fu-sheet', { state: 'detached' });
    await page.waitForFunction((id) => document.querySelector(`.cal-chip[data-chip="${id}"]`)?.classList.contains('is-done'), F.afternoon.id);
    const visit = await get(F.afternoon.id);
    assert.deepEqual([visit.status, visit.outcome, visit.date, visit.time], ['completed', 'Saw the line, quote next week', '2027-03-17', '15:30']);
    assert.ok(visit.completed_at);

    // Escape closes the popup and gives focus back.
    await page.click(`.cal-chip[data-chip="${F.allday.id}"]`);
    await page.waitForSelector('.fu-sheet');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.fu-sheet', { state: 'detached' });

    // Drag the overdue call from the 15th to the 19th: the day changes, the time stays.
    await page.dragAndDrop(`.cal-chip[data-chip="${F.late.id}"]`, '.cal-day[data-day="2027-03-19"]');
    await page.waitForFunction((id) => document.querySelector(`.cal-day[data-day="2027-03-19"] .cal-chip[data-chip="${id}"]`), F.late.id);
    const moved = await get(F.late.id);
    assert.deepEqual([moved.date, moved.time], ['2027-03-19', '11:00']);
    assert.ok(!(await chipClass(page, F.late.id)).includes('is-overdue'), 'the 19th is still to come');

    // Keyboard: arrows move between days, Enter adds on the chosen day.
    await page.focus('.cal-day[data-day="2027-03-17"]');
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.day), '2027-03-18');
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.day), '2027-03-25');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.fu-sheet');
    assert.equal(await page.inputValue('.fu-sheet [data-k="date"]'), '2027-03-25');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.fu-sheet', { state: 'detached' });

    // Whose: one salesperson's follow-ups only. Which: cancelled shows only with "All".
    await page.selectOption('[data-cal="person"]', String(ids.rahul));
    await page.waitForFunction(() => !document.querySelector('.cal-chip-title') || ![...document.querySelectorAll('.cal-chip-title')].some((e) => e.textContent.includes('Prepare the stall plan')));
    assert.deepEqual(await chipTitles(page, '2027-03-17'), ['Send the revised quote', 'Plant visit at Calendar Pumps']);
    await page.selectOption('[data-cal="person"]', '');
    await page.selectOption('[data-cal="show"]', 'all');
    await page.waitForSelector(`.cal-chip[data-chip="${F.cancelled.id}"].is-cancelled`);
    await page.selectOption('[data-cal="show"]', 'active');

    // Months have their own address; refresh keeps the month; Today comes back.
    await page.click('[data-cal="next"]');
    await page.waitForFunction(() => document.querySelector('[data-el="month"]').textContent.trim() === 'April 2027');
    assert.equal(new URL(page.url()).pathname, '/admin/calendar/2027-04');
    await page.reload();
    await page.waitForSelector('.cal-day');
    assert.equal((await page.textContent('[data-el="month"]')).trim(), 'April 2027');
    assert.deepEqual(await chipTitles(page, '2027-04-01'), ['April review']);
    await page.click('[data-cal="today"]');
    await page.waitForFunction(() => document.querySelector('[data-el="month"]').textContent.trim() === 'March 2027');
    assert.equal(new URL(page.url()).pathname, '/admin/calendar/2027-03');

    // Agenda: the days in order, and the choice is remembered.
    await page.click('[data-mode="agenda"]');
    await page.waitForSelector('.cal-ag-day');
    const agenda = await page.$$eval('.cal-ag-day', (els) => els.map((e) => e.dataset.agDay));
    assert.deepEqual(agenda, [...agenda].sort(), 'days in order');
    assert.ok(agenda.includes('2027-03-17') && agenda.includes('2027-03-31'));
    await page.reload();
    await page.waitForSelector('.cal-ag-day');
    await page.click('[data-mode="month"]');
    await page.waitForSelector('.cal-day');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
  }
});

test('CAL02 dates are India\'s whatever the viewer\'s clock says; the phone-size month shows dots', async () => {
  if (!qa.browserExe) return;
  const browser = await qa.launchBrowser();
  try {
    // 10:00 on the 17th in India is 21:30 on the 16th in Los Angeles. The business runs on India
    // time, so a browser set to Los Angeles still shows the 17th as today, and the 9:00 follow-up on
    // the 17th is overdue. Stored times are never shifted.
    const la = await adminPage(browser, { timezoneId: 'America/Los_Angeles' });
    await la.page.goto(`${base}/admin/calendar/2027-03`);
    await la.page.waitForSelector('.cal-day');
    assert.equal(await la.page.getAttribute('.cal-day.is-today', 'data-day'), '2027-03-17');
    assert.ok((await chipClass(la.page, F.morning.id)).includes('is-overdue'));
    assert.ok(!(await chipClass(la.page, F.afternoon.id)).includes('is-overdue'), '15:30 in India is still to come');
    assert.deepEqual(await chipTitles(la.page, '2027-03-31'), ['Year-end call'], '23:30 on the 31st stays on the 31st');
    assert.match(await la.page.getAttribute(`.cal-chip[data-chip="${F.lastnight.id}"]`, 'title'), /^11:30 pm/);
    assert.deepEqual(la.errors, []);
    await la.ctx.close();

    // Phone width: dots instead of chips; tapping a day lists it below.
    const phone = await adminPage(browser, { width: 390, height: 844 });
    await phone.page.goto(`${base}/admin/calendar/2027-03`);
    await phone.page.waitForSelector('.cal-day');
    assert.ok(await phone.page.isHidden('.cal-day[data-day="2027-03-17"] .cal-chips'));
    assert.equal(await phone.page.locator('.cal-day[data-day="2027-03-17"] .cal-dots i').count(), 3);
    await phone.page.click('.cal-day[data-day="2027-03-31"]');
    await phone.page.waitForFunction(() => /Wednesday, 31 March/.test(document.querySelector('[data-el="side"] .cal-side-block:last-child').innerText));
    assert.match(await phone.page.locator('[data-el="side"] .cal-side-block:last-child').innerText(), /Year-end call/);
    const overflow = await phone.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, `no sideways scrolling (${overflow}px)`);
    assert.deepEqual(phone.errors, []);
    await phone.ctx.close();
  } finally {
    await browser.close();
  }
});

test('CAL03 the same follow-ups in the enquiry and in its chat, added from either side', async () => {
  if (!qa.browserExe) return;
  const conv = await c.api('POST', '/api/inbox/conversations', { token: rahul, body: { enquiryId: en.id, channel: 'email' } });
  assert.equal(conv.status, 200, JSON.stringify(conv.body));
  const browser = await qa.launchBrowser();
  const { ctx, page, errors } = await adminPage(browser);
  try {
    // Enquiry: the overview names what is due next (the earliest open one, here overdue).
    const open = (await c.api('GET', `/api/followups?enquiryId=${en.id}&status=open`, { token: admin })).body.followups
      .sort((a, b) => `${a.date} ${a.time || '99'}`.localeCompare(`${b.date} ${b.time || '99'}`));
    await page.goto(`${base}/admin/enquiries?enquiry=${en.id}`);
    await page.waitForSelector('#drawerNextFu .drawer-fu-what');
    assert.ok((await page.textContent('#drawerNextFu')).includes(open[0].title), `next is ${open[0].title}`);
    assert.ok(`${open[0].date} ${open[0].time}` < '2027-03-17 10:00', 'and it is overdue');
    assert.ok((await page.getAttribute('#drawerNextFu', 'class')).includes('is-late'));
    const tab = () => page.textContent('#drawerCrmTab');
    const before = Number((await tab()).match(/Follow-ups \((\d+)\)/)[1]);

    // Add from the enquiry: the visitor is fixed; "Tomorrow" is the 18th by the browser's clock.
    await page.click('#drawerNextFu [data-fu-new]');
    await page.waitForSelector('.fu-sheet .fu-visitor-card');
    assert.match(await page.textContent('.fu-sheet .fu-visitor-card'), /Calendar Pumps Pvt Ltd/);
    await page.fill('.fu-sheet [data-k="title"]', 'Ask for the PO number');
    await page.click('.fu-sheet [data-quick="1"]');
    assert.equal(await page.inputValue('.fu-sheet [data-k="date"]'), '2027-03-18');
    await page.click('.fu-sheet [data-act="save"]');
    await page.waitForSelector('.fu-sheet', { state: 'detached' });
    await page.waitForFunction((n) => new RegExp(`Follow-ups \\(${n}\\)`).test(document.getElementById('drawerCrmTab').textContent), before + 1);
    await page.click('#drawerCrmTab');
    const list = page.locator('#drawerFollowups');
    await list.getByText('Ask for the PO number').waitFor();

    // Tick it done in the list: it moves under "Show done", the tab count drops, the calendar agrees.
    const row = list.locator('.fu-item', { hasText: 'Ask for the PO number' });
    await row.locator('[data-fu-toggle]').click();
    await page.waitForFunction((n) => new RegExp(`Follow-ups \\(${n}\\)`).test(document.getElementById('drawerCrmTab').textContent), before);
    assert.match(await list.locator('[data-fu-done]').innerText(), /Show done/);
    const po = (await c.api('GET', `/api/followups?enquiryId=${en.id}&status=all&undated=1`, { token: admin })).body.followups.find((f) => f.title === 'Ask for the PO number');
    assert.deepEqual([po.status, po.date, po.conversation_id, po.assigned_to], ['completed', '2027-03-18', null, ids.rahul]);

    // The visitor's chat lists the same follow-ups, and one added there is the chat's and the visitor's.
    await page.goto(`${base}/admin/conversations/email/${conv.body.id}`);
    await page.waitForSelector('#lxDetailsToggle');
    if (await page.isHidden('#lxFollowups')) await page.click('#lxDetailsToggle');
    await page.waitForSelector('#lxFollowups .fu-section-head');
    await page.locator('#lxFollowups').getByText('Year-end call').waitFor();
    await page.click('#lxFollowups [data-fu-add]');
    await page.waitForSelector('.fu-sheet');
    await page.fill('.fu-sheet [data-k="title"]', 'Reply with the price list');
    await page.fill('.fu-sheet [data-k="date"]', '2027-03-22');
    await page.fill('.fu-sheet [data-k="time"]', '12:15');
    await page.click('.fu-sheet [data-act="save"]');
    await page.waitForSelector('.fu-sheet', { state: 'detached' });
    await page.locator('#lxFollowups').getByText('Reply with the price list').waitFor();
    const fromChat = (await c.api('GET', `/api/followups?enquiryId=${en.id}&status=all`, { token: admin })).body.followups.find((f) => f.title === 'Reply with the price list');
    assert.deepEqual([fromChat.conversation_id, fromChat.enquiry_id, fromChat.date, fromChat.time], [conv.body.id, en.id, '2027-03-22', '12:15']);

    // ... and the calendar shows it on the 22nd at 12:15.
    await page.goto(`${base}/admin/calendar/2027-03`);
    await page.waitForSelector(`.cal-chip[data-chip="${fromChat.id}"]`);
    assert.equal(await page.getAttribute(`.cal-chip[data-chip="${fromChat.id}"]`, 'title').then((t) => t.split(',')[0]), '12:15 pm');
    assert.equal(await page.$eval(`.cal-chip[data-chip="${fromChat.id}"]`, (el) => el.closest('.cal-day').dataset.day), '2027-03-22');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
  }
});

test('CAL04 phone app: due today on Home, the Follow-ups screen, adding without choosing a person', async () => {
  if (!qa.browserExe) return;
  const browser = await qa.launchBrowser();
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Kolkata', isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await page.clock.setFixedTime(NOW);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // Something later today for Rahul, so the Today group is there whatever the tests above changed.
  const evening = (await c.api('POST', '/api/followups', { token: admin, body: { title: 'Evening call to Kavita', date: '2027-03-17', time: '18:00', enquiry_id: en.id } })).body.followup;
  assert.equal(evening.assigned_to, ids.rahul);
  const due = (await c.api('GET', '/api/followups?status=open&assignee=me', { token: rahul })).body.followups.filter((f) => f.date && f.date <= '2027-03-17');
  try {
    await page.goto(`${base}/app`);
    await page.fill('#loginIdentifier', 'rahul');
    await page.fill('#loginPassword', qa.SALES_PASSWORD);
    await page.click('#loginSubmitBtn');
    await page.waitForSelector('#homeScreenPane:not(.hidden)');

    // Home: overdue and today's open follow-ups for Rahul only (the admin's to-do is not his).
    await page.waitForSelector('#homeFollowups .fu-item');
    const home = await page.textContent('#homeFollowups');
    const shown = due.slice(0, 4);
    for (const f of shown) assert.ok(home.includes(f.title), `Home shows ${f.title}`);
    if (due.length > 4) assert.match(home, new RegExp(`${due.length - 4} more`));
    assert.equal((await page.textContent('#homeFollowupsCount')).trim(), String(due.length));
    assert.doesNotMatch(home, /Prepare the stall plan/, 'assigned to the admin');
    assert.doesNotMatch(home, /Shared the catalogue/, 'done');
    assert.doesNotMatch(home, /Year-end call/, 'not due yet');

    // See all: grouped by when, in order, with its own address.
    await page.click('#homeFollowupsAll');
    await page.waitForSelector('#followupsMount .fu-group');
    assert.equal(new URL(page.url()).pathname, '/app/followups');
    const groups = await page.$$eval('#followupsMount .fu-group-title', (els) => els.map((e) => e.firstChild.textContent.trim()));
    assert.deepEqual(groups.slice(0, 2), ['Overdue', 'Today']);
    assert.ok(groups.indexOf('Tomorrow') === -1 || groups.indexOf('Tomorrow') > groups.indexOf('Today'));
    const screen = await page.textContent('#followupsMount');
    assert.ok(screen.indexOf('Send the revised quote') < screen.indexOf('Year-end call'), 'sooner first');

    // Tick one done: it leaves To do and is under Done.
    const row = page.locator('#followupsMount .fu-item', { hasText: 'Year-end call' });
    await row.locator('[data-fu-toggle]').click();
    await page.waitForFunction(() => !document.getElementById('followupsMount').textContent.includes('Year-end call'));
    await page.click('#followupsMount [data-tab="done"]');
    await page.locator('#followupsMount').getByText('Year-end call').waitFor();
    assert.equal((await get(F.lastnight.id)).status, 'completed');
    await page.click('#followupsMount [data-tab="open"]');

    // Add: there is no "Assigned to" choice for a salesperson; it is theirs.
    await page.click('#followupsMount [data-fu-new]');
    await page.waitForSelector('.fu-sheet');
    assert.equal(await page.locator('.fu-sheet [data-k="assigned_to"]').count(), 0);
    await page.fill('.fu-sheet [data-k="title"]', 'Carry samples to Calendar Pumps');
    await page.click('.fu-sheet [data-quick="0"]');
    await page.click('.fu-sheet [data-act="save"]');
    await page.waitForSelector('.fu-sheet', { state: 'detached' });
    await page.locator('#followupsMount').getByText('Carry samples to Calendar Pumps').waitFor();
    const mine = (await c.api('GET', '/api/followups?from=2027-03-17&to=2027-03-17&status=all', { token: admin })).body.followups.find((f) => f.title === 'Carry samples to Calendar Pumps');
    assert.deepEqual([mine.assigned_to, mine.user_id, mine.date, mine.all_day, mine.enquiry_id], [ids.rahul, ids.rahul, '2027-03-17', true, null]);

    // Refresh keeps the screen.
    await page.reload();
    await page.waitForSelector('#followupsMount .fu-group');
    assert.equal(new URL(page.url()).pathname, '/app/followups');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
  }
});

test('CAL04b phone app Calendar tab: my follow-ups by day, months in the address, adding from a day', async () => {
  if (!qa.browserExe) return;
  const browser = await qa.launchBrowser();
  const { ctx, page, errors } = await phonePage(browser);
  const mine = async (from, to) => (await c.api('GET', `/api/followups?from=${from}&to=${to}&status=all`, { token: rahul })).body.followups.filter((f) => f.status !== 'cancelled');
  const side = () => page.innerText('#calendarMount [data-el="side"]');
  const lit = () => page.evaluate(() => [...document.querySelectorAll('.pwa-nav-btn.active')].map((b) => b.dataset.tab).join(','));
  try {
    await page.click('.pwa-nav-btn[data-tab="calendar"]');
    await page.waitForSelector('#calendarMount .cal-day');
    await page.waitForSelector('#calendarMount .cal-main:not(.is-loading)');
    assert.equal(new URL(page.url()).pathname, '/app/calendar');
    assert.equal(await lit(), 'calendar');
    assert.equal((await page.textContent('#calendarMount .cal-month')).trim(), 'March 2027');
    // A salesperson sees their own: no "whose follow-ups" choice, and not the admin's to-do.
    assert.equal(await page.locator('#calendarMount [data-cal="person"]').count(), 0);
    const today = await mine('2027-03-17', '2027-03-17');
    assert.ok(today.length >= 2, 'Rahul has follow-ups today');
    assert.equal(await page.locator('.cal-day[data-day="2027-03-17"] .cal-dots i').count(), Math.min(today.length, 4), 'one dot each');
    assert.equal(await page.getAttribute('.cal-day[data-day="2027-03-17"]', 'aria-selected'), 'true', 'today is chosen');
    for (const f of today) assert.ok((await side()).includes(f.title), `today lists ${f.title}`);
    assert.doesNotMatch(await side(), /Prepare the stall plan/, "the admin's to-do is not his");
    // Tapping another day lists that day.
    const tenth = await mine('2027-03-10', '2027-03-10');
    await page.click('.cal-day[data-day="2027-03-10"]');
    await page.waitForSelector('.cal-day[data-day="2027-03-10"][aria-selected="true"]');
    for (const f of tenth) assert.ok((await side()).includes(f.title), `the 10th lists ${f.title}`);
    if (!tenth.length) assert.match(await side(), /Nothing planned for this day/);
    // Next month: in the address, and a refresh stays on it.
    await page.click('#calendarMount [data-cal="next"]');
    await page.waitForFunction(() => document.querySelector('#calendarMount .cal-month').textContent.trim() === 'April 2027');
    assert.equal(new URL(page.url()).pathname, '/app/calendar/2027-04');
    await page.reload();
    await page.waitForSelector('#calendarMount .cal-day[data-day="2027-04-01"]');
    assert.equal((await page.textContent('#calendarMount .cal-month')).trim(), 'April 2027');
    assert.equal(await lit(), 'calendar');
    assert.equal(await page.locator('.cal-day[data-day="2027-04-01"] .cal-dots i').count(), Math.min((await mine('2027-04-01', '2027-04-01')).length, 4), "the admin's April review is not his");
    // Away and back keeps the month; Today goes back to this month and its plain address.
    await page.click('.pwa-nav-btn[data-tab="home"]');
    await page.click('.pwa-nav-btn[data-tab="calendar"]');
    await page.waitForFunction(() => window.location.pathname === '/app/calendar/2027-04');
    await page.click('#calendarMount [data-cal="today"]');
    await page.waitForFunction(() => document.querySelector('#calendarMount .cal-month').textContent.trim() === 'March 2027');
    assert.equal(new URL(page.url()).pathname, '/app/calendar');
    // New follow-up on the chosen day: no person to choose, it is his.
    await page.click('.cal-day[data-day="2027-03-19"]');
    await page.click('#calendarMount [data-cal="new"]');
    await page.waitForSelector('.fu-sheet');
    assert.equal(await page.locator('.fu-sheet [data-k="assigned_to"]').count(), 0);
    await page.fill('.fu-sheet [data-k="title"]', 'Calendar tab call to Kavita');
    await page.click('.fu-sheet [data-act="save"]');
    await page.waitForSelector('.fu-sheet', { state: 'detached' });
    await page.waitForFunction(() => /Calendar tab call to Kavita/.test(document.querySelector('#calendarMount [data-el="side"]').innerText));
    const made = (await mine('2027-03-19', '2027-03-19')).find((f) => f.title === 'Calendar tab call to Kavita');
    assert.ok(made, 'saved on the 19th');
    assert.equal(made.assigned_to, ids.rahul);
    assert.ok(await page.locator('.cal-day[data-day="2027-03-19"] .cal-dots i').count() >= 1, 'a dot on the 19th');
    // Agenda lists the month by day.
    await page.click('#calendarMount [data-mode="agenda"]');
    await page.waitForSelector('#calendarMount .cal-agenda');
    assert.match(await page.innerText('#calendarMount .cal-agenda'), /Calendar tab call to Kavita/);
    await page.click('#calendarMount [data-mode="month"]');
    // Home's "See all" list belongs with the Calendar tab.
    await page.click('.pwa-nav-btn[data-tab="home"]');
    await page.click('#homeFollowupsAll');
    await page.waitForSelector('#followupsMount .fu-group');
    assert.equal(await lit(), 'calendar');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 0, 'no sideways scroll');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
  }
});

test('CAL05 phone Home: a follow-up that came in later opens from Home, and an edit starts from the latest copy', async () => {
  if (!qa.browserExe) return;
  // Overdue and older than the others, so they are the first rows on Home.
  const a = await addFu({ title: 'Home row A', date: '2027-03-02', time: '09:00', assigned_to: ids.rahul });
  let b = null;
  const browser = await qa.launchBrowser();
  const { ctx, page, errors } = await phonePage(browser);
  try {
    const home = page.locator('#homeFollowups');
    await home.getByText('Home row A').waitFor();
    // Meanwhile B is added for Rahul and A is renamed (by the admin, or on another phone).
    b = await addFu({ title: 'Home row B', date: '2027-03-01', time: '09:00', assigned_to: ids.rahul });
    assert.equal((await c.api('PATCH', `/api/followups/${a.id}`, { token: admin, body: { title: 'Home row A, renamed' } })).status, 200);
    // Home is drawn again when it shows again.
    await page.click('.pwa-nav-btn[data-tab="history"]');
    await page.click('.pwa-nav-btn[data-tab="home"]');
    await home.getByText('Home row B').waitFor();
    await home.getByText('Home row A, renamed').waitFor();

    await home.locator('.fu-item', { hasText: 'Home row B' }).locator('[data-fu-open]').click();
    await page.waitForSelector('.fu-sheet', { timeout: 5000 });
    assert.equal(await page.inputValue('.fu-sheet [data-k="title"]'), 'Home row B');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.fu-sheet', { state: 'detached' });
    await home.locator('.fu-item', { hasText: 'Home row A' }).locator('[data-fu-open]').click();
    await page.waitForSelector('.fu-sheet', { timeout: 5000 });
    assert.equal(await page.inputValue('.fu-sheet [data-k="title"]'), 'Home row A, renamed', 'not the copy Home first showed');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.fu-sheet', { state: 'detached' });

    // B is ticked off from Home, and Home loads again.
    await home.locator('.fu-item', { hasText: 'Home row B' }).locator('[data-fu-toggle]').click();
    await page.waitForFunction(() => !document.getElementById('homeFollowups').textContent.includes('Home row B'), null, { timeout: 5000 });
    assert.equal((await get(b.id)).status, 'completed');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
    await removeFu(a, b);
  }
});

test('CAL06 a salesperson saves a follow-up given to them on another salesperson\'s visitor', async () => {
  if (!qa.browserExe) return;
  const priya = await c.rep('priya');
  const r = await c.api('POST', '/api/enquiries', {
    token: priya,
    body: { exhibition_id: await qa.firstActiveExhibitionFor(c, priya), company_name: 'Meena Valves', contact_name: 'Meena Iyer', mobile: qa.uniqueMobile(), products: [{ product_id: 1 }] },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const theirs = r.body.enquiry;
  // The admin gives Rahul a demo on Priya's visitor.
  const demo = await addFu({ title: 'Demo for Meena', date: '2027-03-18', time: '11:00', followup_type: 'demo', enquiry_id: theirs.id, assigned_to: ids.rahul });
  const browser = await qa.launchBrowser();
  const { ctx, page, errors } = await phonePage(browser);
  try {
    await page.click('#homeFollowupsAll');
    await page.locator('#followupsMount .fu-item', { hasText: 'Demo for Meena' }).locator('[data-fu-open]').click();
    await page.waitForSelector('.fu-sheet');
    await page.click('.fu-sheet [data-status="completed"]');
    await page.fill('.fu-sheet [data-k="outcome"]', 'Showed the valve range');
    const sent = page.waitForRequest((req) => req.method() === 'PATCH' && req.url().endsWith(`/api/followups/${demo.id}`));
    await page.click('.fu-sheet [data-act="save"]');
    const body = (await sent).postDataJSON();
    assert.ok(!('enquiry_id' in body) && !('conversation_id' in body), `the visitor wasn't changed, so it isn't sent: ${JSON.stringify(body)}`);
    await page.waitForSelector('.fu-sheet', { state: 'detached', timeout: 5000 });
    const saved = await get(demo.id);
    assert.deepEqual([saved.status, saved.outcome, saved.enquiry_id, saved.assigned_to], ['completed', 'Showed the valve range', theirs.id, ids.rahul]);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
    await removeFu(demo);
  }
});

test('CAL07 calendar keys: moving into another month keeps the focus, however slow the loading', async () => {
  if (!qa.browserExe) return;
  const browser = await qa.launchBrowser();
  const { ctx, page, errors } = await adminPage(browser);
  try {
    await page.goto(`${base}/admin/calendar/2027-03`);
    await page.waitForSelector('.cal-day');
    await loaded(page);
    // From now on each month takes most of a second to load.
    await page.route(/\/api\/followups\?/, async (route) => { await new Promise((r) => setTimeout(r, 800)); await route.continue(); });
    const focused = () => page.evaluate(() => ({ day: document.activeElement?.dataset?.day || null, inGrid: Boolean(document.activeElement?.closest('.cal-grid')) }));

    await page.focus('.cal-day[data-day="2027-03-31"]');
    await page.keyboard.press('ArrowRight');
    await loaded(page);
    assert.equal(await monthShown(page), 'April 2027');
    assert.deepEqual(await focused(), { day: '2027-04-01', inGrid: true });

    // Keys pressed while the next month loads count from where they got to, not from the old grid.
    await page.keyboard.press('PageDown'); // 1 May
    await page.keyboard.press('ArrowDown'); // 8 May
    await loaded(page);
    assert.equal(await monthShown(page), 'May 2027');
    assert.deepEqual(await focused(), { day: '2027-05-08', inGrid: true });
    await page.keyboard.press('PageUp'); // 8 April: not in May's grid, so it is focused once April is drawn
    await page.keyboard.press('ArrowRight'); // 9 April
    await loaded(page);
    assert.equal(await monthShown(page), 'April 2027');
    assert.deepEqual(await focused(), { day: '2027-04-09', inGrid: true });
    assert.equal(await page.getAttribute('.cal-day.is-selected', 'data-day'), '2027-04-09');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
  }
});

test('CAL08 "Whose follow-ups" never says Everyone while the calendar shows one person', async () => {
  if (!qa.browserExe) return;
  const browser = await qa.launchBrowser();
  const { ctx, page, errors } = await adminPage(browser);
  const stallPlanShown = () => page.waitForFunction(() => [...document.querySelectorAll('.cal-chip-title')].some((e) => e.textContent.includes('Prepare the stall plan')), null, { timeout: 5000 });
  try {
    // A choice kept on this computer that can't be chosen any more (someone gone, or another admin's).
    await page.evaluate(() => localStorage.setItem('lisco_calendar_person', '987654'));
    await page.goto(`${base}/admin/calendar/2027-03`);
    await peopleListed(page);
    await stallPlanShown(); // the admin's own to-do: everyone's follow-ups show
    assert.equal(await page.inputValue('[data-cal="person"]'), '');
    assert.equal(await page.evaluate(() => localStorage.getItem('lisco_calendar_person')), null);

    // The list of people fails to load: a stored person is dropped, "Assigned to me" still shows.
    await page.route('**/api/followups/people', (route) => route.fulfill({ status: 500, json: { error: 'Server is busy' } }));
    await page.evaluate((id) => localStorage.setItem('lisco_calendar_person', String(id)), ids.rahul);
    await page.reload();
    await page.waitForSelector('.cal-day');
    await stallPlanShown();
    assert.equal(await page.inputValue('[data-cal="person"]'), '');
    await page.evaluate(() => localStorage.setItem('lisco_calendar_person', 'me'));
    await page.reload();
    await page.waitForSelector('.cal-day');
    await loaded(page);
    assert.equal(await page.inputValue('[data-cal="person"]'), 'me');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
  }
});

test('CAL09 the editor\'s Open asks before throwing away what was typed', async () => {
  if (!qa.browserExe) return;
  const browser = await qa.launchBrowser();
  const { ctx, page, errors } = await adminPage(browser);
  try {
    await page.goto(`${base}/admin/calendar/2027-03`);
    await page.click(`.cal-chip[data-chip="${F.morning.id}"]`);
    await page.waitForSelector('.fu-sheet [data-act="open-visitor"]');
    await page.fill('.fu-sheet [data-k="title"]', 'Send the revised quote by noon');
    await page.click('.fu-sheet [data-act="open-visitor"]');
    await page.waitForSelector('.unsaved-layer', { timeout: 5000 });
    await page.click('.unsaved-layer [data-keep]');
    await page.waitForSelector('.unsaved-layer', { state: 'detached' });
    assert.equal(await page.inputValue('.fu-sheet [data-k="title"]'), 'Send the revised quote by noon', 'keep editing keeps it');
    assert.equal(await page.locator('#drawerBackdrop.open').count(), 0);
    await page.click('.fu-sheet [data-act="open-visitor"]');
    await page.waitForSelector('.unsaved-layer');
    await page.click('.unsaved-layer [data-leave]');
    await page.waitForSelector('.fu-sheet', { state: 'detached' });
    await page.waitForSelector('#drawerBackdrop.open');
    await page.waitForFunction((code) => document.getElementById('drawerTitle').textContent.includes(code), en.enquiry_code);
    assert.equal((await get(F.morning.id)).title, 'Send the revised quote', 'nothing was saved');

    // Nothing typed: Open goes straight there.
    await page.goto(`${base}/admin/calendar/2027-03`);
    await page.click(`.cal-chip[data-chip="${F.morning.id}"]`);
    await page.click('.fu-sheet [data-act="open-visitor"]');
    await page.waitForSelector('#drawerBackdrop.open');
    assert.equal(await page.locator('.unsaved-layer').count(), 0);
    assert.equal(await page.locator('.fu-sheet').count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
  }
});

test('CAL10 a double click opens one editor and leaves it alone', async () => {
  if (!qa.browserExe) return;
  // One on a Monday, away from the pop-up (the second click lands on its backdrop), and one in the
  // middle of the week, under it (the second click lands on its buttons).
  const left = await addFu({ title: 'Double click, Monday', date: '2027-03-08', time: '10:00', assigned_to: ids.admin });
  const middle = await addFu({ title: 'Double click, Wednesday', date: '2027-03-10', time: '10:00', assigned_to: ids.admin });
  const browser = await qa.launchBrowser();
  const { ctx, page, errors } = await adminPage(browser);
  const sheetState = () => page.evaluate(() => ({
    sheets: document.querySelectorAll('.fu-sheet').length,
    canSave: document.querySelector('.fu-sheet [data-act="save"]') ? !document.querySelector('.fu-sheet [data-act="save"]').disabled : null,
    type: document.querySelector('.fu-sheet [data-type][aria-checked="true"]')?.dataset.type || null,
    date: document.querySelector('.fu-sheet [data-k="date"]')?.value || null,
  }));
  try {
    await page.goto(`${base}/admin/calendar/2027-03`);
    for (const f of [left, middle]) {
      await page.dblclick(`.cal-chip[data-chip="${f.id}"]`);
      await page.waitForSelector('.fu-sheet', { timeout: 5000 });
      await page.waitForTimeout(400);
      assert.deepEqual(await sheetState(), { sheets: 1, canSave: false, type: 'call', date: f.date }, f.title);
      await page.keyboard.press('Escape');
      await page.waitForSelector('.fu-sheet', { state: 'detached' });
    }

    // The enquiry's "Add follow-up" double-clicked while the list of people is still loading.
    await page.route('**/api/followups/people', async (route) => { await new Promise((r) => setTimeout(r, 700)); await route.continue(); });
    await page.goto(`${base}/admin/enquiries?enquiry=${en.id}`);
    await page.waitForSelector('#drawerNextFu [data-fu-new]');
    await page.dblclick('#drawerNextFu [data-fu-new]');
    await page.waitForSelector('.fu-sheet');
    await page.waitForTimeout(1200);
    assert.equal(await page.locator('.fu-sheet').count(), 1, 'one editor, not two');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
    await removeFu(left, middle);
  }
});

test('CAL11 Esc in the visitor search closes its list, not the editor', async () => {
  if (!qa.browserExe) return;
  const browser = await qa.launchBrowser();
  const { ctx, page, errors } = await adminPage(browser);
  try {
    await page.goto(`${base}/admin/calendar/2027-03`);
    await page.click('[data-cal="new"]');
    await page.waitForSelector('.fu-sheet');
    await page.fill('.fu-sheet [data-k="title"]', 'Call about the stall');
    const search = page.locator('.fu-sheet [data-el="vsearch"]');
    await search.fill('Kavi');
    await page.waitForSelector('.fu-sheet .fu-vresult');
    const openSays = await search.getAttribute('aria-expanded');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.fu-sheet [data-el="vresults"].hidden', { state: 'attached', timeout: 5000 });
    await page.waitForTimeout(400); // a search on its way must not open the list again
    assert.equal(await page.locator('.unsaved-layer').count(), 0, 'nothing to ask: only the list closed');
    assert.equal(await page.locator('.fu-sheet [data-el="vresults"].hidden').count(), 1);
    assert.equal(await search.getAttribute('aria-expanded'), 'false');
    assert.equal(await search.inputValue(), 'Kavi', 'what was typed stays');
    assert.equal(await page.inputValue('.fu-sheet [data-k="title"]'), 'Call about the stall');
    assert.equal(openSays, 'true', 'the box says its list is open');

    // An open dropdown in the editor closes on Esc the same way.
    await page.click('.fu-sheet [data-k="assigned_to"]');
    await page.waitForSelector('.lx-dd');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.lx-dd', { state: 'detached', timeout: 5000 });
    assert.equal(await page.locator('.unsaved-layer').count(), 0);
    assert.equal(await page.locator('.fu-sheet').count(), 1);

    // With the list closed, Esc is for the editor again, and asks because a title was typed.
    await page.keyboard.press('Escape');
    await page.waitForSelector('.unsaved-layer');
    await page.click('.unsaved-layer [data-leave]');
    await page.waitForSelector('.fu-sheet', { state: 'detached' });
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
  }
});

test('CAL12 "Added by … on" is the day in India, whatever the viewer\'s clock says', async () => {
  if (!qa.browserExe || process.env.QA_BASE_URL) return; // sets the time it was added in the test database
  const late = await addFu({ title: 'Added at 2 am', date: '2027-03-20', time: '10:00', assigned_to: ids.admin });
  // 20:30 on the 16th in UTC, as stored, is 02:00 on the 17th in India (13:30 on the 16th in Los
  // Angeles): it was added on the 17th, also for a browser set to Los Angeles.
  await require('../../server/db').run('UPDATE enquiry_followups SET created_at = ? WHERE id = ?', ['2027-03-16 20:30:00', late.id]);
  const browser = await qa.launchBrowser();
  try {
    for (const [timezoneId, day] of [['Asia/Kolkata', 'Wed, 17 Mar'], ['America/Los_Angeles', 'Wed, 17 Mar']]) {
      const { ctx, page, errors } = await adminPage(browser, { timezoneId });
      await page.goto(`${base}/admin/calendar/2027-03`);
      await page.click(`.cal-chip[data-chip="${late.id}"]`);
      await page.waitForSelector('.fu-sheet .docs-sub');
      assert.match(await page.textContent('.fu-sheet .docs-sub'), new RegExp(`^Added by .+ on ${day}$`), timezoneId);
      assert.deepEqual(errors, []);
      await ctx.close();
    }
  } finally {
    await browser.close();
    await removeFu(late);
  }
});

test('CAL13 someone switched off: their open follow-ups stay theirs and can be found; new ones never go to them', async () => {
  // Switching a salesperson off hands their chats back to Unassigned, which switching on again does
  // not undo: only on the test's own database.
  if (!qa.browserExe || process.env.QA_BASE_URL) return;
  const arjun = await c.rep('arjun');
  const him = (await c.api('GET', '/api/auth/me', { token: arjun })).body.user;
  const r = await c.api('POST', '/api/enquiries', {
    token: arjun,
    body: { exhibition_id: await qa.firstActiveExhibitionFor(c, arjun), company_name: 'Handover Motors', contact_name: 'Sanjay Kulkarni', mobile: qa.uniqueMobile(), products: [{ product_id: 1 }] },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const handOver = await addFu({ title: 'Hand-over call', date: '2027-03-24', time: '12:00', enquiry_id: r.body.enquiry.id, assigned_to: him.id });
  const toggle = () => c.api('PATCH', `/api/salespeople/${him.id}/toggle`, { token: admin });
  assert.equal((await toggle()).body.is_active, 0, 'switched off');
  let added = null;
  const browser = await qa.launchBrowser();
  const { ctx, page, errors } = await adminPage(browser);
  try {
    // "Whose follow-ups": he is still there, after the active people, marked inactive.
    await page.goto(`${base}/admin/calendar/2027-03`);
    await page.waitForFunction((id) => [...(document.querySelector('[data-cal="person"]')?.options || [])].some((o) => o.value === String(id)), him.id);
    const names = await page.$$eval('[data-cal="person"] option', (els) => els.map((o) => o.textContent.trim()));
    const at = names.indexOf(`${him.name} (inactive)`);
    assert.ok(at > 2, names.join(' | '));
    assert.ok(names.slice(2, at).every((n) => !n.endsWith('(inactive)')), names.join(' | '));
    await page.selectOption('[data-cal="person"]', String(him.id));
    await page.waitForSelector(`.cal-chip[data-chip="${handOver.id}"]`);

    // A new follow-up while his calendar shows is the admin's: he can't be chosen, not even by
    // choosing his visitor.
    const assignee = '.fu-sheet [data-k="assigned_to"]';
    await page.click('[data-cal="new"]');
    await page.waitForSelector('.fu-sheet');
    assert.equal(await page.inputValue(assignee), String(ids.admin));
    assert.equal(await page.locator(`${assignee} option[value="${him.id}"]`).count(), 0);
    await page.fill('.fu-sheet [data-k="title"]', 'Call Sanjay about the motors');
    await page.fill('.fu-sheet [data-el="vsearch"]', 'Handover Motors');
    await page.click('.fu-sheet .fu-vresult');
    assert.equal(await page.inputValue(assignee), String(ids.admin));
    const madeReq = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/api/followups'));
    await page.click('.fu-sheet [data-act="save"]');
    added = (await (await madeReq).json()).followup;
    assert.equal(added.assigned_to, ids.admin);

    // His own follow-up still says him, marked inactive, and a change saved by the admin keeps it his.
    await page.click(`.cal-chip[data-chip="${handOver.id}"]`);
    await page.waitForSelector('.fu-sheet');
    assert.equal(await page.inputValue(assignee), String(him.id));
    assert.equal(await page.$eval(assignee, (s) => s.selectedOptions[0].textContent.trim()), `${him.name} (inactive)`);
    await page.click('.fu-sheet [data-status="completed"]');
    await page.click('.fu-sheet [data-act="save"]');
    await page.waitForSelector('.fu-sheet', { state: 'detached', timeout: 5000 });
    const saved = await get(handOver.id);
    assert.deepEqual([saved.status, saved.assigned_to], ['completed', him.id]);

    // Nothing of his is open now: he leaves the list, and the calendar goes back to everyone's.
    await page.reload();
    await peopleListed(page);
    await page.waitForFunction(() => [...document.querySelectorAll('.cal-chip-title')].some((e) => e.textContent.includes('Prepare the stall plan')), null, { timeout: 5000 });
    assert.equal(await page.inputValue('[data-cal="person"]'), '');
    assert.equal(await page.locator(`[data-cal="person"] option[value="${him.id}"]`).count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
    await toggle(); // on again
    await removeFu(handOver, added);
  }
});

test('CAL14 very many follow-ups: the latest overdue show first, and the calendar says when not all fit', async () => {
  if (!qa.browserExe || process.env.QA_BASE_URL) return; // fills the test database in bulk
  const db = require('../../server/db');
  const neha = await c.rep('neha');
  const her = (await c.api('GET', '/api/auth/me', { token: neha })).body.user;
  // 201 overdue for Neha, one a day back from 16 March: one more than the overdue list asks for.
  const dayBack = (n) => new Date(Date.UTC(2027, 2, 16 - n)).toISOString().slice(0, 10);
  const late = [];
  for (let i = 0; i < 201; i += 1) late.push(await addFu({ title: `Late call ${dayBack(i)}`, date: dayBack(i), time: '09:00', assigned_to: her.id }));
  const browser = await qa.launchBrowser();
  const { ctx, page, errors } = await adminPage(browser);
  try {
    const asked = [];
    page.on('request', (req) => { if (req.url().includes('/api/followups?')) asked.push(new URL(req.url()).searchParams); });
    await page.evaluate((id) => localStorage.setItem('lisco_calendar_person', String(id)), her.id);
    await page.goto(`${base}/admin/calendar/2027-03`);
    await page.waitForSelector('.cal-side-late');
    await loaded(page);
    const box = page.locator('.cal-side-late');
    assert.equal((await box.locator('.cal-side-label b').innerText()).trim(), '200+');
    assert.deepEqual(await box.locator('.fu-title').allInnerTexts(), ['Late call 2027-03-16', 'Late call 2027-03-15', 'Late call 2027-03-14'], 'the latest first');
    assert.equal((await box.locator('[data-late-more]').innerText()).trim(), 'Show 197 more');
    assert.match(await box.innerText(), /Showing the latest 200/);
    assert.ok(asked.some((p) => p.get('status') === 'open' && p.get('order') === 'desc'));
    assert.ok(await page.isHidden('[data-el="notice"]'), 'the month itself fits');

    // A day with more follow-ups than the calendar takes at once (1000).
    const now = '2027-03-01 08:00:00';
    for (let i = 0; i < 1001; i += 1) {
      await db.run(`INSERT INTO enquiry_followups (user_id, assigned_to, followup_type, title, scheduled_at, all_day, outcome, notes, status, created_at, updated_at)
        VALUES (?, ?, 'call', ?, '2027-03-29 10:00:00', 0, '', '', 'pending', ?, ?)`, [ids.admin, her.id, `Busy day ${i}`, now, now]);
    }
    await page.reload();
    await page.waitForSelector('[data-el="notice"]:not(.hidden)', { timeout: 5000 });
    assert.equal((await page.innerText('[data-el="notice"]')).trim(), 'There are too many follow-ups to show them all here.');
    await page.selectOption('[data-cal="person"]', '');
    await page.waitForFunction(() => /Choose a person to see all of theirs\.$/.test(document.querySelector('[data-el="notice"]').textContent));

    // Her phone's Follow-ups list holds 1000 at most, and says when that is not all of them.
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Kolkata', isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    try {
      const p2 = await phone.newPage();
      await p2.clock.setFixedTime(NOW);
      await p2.goto(`${base}/app`);
      await p2.fill('#loginIdentifier', 'neha');
      await p2.fill('#loginPassword', qa.SALES_PASSWORD);
      await p2.click('#loginSubmitBtn');
      await p2.waitForSelector('#homeScreenPane:not(.hidden)');
      await p2.goto(`${base}/app/followups`);
      await p2.waitForSelector('#followupsMount .fu-cut-note', { timeout: 20000 });
      assert.match(await p2.innerText('#followupsMount .fu-cut-note'), /Not all your follow-ups fit here/);
    } finally {
      await phone.close();
    }
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
    await db.run("DELETE FROM enquiry_followups WHERE title LIKE 'Busy day %'");
    await removeFu(...late);
  }
});

test('CAL15 when follow-ups can\'t be loaded, the calendar still shows, says so plainly, and Try again loads them', async () => {
  if (!qa.browserExe) return;
  const browser = await qa.launchBrowser();
  const { ctx, page, errors } = await adminPage(browser);
  try {
    // An older server without the follow-ups API answers 404 "Not found" to the calendar's lists.
    let fail = true;
    await page.route((url) => url.pathname === '/api/followups', (route) => (fail
      ? route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"Not found"}' })
      : route.continue()));
    await page.goto(`${base}/admin/calendar/2027-03`);
    await page.waitForSelector('[data-el="notice"].is-error:not(.hidden)');
    await loaded(page);

    // The month is still drawn, and nothing says "Not found".
    assert.equal(await page.locator('.cal-day').count(), 35, 'the month grid is still there');
    assert.equal((await page.textContent('[data-el="month"]')).trim(), 'March 2027');
    const notice = (await page.innerText('[data-el="notice"]')).trim();
    assert.match(notice, /Follow-ups couldn't be loaded, so none are shown\./);
    assert.match(notice, /Try again/);
    for (const where of ['[data-el="notice"]', '[data-el="main"]', '[data-el="side"]']) {
      assert.doesNotMatch(await page.innerText(where), /Not found/, `${where} shows no server text`);
    }
    assert.match(await page.innerText('[data-el="side"]'), /This day's follow-ups couldn't be loaded\./);
    assert.doesNotMatch(await page.innerText('[data-el="side"]'), /Nothing planned/, 'an unloaded day is not called empty');

    // The list view says nothing misleading either.
    await page.click('[data-mode="agenda"]');
    assert.doesNotMatch(await page.innerText('[data-el="main"]'), /Nothing planned/);
    assert.match(await page.innerText('[data-el="main"]'), /show here once they load/);
    await page.click('[data-mode="month"]');

    // Try again: the follow-ups arrive and the notice goes away.
    fail = false;
    await page.click('[data-el="notice"] [data-cal="retry"]');
    await page.waitForSelector('[data-el="notice"].hidden', { state: 'attached' });
    await loaded(page);
    assert.ok(await page.locator('.cal-chip').count() > 0, 'the follow-ups are on the calendar again');
    assert.doesNotMatch(await page.innerText('[data-el="side"]'), /couldn't be loaded/);

    // Offline: the notice says so, and coming back online loads by itself.
    await ctx.setOffline(true);
    await page.click('[data-cal="next"]');
    await page.waitForSelector('[data-el="notice"].is-error:not(.hidden)');
    assert.match(await page.innerText('[data-el="notice"]'), /You're offline, so follow-ups can't be shown\./);
    await ctx.setOffline(false);
    await page.waitForSelector('[data-el="notice"].hidden', { state: 'attached' });
    assert.equal((await page.textContent('[data-el="month"]')).trim(), 'April 2027');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
  }
});

test('CAL16 the phone app\'s follow-ups say plainly when they can\'t be loaded, with Try again', async () => {
  if (!qa.browserExe) return;
  const browser = await qa.launchBrowser();
  // The stall app's service worker would hide the app's own requests from page.route.
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Kolkata', isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  await page.clock.setFixedTime(NOW);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.goto(`${base}/app`);
    await page.fill('#loginIdentifier', 'rahul');
    await page.fill('#loginPassword', qa.SALES_PASSWORD);
    await page.click('#loginSubmitBtn');
    await page.waitForSelector('#homeScreenPane:not(.hidden)');
    let fail = true;
    await page.route((url) => url.pathname === '/api/followups', (route) => (fail
      ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Something went wrong"}' })
      : route.continue()));
    // Home's "due" block.
    await page.reload();
    await page.waitForSelector('#homeFollowups .fu-load-fail');
    assert.match(await page.innerText('#homeFollowups'), /Follow-ups couldn't be loaded, so none are shown\./);
    assert.doesNotMatch(await page.innerText('#homeFollowups'), /Something went wrong/);
    fail = false;
    await page.click('#homeFollowups [data-fu-retry]');
    await page.waitForFunction(() => !document.querySelector('#homeFollowups .fu-load-fail'));

    // The Follow-ups screen.
    fail = true;
    await page.goto(`${base}/app/followups`);
    await page.waitForSelector('#followupsMount .fu-load-fail');
    assert.match(await page.innerText('#followupsMount'), /couldn't be loaded/);
    fail = false;
    await page.click('#followupsMount [data-fu-retry]');
    await page.waitForFunction(() => !document.querySelector('#followupsMount .fu-load-fail'));
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
  }
});

// The stall app signed in as `user`, the service worker kept out so page.route sees every request.
async function phoneOnly(browser, user = 'rahul') {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Kolkata', isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  await page.clock.setFixedTime(NOW);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/app`);
  await page.fill('#loginIdentifier', user);
  await page.fill('#loginPassword', qa.SALES_PASSWORD);
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
  return { ctx, page, errors };
}
const isFollowupList = (url) => url.pathname === '/api/followups';

test('CAL17 the calendar\'s Try again says it is trying, takes one press, and leaves the keyboard on it or on the day', async () => {
  if (!qa.browserExe) return;
  const browser = await qa.launchBrowser();
  const { ctx, page, errors } = await adminPage(browser);
  try {
    const net = { fail: true, hold: null, asked: 0 };
    await page.route(isFollowupList, async (route) => {
      net.asked += 1;
      if (net.hold) await net.hold;
      if (net.fail) await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Something went wrong"}' });
      else await route.continue();
    });
    await page.goto(`${base}/admin/calendar/2027-03`);
    const retry = page.locator('[data-el="notice"] [data-cal="retry"]');
    await retry.waitFor();
    await loaded(page);
    await retry.focus();
    let release;
    net.hold = new Promise((r) => { release = r; });
    net.asked = 0;
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('[data-el="notice"] [data-cal="retry"]')?.textContent === 'Trying again…');
    assert.equal(await retry.getAttribute('aria-disabled'), 'true');
    assert.equal(await retry.isDisabled(), true, 'it shows it can\'t be pressed now');
    // More presses while it is trying start nothing more.
    await page.keyboard.press('Enter');
    await page.evaluate(() => document.querySelector('[data-el="notice"] [data-cal="retry"]').click());
    await page.waitForTimeout(200);
    assert.equal(net.asked, 2, 'one retry: the month and the overdue list, once each');
    net.hold = null;
    release();
    // It failed again: the keyboard is on the new Try again.
    await page.waitForFunction(() => document.querySelector('[data-el="notice"] [data-cal="retry"]')?.textContent === 'Try again');
    await loaded(page);
    assert.equal(await page.evaluate(() => document.activeElement?.matches('[data-el="notice"] [data-cal="retry"]')), true, 'still on Try again');
    // This time it works: the keyboard goes to the chosen day.
    net.fail = false;
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-el="notice"].hidden', { state: 'attached' });
    await loaded(page);
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.day), '2027-03-17');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
  }
});

test('CAL18 a sign-in that has ended: no Try again that can\'t work; the follow-ups say so and hand over to the app\'s sign-out', async () => {
  if (!qa.browserExe) return;
  const browser = await qa.launchBrowser();
  const ended = (route) => route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"Session has expired or been logged out"}' });
  try {
    // The admin calendar: the admin page is told at the first 401 and signs out at once (it gives
    // LiscoFollowups.init an onSessionEnded handler), the way the phone does, saying the server's words.
    const a = await adminPage(browser);
    try {
      await a.page.route(isFollowupList, ended);
      await a.page.goto(`${base}/admin/calendar/2027-03`);
      await a.page.waitForSelector('#adminLoginBtn', { state: 'visible' });
      assert.ok(await a.page.isHidden('#adminWorkspace'));
      assert.equal(await a.page.locator('[data-cal="retry"]:visible').count(), 0, 'no Try again that can\'t work');
      assert.equal(await a.page.evaluate(() => localStorage.getItem('leadpro_admin_token') || sessionStorage.getItem('leadpro_admin_token') || ''), '');
      await a.page.waitForFunction(() => /Session has expired or been logged out/.test(document.getElementById('toastContainer').textContent));
      assert.deepEqual(a.errors, []);
    } finally { await a.ctx.close(); }

    // The phone's Home: the app is told and signs out at once, the way it does for its own requests.
    const p = await phoneOnly(browser);
    try {
      await p.page.route(isFollowupList, ended);
      await p.page.reload();
      await p.page.waitForSelector('#loginSubmitBtn', { state: 'visible' });
      assert.ok(await p.page.isHidden('#homeScreenPane'));
      assert.equal(await p.page.locator('#homeFollowups [data-fu-retry]').count(), 0, 'no Try again that can\'t work');
      assert.equal(await p.page.evaluate(() => localStorage.getItem('leadpro_sales_token') || sessionStorage.getItem('leadpro_sales_token') || ''), '');
      assert.deepEqual(p.errors, []);
    } finally { await p.ctx.close(); }
  } finally {
    await browser.close();
  }
});

test('CAL19 phone: a list that fails hides the old counts, and Home and Follow-ups load again by themselves when the connection is back', async () => {
  if (!qa.browserExe) return;
  const browser = await qa.launchBrowser();
  const { ctx, page, errors } = await phoneOnly(browser);
  try {
    const badge = page.locator('#homeFollowupsCount');
    await page.waitForSelector('#homeFollowups .fu-item');
    await badge.waitFor();
    const due = (await badge.innerText()).trim();
    assert.match(due, /^\d+$/);
    await page.click('#homeFollowupsAll');
    const count = page.locator('#followupsMount [data-el="count"]');
    await page.waitForSelector('#followupsMount .fu-item');
    const todo = (await count.innerText()).trim();
    assert.match(todo, /^\d+$/);

    // Offline, Home can't load: no badge from before next to the failure.
    await ctx.setOffline(true);
    await page.click('.pwa-nav-btn[data-tab="home"]');
    await page.waitForSelector('#homeFollowups .fu-load-fail');
    assert.match(await page.innerText('#homeFollowups'), /You're offline, so follow-ups can't be shown\./);
    assert.ok(await badge.isHidden(), 'the old count is gone');
    // The connection comes back: Home loads by itself.
    await ctx.setOffline(false);
    await page.waitForSelector('#homeFollowups .fu-item');
    await badge.waitFor();
    assert.equal((await badge.innerText()).trim(), due);

    // The same on the Follow-ups screen, with its To do count.
    await ctx.setOffline(true);
    await page.click('#homeFollowupsAll');
    await page.waitForSelector('#followupsMount .fu-load-fail');
    assert.equal((await count.innerText()).trim(), '', 'no To do count next to a failed list');
    assert.ok(await badge.isHidden());
    await ctx.setOffline(false);
    await page.waitForSelector('#followupsMount .fu-item');
    assert.equal((await count.innerText()).trim(), todo);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
  }
});

test('CAL20 more than 1000 overdue: Home keeps the nearest, today\'s too, and both lists say some are left out', async () => {
  if (!qa.browserExe || process.env.QA_BASE_URL) return; // fills the test database in bulk
  const db = require('../../server/db');
  const priya = await c.rep('priya');
  const her = (await c.api('GET', '/api/auth/me', { token: priya })).body.user;
  const now = '2027-03-01 08:00:00';
  const add = (title, at) => db.run(`INSERT INTO enquiry_followups (user_id, assigned_to, followup_type, title, scheduled_at, all_day, outcome, notes, status, created_at, updated_at)
    VALUES (?, ?, 'call', ?, ?, 0, '', '', 'pending', ?, ?)`, [her.id, her.id, title, at, now, now]);
  // 1001 overdue, one a minute back from 09:00 on the 16th, and one due at 18:00 today.
  for (let i = 0; i < 1001; i += 1) {
    const t = new Date(Date.UTC(2027, 2, 16, 9, 0) - i * 60000).toISOString().slice(0, 16).replace('T', ' ');
    await add(`Overdue bulk ${i}`, `${t}:00`);
  }
  await add('Due this evening', '2027-03-17 18:00:00');
  const browser = await qa.launchBrowser();
  const { ctx, page, errors } = await phoneOnly(browser, 'priya');
  try {
    const home = page.locator('#homeFollowups');
    await home.locator('.fu-item').first().waitFor();
    assert.equal((await page.innerText('#homeFollowupsCount')).trim(), '1000+');
    // 1000 came: today's and the 999 latest overdue. Four show; of the rest one is today's.
    assert.equal((await home.locator('[data-fu-all]').innerText()).trim(), '996+ more, 995+ overdue');
    assert.equal((await home.locator('.fu-cut-note').innerText()).trim(), 'Not all overdue follow-ups fit here: the oldest are left out.');
    await page.click('#homeFollowupsAll');
    await page.waitForSelector('#followupsMount .fu-cut-note');
    // More are due than the list holds: it shows the nearest (today's too), so the oldest are left out.
    assert.equal((await page.innerText('#followupsMount .fu-cut-note')).trim(),
      'Not all your follow-ups fit here: the oldest overdue are left out, and so are any after today. Tick some off to see the rest.');
    assert.equal((await page.innerText('#followupsMount [data-el="count"]')).trim(), '1000+');
    assert.equal((await page.innerText('#homeFollowupsCount')).trim(), '1000+');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
    await db.run("DELETE FROM enquiry_followups WHERE title LIKE 'Overdue bulk %' OR title = 'Due this evening'");
  }
});

test('CAL21 Back takes the editor away with its listeners: none are left on the page', async () => {
  if (!qa.browserExe) return;
  const browser = await qa.launchBrowser();
  const { ctx, page, errors } = await adminPage(browser);
  try {
    // Counts the editor's own listeners on window and document (the ones that check its element).
    await page.addInitScript(() => {
      const live = new Set();
      const ids = new WeakMap();
      let n = 0;
      const id = (fn) => { if (!ids.has(fn)) ids.set(fn, n += 1); return ids.get(fn); };
      const ours = (t, type, fn) => ((t === window && (type === 'mousedown' || type === 'click')) || (t === document && type === 'keydown'))
        && typeof fn === 'function' && /secondClick|\.pop\(\) !== el/.test(String(fn));
      const key = (t, type, fn, o) => `${t === window ? 'w' : 'd'}:${type}:${Boolean(typeof o === 'boolean' ? o : o && o.capture)}:${id(fn)}`;
      const add = EventTarget.prototype.addEventListener;
      const remove = EventTarget.prototype.removeEventListener;
      EventTarget.prototype.addEventListener = function (type, fn, o) { if (ours(this, type, fn)) live.add(key(this, type, fn, o)); return add.call(this, type, fn, o); };
      EventTarget.prototype.removeEventListener = function (type, fn, o) { if (ours(this, type, fn)) live.delete(key(this, type, fn, o)); return remove.call(this, type, fn, o); };
      window.qaEditorListeners = () => live.size;
    });
    await page.goto(`${base}/admin/enquiries`);
    await page.waitForSelector('#view-enquiries:not(.hidden)');
    for (let i = 0; i < 3; i += 1) {
      await page.click('.side-link[data-view="calendar"]');
      await page.waitForSelector('.cal-day');
      await loaded(page);
      await page.click('[data-cal="new"]');
      await page.waitForSelector('.fu-sheet [data-k="title"]');
      assert.equal(await page.evaluate(() => window.qaEditorListeners()), 3, 'the open editor listens on window (2) and document (1)');
      await page.goBack();
      await page.waitForSelector('#view-enquiries:not(.hidden)');
      await page.waitForSelector('.fu-sheet', { state: 'detached' });
    }
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => window.qaEditorListeners()), 0, 'none left after three editors went with Back');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
  }
});

test('CAL22 a follow-up added from a chat goes to the person the chat is assigned to, else the visitor\'s salesperson', async () => {
  if (!qa.browserExe) return;
  const priya = await c.rep('priya');
  const priyaId = (await c.api('GET', '/api/auth/me', { token: priya })).body.user.id;
  const conv = await c.api('POST', '/api/inbox/conversations', { token: rahul, body: { enquiryId: en.id, channel: 'email' } });
  assert.equal(conv.status, 200, JSON.stringify(conv.body));
  const chat = conv.body.id;
  const was = (await c.api('GET', `/api/inbox/conversations/${chat}`, { token: admin })).body.conversation.assignee;
  const browser = await qa.launchBrowser();
  const { ctx, page, errors } = await adminPage(browser);
  const assignedIn = async () => {
    await page.goto(`${base}/admin/conversations/email/${chat}`);
    await page.waitForSelector('#lxDetailsToggle');
    if (await page.isHidden('#lxFollowups')) await page.click('#lxDetailsToggle');
    await page.waitForSelector('#lxFollowups [data-fu-add]');
    await page.click('#lxFollowups [data-fu-add]');
    await page.waitForSelector('.fu-sheet [data-k="assigned_to"]');
    const id = Number(await page.inputValue('.fu-sheet [data-k="assigned_to"]'));
    await page.click('.fu-sheet [data-act="close"]');
    await page.waitForSelector('.fu-sheet', { state: 'detached' });
    return id;
  };
  try {
    const r = await c.api('PATCH', `/api/inbox/conversations/${chat}`, { token: admin, body: { assigneeId: priyaId } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(await assignedIn(), priyaId, 'the chat is Priya\'s, though the visitor is Rahul\'s');
    const u = await c.api('PATCH', `/api/inbox/conversations/${chat}`, { token: admin, body: { assigneeId: null } });
    assert.equal(u.status, 200, JSON.stringify(u.body));
    assert.equal(await assignedIn(), ids.rahul, 'nobody has the chat: the visitor\'s salesperson');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
    await c.api('PATCH', `/api/inbox/conversations/${chat}`, { token: admin, body: { assigneeId: was ? was.id : null } });
  }
});

test('CAL23 an answer with no follow-ups in it (a Wi-Fi sign-in page) shows the failure; Try again keeps the keyboard and recovers', async () => {
  if (!qa.browserExe) return;
  const browser = await qa.launchBrowser();
  const { ctx, page, errors } = await phoneOnly(browser);
  // Try again from the keyboard while it still fails: the notice is drawn again and the keyboard is
  // on its new Try again.
  const failsAgain = async (box) => {
    const old = await page.$(`${box} [data-fu-retry]`);
    await old.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(([o, sel]) => !o.isConnected && document.activeElement?.matches(`${sel} [data-fu-retry]`), [old, box]);
  };
  try {
    let html = true;
    await page.route(isFollowupList, (route) => (html
      ? route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Hall Wi-Fi</title><p>Sign in to use the Wi-Fi</p>' })
      : route.continue()));
    await page.click('#homeFollowupsAll');
    await page.waitForSelector('#followupsMount .fu-load-fail');
    assert.match(await page.innerText('#followupsMount'), /Follow-ups couldn't be loaded, so none are shown\./);
    await failsAgain('#followupsMount');
    html = false;
    await page.keyboard.press('Enter');
    await page.waitForSelector('#followupsMount .fu-item');
    assert.doesNotMatch(await page.innerText('#followupsMount'), /Loading…|couldn't be loaded/);
    // Home too.
    html = true;
    await page.click('.pwa-nav-btn[data-tab="home"]');
    await page.waitForSelector('#homeFollowups .fu-load-fail');
    await failsAgain('#homeFollowups');
    html = false;
    await page.keyboard.press('Enter');
    await page.waitForSelector('#homeFollowups .fu-item');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
  }
});

test('CAL24 the enquiry\'s follow-ups: a slow answer that a newer one replaced is ignored', async () => {
  if (!qa.browserExe) return;
  const browser = await qa.launchBrowser();
  const { ctx, page, errors } = await adminPage(browser);
  let made = null;
  try {
    let first = true;
    let release;
    const gate = new Promise((r) => { release = r; });
    await page.route((url) => isFollowupList(url) && url.searchParams.get('enquiryId') === String(en.id), async (route) => {
      if (!first) return route.continue();
      first = false;
      await gate; // the first list comes late, and fails
      return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Something went wrong"}' });
    });
    await page.goto(`${base}/admin/enquiries?enquiry=${en.id}`);
    await page.waitForSelector('#drawerCrmTab');
    await page.click('#drawerCrmTab');
    await page.click('#drawerFollowups [data-fu-add]');
    await page.waitForSelector('.fu-sheet [data-k="title"]');
    await page.fill('.fu-sheet [data-k="title"]', 'Send the brochure again');
    await page.click('.fu-sheet [data-quick="1"]');
    await page.click('.fu-sheet [data-act="save"]');
    await page.waitForSelector('.fu-sheet', { state: 'detached' });
    await page.locator('#drawerFollowups').getByText('Send the brochure again').waitFor();
    made = (await c.api('GET', `/api/followups?enquiryId=${en.id}&status=all`, { token: admin })).body.followups.find((f) => f.title === 'Send the brochure again');
    release();
    await page.waitForTimeout(500);
    assert.equal(await page.locator('#drawerFollowups .fu-load-fail').count(), 0, 'the late failure doesn\'t replace the list');
    await page.locator('#drawerFollowups').getByText('Send the brochure again').waitFor({ timeout: 1000 });
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
    if (made) await removeFu(made);
  }
});

test('CAL25 a server without follow-ups: plain words instead of "Not found", and the editor still offers Me', async () => {
  if (!qa.browserExe) return;
  const browser = await qa.launchBrowser();
  const { ctx, page, errors } = await adminPage(browser);
  try {
    await page.route((url) => url.pathname.startsWith('/api/followups'), (route) => route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"Not found"}' }));
    await page.goto(`${base}/admin/calendar/2027-03`);
    await page.waitForSelector('[data-el="notice"].is-error:not(.hidden)');
    await page.click('[data-cal="new"]');
    await page.waitForSelector('.fu-sheet [data-k="title"]');
    await page.waitForFunction(() => /the server needs an update/.test(document.getElementById('toastContainer').textContent));
    assert.equal(await page.inputValue('.fu-sheet [data-k="assigned_to"]'), String(ids.admin), 'Assigned to: Me');
    await page.fill('.fu-sheet [data-k="title"]', 'Call back');
    await page.click('.fu-sheet [data-quick="1"]');
    await page.click('.fu-sheet [data-act="save"]');
    await page.waitForSelector('.fu-sheet [data-el="error"]:not(.hidden)');
    assert.equal((await page.innerText('.fu-sheet [data-el="error"]')).trim(), "Follow-ups can't be used yet: the server needs an update.");
    assert.doesNotMatch(await page.innerText('body'), /Not found/);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
  }
});
