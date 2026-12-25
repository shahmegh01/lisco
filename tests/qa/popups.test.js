// QA POPUPS: Esc and focus in pop-ups, the ready-to-save payment form, and the chat Send button.
// - A document, a new payment and a new print design close on Esc wherever the focus is, and focus
//   goes back to the button that opened them. A form nobody typed in closes without asking; an
//   edited one asks "keep editing or leave".
// - Chat: Send (and Add note) stay off until there is text or a file.
// - Phone app: Esc closes the enquiry details; a quotation open on top of them closes first.
// - Admin: Esc on a pop-up opened from an enquiry closes only the pop-up; the enquiry keeps what was typed.
// - A follow-up changed in an enquiry opened from the calendar, Home or the Follow-ups screen shows
//   there once the enquiry closes.
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./helpers');

let base;
let c;
let admin;
let rahul;
let en;
let quote;
let conv;
let browser;
const item = { name: 'Centrifugal pump', hsn_code: '8413', quantity: 2, unit_label: 'Nos', unit_price: 10000, discount_pct: 0, gst_rate: 18 };
const customer = { name: 'Asha Menon', company: 'Popup Agro', state: 'Maharashtra', phone: '+919833445566' };

test.before(async () => {
  base = await qa.start();
  c = qa.client(base);
  admin = await c.admin();
  rahul = await c.rep('rahul');
  const ex = await qa.firstActiveExhibitionFor(c, rahul);
  const r = await c.api('POST', '/api/enquiries', {
    token: rahul,
    body: { exhibition_id: ex, company_name: 'Popup Agro', contact_name: 'Asha Menon', mobile: qa.uniqueMobile(), email: 'asha.popup@example.com', products: [{ product_id: 1 }] },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  en = r.body.enquiry;
  const q = await c.api('POST', '/api/documents', { token: admin, body: { type: 'quotation', enquiryId: en.id, customer, items: [item] } });
  assert.equal(q.status, 201, JSON.stringify(q.body));
  quote = q.body.document;
  const p = await c.api('POST', '/api/documents', { token: admin, body: { type: 'proforma', enquiryId: en.id, customer, items: [item] } });
  assert.equal(p.status, 201, JSON.stringify(p.body)); // something due, for "+ Record payment"
  const cv = await c.api('POST', '/api/inbox/conversations', { token: admin, body: { channel: 'email', email: 'popup.visitor@example.com', name: 'Popup Visitor' } });
  assert.equal(cv.status, 200, JSON.stringify(cv.body));
  conv = cv.body.id;
  if (qa.browserExe) browser = await qa.launchBrowser();
});
test.after(async () => {
  if (browser) await browser.close();
  await qa.stop();
});

async function adminPage(path) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/admin`);
  await page.fill('#adminUsername', 'admin');
  await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
  await page.click('#adminLoginBtn');
  await page.waitForSelector('#adminWorkspace:not(.hidden)');
  if (path) {
    await page.goto(`${base}${path}`);
    await page.waitForSelector('#adminWorkspace:not(.hidden)');
  }
  return { ctx, page, errors };
}
const focusInOverlay = (page) => page.waitForFunction(() => !!document.activeElement?.closest('.docs-overlay'));
const noQuestion = async (page) => assert.equal(await page.locator('.unsaved-layer').count(), 0, 'nothing was typed, so Esc must not ask');

test('POP01 admin: a document, a new payment and a new design close on Esc, and focus goes back', async () => {
  if (!browser) return;
  const { ctx, page, errors } = await adminPage('/admin/quotations');
  try {
    // A quotation: opens with focus inside, Esc closes it from anywhere, focus returns to its Open button.
    const open = page.locator(`[data-doc-act="open"][data-id="${quote.id}"]`);
    await open.click();
    await page.waitForSelector('.docs-overlay .docs-sheet');
    await focusInOverlay(page);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.docs-overlay', { state: 'detached' });
    await noQuestion(page);
    assert.equal(new URL(page.url()).pathname, '/admin/quotations');
    await page.waitForFunction((id) => document.activeElement?.matches(`[data-doc-act="open"][data-id="${id}"]`), quote.id);
    // Esc on the page itself (nothing open) does nothing.
    await page.keyboard.press('Escape');
    assert.equal(new URL(page.url()).pathname, '/admin/quotations');

    // A new payment opens ready to save; untouched, Esc closes it without asking.
    await page.goto(`${base}/admin/payments`);
    const add = page.locator('button', { hasText: '+ Record payment' });
    await add.click();
    await page.waitForSelector('.docs-overlay [data-k="amount"]');
    assert.equal(await page.isEnabled('.docs-overlay [data-act="save"]'), true, 'a new payment can be saved as it opens');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.docs-overlay', { state: 'detached' });
    await noQuestion(page);
    // Typed in: Esc asks. Esc on the question keeps editing; Leave closes.
    await add.click();
    await page.fill('.docs-overlay [data-k="amount"]', '500');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.unsaved-layer');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.unsaved-layer', { state: 'detached' });
    assert.equal(await page.inputValue('.docs-overlay [data-k="amount"]'), '500', 'keep editing keeps what was typed');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.unsaved-layer');
    await page.click('.unsaved-layer [data-leave]');
    await page.waitForSelector('.docs-overlay', { state: 'detached' });

    // A new print design and a copy of the standard one: untouched, Esc closes them without asking.
    await page.goto(`${base}/admin/templates/quotation`);
    for (const sel of ['button:has-text("+ New design")', '[data-pact="copy"]']) {
      await page.locator(sel).first().click();
      await page.waitForSelector('.docs-overlay .docs-sheet');
      await page.waitForTimeout(150);
      await page.keyboard.press('Escape');
      await page.waitForSelector('.docs-overlay', { state: 'detached' });
      await noQuestion(page);
    }
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('SEND01 chat: Send and Add note stay off until there is text or a file', async () => {
  if (!browser) return;
  const { ctx, page, errors } = await adminPage(`/admin/conversations/email/${conv}`);
  try {
    await page.waitForSelector('#lxSend');
    const off = () => page.isDisabled('#lxSend');
    assert.equal(await off(), true, 'empty: off');
    assert.match(await page.getAttribute('#lxSend', 'title'), /Write a message or attach a file/);
    await page.fill('#lxText', 'Hello Asha');
    assert.equal(await off(), false, 'text: on');
    await page.fill('#lxText', '   ');
    assert.equal(await off(), true, 'only spaces: off');
    await page.setInputFiles('#lxFileInput', { name: 'brochure.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 brochure') });
    assert.equal(await off(), false, 'a file on its own: on');
    await page.click('#lxFiles [data-rm="0"]');
    assert.equal(await off(), true, 'file removed: off');
    // Ctrl+Enter with nothing typed does nothing (no error).
    await page.focus('#lxText');
    await page.keyboard.press('Control+Enter');
    await page.waitForTimeout(200);
    assert.equal(await page.locator('.toast.error').count(), 0, 'no error for an empty Ctrl+Enter');

    // Private note: the same rule; after adding it, the box is empty and the button is off again.
    await page.click('.lx-ctab[data-mode="note"]');
    assert.equal(await off(), true, 'note, empty: off');
    assert.match(await page.getAttribute('#lxSend', 'title'), /Write the note first/);
    await page.fill('#lxText', 'Call back on Monday');
    assert.equal(await off(), false);
    await page.click('#lxSend');
    await page.waitForFunction(() => document.getElementById('lxText')?.value === '' && document.getElementById('lxSend')?.disabled === true);
    const thread = await c.api('GET', `/api/inbox/conversations/${conv}/messages`, { token: admin });
    assert.ok(thread.body.messages.some((m) => m.private && /Call back on Monday/.test(m.body)), 'the note was saved');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('APPESC01 phone app: Esc closes the enquiry details; a quotation on top closes first', async () => {
  if (!browser) return;
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.goto(`${base}/app`);
    await page.fill('#loginIdentifier', 'rahul');
    await page.fill('#loginPassword', qa.SALES_PASSWORD);
    await page.click('#loginSubmitBtn');
    await page.waitForSelector('#homeScreenPane:not(.hidden)');
    await page.click('.pwa-nav-btn[data-tab="history"]');
    const sheetOpen = () => page.evaluate(() => document.getElementById('spDetailModalBackdrop').classList.contains('open'));
    const row = page.locator('.inspect-my-enq-btn').first();
    await row.click();
    await page.waitForSelector('#editMyEnqBtn');
    await page.waitForFunction(() => document.getElementById('spDetailModalBackdrop').contains(document.activeElement), null, { timeout: 2000 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('spDetailModalBackdrop').classList.contains('open'));
    await page.waitForFunction(() => !window.history.state?.sheet);
    assert.equal(new URL(page.url()).pathname, '/app/enquiries');
    assert.equal(await page.evaluate(() => !!document.activeElement?.classList.contains('inspect-my-enq-btn')), true, 'focus is back on the enquiry');

    // A quotation open on top: the first Esc closes only the quotation, the second the details.
    await row.click();
    await page.waitForSelector('#spDocsPanel [data-new="quotation"]');
    await page.click('#spDocsPanel [data-new="quotation"]');
    await page.waitForSelector('.docs-overlay');
    await page.waitForTimeout(150);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.docs-overlay', { state: 'detached' });
    assert.equal(await sheetOpen(), true, 'the details stay open under the quotation');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('spDetailModalBackdrop').classList.contains('open'));
    // Back now leaves the list as usual (no leftover history step).
    await page.goBack();
    await page.waitForSelector('#homeScreenPane:not(.hidden)');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('ALERT01 phone app: the alerts button and the sound switch say what happened', async () => {
  if (!browser) return;
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  // The browser's answer to "allow notifications?" is set by the test.
  await ctx.addInitScript(() => {
    window.__perm = 'default';
    window.__answer = 'denied';
    Object.defineProperty(Notification, 'permission', { configurable: true, get: () => window.__perm });
    Notification.requestPermission = async () => { window.__perm = window.__answer; return window.__answer; };
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.goto(`${base}/app`);
    await page.fill('#loginIdentifier', 'rahul');
    await page.fill('#loginPassword', qa.SALES_PASSWORD);
    await page.click('#loginSubmitBtn');
    await page.waitForSelector('#homeScreenPane:not(.hidden)');
    const openNotifs = async () => {
      await page.click('#notifBtn');
      await page.waitForSelector('#lxDesktopBtn');
    };
    await openNotifs();
    assert.equal((await page.textContent('#lxDesktopBtn')).trim(), 'Turn on alerts', 'the phone says alerts, not desktop alerts');
    assert.equal(await page.isEnabled('#lxDesktopBtn'), true);
    // Blocked: the button says so and stays off, with how to fix it.
    await page.click('#lxDesktopBtn');
    await page.waitForFunction(() => /blocked/.test(document.getElementById('lxDesktopBtn').textContent));
    assert.equal(await page.isDisabled('#lxDesktopBtn'), true);
    await page.waitForFunction(() => [...document.querySelectorAll('.toast')].some((t) => /blocked for this site/.test(t.textContent)));
    // Allowed: "Alerts on", and the button can't be pressed again.
    await page.evaluate(() => { window.__perm = 'default'; window.__answer = 'granted'; });
    await page.click('.pwa-nav-btn[data-tab="home"]');
    await openNotifs();
    await page.click('#lxDesktopBtn');
    await page.waitForFunction(() => /Alerts on/.test(document.getElementById('lxDesktopBtn').textContent));
    assert.equal(await page.isDisabled('#lxDesktopBtn'), true);
    // Sound: switching it shows a message and is remembered.
    await page.click('#lxSoundPref');
    await page.waitForFunction(() => [...document.querySelectorAll('.toast')].some((t) => /Sound off/.test(t.textContent)));
    assert.equal(await page.evaluate(() => localStorage.getItem('lisco_inbox_sound')), 'off');
    await page.click('#lxSoundPref');
    assert.equal(await page.evaluate(() => localStorage.getItem('lisco_inbox_sound')), 'on');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('POP02 admin: Esc on a pop-up opened from an enquiry closes only the pop-up and keeps what was typed', async () => {
  if (!browser) return;
  const { ctx, page, errors } = await adminPage(`/admin/enquiries?enquiry=${en.id}`);
  try {
    const drawerOpen = () => page.evaluate(() => document.getElementById('drawerBackdrop').classList.contains('open'));
    const company = () => page.inputValue('#edCompany');
    const escOnTop = async (sel) => {
      await page.waitForSelector(sel);
      await page.waitForTimeout(150);
      await page.keyboard.press('Escape');
      await page.waitForSelector(sel, { state: 'detached' });
      await page.waitForTimeout(150);
    };
    await page.waitForSelector('#drawerBackdrop.open #drawerNextFu [data-fu-new]');
    await page.fill('#edCompany', 'Popup Agro Exports'); // typed, not saved

    // "Add follow-up" in the next follow-up box: Esc closes the editor, not the enquiry under it.
    await page.click('#drawerNextFu [data-fu-new]');
    await escOnTop('.fu-sheet');
    await noQuestion(page);
    assert.equal(await drawerOpen(), true, 'the enquiry stays open under the follow-up');
    assert.equal(await company(), 'Popup Agro Exports', 'what was typed in the enquiry is kept');
    assert.equal(new URL(page.url()).search, `?enquiry=${en.id}`);
    // The next Esc is for the enquiry itself: it asks, because the company was changed.
    await page.keyboard.press('Escape');
    await page.waitForSelector('.unsaved-layer');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.unsaved-layer', { state: 'detached' });
    assert.equal(await drawerOpen(), true, 'keep editing keeps the enquiry open');
    assert.equal(await company(), 'Popup Agro Exports');

    // A follow-up from the Follow-ups tab and a new quotation from the Quotes tab: the same.
    await page.click('.drawer-tab[data-dtab="crm"]');
    await page.click('#drawerFollowups [data-fu-add]');
    await escOnTop('.fu-sheet');
    assert.equal(await drawerOpen(), true, 'the enquiry stays open under a follow-up from its list');
    await page.click('.drawer-tab[data-dtab="docs"]');
    await page.click('#dtab-docs [data-new="quotation"]');
    await escOnTop('.docs-overlay .docs-sheet');
    assert.equal(await drawerOpen(), true, 'the enquiry stays open under a new quotation');
    assert.equal(await company(), 'Popup Agro Exports', 'and still has what was typed');
    assert.equal(new URL(page.url()).search, `?enquiry=${en.id}`);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// The follow-ups below are dated by a fixed browser clock, so "today" is the same on every run.
const FU_NOW = new Date('2027-05-12T10:00:00+05:30');
async function clockPage(kind) {
  const ctx = await browser.newContext({ viewport: kind === 'admin' ? { width: 1440, height: 900 } : { width: 390, height: 844 }, timezoneId: 'Asia/Kolkata' });
  const page = await ctx.newPage();
  await page.clock.setFixedTime(FU_NOW);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  if (kind === 'admin') {
    await page.goto(`${base}/admin`);
    await page.fill('#adminUsername', 'admin');
    await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
    await page.click('#adminLoginBtn');
    await page.waitForSelector('#adminWorkspace:not(.hidden)');
  } else {
    await page.goto(`${base}/app`);
    await page.fill('#loginIdentifier', 'rahul');
    await page.fill('#loginPassword', qa.SALES_PASSWORD);
    await page.click('#loginSubmitBtn');
    await page.waitForSelector('#homeScreenPane:not(.hidden)');
  }
  return { ctx, page, errors };
}
async function rahulFollowup(title, date, time) {
  const me = await c.api('GET', '/api/auth/me', { token: rahul });
  const r = await c.api('POST', '/api/followups', { token: admin, body: { title, date, time, followup_type: 'call', enquiry_id: en.id, assigned_to: me.body.user.id } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.followup;
}
async function waitStatus(id, status) {
  for (let i = 0; i < 50; i += 1) {
    const r = await c.api('GET', `/api/followups/${id}`, { token: admin });
    if (r.body.followup && r.body.followup.status === status) return;
    await new Promise((res) => { setTimeout(res, 100); });
  }
  assert.fail(`follow-up ${id} is not ${status}`);
}

test('POP03 admin calendar: follow-ups changed in an enquiry opened from it show once the enquiry closes', async () => {
  if (!browser) return;
  const fu = await rahulFollowup('Call Asha about the quotation', '2027-05-12', '11:00');
  const { ctx, page, errors } = await clockPage('admin');
  try {
    await page.goto(`${base}/admin/calendar/2027-05`);
    const chip = `.cal-chip[data-chip="${fu.id}"]`;
    await page.waitForSelector(chip);
    assert.equal(await page.$eval(chip, (b) => b.classList.contains('is-done')), false);
    // The chip, then Open in the follow-up: the enquiry opens over the calendar.
    await page.click(chip);
    await page.waitForSelector('.fu-sheet [data-act="open-visitor"]');
    await page.click('.fu-sheet [data-act="open-visitor"]');
    await page.waitForSelector('#drawerBackdrop.open .drawer-tab[data-dtab="crm"]');
    await page.click('.drawer-tab[data-dtab="crm"]');
    // Ticked done there, and one more added for tomorrow.
    await page.click(`#drawerFollowups [data-fu="${fu.id}"] [data-fu-toggle]`);
    await waitStatus(fu.id, 'completed');
    await page.click('#drawerFollowups [data-fu-add]');
    await page.waitForSelector('.fu-sheet [data-k="title"]');
    await page.fill('.fu-sheet [data-k="title"]', 'Send Asha the price list');
    await page.click('.fu-sheet [data-quick="1"]');
    assert.equal(await page.inputValue('.fu-sheet [data-k="date"]'), '2027-05-13');
    await page.click('.fu-sheet [data-act="save"]');
    await page.waitForSelector('.fu-sheet', { state: 'detached' });
    const all = (await c.api('GET', `/api/followups?enquiryId=${en.id}&status=all&undated=1`, { token: admin })).body.followups;
    const added = all.find((f) => f.title === 'Send Asha the price list');
    assert.ok(added, 'the new follow-up was saved');
    assert.equal(await page.locator(`.cal-chip[data-chip="${added.id}"]`).count(), 0, 'not on the calendar while the enquiry is open');

    // Closing the enquiry shows both on the calendar, and the keyboard is back on the chip.
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('drawerBackdrop').classList.contains('open'));
    await page.waitForSelector(`${chip}.is-done`, { timeout: 5000 });
    await page.waitForSelector(`.cal-chip[data-chip="${added.id}"]`, { timeout: 5000 });
    await page.waitForFunction((id) => document.activeElement && document.activeElement.matches(`.cal-chip[data-chip="${id}"]`), fu.id, { timeout: 5000 });
    assert.equal(new URL(page.url()).pathname, '/admin/calendar/2027-05');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('POP04 phone app: a follow-up ticked done in the enquiry details leaves Home and the Follow-ups screen once they close', async () => {
  if (!browser) return;
  const a = await rahulFollowup('Call Asha about the pump order', '2027-05-12', '11:00');
  const b = await rahulFollowup('Send Asha the brochure', '2027-05-12', '12:00');
  const d = await rahulFollowup('Visit Popup Agro', '2027-05-12', '13:00');
  const { ctx, page, errors } = await clockPage('app');
  const item = (root, f) => `${root} [data-fu="${f.id}"]`;
  // The follow-up, then Open in it: the enquiry details open; it is ticked done there.
  const tickInDetails = async (root, f) => {
    await page.click(`${item(root, f)} [data-fu-open]`);
    await page.waitForSelector('.fu-sheet [data-act="open-visitor"]');
    await page.click('.fu-sheet [data-act="open-visitor"]');
    await page.waitForSelector(`#spDetailModalBackdrop.open #spFollowups [data-fu="${f.id}"] [data-fu-toggle]`);
    await page.click(`#spFollowups [data-fu="${f.id}"] [data-fu-toggle]`);
    await waitStatus(f.id, 'completed');
    assert.equal(await page.locator(item(root, f)).count(), 1, 'still listed while the details are open');
  };
  try {
    for (const f of [a, b, d]) await page.waitForSelector(item('#homeFollowups', f));

    // Home, closed with its close button: gone from "Follow-ups due", the keyboard on the next one.
    await tickInDetails('#homeFollowups', a);
    await page.click('#spDetailModalClose');
    await page.waitForSelector(item('#homeFollowups', a), { state: 'detached', timeout: 5000 });
    assert.equal(await page.locator(item('#homeFollowups', b)).count(), 1);
    await page.waitForFunction((id) => document.activeElement?.closest('[data-fu]')?.dataset.fu === String(id), b.id, { timeout: 5000 });

    // Home, closed with the phone's Back.
    await tickInDetails('#homeFollowups', b);
    await page.goBack();
    await page.waitForFunction(() => !document.getElementById('spDetailModalBackdrop').classList.contains('open'));
    await page.waitForSelector(item('#homeFollowups', b), { state: 'detached', timeout: 5000 });
    assert.equal(new URL(page.url()).pathname, '/app');

    // The Follow-ups screen (Home's "See all"), closed with Esc.
    await page.click('#homeFollowupsAll');
    await page.waitForSelector(item('#followupsMount', d));
    await tickInDetails('#followupsMount', d);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('spDetailModalBackdrop').classList.contains('open'));
    await page.waitForSelector(item('#followupsMount', d), { state: 'detached', timeout: 5000 });
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});
