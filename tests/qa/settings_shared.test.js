// QA SETTINGS-SHARED: the unsaved-changes guard (public/js/unsaved.js, save-state.js), the company's
// branches (what the server refuses, and the pop-up showing it by the field), the Customers list's
// server answer, and follow-up messages and history. Each run has its own throwaway SQLite database
// (tests/qa/helpers.js start()).
//
// Run alone:  NODE_ENV=test node --test tests/qa/settings_shared.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./helpers');

let base;
let c;
let admin;
let rahul;
let browser;

test.before(async () => {
  base = await qa.start();
  c = qa.client(base);
  admin = await c.admin();
  rahul = await c.rep('rahul');
  if (qa.browserExe) browser = await qa.launchBrowser();
});
test.after(async () => {
  if (browser) await browser.close();
  await qa.stop();
});

const UI = { skip: !qa.browserExe && 'needs Chrome or Edge' };
let seq = 0;
const tag = () => `${Date.now().toString(36)}${++seq}`;
const istYear = () => new Date(Date.now() + 330 * 60000).getUTCFullYear();
const item = (o = {}) => ({ name: 'Monoblock pump', quantity: 1, unit_price: 10000, discount_pct: 0, gst_rate: 18, hsn_code: '8413', unit_label: 'Nos', ...o });

async function enquiry(over = {}) {
  const ex = await qa.firstActiveExhibitionFor(c, rahul);
  const company = over.company_name || `QA Shared ${tag()}`;
  const r = await c.api('POST', '/api/enquiries', { token: rahul, body: {
    exhibition_id: ex, company_name: company, contact_name: 'Asha Menon', mobile: qa.uniqueMobile(), state: 'Maharashtra',
    products: [{ product_id: 1, quantity: 1 }], ...over,
  } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { ...r.body.enquiry, company };
}

// A signed-in admin page; the caller closes its context in a finally.
async function adminPage(urlPath = '/admin', viewport = { width: 1440, height: 900 }) {
  const ctx = await browser.newContext({ viewport, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/admin`, { waitUntil: 'domcontentloaded' });
  await page.fill('#adminUsername', 'admin');
  await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
  await page.click('#adminLoginBtn');
  await page.waitForSelector('#adminWorkspace:not(.hidden)');
  if (urlPath !== '/admin') await page.goto(base + urlPath, { waitUntil: 'domcontentloaded' });
  return { ctx, page, errors };
}
// The unsaved-changes pop-up within `ms`, as [title, buttons...], or null when none came.
async function promptWithin(page, ms = 1500) {
  try {
    await page.waitForSelector('.unsaved-layer', { timeout: ms });
  } catch { return null; }
  return page.evaluate(() => [...document.querySelectorAll('.unsaved-layer h3, .unsaved-layer button')].map((el) => el.textContent.trim()));
}
const noPrompt = async (page, ms = 600) => { await page.waitForTimeout(ms); return page.locator('.unsaved-layer').count(); };

// ==================================================================================================
// Server: follow-up messages and history, branches, the Customers list
// ==================================================================================================

test('SS01 follow-ups: plain words for a date or status that can\'t be right, and History names the follow-up and its day', async () => {
  const en = await enquiry();
  for (const scheduledAt of [12345, '2026-02-30', 'tomorrow 10am']) {
    const r = await c.api('POST', '/api/followups', { token: admin, body: { title: 'Call back', scheduled_at: scheduledAt, enquiry_id: en.id } });
    assert.equal(r.status, 400, `${scheduledAt}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.error, 'Choose a valid date and time for the follow-up');
  }
  const day = `${istYear()}-03-18`;
  const made = await c.api('POST', '/api/followups', { token: admin, body: { title: 'Call about the quote', followup_type: 'call', date: day, time: '11:00', enquiry_id: en.id } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const id = made.body.followup.id;
  const odd = await c.api('PATCH', `/api/followups/${id}`, { token: admin, body: { status: 'finished' } });
  assert.equal(odd.status, 400);
  assert.equal(odd.body.error, 'Status must be "To do", "Done" or "Cancelled"');
  assert.equal((await c.api('PATCH', `/api/followups/${id}`, { token: admin, body: { status: 'completed' } })).status, 200);
  const history = (await c.api('GET', `/api/enquiries/${en.id}`, { token: admin })).body.enquiry.edit_history.map((h) => h.text);
  assert.ok(history.includes('Follow-up added: Call on 18 Mar at 11:00'), history.join(' | '));
  assert.ok(history.includes('Follow-up done: Call on 18 Mar at 11:00'), history.join(' | '));
});

test('SS02 branches: the server refuses an email, phone, state, website or GSTIN that can\'t be right, naming the field', async () => {
  const made = await c.api('POST', '/api/sales-setup/branches', { token: admin, body: { name: `QA Pune ${tag()}`, legalName: 'QA Pumps Pvt Ltd', state: 'Maharashtra' } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const id = made.body.branch.id;
  const put = (body) => c.api('PUT', `/api/sales-setup/branches/${id}`, { token: admin, body });
  const refused = async (body, field, message) => {
    const r = await put(body);
    assert.equal(r.status, 400, `${JSON.stringify(body)} -> ${r.status} ${JSON.stringify(r.body)}`);
    assert.equal(r.body.field, field, JSON.stringify(body));
    if (message instanceof RegExp) assert.match(r.body.error, message);
    else assert.equal(r.body.error, message);
  };
  await refused({ state: 'Gujrat' }, 'state', '"Gujrat" is not an Indian state or union territory. Did you mean Gujarat?');
  await refused({ state: 'Tamilnadu' }, 'state', '"Tamilnadu" is not an Indian state or union territory. Did you mean Tamil Nadu?');
  await refused({ state: 'Texas' }, 'state', '"Texas" is not an Indian state or union territory. Choose one from the list, e.g. Gujarat.');
  await refused({ email: 'not-an-email' }, 'email', 'Email is not valid (e.g. accounts@example.com)');
  await refused({ phone: 'call me maybe' }, 'phone', 'Phone is not valid: use digits with spaces, +, -, brackets, / or "ext" (e.g. +91 79 2658 1234, ext 21)');
  await refused({ phone: '12345' }, 'phone', 'Phone is not valid: it has too few digits (e.g. +91 79 2658 1234)');
  for (const website of ['javascript:alert(1)', 'ftp://example.com', 'not a site']) {
    await refused({ website }, 'website', 'Website is not valid (e.g. www.example.com)');
  }
  await refused({ gstin: '24ABCDE1234F1Z' }, 'gstin', 'GSTIN is not valid: a GSTIN has 15 characters (this one has 14), e.g. 24ABCDE1234F1Z6');
  await refused({ gstin: '24ABCDE1234F1X5' }, 'gstin', 'GSTIN is not valid: a GSTIN is 2 digits, the 10-character PAN, then 3 more characters, e.g. 24ABCDE1234F1Z6');
  await refused({ name: '' }, 'name', /Branch name/);
  // What real offices write is kept.
  for (const body of [{ phone: '+91 79 2658 1234, +91 98250 12345' }, { phone: '079-26581234 / 26581235' }, { phone: '+91 (79) 2658-1234 extn 12' },
    { website: 'www.example.com' }, { website: 'https://example.co.in/contact' }, { website: 'example.com' },
    { email: 'accounts@example.com' }, { state: 'gujarat' }, { gstin: '24ABCDE1234F1Z6', state: 'Gujarat' }]) {
    const r = await put(body);
    assert.equal(r.status, 200, `${JSON.stringify(body)} -> ${JSON.stringify(r.body)}`);
  }
  assert.equal((await put({})).body.branch.state, 'Gujarat');
});

test('SS03 customers: the list says when it is cut, and "owes money" picks from all customers before the cut', async () => {
  const co = `QA Owing ${tag()}`;
  for (const [suffix, type] of [['Alpha', 'quotation'], ['Beta', 'proforma'], ['Gamma', 'quotation']]) {
    const en = await enquiry({ company_name: `${co} ${suffix}` });
    const r = await c.api('POST', '/api/documents', { token: admin, body: { type, enquiryId: en.id, customer: { company: en.company, name: 'Asha Menon', state: 'Maharashtra' }, items: [item()] } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  }
  const q = (params) => c.api('GET', `/api/customers?${new URLSearchParams({ search: co, ...params })}`, { token: admin }).then((r) => r.body);
  const cut = await q({ limit: '2' });
  assert.deepEqual(cut.customers.map((x) => x.companyName), [`${co} Alpha`, `${co} Beta`]);
  assert.equal(cut.truncated, true, 'a third one is left out');
  assert.equal((await q({ limit: '3' })).truncated, false);
  // Alpha comes first by name but owes nothing: the one that owes is found all the same.
  const owing = await q({ due: '1', limit: '1' });
  assert.deepEqual(owing.customers.map((x) => [x.companyName, x.stats.due]), [[`${co} Beta`, 11800]]);
  assert.equal(owing.truncated, false);
});

// ==================================================================================================
// Company branches: the message by the field
// ==================================================================================================

test('SS04 branch pop-up: what the server refuses shows under that field, and goes once it is changed', UI, async () => {
  const { ctx, page, errors } = await adminPage('/admin/settings/branches-banks');
  try {
    await page.waitForFunction(() => /branch/.test(document.querySelector('#view-billing [data-el="branchCount"]')?.textContent || ''));
    await page.click('#view-billing [data-act="addBranch"]');
    const s = page.locator('.docs-sheet').last();
    await s.locator('[data-k="name"]').fill(`QA Surat ${tag()}`);
    await s.locator('[data-k="legalName"]').fill('QA Pumps Pvt Ltd');
    await s.locator('[data-k="state"]').fill('Gujrat');
    await s.locator('[data-act="save"]').click();
    const note = s.locator('label:has([data-k="state"]) [data-el="fieldError"]');
    await note.waitFor();
    assert.equal((await note.innerText()).trim(), '"Gujrat" is not an Indian state or union territory. Did you mean Gujarat?');
    assert.equal(await s.locator('[data-k="state"]').getAttribute('aria-invalid'), 'true');
    assert.equal(await s.locator('[data-k="state"]').evaluate((el) => el === document.activeElement), true, 'the keyboard is on the field');
    assert.equal(await s.locator('[data-el="error"]').isVisible(), false, 'not a message for the whole form');
    await s.locator('[data-k="state"]').fill('Gujarat');
    assert.equal(await note.count(), 0, 'gone once the field is changed');
    assert.equal(await s.locator('[data-k="state"]').getAttribute('aria-invalid'), null);
    // The website, likewise.
    await s.locator('[data-k="website"]').fill('javascript:alert(1)');
    await s.locator('[data-act="save"]').click();
    await s.locator('label:has([data-k="website"]) [data-el="fieldError"]').waitFor();
    await s.locator('[data-k="website"]').fill('www.example.com');
    await s.locator('[data-act="save"]').click();
    await page.waitForFunction(() => /Branch saved/.test(document.getElementById('toastContainer').textContent));
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// ==================================================================================================
// The unsaved-changes guard
// ==================================================================================================

test('SS05 a typed chat reply, and nothing else: the sidebar asks "Discard your reply?" with Keep writing', UI, async () => {
  const en = await enquiry({ email: `asha.${tag()}@example.com` });
  const conv = await c.api('POST', '/api/inbox/conversations', { token: rahul, body: { enquiryId: en.id, channel: 'email' } });
  assert.equal(conv.status, 200, JSON.stringify(conv.body));
  const { ctx, page, errors } = await adminPage(`/admin/conversations/email/${conv.body.id}`);
  try {
    await page.waitForSelector('#lxText');
    await page.fill('#lxText', 'The price list is attached');
    await page.click('.side-link[data-view="enquiries"]');
    assert.deepEqual(await promptWithin(page), ['Discard your reply?', 'Discard', 'Keep writing']);
    assert.match(await page.innerText('.unsaved-layer p'), /Your reply hasn't been sent/);
    await page.click('.unsaved-layer [data-keep]');
    assert.equal(await page.inputValue('#lxText'), 'The price list is attached', 'Keep writing keeps it');
    assert.ok(await page.isVisible('#view-inbox'));
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('SS06 the sidebar item for the page already open doesn\'t ask; another page does', UI, async () => {
  const { ctx, page, errors } = await adminPage('/admin/settings/company');
  try {
    await page.waitForFunction(() => document.getElementById('cpName').value !== '');
    await page.fill('#cpAddress', 'Plot 12, GIDC Naroda');
    for (const sel of ['.side-link[data-view="settings"]', '[data-subnav-view="company"]']) {
      assert.equal(await page.getAttribute(sel, 'aria-current'), 'page');
      await page.click(sel);
      assert.equal(await noPrompt(page), 0, `${sel}: nothing to ask, the page stays`);
      assert.equal(new URL(page.url()).pathname, '/admin/settings/company');
      assert.equal(await page.inputValue('#cpAddress'), 'Plot 12, GIDC Naroda');
    }
    await page.click('[data-subnav-view="billing"]');
    assert.deepEqual(await promptWithin(page), ['Leave without saving?', 'Leave', 'Keep editing']);
    await page.click('.unsaved-layer [data-keep]');
    assert.equal(await page.inputValue('#cpAddress'), 'Plot 12, GIDC Naroda');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('SS07 Esc with the profile menu or the notifications open over an edited drawer closes them, without asking', UI, async () => {
  const en = await enquiry();
  const { ctx, page, errors } = await adminPage(`/admin/enquiries?enquiry=${en.id}`);
  try {
    await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm');
    await page.fill('#edDesig', 'Purchase head');
    // The drawer lies over the top bar, so the keyboard opens them (Tab to the button, Enter).
    for (const [btn, pop] of [['#profileBtn', '#profileMenu'], ['#notifBtn', '#notifPanel']]) {
      await page.focus(btn);
      await page.keyboard.press('Enter');
      await page.waitForSelector(`${pop}:not(.hidden)`, { state: 'attached' });
      await page.keyboard.press('Escape');
      await page.waitForSelector(`${pop}.hidden`, { state: 'attached' });
      assert.equal(await noPrompt(page, 300), 0, `Esc closed ${pop} without asking`);
      assert.ok(await page.isVisible('#drawerBackdrop.open'), 'the drawer stays');
      assert.equal(await page.evaluate((b) => document.activeElement === document.querySelector(b), btn), true, 'back on its button');
    }
    // With nothing open over it, Esc is the drawer's: it asks.
    await page.keyboard.press('Escape');
    assert.deepEqual(await promptWithin(page), ['Leave without saving?', 'Leave', 'Keep editing']);
    await page.click('.unsaved-layer [data-keep]');
    assert.equal(await page.inputValue('#edDesig'), 'Purchase head');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('SS08 Esc in a chat dialog over an edited drawer closes the dialog, and the drawer keeps the edit', UI, async () => {
  const en = await enquiry();
  const { ctx, page, errors } = await adminPage(`/admin/enquiries?enquiry=${en.id}`);
  try {
    await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm');
    await page.fill('#edDesig', 'Plant manager');
    // A chat's dialog (as inbox.js makes them): it closes itself on Esc unless someone else took it.
    await page.evaluate(() => {
      const d = document.createElement('div');
      d.className = 'lx-dialog-backdrop';
      d.innerHTML = '<div class="lx-dialog" role="dialog" aria-label="Templates"><button type="button">Send</button></div>';
      document.body.appendChild(d);
      d.querySelector('button').focus();
      const onKey = (e) => {
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        document.removeEventListener('keydown', onKey);
        d.remove();
        window.qaDialogClosed = true;
      };
      document.addEventListener('keydown', onKey);
    });
    await page.keyboard.press('Escape');
    assert.equal(await noPrompt(page), 0, 'no "Leave without saving?" over the dialog');
    assert.equal(await page.evaluate(() => window.qaDialogClosed === true && !document.querySelector('.lx-dialog-backdrop')), true, 'the dialog closed');
    assert.ok(await page.isVisible('#drawerBackdrop.open'));
    assert.equal(await page.inputValue('#edDesig'), 'Plant manager');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('SS09 a save that the page stops or the server refuses keeps the edit; a saved one doesn\'t ask any more', UI, async () => {
  const { ctx, page, errors } = await adminPage('/admin/settings/company');
  const toBilling = async () => {
    await page.click('[data-subnav-view="billing"]');
    return promptWithin(page);
  };
  try {
    await page.waitForFunction(() => document.getElementById('cpName').value !== '');
    const name = await page.inputValue('#cpName');
    const address = await page.inputValue('#cpAddress');
    // Stopped by the page: no company name.
    await page.fill('#cpAddress', `${address} Unit 7`);
    await page.fill('#cpName', '');
    await page.click('#cpSaveBtn');
    await page.waitForSelector('#companyProfileForm [data-el="error"]:not(.hidden)');
    assert.ok(await toBilling(), 'asks: the edit is still there');
    await page.click('.unsaved-layer [data-keep]');
    // Refused by the server: an email that can't be right.
    await page.fill('#cpName', name);
    await page.fill('#cpEmail', 'not-an-email');
    await page.click('#cpSaveBtn');
    await page.waitForFunction(() => /Email is not valid/.test(document.getElementById('cpEmailError')?.textContent || ''));
    assert.ok(await toBilling(), 'asks: the server kept nothing');
    await page.click('.unsaved-layer [data-keep]');
    // Saved: nothing left to ask about.
    await page.fill('#cpEmail', '');
    await page.click('#cpSaveBtn');
    await page.waitForFunction(() => /Company profile saved/.test(document.getElementById('toastContainer').textContent));
    await page.waitForFunction(() => document.getElementById('cpSaveBtn').disabled);
    assert.equal(await toBilling(), null, 'saved: leaving doesn\'t ask');
    await page.waitForSelector('#view-billing:not(.hidden)');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
