// QA SHELL: the admin shell and setup, used the way an admin uses it in a real browser.
//   - sign-in and the session: empty fields, wrong password, rate limit, a salesperson at the admin,
//     the first sign-in password change, sign out
//   - the top bar's profile menu, Settings > Company profile (company details, logo and signature,
//     your account, change password)
//   - Exhibitions and Salespeople (create, edit, assign, welcome settings, archive, deactivate)
//   - the sidebar, page addresses (refresh, Back/Forward, unknown addresses)
//   - the two rules for every admin form: Save stays off until something changes, and leaving
//     unsaved edits asks "Keep editing or leave"
//   - dropdowns, and layout at 1180 / 1440 / 1920 wide and on a phone (390)
//
// Tests named "BUG ..." describe how the app should behave and fail until that bug is fixed; each has
// a `// BUG:` comment with the cause.
//
// Sign-ins that are meant to fail send their own X-Forwarded-For address (the app trusts a proxy on
// loopback), so this file's wrong passwords never lock the rest of the suite out.
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./helpers');

// Tests that save data (or change the database directly) run only on the throwaway server, never on a live one.
const LOCAL = !process.env.QA_BASE_URL;
let base;
let c;
let browser;
let db;

test.before(async () => {
  base = await qa.start();
  c = qa.client(base);
  if (LOCAL) db = require('../../server/db');
  assert.ok(qa.browserExe, 'Chrome or Edge must be installed for browser tests');
  browser = await qa.launchBrowser();
});
test.after(async () => {
  if (browser) await browser.close();
  await qa.stop();
});

// ---- helpers -------------------------------------------------------------------------------------
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
let seq = 0;
const uniq = () => `${Date.now().toString(36)}${(seq += 1)}`;
const fakeIp = () => { seq += 1; return `10.${(process.pid % 200) + 20}.${Math.floor(seq / 250)}.${(seq % 250) + 1}`; };

async function newPage({ width = 1440, height = 900, ip, timezoneId, mobile = false } = {}) {
  const ctx = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: 1, isMobile: mobile, hasTouch: mobile, timezoneId,
    extraHTTPHeaders: ip ? { 'X-Forwarded-For': ip } : {},
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return { ctx, page, errors };
}

const settled = (page) => page.waitForFunction(() => !document.documentElement.classList.contains('auth-pending'));

async function signIn(page, user = 'admin', password = qa.ADMIN_PASSWORD) {
  await page.fill('#adminUsername', user);
  await page.fill('#adminPassword', password);
  await page.click('#adminLoginBtn');
  await page.waitForSelector('#adminWorkspace:not(.hidden)');
  await settled(page);
}

async function openAdmin({ path = '/admin', user = 'admin', password = qa.ADMIN_PASSWORD, ...opts } = {}) {
  const p = await newPage(opts);
  await p.page.goto(base + path);
  await signIn(p.page, user, password);
  return p;
}

const where = (page) => page.evaluate(() => location.pathname + location.search);
const title = (page) => page.textContent('#pageTitle');
const modalOpen = (page) => page.evaluate(() => document.getElementById('modalBackdrop').classList.contains('open'));
const drawerOpen = (page) => page.evaluate(() => document.getElementById('drawerBackdrop').classList.contains('open'));

async function clearToasts(page) {
  await page.evaluate(() => document.querySelectorAll('#toastContainer .toast').forEach((t) => t.remove()));
}
// Runs an action and returns the toast it shows (the "Signed in to ..." greeting is ignored).
async function toastAfter(page, action) {
  await clearToasts(page);
  await action();
  const h = await page.waitForFunction(() => {
    const list = [...document.querySelectorAll('#toastContainer .toast')].map((t) => t.textContent.trim()).filter((t) => t && !/^Signed in to/.test(t));
    return list.length ? list.join(' | ') : false;
  });
  return h.jsonValue();
}
// The inline error of a settings card (company details, your account, change password).
async function formErrorAfter(page, form, action) {
  await page.evaluate((f) => { const e = document.querySelector(`${f} [data-el="error"]`); e.textContent = ''; e.classList.add('hidden'); }, form);
  await action();
  const h = await page.waitForFunction((f) => {
    const e = document.querySelector(`${f} [data-el="error"]`);
    return !e.classList.contains('hidden') && e.textContent.trim() ? e.textContent.trim() : false;
  }, form);
  return h.jsonValue();
}

// The "Leave without saving?" pop-up of public/js/unsaved.js.
const prompting = (page) => page.evaluate(() => Boolean(document.querySelector('.unsaved-layer')));
async function promptAfter(page, action, timeout = 1500) {
  await action();
  return page.waitForSelector('.unsaved-layer', { timeout }).then(() => true, () => false);
}
async function keepEditing(page) {
  await page.click('.unsaved-keep');
  await page.waitForFunction(() => !document.querySelector('.unsaved-layer'));
}
async function leaveAnyway(page) {
  await page.click('.unsaved-leave');
  await page.waitForFunction(() => !document.querySelector('.unsaved-layer'));
}
// Refresh with unsaved edits: the browser's own "Leave site?" warning. Dismissed, the page stays.
async function refreshAsks(page) {
  let asked = false;
  const onDialog = (d) => { if (d.type() === 'beforeunload') asked = true; d.dismiss().catch(() => {}); };
  page.on('dialog', onDialog);
  await page.reload({ timeout: 1500 }).catch(() => {});
  page.off('dialog', onDialog);
  return asked;
}

const SUBNAV = {
  settings: ['company', 'billing', 'taxes', 'currencies', 'doc-defaults', 'integrations', 'canned'],
  templates: ['wa-templates', 'email-templates', 'tpl-quotation', 'tpl-proforma', 'tpl-invoice', 'tpl-credit-note'],
};
// Opens a view the way an admin does: its sidebar link, then its own menu for Settings and Templates.
async function goTo(page, view) {
  const group = Object.keys(SUBNAV).find((g) => SUBNAV[g].includes(view));
  if (group) {
    await page.click(`.side-link[data-view="${group}"]`);
    await page.waitForSelector(`#${group}Shell:not(.hidden)`);
    await page.click(`[data-subnav-view="${view}"]`);
  } else {
    const link = page.locator(`.side-link[data-view="${view}"]`).first();
    if (!(await link.isVisible())) await link.evaluate((el) => el.closest('.nav-group').querySelector('.side-group-toggle').click());
    await link.click();
  }
  await page.waitForSelector(`#view-${view}:not(.hidden)`);
}

// Accounts made for one test, so the seeded admin keeps its password, name and phone.
async function makeAdmin({ mustChange = false, password = 'TempAdmin2026x' } = {}) {
  const bcrypt = require('bcryptjs');
  const username = `qa${uniq()}`;
  await db.run(
    "INSERT INTO users (name, email, username, password_hash, role, is_active, must_change_password) VALUES (?, ?, ?, ?, 'admin', 1, ?)",
    [`QA ${username}`, `${username}@example.com`, username, bcrypt.hashSync(password, 10), mustChange ? 1 : 0]
  );
  return { username, password, email: `${username}@example.com` };
}
async function makeSalesperson(token, { exhibitionIds = [], main, name } = {}) {
  const username = `qasp${uniq()}`;
  const body = {
    name: name || `QA Rep ${username}`, username, email: `${username}@example.com`, phone: '98250 10000',
    password: qa.SALES_PASSWORD, exhibition_ids: exhibitionIds,
  };
  if (main !== undefined) body.assigned_exhibition_id = main;
  const r = await c.api('POST', '/api/salespeople', { token, body });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { ...r.body.salesperson, password: qa.SALES_PASSWORD };
}
const salespersonRow = async (token, username) => (await c.api('GET', '/api/salespeople', { token })).body.salespeople.find((s) => s.username === username);
const loginStatus = async (identifier, password, ip = fakeIp()) => {
  const r = await c.api('POST', '/api/auth/login', { body: { identifier, password }, headers: { 'X-Forwarded-For': ip } });
  return { status: r.status, error: r.body && r.body.error, token: r.body && r.body.token };
};

// ==================================================================================================
// Sign-in and the session
// ==================================================================================================

test('SHELL01 sign-in: empty fields are stopped in the browser; wrong and unknown accounts get one clear message; Enter signs in', async () => {
  const { ctx, page, errors } = await newPage({ ip: fakeIp() });
  await page.goto(`${base}/admin`);
  let sent = 0;
  page.on('request', (r) => { if (r.url().endsWith('/api/auth/login')) sent += 1; });
  await page.click('#adminLoginBtn');
  assert.ok(await page.$eval('#adminUsername', (i) => i.validity.valueMissing), 'empty username is flagged');
  await page.fill('#adminUsername', 'admin');
  await page.click('#adminLoginBtn');
  assert.ok(await page.$eval('#adminPassword', (i) => i.validity.valueMissing), 'empty password is flagged');
  assert.equal(sent, 0, 'nothing is sent while a field is empty');

  await page.fill('#adminPassword', 'wrong-password-1');
  assert.match(await toastAfter(page, () => page.click('#adminLoginBtn')), /Invalid login credentials/);
  assert.ok(await page.isVisible('#adminLoginView'));
  // A wrong password is emptied after the failed try, so each later step types one again.
  await page.fill('#adminUsername', 'nobody-here');
  await page.fill('#adminPassword', 'wrong-password-1');
  assert.match(await toastAfter(page, () => page.press('#adminPassword', 'Enter')), /Invalid login credentials/, 'unknown account: the same message');
  await page.fill('#adminUsername', '   ');
  await page.fill('#adminPassword', 'wrong-password-1');
  assert.match(await toastAfter(page, () => page.click('#adminLoginBtn')), /Username\/email and password are required/);

  await page.fill('#adminUsername', 'ADMIN');
  await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
  await page.press('#adminPassword', 'Enter');
  await page.waitForSelector('#adminWorkspace:not(.hidden)');
  assert.ok(await page.isHidden('#adminLoginView'));
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SHELL02 a salesperson at the admin sign-in is told it needs an Admin account and stays signed out', async () => {
  const { ctx, page, errors } = await newPage({ ip: fakeIp() });
  await page.goto(`${base}/admin`);
  await page.fill('#adminUsername', 'rahul');
  await page.fill('#adminPassword', qa.SALES_PASSWORD);
  assert.match(await toastAfter(page, () => page.click('#adminLoginBtn')), /requires an Admin account/);
  assert.ok(await page.isVisible('#adminLoginView'));
  assert.ok(await page.isHidden('#adminWorkspace'));
  assert.equal(await page.evaluate(() => localStorage.getItem('leadpro_admin_token')), null, 'no admin token is kept');
  await page.reload();
  await page.waitForSelector('#adminLoginView:not(.hidden)');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SHELL03 a salesperson at the admin sign-in gets no token and no session at all', async () => {
  // The admin sign-in sends portal: 'admin', so the server refuses a salesperson with 403 before it makes a
  // session or a token, and does not count it as a sign-in (last_login_at stays).
  const sessions = () => db.get("SELECT COUNT(*) AS n FROM authentication_sessions s JOIN users u ON u.id = s.user_id WHERE u.username = 'priya'");
  const lastLogin = async () => (await db.get("SELECT last_login_at FROM users WHERE username = 'priya'")).last_login_at;
  const before = LOCAL ? [Number((await sessions()).n), await lastLogin()] : null;
  const { ctx, page } = await newPage({ ip: fakeIp() });
  await page.goto(`${base}/admin`);
  await page.fill('#adminUsername', 'priya');
  await page.fill('#adminPassword', qa.SALES_PASSWORD);
  const resp = page.waitForResponse((r) => r.url().endsWith('/api/auth/login'));
  await page.click('#adminLoginBtn');
  const answer = await resp;
  const body = await answer.json();
  await page.waitForSelector('#toastContainer .toast');
  await wait(500);
  const kept = await page.evaluate(() => localStorage.getItem('leadpro_admin_token'));
  await ctx.close();
  assert.equal(answer.status(), 403);
  assert.equal(body.token, undefined, 'no token is handed out');
  assert.equal(kept, null, 'no token is kept in the browser');
  if (LOCAL) assert.deepEqual([Number((await sessions()).n), await lastLogin()], before, 'no session was opened and it is not counted as a sign-in');
});

test('SHELL04 Sign out from the profile menu ends the session; Back does not show the workspace', async () => {
  const { ctx, page, errors } = await openAdmin({ path: '/admin/exhibitions' });
  const token = await page.evaluate(() => localStorage.getItem('leadpro_admin_token'));
  assert.ok(token);
  await page.click('#profileBtn');
  await page.click('#adminLogoutBtn');
  await page.waitForSelector('#adminLoginView:not(.hidden)');
  assert.ok(await page.isHidden('#adminWorkspace'));
  assert.equal(await page.evaluate(() => localStorage.getItem('leadpro_admin_token')), null);
  assert.equal((await c.api('GET', '/api/auth/me', { token })).status, 401, 'the token is revoked on the server');
  await page.reload();
  await page.waitForSelector('#adminLoginView:not(.hidden)');
  assert.ok(await page.isHidden('#adminWorkspace'), 'refresh after sign out stays signed out');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SHELL05 after Sign out the sign-in form is empty (no password left for the next person at the stall laptop)', async () => {
  // A successful sign-in empties the form behind the workspace, and every return to the sign-in form (Sign
  // out, a session that ended) empties it again and hides the password.
  const { ctx, page } = await openAdmin({});
  const behind = [await page.inputValue('#adminUsername'), await page.inputValue('#adminPassword')];
  await page.click('#profileBtn');
  await page.click('#adminLogoutBtn');
  await page.waitForSelector('#adminLoginView:not(.hidden)');
  const left = [await page.inputValue('#adminUsername'), await page.inputValue('#adminPassword'), await page.getAttribute('#adminPassword', 'type')];
  await ctx.close();
  assert.deepEqual(behind, ['', ''], 'nothing stays typed in the form while signed in');
  assert.deepEqual(left, ['', '', 'password'], 'the form is empty after signing out');
});

test('SHELL06 first sign-in with a temporary password: every rule has its own message, Escape cannot skip it, success opens the page asked for', { skip: !LOCAL }, async () => {
  const u = await makeAdmin({ mustChange: true });
  const { ctx, page, errors } = await newPage({ ip: fakeIp() });
  await page.goto(`${base}/admin/exhibitions`);
  await page.fill('#adminUsername', u.username);
  await page.fill('#adminPassword', u.password);
  await page.click('#adminLoginBtn');
  await page.waitForSelector('#forcePasswordOverlay.open');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'forcePwCurrent', 'the first field has focus');
  const attempt = async (cur, next, confirm) => {
    await page.fill('#forcePwCurrent', cur);
    await page.fill('#forcePwNew', next);
    await page.fill('#forcePwConfirm', confirm);
    await page.evaluate(() => { const e = document.getElementById('forcePwError'); e.textContent = ''; e.classList.add('hidden'); });
    await page.click('#forcePwSubmit');
    await page.waitForFunction(() => !document.getElementById('forcePwError').classList.contains('hidden') || !document.getElementById('forcePasswordOverlay').classList.contains('open'));
    return page.textContent('#forcePwError');
  };
  assert.match(await attempt('', 'NewAdminPass2026', 'NewAdminPass2026'), /current password/i);
  assert.match(await attempt(u.password, 'short12', 'short12'), /at least 10 characters/);
  assert.match(await attempt(u.password, 'onlyletterspassword', 'onlyletterspassword'), /letter and one number/);
  assert.match(await attempt(u.password, 'NewAdminPass2026', 'NewAdminPass2027'), /do not match/);
  assert.match(await attempt(u.password, u.password, u.password), /different from the current/);
  assert.match(await attempt('WrongCurrent2026', 'NewAdminPass2026', 'NewAdminPass2026'), /current password is incorrect/);
  assert.ok(await page.isVisible('#forcePasswordOverlay'), 'a wrong current password does not sign you out');
  await page.keyboard.press('Escape');
  await page.mouse.click(4, 4);
  assert.ok(await page.$eval('#forcePasswordOverlay', (e) => e.classList.contains('open')), 'Escape and a click outside do not skip it');

  await attempt(u.password, 'NewAdminPass2026', 'NewAdminPass2026');
  await page.waitForFunction(() => !document.getElementById('forcePasswordOverlay').classList.contains('open'));
  await page.waitForSelector('#exhibitionsTableBody tr[data-row-id]');
  assert.equal(await where(page), '/admin/exhibitions');
  assert.equal(await title(page), 'Exhibitions');

  await page.click('#profileBtn');
  await page.click('#adminLogoutBtn');
  await page.waitForSelector('#adminLoginView:not(.hidden)');
  assert.equal((await loginStatus(u.username, u.password)).status, 401, 'the temporary password no longer works');
  await signIn(page, u.username, 'NewAdminPass2026');
  assert.equal(await page.$eval('#forcePasswordOverlay', (e) => e.classList.contains('open')), false, 'not asked again');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SHELL07 refreshing during the first sign-in password change shows the password form again', { skip: !LOCAL }, async () => {
  // Was a bug during this audit: bootstrap() checked only the role after /api/auth/me, so after a refresh the
  // workspace opened half-broken (every request 403 "Set a new password before using the app", /admin/exhibitions
  // titled Dashboard, empty lists). Fixed in the working tree (bootstrap() now opens showForcePasswordChange()
  // when must_change_password is set); kept as a regression test.
  const u = await makeAdmin({ mustChange: true });
  const { ctx, page } = await newPage({ ip: fakeIp() });
  await page.goto(`${base}/admin/exhibitions`);
  await page.fill('#adminUsername', u.username);
  await page.fill('#adminPassword', u.password);
  await page.click('#adminLoginBtn');
  await page.waitForSelector('#forcePasswordOverlay.open');
  await page.reload();
  await settled(page);
  const shown = await page.waitForSelector('#forcePasswordOverlay.open', { timeout: 4000 }).then(() => true, () => false);
  await ctx.close();
  assert.ok(shown, 'the "set a new password" form is shown again after refresh');
});

test('SHELL08 repeated wrong passwords: after 20 the sign-in says how long to wait, in words', { skip: !LOCAL }, async () => {
  const ip = fakeIp();
  for (let i = 0; i < 20; i += 1) assert.equal((await loginStatus('admin', `wrong-${i}`, ip)).status, 401);
  const { ctx, page } = await newPage({ ip });
  await page.goto(`${base}/admin`);
  await page.fill('#adminUsername', 'admin');
  await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
  assert.match(await toastAfter(page, () => page.click('#adminLoginBtn')), /Too many wrong passwords\. Try again in 1[45] minutes\./);
  assert.ok(await page.isVisible('#adminLoginView'));
  await ctx.close();
});

test('SHELL09 a correct sign-in by another account from the same address does not wipe the wrong-password count', { skip: !LOCAL }, async () => {
  // Wrong passwords are counted per address and name typed (a username or an email; every way of typing one that
  // reaches the same account is one name), per name from any address, and per address over all names. A correct
  // sign-in clears only that name's count at that address, so a salesperson's own sign-in does not reset the
  // guesses at the admin password. tests/qa/auth.test.js AUTH11-14 cover the shared venue Wi-Fi case.
  const ip = fakeIp();
  for (let i = 0; i < 19; i += 1) await loginStatus('admin', `guess-${i}`, ip);
  assert.equal((await loginStatus('arjun', qa.SALES_PASSWORD, ip)).status, 200);
  await loginStatus('admin', 'guess-19', ip); // the 20th wrong admin password from this address
  assert.equal((await loginStatus('admin', 'guess-20', ip)).status, 429, 'the 21st guess at the admin password is refused');
});

test('SHELL10 a deactivated account with a WRONG password gets the ordinary "invalid" answer', { skip: !LOCAL }, async () => {
  // The sign-in checks the password first and only then says the account is deactivated, so a wrong password tells
  // nobody which usernames exist or are switched off.
  const admin = await c.admin();
  const sp = await makeSalesperson(admin);
  assert.equal((await c.api('PATCH', `/api/salespeople/${sp.id}/toggle`, { token: admin })).status, 200);
  const right = await loginStatus(sp.username, qa.SALES_PASSWORD);
  assert.equal(right.status, 403);
  assert.match(right.error, /deactivated/, 'with the right password the reason is given');
  const wrong = await loginStatus(sp.username, 'not-the-password-1');
  assert.equal(wrong.status, 401, 'a wrong password does not reveal the account state');
  assert.equal(wrong.error, 'Invalid login credentials');
});

// ==================================================================================================
// Top bar and profile menu
// ==================================================================================================

test('SHELL11 profile menu: Escape closes it and gives focus back, a click outside closes it, Open stall app opens the phone app', async () => {
  const { ctx, page, errors } = await openAdmin({ path: '/admin/salespeople' });
  await page.click('#profileBtn');
  assert.ok(await page.isVisible('#profileMenu'));
  assert.deepEqual(await page.$$eval('#profileMenu [role="menuitem"]', (els) => els.map((e) => e.textContent.trim())),
    ['My profile', 'Change password', 'Open stall app', 'Sign out']);
  assert.ok(await page.isVisible('#adminLogoutBtn'));
  assert.equal(await page.getAttribute('#profileBtn', 'aria-expanded'), 'true');
  await page.keyboard.press('Escape');
  assert.ok(await page.isHidden('#profileMenu'));
  assert.equal(await page.evaluate(() => document.activeElement.id), 'profileBtn');
  await page.click('#profileBtn');
  await page.mouse.click(700, 600);
  assert.ok(await page.isHidden('#profileMenu'), 'a click outside closes it');
  // My profile and Change password open Settings > Company profile (PROF02 checks the details).
  await page.click('#profileBtn');
  await page.click('[data-pm="profile"]');
  await page.waitForFunction(() => location.pathname === '/admin/settings/company');
  assert.equal(await title(page), 'Company profile');
  assert.ok(await page.isHidden('#profileMenu'), 'the menu closes after choosing');
  await page.click('#profileBtn');
  // "Open stall app" opens the stall app in a new tab; the admin stays where it was.
  const [popup] = await Promise.all([ctx.waitForEvent('page'), page.click('#profileMenu a[href="/app"]')]);
  await popup.waitForSelector('#loginForm', { state: 'visible' });
  await popup.close();
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ==================================================================================================
// Settings > Company profile
// ==================================================================================================

test('SHELL12 company details: Save and Discard stay off until a change, undoing turns them off, and each mistake gets its own message', { skip: !LOCAL }, async () => {
  const { ctx, page, errors } = await openAdmin({ path: '/admin/settings/company' });
  await page.waitForFunction(() => document.getElementById('cpName').value !== '');
  await wait(300);
  const off = () => page.evaluate(() => [document.getElementById('cpSaveBtn').disabled, document.getElementById('cpDiscardBtn').disabled]);
  assert.deepEqual(await off(), [true, true], 'nothing changed yet');
  const orig = await page.evaluate(() => Object.fromEntries(['cpName', 'cpLegal', 'cpGstin', 'cpState', 'cpAddress'].map((id) => [id, document.getElementById(id).value])));
  await page.fill('#cpAddress', `${orig.cpAddress} Unit 4`);
  assert.deepEqual(await off(), [false, false]);
  assert.match(await page.textContent('#companyProfileForm [data-save-status]'), /Unsaved changes/);
  await page.fill('#cpAddress', orig.cpAddress);
  assert.deepEqual(await off(), [true, true], 'typing it back as it was turns Save off again');
  await page.fill('#cpAddress', 'Somewhere else entirely');
  await page.click('#cpDiscardBtn');
  await page.waitForFunction((a) => document.getElementById('cpAddress').value === a, orig.cpAddress);
  assert.deepEqual(await off(), [true, true], 'Discard puts the saved values back');

  // A refusal about one field shows under that field, which gets the focus; the box at the top of
  // the form stays for the rest (A15: this used to be the box at the top for every message).
  const underField = async (id) => {
    await page.click('#cpSaveBtn');
    const h = await page.waitForFunction((i) => { const e = document.getElementById(`${i}Error`); return e && e.textContent.trim() ? e.textContent.trim() : false; }, id);
    assert.equal(await page.evaluate(() => document.activeElement.id), id, 'the field gets the focus');
    assert.ok(await page.isHidden('#companyProfileForm [data-el="error"]'), 'the box at the top stays empty');
    return h.jsonValue();
  };
  await page.fill('#cpGstin', '24ABCDE1234');
  assert.match(await underField('cpGstin'), /GSTIN is not valid/);
  await page.fill('#cpGstin', '24ABCDE1234F1Z5');
  await page.fill('#cpState', 'Maharashtra');
  assert.match(await underField('cpState'), /registered in Gujarat, not Maharashtra/);
  await page.fill('#cpGstin', orig.cpGstin);
  await page.fill('#cpState', orig.cpState);
  await page.fill('#cpName', '');
  assert.match(await formErrorAfter(page, '#companyProfileForm', () => page.click('#cpSaveBtn')), /Company name and legal name are needed/);

  const renamed = `${orig.cpName} QA`;
  await page.fill('#cpName', renamed);
  assert.match(await toastAfter(page, () => page.click('#cpSaveBtn')), /Company profile saved/);
  await page.waitForFunction((n) => document.getElementById('companyBrandLabel').textContent === n, renamed);
  await page.waitForFunction(() => document.getElementById('cpSaveBtn').disabled);
  await page.fill('#cpName', orig.cpName);
  assert.match(await toastAfter(page, () => page.click('#cpSaveBtn')), /Company profile saved/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SHELL13 company details refuse an email, phone, state or website that cannot be right', { skip: !LOCAL }, async () => {
  // The server checks each of them and says what is wrong, naming the field: a misspelt state gets a
  // suggestion, and a website must be a web address (http(s) or a bare domain), never javascript:.
  // On the Company profile form the message shows right under that field (A15).
  const admin = await c.admin();
  let before = (await c.api('GET', '/api/sales-setup/branches', { token: admin })).body.branches.find((b) => b.isDefault);
  if (!before) { // run on its own: there is no head office yet
    const made = await c.api('POST', '/api/sales-setup/branches', { token: admin, body: { name: 'Head office', legalName: 'QA Company Pvt Ltd', state: 'Gujarat' } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    before = made.body.branch;
  }
  const accepted = [];
  const refused = {};
  try {
    const { ctx, page } = await openAdmin({ path: '/admin/settings/company' });
    await page.waitForFunction(() => document.getElementById('cpName').value !== '');
    await page.fill('#cpEmail', 'not-an-email');
    await clearToasts(page);
    await page.click('#cpSaveBtn');
    const outcome = await (await page.waitForFunction(() => {
      const e = document.getElementById('cpEmailError');
      if (e && e.textContent.trim()) return `error: ${e.textContent.trim()}`;
      return /Company profile saved/.test(document.getElementById('toastContainer').textContent) ? 'saved' : false;
    })).jsonValue();
    if (outcome === 'saved') accepted.push('email "not-an-email" (in the browser)');
    else {
      assert.match(outcome, /Email is not valid/);
      // Right under the Email field, which is marked as wrong, points to the message and has the focus.
      assert.deepEqual(await page.evaluate(() => {
        const input = document.getElementById('cpEmail');
        const note = document.getElementById('cpEmailError');
        return [input.nextElementSibling === note, note.getAttribute('role'), input.getAttribute('aria-invalid'),
          (input.getAttribute('aria-describedby') || '').split(/\s+/).includes('cpEmailError'), document.activeElement === input];
      }), [true, 'alert', 'true', true, true]);
      assert.ok(await page.isHidden('#companyProfileForm [data-el="error"]'), 'the box at the top stays empty');
      await page.type('#cpEmail', 'x');
      assert.equal(await page.locator('#cpEmailError').count(), 0, 'typing in the field takes the message away');
      assert.equal(await page.getAttribute('#cpEmail', 'aria-invalid'), null);
    }
    await ctx.close();
    for (const [field, value] of [['phone', 'call me maybe'], ['state', 'Gujrat'], ['website', 'javascript:alert(1)']]) {
      const r = await c.api('PUT', `/api/sales-setup/branches/${before.id}`, { token: admin, body: { [field]: value } });
      if (r.status < 400) accepted.push(`${field} "${value}"`);
      else refused[field] = r.body;
    }
    // Real web addresses and office numbers are kept.
    for (const body of [{ website: 'www.example.com' }, { website: 'https://example.co.in/contact' }, { website: 'example.com' },
      { phone: '+91 79 2658 1234, +91 98250 12345' }, { phone: '079-26581234 extn 12' }]) {
      const r = await c.api('PUT', `/api/sales-setup/branches/${before.id}`, { token: admin, body });
      assert.equal(r.status, 200, `${JSON.stringify(body)} -> ${JSON.stringify(r.body)}`);
    }
  } finally {
    await c.api('PUT', `/api/sales-setup/branches/${before.id}`, {
      token: admin, body: { email: before.email || '', phone: before.phone || '', state: before.state || '', website: before.website || '' },
    });
  }
  assert.deepEqual(accepted, [], 'impossible values are refused with a message');
  assert.equal(refused.state.field, 'state');
  assert.match(refused.state.error, /^"Gujrat" is not an Indian state or union territory\. Did you mean Gujarat\?$/);
  assert.equal(refused.website.field, 'website');
  assert.equal(refused.website.error, 'Website is not valid (e.g. www.example.com)');
  assert.equal(refused.phone.field, 'phone');
  assert.match(refused.phone.error, /^Phone is not valid/);
});

test('SHELL14 logo and signature: a file that is not an image, or is over 500 KB, is refused with a clear message', async () => {
  // Only files the server refuses before writing anything: branding files live in the shared data/branding folder.
  const { ctx, page, errors } = await openAdmin({ path: '/admin/settings/company' });
  await page.waitForFunction(() => document.getElementById('cpName').value !== '');
  const upload = async (kind, file) => {
    const resp = page.waitForResponse((r) => r.url().includes(`/branding/${kind}`) && r.request().method() === 'POST');
    const msg = toastAfter(page, () => page.setInputFiles(`[data-brand-upload="${kind}"]`, file));
    return { status: (await resp).status(), msg: await msg };
  };
  const txt = await upload('logo', { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
  assert.equal(txt.status, 400);
  assert.match(txt.msg, /Choose a PNG, JPG or WebP image/);
  const pdf = await upload('signature', { name: 'stamp.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') });
  assert.equal(pdf.status, 400);
  assert.match(pdf.msg, /Choose a PNG, JPG or WebP image/);
  const big = Buffer.alloc(600 * 1024, 1);
  big.write('\x89PNG\r\n\x1a\n', 0, 'binary');
  const huge = await upload('signature', { name: 'big.png', mimeType: 'image/png', buffer: big });
  assert.equal(huge.status, 400);
  assert.match(huge.msg, /500 KB or smaller/);
  assert.ok(await page.isDisabled('#cpSaveBtn'), 'a refused upload does not mark the company form as changed');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SHELL15 your account: name, email and phone are checked, a taken email is refused, a saved name shows in the top bar', { skip: !LOCAL }, async () => {
  const u = await makeAdmin();
  const admin = await c.admin();
  const rahul = await salespersonRow(admin, 'rahul');
  const { ctx, page, errors } = await openAdmin({ path: '/admin/settings/company', user: u.username, password: u.password });
  await page.waitForFunction((e) => document.getElementById('acctEmail').value === e, u.email);
  assert.ok(await page.isDisabled('#acctSaveBtn'));
  await page.fill('#acctName', 'A');
  assert.match(await formErrorAfter(page, '#acctForm', () => page.click('#acctSaveBtn')), /Enter your name \(2 to 80 characters\)/);
  await page.fill('#acctName', 'Asha Verma');
  await page.fill('#acctEmail', 'not-an-email');
  assert.match(await formErrorAfter(page, '#acctForm', () => page.click('#acctSaveBtn')), /valid email/);
  await page.fill('#acctEmail', rahul.email);
  assert.match(await formErrorAfter(page, '#acctForm', () => page.click('#acctSaveBtn')), /Another user already has this email address/);
  await page.fill('#acctEmail', u.email);
  await page.fill('#acctPhone', '98250 12345');
  assert.match(await toastAfter(page, () => page.click('#acctSaveBtn')), /Your account is saved/);
  await page.waitForFunction(() => document.getElementById('acctSaveBtn').disabled);
  assert.equal((await page.textContent('#adminNameLabel')).trim(), 'Asha Verma');
  assert.equal((await page.textContent('#adminAvatar')).trim(), 'AV');
  await page.reload();
  await page.waitForFunction(() => document.getElementById('acctName').value === 'Asha Verma');
  assert.equal(await page.inputValue('#acctPhone'), '98250 12345');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SHELL16 phone numbers with letters are refused, not silently changed or stored as typed', { skip: !LOCAL }, async () => {
  // "Your account" and the salesperson form check the phone (digits, a leading +, spaces, dashes and brackets; a
  // 10-digit Indian number or + and 7-15 digits) and refuse anything else with its own message instead of
  // stripping it. tests/qa/auth.test.js AUTH19 covers the accepted and refused formats.
  const u = await makeAdmin();
  const token = (await loginStatus(u.username, u.password)).token;
  const me = await c.api('PUT', '/api/auth/me', { token, body: { name: 'QA Phone', email: u.email, phone: '98250abc11' } });
  const admin = await c.admin();
  const sp = await makeSalesperson(admin);
  const rep = await c.api('PUT', `/api/salespeople/${sp.id}`, { token: admin, body: { name: sp.name, username: sp.username, email: sp.email, phone: 'not a phone' } });
  assert.deepEqual([me.status, rep.status], [400, 400], `your account answered ${me.status} (${JSON.stringify(me.body.user && me.body.user.phone)}), the salesperson form ${rep.status}`);
});

test('SHELL17 change password: mismatch and short passwords are explained, success clears the form, the old password stops working', { skip: !LOCAL }, async () => {
  const u = await makeAdmin();
  const { ctx, page, errors } = await openAdmin({ user: u.username, password: u.password });
  await page.click('#profileBtn');
  await page.click('[data-pm="password"]');
  await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'pwCurrent');
  assert.ok(await page.isDisabled('#pwBtn'));
  await page.fill('#pwCurrent', u.password);
  await page.fill('#pwNew', 'BrandNewPass2026');
  await page.fill('#pwConfirm', 'BrandNewPass2027');
  assert.match(await formErrorAfter(page, '#pwForm', () => page.click('#pwBtn')), /do not match/);
  await page.fill('#pwNew', 'short12');
  await page.fill('#pwConfirm', 'short12');
  assert.match(await formErrorAfter(page, '#pwForm', () => page.click('#pwBtn')), /at least 10 characters/);
  await page.fill('#pwNew', 'BrandNewPass2026');
  await page.fill('#pwConfirm', 'BrandNewPass2026');
  assert.match(await toastAfter(page, () => page.click('#pwBtn')), /Password changed/);
  assert.equal(await page.inputValue('#pwCurrent'), '', 'the form is cleared');
  await page.waitForFunction(() => document.getElementById('pwBtn').disabled);
  await page.waitForFunction(() => /^Last changed /.test(document.getElementById('pwSub').textContent));
  assert.ok(await page.isVisible('#adminWorkspace'), 'still signed in on this device');
  await page.click('#profileBtn');
  await page.click('#adminLogoutBtn');
  await page.waitForSelector('#adminLoginView:not(.hidden)');
  assert.equal((await loginStatus(u.username, u.password)).status, 401, 'the old password no longer works');
  await signIn(page, u.username, 'BrandNewPass2026');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SHELL18 changing your password signs out your other devices', { skip: !LOCAL }, async () => {
  // POST /api/auth/change-password ends every other session of the account (a lost phone, a shared laptop) and
  // keeps the one that made the change.
  const u = await makeAdmin();
  const here = (await loginStatus(u.username, u.password)).token;
  const other = (await loginStatus(u.username, u.password)).token;
  const r = await c.api('POST', '/api/auth/change-password', { token: here, body: { current_password: u.password, new_password: 'AnotherPass2026' } });
  assert.equal(r.status, 200);
  assert.equal((await c.api('GET', '/api/auth/me', { token: here })).status, 200, 'this device stays signed in');
  assert.equal((await c.api('GET', '/api/auth/me', { token: other })).status, 401, 'the other device is signed out');
});

// ==================================================================================================
// Exhibitions
// ==================================================================================================

test('SHELL19 exhibitions: create (dates checked), assign a salesperson who then sees it in the stall app, welcome settings kept, edit, complete, archive', { skip: !LOCAL }, async () => {
  const admin = await c.admin();
  const tpl = await c.api('POST', '/api/channels/email-templates', { token: admin, body: { label: `QA welcome ${uniq()}`, subject: 'Thanks for visiting', body: 'Hello, thank you for visiting our stall.' } });
  assert.equal(tpl.status, 201, JSON.stringify(tpl.body));
  const rahul = await salespersonRow(admin, 'rahul');
  const name = `QA Shell Expo ${uniq()}`;
  const { ctx, page, errors } = await openAdmin({ path: '/admin/exhibitions' });
  await page.waitForSelector('#exhibitionsTableBody tr[data-row-id]');
  const countBefore = Number(await page.textContent('#navCountExhibitions'));

  await page.click('#openNewExhibitionBtn');
  await page.waitForSelector('#exForm');
  await wait(200);
  assert.ok(await page.isDisabled('#exSubmitBtn'), 'Create stays off until something is filled in');
  await page.fill('#exName', name);
  assert.ok(await page.isEnabled('#exSubmitBtn'));
  await page.fill('#exVenue', 'Bombay Exhibition Centre');
  await page.fill('#exCity', 'Mumbai');
  await page.fill('#exStart', '2027-03-12');
  await page.fill('#exEnd', '2027-03-10');
  await page.selectOption('#exStatus', 'active');
  await page.check(`.ex-sp-cb[value="${rahul.id}"]`);
  await page.click('#exWaOn');
  assert.equal(await page.getAttribute('#exWaOn', 'aria-checked'), 'false');
  await page.selectOption('#exEmailWelcome', String(tpl.body.id));
  assert.match(await toastAfter(page, () => page.click('#exSubmitBtn')), /Start date must be on or before end date/);
  assert.ok(await modalOpen(page), 'the form stays open with everything typed');
  assert.equal(await page.inputValue('#exName'), name);
  await page.fill('#exEnd', '2027-03-14');
  assert.match(await toastAfter(page, () => page.click('#exSubmitBtn')), /Exhibition saved/);
  await page.waitForFunction(() => !document.getElementById('modalBackdrop').classList.contains('open'));
  const row = page.locator('#exhibitionsTableBody tr', { hasText: name });
  await row.waitFor();
  await page.waitForFunction((n) => Number(document.getElementById('navCountExhibitions').textContent) === n, countBefore + 1);

  const ex = (await c.api('GET', '/api/exhibitions', { token: admin })).body.exhibitions.find((e) => e.name === name);
  assert.ok(ex, 'saved');
  assert.equal(ex.city, 'Mumbai');
  assert.equal(Number(ex.wa_welcome_enabled), 0, 'WhatsApp welcome off');
  assert.equal(Number(ex.email_welcome_enabled), 1, 'email welcome on');
  assert.equal(Number(ex.email_template_id), tpl.body.id, 'the chosen email is kept');
  assert.ok(ex.code, 'a code is made when left empty');
  const rep = await c.rep('rahul');
  assert.ok((await c.api('GET', '/api/auth/me', { token: rep })).body.exhibitions.some((e) => e.id === ex.id), 'the stall app lists it for rahul');

  // Edit from the list: filled in as saved, Save off until a change.
  await row.locator('.edit-ex-btn').click();
  await page.waitForSelector('#exForm');
  await wait(200);
  assert.equal(await page.inputValue('#exName'), name);
  assert.equal(await page.inputValue('#exEmailWelcome'), String(tpl.body.id));
  assert.equal(await page.getAttribute('#exWaOn', 'aria-checked'), 'false');
  assert.ok(await page.$eval(`.ex-sp-cb[value="${rahul.id}"]`, (cb) => cb.checked));
  assert.ok(await page.isDisabled('#exSubmitBtn'));
  await page.selectOption('#exStatus', 'completed');
  assert.ok(await page.isEnabled('#exSubmitBtn'));
  assert.match(await toastAfter(page, () => page.click('#exSubmitBtn')), /Exhibition saved/);
  await row.locator('.badge', { hasText: 'COMPLETED' }).waitFor();
  assert.ok(!(await c.api('GET', '/api/auth/me', { token: rep })).body.exhibitions.some((e) => e.id === ex.id), 'a completed exhibition leaves the stall app');

  // The details panel shows the welcome settings.
  await row.locator('td').first().click();
  await page.waitForSelector('#drawerBackdrop.open');
  assert.match(await page.textContent('#drawerBody'), new RegExp(tpl.body.templates.find((t) => t.id === tpl.body.id).label));
  await page.click('#drawerCloseBtn');
  await page.waitForFunction(() => !document.getElementById('drawerBackdrop').classList.contains('open'));

  // Archive asks first, then the row and the count go.
  await row.locator('.arch-ex-btn').click();
  await page.waitForSelector('#confirmProceedBtn');
  assert.match(await page.textContent('#modalBody'), /Archive ".*"\?/);
  assert.match(await toastAfter(page, () => page.click('#confirmProceedBtn')), /Exhibition archived/);
  await row.waitFor({ state: 'detached' });
  await page.waitForFunction((n) => Number(document.getElementById('navCountExhibitions').textContent) === n, countBefore);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SHELL20 exhibitions: a code already used is refused with a message; required fields are checked by the browser', { skip: !LOCAL }, async () => {
  const admin = await c.admin();
  const code = `QADUP${uniq()}`.toUpperCase().slice(0, 20);
  const first = await c.api('POST', '/api/exhibitions', { token: admin, body: { name: `QA Dup ${code}`, code, venue: 'Hall 1', city: 'Pune', start_date: '2027-05-01', end_date: '2027-05-03', status: 'upcoming' } });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const { ctx, page } = await openAdmin({ path: '/admin/exhibitions' });
  await page.waitForSelector('#exhibitionsTableBody tr[data-row-id]');
  await page.click('#openNewExhibitionBtn');
  await page.waitForSelector('#exForm');
  await page.fill('#exCode', code);
  await page.click('#exSubmitBtn');
  assert.ok(await page.$eval('#exName', (i) => i.validity.valueMissing), 'the name is required');
  await page.fill('#exName', 'QA Second Dup');
  await page.fill('#exVenue', 'Hall 2');
  assert.match(await toastAfter(page, () => page.click('#exSubmitBtn')), /An exhibition with this code already exists/);
  assert.ok(await modalOpen(page));
  await ctx.close();
});

test('SHELL21 editing an exhibition with the Code box emptied keeps (or makes) a code instead of "Code is required"', { skip: !LOCAL }, async () => {
  // Code is optional on the form: an edit with the box emptied keeps the exhibition's code (one with no code gets
  // one made the way create makes it).
  const admin = await c.admin();
  const ex = (await c.api('GET', '/api/exhibitions', { token: admin })).body.exhibitions[0];
  const r = await c.api('PUT', `/api/exhibitions/${ex.id}`, { token: admin, body: { name: ex.name, venue: ex.venue, code: '', start_date: ex.start_date, end_date: ex.end_date, status: ex.status } });
  assert.equal(r.status, 200, `answered ${r.status} ${JSON.stringify(r.body)}`);
});

test('SHELL48 archiving a cancelled exhibition keeps it "cancelled"', { skip: !LOCAL }, async () => {
  // Archiving only sets archived_at: the exhibition keeps its own status. Archived ones are listed with
  // ?includeArchived=1 (or ?archivedOnly=1) and brought back with POST /api/exhibitions/:id/restore.
  const admin = await c.admin();
  const made = await c.api('POST', '/api/exhibitions', { token: admin, body: { name: `QA Cancelled ${uniq()}`, venue: 'Hall 9', city: 'Surat', start_date: '2027-06-01', end_date: '2027-06-02', status: 'cancelled' } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const id = made.body.exhibition ? made.body.exhibition.id : made.body.id;
  assert.equal((await c.api('PATCH', `/api/exhibitions/${id}/archive`, { token: admin })).status, 200);
  const all = (await c.api('GET', '/api/exhibitions?includeArchived=true', { token: admin })).body.exhibitions;
  const ex = all.find((e) => e.id === id);
  assert.ok(ex && ex.archived_at, 'archived');
  assert.equal(ex.status, 'cancelled', 'status is not rewritten to completed');

  // On screen: "Show archived" lists it with its own status and the day it was archived; Restore brings it back.
  const { ctx, page, errors } = await openAdmin({ path: '/admin/exhibitions' });
  await page.waitForSelector('#exhibitionsTableBody tr[data-row-id]');
  const row = page.locator('#exhibitionsTableBody tr', { hasText: ex.name });
  assert.equal(await row.count(), 0, 'not in the list of current exhibitions');
  await page.click('#exShowArchived');
  await row.waitFor();
  assert.equal((await row.locator('.badge').innerText()).trim(), 'Cancelled');
  assert.match(await row.locator('.ex-archived-note').innerText(), /^Archived \d{1,2} [A-Z][a-z]{2} \d{4}$/);
  assert.match(await toastAfter(page, () => row.locator('.restore-ex-btn').click()), new RegExp(`Exhibition restored: ${ex.name}`));
  await row.waitFor({ state: 'detached' });
  await page.click('#exShowArchived');
  await row.waitFor();
  assert.equal((await row.locator('.badge').innerText()).trim(), 'Cancelled', 'back in the list, still cancelled');
  assert.deepEqual(errors, []);
  await ctx.close();
  const back = (await c.api('GET', '/api/exhibitions', { token: admin })).body.exhibitions.find((e) => e.id === id);
  assert.ok(back && !back.archived_at, 'restored');
});

test('SHELL47 a new exhibition starts on today\'s date in India, also just after midnight', async () => {
  // openExhibitionModal() fills Start and End with LiscoTime.today(), the India date, whatever the computer's
  // time zone; End can't be set before Start (its min follows Start).
  const { ctx, page } = await newPage({ timezoneId: 'Asia/Kolkata' });
  await ctx.clock.setFixedTime(new Date('2027-03-09T19:30:00Z')); // 10 March 2027, 01:00 in India
  await page.goto(`${base}/admin/exhibitions`);
  await signIn(page);
  await page.waitForSelector('#exhibitionsTableBody tr[data-row-id]');
  await page.click('#openNewExhibitionBtn');
  await page.waitForSelector('#exForm');
  const dates = [await page.inputValue('#exStart'), await page.inputValue('#exEnd')];
  const endMin = await page.getAttribute('#exEnd', 'min');
  await ctx.close();
  assert.deepEqual(dates, ['2027-03-10', '2027-03-10']);
  assert.equal(endMin, '2027-03-10');
});

// ==================================================================================================
// Salespeople
// ==================================================================================================

test('SHELL22 salespeople: create with checks (email, username, password, duplicates), search, and the new account signs in to the stall app', { skip: !LOCAL }, async () => {
  const { ctx, page, errors } = await openAdmin({ path: '/admin/salespeople' });
  await page.waitForSelector('#salespeopleTableBody tr[data-row-id]');
  const countBefore = Number(await page.textContent('#navCountSalespeople'));
  const tag = uniq();
  const username = `qanew${tag}`;
  const fullName = `Kavya Iyer ${tag}`;
  await page.click('#openNewSalespersonBtn');
  await page.waitForSelector('#spForm');
  await wait(200);
  assert.ok(await page.isDisabled('#spSubmitBtn'), 'Create stays off until something is filled in');
  await page.fill('#spName', fullName);
  await page.fill('#spUsername', username);
  await page.fill('#spEmail', 'not-an-email');
  await page.fill('#spPassword', 'GoodPass2026');
  await page.click('#spSubmitBtn');
  assert.ok(await page.$eval('#spEmail', (i) => i.validity.typeMismatch), 'the browser flags a bad email');
  await page.fill('#spEmail', `${username}@example.com`);
  await page.fill('#spUsername', 'Kavya Iyer'); // a space is not allowed
  assert.match(await toastAfter(page, () => page.click('#spSubmitBtn')), /Username must be 3-60 characters/);
  await page.fill('#spUsername', 'rahul');
  assert.match(await toastAfter(page, () => page.click('#spSubmitBtn')), /Another user already has this username\./);
  await page.fill('#spUsername', username);
  await page.fill('#spPassword', 'onlyletterspassword');
  assert.match(await toastAfter(page, () => page.click('#spSubmitBtn')), /at least one letter and one number/);
  await page.fill('#spPassword', 'GoodPass2026');
  const firstEx = await page.$eval('.sp-ex-cb', (cb) => cb.value);
  await page.check(`.sp-ex-cb[value="${firstEx}"]`);
  assert.match(await toastAfter(page, () => page.click('#spSubmitBtn')), /Salesperson created/);
  await page.waitForFunction(() => !document.getElementById('modalBackdrop').classList.contains('open'));
  await page.locator('#salespeopleTableBody tr', { hasText: username }).waitFor();
  await page.waitForFunction((n) => Number(document.getElementById('navCountSalespeople').textContent) === n, countBefore + 1);

  await page.fill('#spSearchInput', `KAVYA IYER ${tag}`.toUpperCase());
  await page.waitForFunction(() => document.querySelectorAll('#salespeopleTableBody tr[data-row-id]').length === 1);
  assert.ok((await page.textContent('#salespeopleTableBody')).includes(fullName), 'search ignores upper/lower case');
  await page.fill('#spSearchInput', 'zz-nobody-zz');
  await page.waitForSelector('#salespeopleTableBody .empty-state');
  assert.match(await page.textContent('#salespeopleTableBody'), /No matching salespeople found/);
  await page.fill('#spSearchInput', '');

  const login = await loginStatus(username, 'GoodPass2026');
  assert.equal(login.status, 200);
  const me = (await c.api('GET', '/api/auth/me', { token: login.token })).body;
  assert.equal(String(me.user.assigned_exhibition_id), firstEx, 'main exhibition is the one ticked');
  assert.ok(me.exhibitions.some((e) => String(e.id) === firstEx), 'the stall app lists it');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SHELL23 editing only a salesperson\'s phone keeps their main exhibition', { skip: !LOCAL }, async () => {
  // The form has a "Main exhibition" choice among the ticked exhibitions, set to the salesperson's own main
  // exhibition while it stays ticked; saving sends that one, so an unrelated edit doesn't move it.
  const admin = await c.admin();
  const exs = (await c.api('GET', '/api/exhibitions', { token: admin })).body.exhibitions.filter((e) => e.status === 'active');
  assert.ok(exs.length >= 2, 'two active exhibitions are seeded');
  const listFirst = exs[0].id; // the modal lists exhibitions in this order
  const main = exs[1].id;
  const sp = await makeSalesperson(admin, { exhibitionIds: [main, listFirst], main });
  assert.equal((await salespersonRow(admin, sp.username)).assigned_exhibition_id, main);
  const { ctx, page } = await openAdmin({ path: '/admin/salespeople' });
  const row = page.locator('#salespeopleTableBody tr', { hasText: sp.username });
  await row.locator('.edit-sp-btn').click();
  await page.waitForSelector('#spForm');
  assert.equal(await page.inputValue('#spMain'), String(main), 'the form shows their main exhibition');
  assert.deepEqual((await page.$$eval('#spMain option', (os) => os.map((o) => Number(o.value)))).sort((a, b) => a - b),
    [main, listFirst].sort((a, b) => a - b), 'the choice lists the ticked exhibitions');
  await page.fill('#spPhone', '98250 99999');
  assert.match(await toastAfter(page, () => page.click('#spSubmitBtn')), /Salesperson updated/);
  await ctx.close();
  const after = await salespersonRow(admin, sp.username);
  assert.equal(after.phone, '98250 99999');
  assert.equal(after.assigned_exhibition_id, main, 'the main exhibition did not change');
});

test('SHELL24 salespeople: edit is filled in, Save stays off until a change; a new password signs the old sessions out', { skip: !LOCAL }, async () => {
  const admin = await c.admin();
  const exs = (await c.api('GET', '/api/exhibitions', { token: admin })).body.exhibitions;
  const sp = await makeSalesperson(admin, { exhibitionIds: [exs[0].id] });
  const oldToken = (await loginStatus(sp.username, sp.password)).token;
  const { ctx, page, errors } = await openAdmin({ path: '/admin/salespeople' });
  const row = page.locator('#salespeopleTableBody tr', { hasText: sp.username });
  await row.locator('.edit-sp-btn').click();
  await page.waitForSelector('#spForm');
  await wait(200);
  assert.equal(await page.inputValue('#spUsername'), sp.username);
  assert.equal(await page.inputValue('#spEmail'), sp.email);
  assert.equal(await page.inputValue('#spPassword'), '', 'the password box is empty (blank keeps the old one)');
  assert.ok(await page.$eval(`.sp-ex-cb[value="${exs[0].id}"]`, (cb) => cb.checked));
  assert.ok(await page.isDisabled('#spSubmitBtn'));
  await page.fill('#spPassword', 'ResetPass2026x');
  assert.ok(await page.isEnabled('#spSubmitBtn'));
  assert.match(await toastAfter(page, () => page.click('#spSubmitBtn')), /Salesperson updated/);
  assert.equal((await c.api('GET', '/api/auth/me', { token: oldToken })).status, 401, 'old session ended');
  assert.equal((await loginStatus(sp.username, sp.password)).status, 401, 'old password refused');
  assert.equal((await loginStatus(sp.username, 'ResetPass2026x')).status, 200, 'new password works');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SHELL25 salespeople: Deactivate asks first, signs them out and blocks sign-in; Activate lets them sign in again', { skip: !LOCAL }, async () => {
  const admin = await c.admin();
  const sp = await makeSalesperson(admin);
  const token = (await loginStatus(sp.username, sp.password)).token;
  const { ctx, page, errors } = await openAdmin({ path: '/admin/salespeople' });
  const row = page.locator('#salespeopleTableBody tr', { hasText: sp.username });
  await row.locator('.toggle-sp-btn', { hasText: 'Deactivate' }).click();
  await page.waitForSelector('#confirmProceedBtn');
  assert.match(await page.textContent('#modalBody'), new RegExp(`deactivate .*\\(${sp.username}\\)\\?`));
  await page.click('#confirmCancelBtn');
  assert.equal((await c.api('GET', '/api/auth/me', { token })).status, 200, 'Cancel changes nothing');
  await row.locator('.toggle-sp-btn').click();
  assert.match(await toastAfter(page, () => page.click('#confirmProceedBtn')), /Salesperson deactivated/);
  await row.locator('.badge', { hasText: 'INACTIVE' }).waitFor();
  assert.equal((await c.api('GET', '/api/auth/me', { token })).status, 401, 'signed out at once');
  const blocked = await loginStatus(sp.username, sp.password);
  assert.equal(blocked.status, 403);
  assert.match(blocked.error, /deactivated/);
  await row.locator('.toggle-sp-btn', { hasText: 'Activate' }).click();
  assert.match(await toastAfter(page, () => page.click('#confirmProceedBtn')), /Salesperson activated/);
  await row.locator('.badge', { hasText: 'ACTIVE' }).waitFor();
  assert.equal((await loginStatus(sp.username, sp.password)).status, 200);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SHELL26 reactivating a salesperson does not bring their old sessions back', { skip: !LOCAL }, async () => {
  // Deactivating (the Deactivate button, or is_active: false in the edit form) ends every session of the
  // salesperson, so a token from before (a lost or handed-back phone) stays dead after Activate.
  const admin = await c.admin();
  const sp = await makeSalesperson(admin);
  const token = (await loginStatus(sp.username, sp.password)).token;
  await c.api('PATCH', `/api/salespeople/${sp.id}/toggle`, { token: admin });
  assert.equal((await c.api('GET', '/api/auth/me', { token })).status, 401);
  await c.api('PATCH', `/api/salespeople/${sp.id}/toggle`, { token: admin });
  assert.equal((await c.api('GET', '/api/auth/me', { token })).status, 401, 'the pre-deactivation token stays dead');
});

test('SHELL27 salespeople "Last login" is shown in Indian time, not raw UTC', { skip: !LOCAL }, async () => {
  // The stored UTC time is shown in India time with LiscoTime.dateTime(), e.g. "15 Jan 2026, 12:43 pm"
  // (the Activity panel too, in plain words: admin_shell.test.js ASH12).
  const admin = await c.admin();
  const sp = await makeSalesperson(admin);
  await db.run('UPDATE users SET last_login_at = ? WHERE id = ?', ['2026-01-15 07:13:00', sp.id]);
  const { ctx, page } = await openAdmin({ path: '/admin/salespeople', timezoneId: 'Asia/Kolkata' });
  const cell = page.locator('#salespeopleTableBody tr', { hasText: sp.username }).locator('td').nth(4);
  const shown = (await cell.textContent()).trim();
  await ctx.close();
  assert.match(shown, /^15 Jan 2026, 12:43\s?pm$/i, `shows "${shown}"`);
});

test('SHELL28 sorting Salespeople by Enquiries orders 10 after 2', { skip: !LOCAL }, async () => {
  // Count cells such as "10 (0 today)" and "2 reps" carry data-sort-value="<number>", and cellSortValue() reads a
  // leading number, so they sort as numbers.
  const admin = await c.admin();
  const exId = (await c.api('GET', '/api/exhibitions', { token: admin })).body.exhibitions.find((e) => e.status === 'active').id;
  const busy = await makeSalesperson(admin, { exhibitionIds: [exId], main: exId, name: `QA Busy ${uniq()}` });
  const token = (await loginStatus(busy.username, busy.password)).token;
  for (let i = 0; i < 10; i += 1) {
    const r = await c.api('POST', '/api/enquiries', { token, body: { exhibition_id: exId, company_name: `Sort Co ${i}`, contact_name: `Sort Visitor ${i}`, mobile: qa.uniqueMobile(), products: [{ product_id: 1 }] } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  }
  const { ctx, page } = await openAdmin({ path: '/admin/salespeople' });
  await page.waitForSelector('#salespeopleTableBody tr[data-row-id]');
  await page.click('#view-salespeople thead .sort-btn:has-text("Enquiries")');
  const counts = await page.$$eval('#salespeopleTableBody tr[data-row-id]', (rows) => rows.map((r) => Number(r.cells[3].querySelector('strong').textContent)));
  await ctx.close();
  assert.deepEqual(counts, [...counts].sort((a, b) => a - b), `ascending order shown: ${counts.join(', ')}`);
});

// ==================================================================================================
// Sidebar
// ==================================================================================================

test('SHELL29 sidebar: one highlighted item, counts match the lists, a folded group stays folded after refresh', async () => {
  const admin = await c.admin();
  const { ctx, page, errors } = await openAdmin({ path: '/admin/salespeople' });
  await page.waitForFunction(() => document.getElementById('navCountProducts').textContent !== '');
  const counts = await page.evaluate(() => Object.fromEntries(['navCountEnquiries', 'navCountProducts', 'navCountExhibitions', 'navCountSalespeople'].map((id) => [id, Number(document.getElementById(id).textContent)])));
  const enq = (await c.api('GET', '/api/enquiries?limit=1', { token: admin })).body;
  assert.equal(counts.navCountEnquiries, Number(enq.total ?? enq.pagination?.total), 'enquiries');
  assert.equal(counts.navCountProducts, (await c.api('GET', '/api/products', { token: admin })).body.products.length, 'products');
  assert.equal(counts.navCountExhibitions, (await c.api('GET', '/api/exhibitions', { token: admin })).body.exhibitions.length, 'exhibitions');
  assert.equal(counts.navCountSalespeople, (await c.api('GET', '/api/salespeople', { token: admin })).body.salespeople.length, 'salespeople');
  const lit = () => page.$$eval('.side-link.active', (els) => els.map((e) => e.dataset.view + (e.dataset.channel ? `:${e.dataset.channel}` : '')));
  assert.deepEqual(await lit(), ['salespeople']);
  assert.equal(await page.getAttribute('.side-link.active', 'aria-current'), 'page');
  await goTo(page, 'tpl-invoice');
  assert.deepEqual(await lit(), ['templates']);
  assert.deepEqual(await page.$$eval('[data-subnav-view].active', (els) => els.map((e) => e.dataset.subnavView)), ['tpl-invoice']);
  await page.click('.side-link[data-view="documents"][data-channel="proforma"]');
  await page.waitForFunction(() => location.pathname === '/admin/proforma-invoices');
  assert.deepEqual(await lit(), ['documents:proforma']);

  // Fold the Conversations group (we are not inside it), refresh: still folded.
  const toggle = '.nav-group[data-group="conv"] .side-group-toggle';
  if ((await page.getAttribute(toggle, 'aria-expanded')) === 'true') await page.click(toggle);
  assert.equal(await page.getAttribute(toggle, 'aria-expanded'), 'false');
  assert.ok(await page.isHidden('.side-link[data-view="inbox"][data-channel="email"]'));
  await page.reload();
  await page.waitForSelector('#adminWorkspace:not(.hidden)');
  assert.equal(await page.getAttribute(toggle, 'aria-expanded'), 'false', 'remembered');
  await page.click(toggle);
  await page.click('.side-link[data-view="inbox"][data-channel="email"]');
  await page.waitForFunction(() => location.pathname === '/admin/conversations/email');
  assert.equal(await title(page), 'Email');
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ==================================================================================================
// Page addresses: refresh, deep links, unknown addresses, Back / Forward
// ==================================================================================================

const PAGES = [
  ['/admin', 'Dashboard'], ['/admin/enquiries', 'Enquiries'], ['/admin/calendar', 'Calendar'], ['/admin/calendar/2027-01', 'Calendar'],
  ['/admin/quotations', 'Quotations'], ['/admin/proforma-invoices', 'Proforma invoices'], ['/admin/tax-invoices', 'Tax invoices'],
  ['/admin/credit-notes', 'Credit notes'], ['/admin/payments', 'Payments'], ['/admin/customers', 'Customers'], ['/admin/products', 'Products'],
  ['/admin/conversations/whatsapp', 'WhatsApp'], ['/admin/conversations/email', 'Email'],
  ['/admin/templates/whatsapp', 'WhatsApp templates'], ['/admin/templates/email', 'Email templates'],
  ['/admin/templates/quotation', 'Quotation templates'], ['/admin/templates/proforma-invoice', 'Proforma invoice templates'],
  ['/admin/templates/tax-invoice', 'Tax invoice templates'], ['/admin/templates/credit-note', 'Credit note templates'],
  ['/admin/exhibitions', 'Exhibitions'], ['/admin/salespeople', 'Salespeople'],
  ['/admin/reports/sales', 'Reports'], ['/admin/reports/enquiries', 'Reports'], ['/admin/reports/salespeople', 'Reports'],
  ['/admin/reports/exhibitions', 'Reports'], ['/admin/reports/products', 'Reports'],
  ['/admin/settings/company', 'Company profile'], ['/admin/settings/branches-banks', 'Branches & banks'], ['/admin/settings/gst', 'GST rates'],
  ['/admin/settings/currencies', 'Currencies'], ['/admin/settings/documents', 'Documents'], ['/admin/settings/channels', 'Channels'],
  ['/admin/settings/saved-replies', 'Saved replies & labels'],
];

test('SHELL30 every admin address opens its page from a link and survives refresh, with one sidebar item lit', async () => {
  const { ctx, page, errors } = await openAdmin({});
  const look = () => page.evaluate(() => ({ path: location.pathname, title: document.getElementById('pageTitle').textContent, lit: document.querySelectorAll('.side-link.active').length }));
  const bad = [];
  for (const [path, want] of PAGES) {
    await page.goto(base + path);
    await settled(page);
    await page.waitForFunction((t) => document.getElementById('pageTitle').textContent === t, want, { timeout: 5000 }).catch(() => {});
    const first = await look();
    await page.reload();
    await settled(page);
    await page.waitForFunction((t) => document.getElementById('pageTitle').textContent === t, want, { timeout: 5000 }).catch(() => {});
    const again = await look();
    for (const [when, got] of [['opened', first], ['refreshed', again]]) {
      if (got.path !== path || got.title !== want || got.lit !== 1) bad.push(`${path} ${when}: ${JSON.stringify(got)}`);
    }
  }
  assert.deepEqual(bad, []);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SHELL31 unknown or broken addresses land on a sensible page and the address is corrected', async () => {
  const { ctx, page, errors } = await openAdmin({});
  const bad = [];
  for (const [path, wantPath, wantTitle] of [
    ['/admin/does-not-exist', '/admin', 'Dashboard'],
    ['/admin/settings/nope', '/admin/settings/company', 'Company profile'],
    ['/admin/templates/nope', '/admin/templates/whatsapp', 'WhatsApp templates'],
    ['/admin/reports/nope', '/admin/reports/sales', 'Reports'],
    ['/admin/conversations/sms', '/admin/conversations/whatsapp', 'WhatsApp'],
    ['/admin/conversations/whatsapp/999999', '/admin/conversations/whatsapp', 'WhatsApp'],
    ['/admin/exhibitions?exhibition=999999', '/admin/exhibitions', 'Exhibitions'],
    ['/admin/salespeople?salesperson=999999', '/admin/salespeople', 'Salespeople'],
    ['/admin/enquiries?enquiry=999999', '/admin/enquiries', 'Enquiries'],
    ['/admin/profile', '/admin/settings/company', 'Company profile'],
  ]) {
    await page.goto(base + path);
    await settled(page);
    const ok = await page.waitForFunction(([p, t]) => location.pathname + location.search === p && document.getElementById('pageTitle').textContent === t
      && !document.getElementById('drawerBackdrop').classList.contains('open'), [wantPath, wantTitle], { timeout: 5000 }).then(() => true, () => false);
    if (!ok) bad.push(`${path} -> ${await where(page)} "${await title(page)}"`);
  }
  assert.deepEqual(bad, []);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SHELL32 a link to a product that does not exist says so once and cleans up its address', async () => {
  // The product panel that can't load says "That product doesn't exist any more" once and drops ?product= from the
  // address (LiscoPanels.closed), so a refresh shows the plain list without the message.
  const { ctx, page, errors } = await openAdmin({ path: '/admin/products?product=999999' });
  const toastsNow = () => page.$$eval('#toastContainer .toast', (ts) => ts.map((t) => t.textContent.trim()).filter((t) => t && !/^Signed in to/.test(t)));
  const cleaned = await page.waitForFunction(() => location.pathname + location.search === '/admin/products', null, { timeout: 4000 }).then(() => true, () => false);
  const url = await where(page);
  await wait(600);
  const said = await toastsNow();
  await page.reload();
  await page.waitForSelector('#productsList tbody tr');
  await wait(800);
  const saidAfterRefresh = await toastsNow();
  const panelAfterRefresh = await drawerOpen(page);
  const urlAfterRefresh = await where(page);
  await ctx.close();
  assert.ok(cleaned, `address stays ${url}`);
  assert.deepEqual(said, ["That product doesn't exist any more"], 'said once');
  assert.deepEqual(saidAfterRefresh, [], 'nothing said after a refresh');
  assert.equal(panelAfterRefresh, false);
  assert.equal(urlAfterRefresh, '/admin/products');
  assert.deepEqual(errors, []);
});

test('SHELL33 Back and Forward walk through pages, Settings and Templates menus, a details panel and Reports tabs', async () => {
  const { ctx, page, errors } = await openAdmin({});
  const steps = [await where(page)];
  const step = async (fn) => { await fn(); await wait(250); const u = await where(page); if (u !== steps[steps.length - 1]) steps.push(u); };
  await step(() => goTo(page, 'salespeople'));
  await page.waitForSelector('#salespeopleTableBody tr[data-row-id]');
  await step(async () => { await page.locator('#salespeopleTableBody tr[data-row-id] td').first().click(); await page.waitForSelector('#drawerBackdrop.open'); });
  assert.match(steps[steps.length - 1], /^\/admin\/salespeople\?salesperson=\d+$/);
  await step(async () => {
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('drawerBackdrop').classList.contains('open') && !/salesperson=/.test(location.search));
  });
  await step(() => goTo(page, 'company'));
  await step(() => goTo(page, 'taxes'));
  await step(async () => { await page.click('.side-link[data-view="templates"]'); await page.waitForSelector('#templatesShell:not(.hidden)'); });
  await step(async () => { await page.click('[data-subnav-view="email-templates"]'); await page.waitForSelector('#view-email-templates:not(.hidden)'); });
  await step(() => goTo(page, 'reports'));
  await step(async () => { await page.click('[data-rep-tab="products"]'); await page.waitForFunction(() => location.pathname === '/admin/reports/products'); });
  // Closing a panel takes its step back out of the history (LiscoPanels.closed() goes Back), so the trail has the
  // page once, without the closed panel.
  const trail = steps
    .filter((u, i) => !(i > 0 && /\?salesperson=/.test(u) && steps[i + 1] === steps[i - 1]))
    .filter((u, i, all) => i === 0 || u !== all[i - 1]);
  const expectedBack = trail.slice(0, -1).reverse();
  const walked = [];
  for (let i = 0; i < expectedBack.length; i += 1) {
    await page.evaluate(() => history.back());
    await page.waitForFunction((u) => location.pathname + location.search === u, expectedBack[i], { timeout: 4000 }).catch(() => {});
    walked.push(await where(page));
  }
  assert.deepEqual(walked, expectedBack, `visited ${steps.join(' > ')}`);
  for (const u of trail.slice(1, 3)) {
    await page.evaluate(() => history.forward());
    await page.waitForFunction((x) => location.pathname + location.search === x, u, { timeout: 4000 }).catch(() => {});
    assert.equal(await where(page), u, 'Forward');
  }
  assert.equal(await title(page), 'Company profile');
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ==================================================================================================
// The two form rules on every pop-up form: Save off until a change; every way out asks first
// ==================================================================================================

const MODAL = '#modalBackdrop';
const SHEET = '.docs-overlay';
const MODAL_EXITS = ['#modalCloseBtn', 'Escape', 'backdrop', 'Back'];
const SHEET_EXITS = ['.docs-overlay [data-act="close"]', '.docs-foot [data-act="close"]', 'Escape', 'backdrop', 'Back'];

async function exitBy(page, how, box) {
  if (how === 'Escape') return page.keyboard.press('Escape');
  if (how === 'Back') return page.evaluate(() => history.back());
  if (how === 'backdrop') {
    const pt = await page.evaluate((s) => { const r = [...document.querySelectorAll(s)].pop().getBoundingClientRect(); return { x: r.left + 4, y: r.top + 4 }; }, box);
    return page.mouse.click(pt.x, pt.y);
  }
  return page.locator(how).first().click();
}
const boxOpen = (page, box) => page.evaluate((s) => {
  const el = [...document.querySelectorAll(s)].pop();
  return Boolean(el && el.getClientRects().length && (el.id !== 'modalBackdrop' || el.classList.contains('open')));
}, box);

async function closeEverything(page) {
  for (let i = 0; i < 5; i += 1) {
    if (await prompting(page)) { await leaveAnyway(page); continue; }
    let clicked = false;
    if (await page.locator('.docs-overlay [data-act="close"]').count()) { await page.locator('.docs-overlay [data-act="close"]').last().click(); clicked = true; }
    else if (await modalOpen(page)) { await page.click('#modalCloseBtn'); clicked = true; }
    else if (await drawerOpen(page)) { await page.click('#drawerCloseBtn'); clicked = true; }
    if (!clicked) return;
    await page.waitForSelector('.unsaved-layer', { timeout: 400 }).catch(() => {});
  }
}

// Opens a pop-up form, checks the Save rule, then tries every way out (each must ask; "Keep editing" keeps it),
// and finally refresh (the browser's "Leave site?"). Problems are collected so one does not hide the others.
async function checkPopup(page, cfg, problems) {
  const say = (m) => problems.push(`${cfg.name}: ${m}`);
  await goTo(page, cfg.view);
  await cfg.open(page);
  await page.waitForSelector(cfg.save, { state: 'attached' });
  await wait(300);
  // save-state.js re-reads the form a tick after a click (switches, "insert field"), so look a moment later.
  const saveOff = async () => { await wait(150); return page.$eval(cfg.save, (b) => b.disabled); };
  if (!(await saveOff())) say('Save is on before anything changed');
  await cfg.change(page);
  if (await saveOff()) say('Save stays off after a change');
  if (cfg.revert) {
    await cfg.revert(page);
    if (!(await saveOff())) say('Save stays on after the change is undone');
    await cfg.change(page);
  }
  for (const how of cfg.exits) {
    const asked = await promptAfter(page, () => exitBy(page, how, cfg.box));
    if (!asked) {
      const open = await boxOpen(page, cfg.box);
      say(`${how}: ${open ? 'did nothing' : 'closed without asking'}`);
      if (!open) return;
      continue;
    }
    await keepEditing(page);
    if (!(await boxOpen(page, cfg.box))) { say(`${how}: "Keep editing" closed it anyway`); return; }
  }
  if (!(await refreshAsks(page))) say('refresh: no "Leave site?" warning');
  await closeEverything(page);
  if (await boxOpen(page, cfg.box)) say('could not be closed with Leave');
}

const fillWith = (sel, value) => (page) => page.fill(sel, value);

test('SHELL34 pop-up forms for people and events: Save off until a change; ×, Cancel, Escape, backdrop, Back and refresh all ask first', async () => {
  const { ctx, page, errors } = await openAdmin({});
  const problems = [];
  const cases = [
    { name: 'new salesperson', view: 'salespeople', open: (p) => p.click('#openNewSalespersonBtn'), save: '#spSubmitBtn', box: MODAL, change: fillWith('#spName', 'QA Person'), revert: fillWith('#spName', ''), exits: MODAL_EXITS },
    { name: 'edit salesperson', view: 'salespeople', open: (p) => p.locator('#salespeopleTableBody .edit-sp-btn').first().click(), save: '#spSubmitBtn', box: MODAL, change: fillWith('#spPhone', '90000 00000'), exits: MODAL_EXITS },
    { name: 'new exhibition', view: 'exhibitions', open: (p) => p.click('#openNewExhibitionBtn'), save: '#exSubmitBtn', box: MODAL, change: fillWith('#exName', 'QA Fair'), revert: fillWith('#exName', ''), exits: ['#exCancelBtn', ...MODAL_EXITS] },
    { name: 'edit exhibition (switch only)', view: 'exhibitions', open: (p) => p.locator('#exhibitionsTableBody .edit-ex-btn').first().click(), save: '#exSubmitBtn', box: MODAL, change: (p) => p.click('#exEmailOn'), revert: (p) => p.click('#exEmailOn'), exits: ['#exCancelBtn', ...MODAL_EXITS] },
    { name: 'edit exhibition (assigned salesperson only)', view: 'exhibitions', open: (p) => p.locator('#exhibitionsTableBody .edit-ex-btn').first().click(), save: '#exSubmitBtn', box: MODAL, change: (p) => p.locator('.ex-sp-cb').last().click(), revert: (p) => p.locator('.ex-sp-cb').last().click(), exits: MODAL_EXITS },
  ];
  for (const cfg of cases) {
    try { await checkPopup(page, cfg, problems); } catch (err) { problems.push(`${cfg.name}: ${err.message.split('\n')[0]}`); await closeEverything(page).catch(() => {}); }
  }
  assert.deepEqual(problems, []);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SHELL35 pop-up forms for products, templates and replies: Save off until a change; every way out asks first', async () => {
  const { ctx, page, errors } = await openAdmin({});
  const problems = [];
  const modalCancel = ['[data-modal-cancel]', ...MODAL_EXITS];
  const cases = [
    { name: 'new product', view: 'products', open: (p) => p.click('#openNewProductBtn'), save: '#prodSubmitBtn', box: MODAL, change: fillWith('#pName', 'QA Pump'), revert: fillWith('#pName', ''), exits: MODAL_EXITS },
    { name: 'edit product', view: 'products', open: (p) => p.locator('.edit-prod-btn').first().click(), save: '#prodSubmitBtn', box: MODAL, change: fillWith('#pUnit', 'Box'), exits: MODAL_EXITS },
    { name: 'new category', view: 'products', open: async (p) => { await p.click('[data-prodtab="categories"]'); await p.click('#openNewCategoryBtn'); }, save: '#catSubmitBtn', box: MODAL, change: fillWith('#catName', 'QA Cat'), revert: fillWith('#catName', ''), exits: MODAL_EXITS },
    { name: 'new saved reply', view: 'canned', open: (p) => p.click('#cannedAddBtn'), save: '#cannedSaveBtn', box: MODAL, change: fillWith('#cannedCode', 'qa'), revert: fillWith('#cannedCode', ''), exits: MODAL_EXITS },
    { name: 'new label', view: 'canned', open: (p) => p.click('#labelAddBtn'), save: '#labelSaveBtn', box: MODAL, change: fillWith('#labelName', 'QA label'), revert: fillWith('#labelName', ''), exits: MODAL_EXITS },
    { name: 'new email template', view: 'email-templates', open: (p) => p.click('#etAddBtn'), save: '#etSaveBtn', box: MODAL, change: fillWith('#etLabel', 'QA mail'), revert: fillWith('#etLabel', ''), exits: modalCancel },
    { name: 'edit email template (insert a field)', view: 'email-templates', open: (p) => p.locator('#etTableBody tr[data-id] td:nth-child(2)').first().click(), save: '#etSaveBtn', box: MODAL, change: (p) => p.locator('.et-insert').first().click(), exits: modalCancel },
    { name: 'new WhatsApp template', view: 'wa-templates', open: (p) => p.click('#wtAddBtn'), save: '#wtSubmitBtn', box: MODAL, change: fillWith('#wtLabel', 'QA wa'), revert: fillWith('#wtLabel', ''), exits: modalCancel },
  ];
  for (const cfg of cases) {
    try { await checkPopup(page, cfg, problems); } catch (err) { problems.push(`${cfg.name}: ${err.message.split('\n')[0]}`); await closeEverything(page).catch(() => {}); }
  }
  assert.deepEqual(problems, []);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SHELL36 sheets for customers, GST, branches, banks, currencies and print designs: Save off until a change; every way out asks first', async () => {
  const { ctx, page, errors } = await openAdmin({});
  const problems = [];
  const first = (sel, value) => (p) => p.locator(sel).first().fill(value);
  const cases = [
    { name: 'new customer', view: 'customers', open: (p) => p.locator('#view-customers button', { hasText: 'New customer' }).first().click(), save: '.docs-sheet [data-act="save"]', box: SHEET, change: fillWith('.docs-sheet [data-k="company_name"]', 'QA Co'), revert: fillWith('.docs-sheet [data-k="company_name"]', ''), exits: SHEET_EXITS },
    { name: 'new GST rate', view: 'taxes', open: (p) => p.click('[data-mount="taxes"] [data-act="new"]'), save: '.docs-sheet [data-act="save"]', box: SHEET, change: fillWith('.docs-sheet [data-k="name"]', 'GST 7%'), revert: fillWith('.docs-sheet [data-k="name"]', ''), exits: SHEET_EXITS },
    { name: 'edit GST rate', view: 'taxes', open: (p) => p.locator('[data-mount="taxes"] [data-tact="edit"]').first().click(), save: '.docs-sheet [data-act="save"]', box: SHEET, change: fillWith('.docs-sheet [data-k="description"]', 'edited'), exits: SHEET_EXITS },
    { name: 'new branch', view: 'billing', open: (p) => p.click('[data-act="addBranch"]'), save: '.docs-sheet [data-act="save"]', box: SHEET, change: first('.docs-sheet input', 'QA Branch'), revert: first('.docs-sheet input', ''), exits: SHEET_EXITS },
    { name: 'new bank', view: 'billing', open: (p) => p.click('[data-act="addBank"]'), save: '.docs-sheet [data-act="save"]', box: SHEET, change: first('.docs-sheet input', 'QA Bank'), revert: first('.docs-sheet input', ''), exits: SHEET_EXITS },
    { name: 'new currency', view: 'currencies', open: (p) => p.click('[data-mount="currencies"] [data-act="new"]'), save: '.docs-sheet [data-act="save"]', box: SHEET, change: first('.docs-sheet input', 'AED'), revert: first('.docs-sheet input', ''), exits: SHEET_EXITS },
    { name: 'edit quotation design', view: 'tpl-quotation', open: (p) => p.locator('[data-mount="tpl-quotation"] tr[data-id] td:nth-child(2)').first().click(), save: '.docs-sheet [data-act="save"]', box: SHEET, change: fillWith('.docs-sheet [data-el="name"]', 'Renamed design'), exits: SHEET_EXITS },
  ];
  for (const cfg of cases) {
    try { await checkPopup(page, cfg, problems); } catch (err) { problems.push(`${cfg.name}: ${err.message.split('\n')[0]}`); await closeEverything(page).catch(() => {}); }
  }
  assert.deepEqual(problems, []);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SHELL37 page forms (company details, your account, change password, document defaults): every way of leaving asks first', async () => {
  const { ctx, page, errors } = await openAdmin({});
  const problems = [];
  const days = '[data-mount="doc-defaults"] [data-k="quotation_validity_days"]';
  const forms = [
    { name: 'company details', view: 'company', ready: () => page.waitForFunction(() => document.getElementById('cpName').value !== ''), change: () => page.fill('#cpAddress', 'Unsaved address'), stays: '#cpAddress', value: 'Unsaved address' },
    { name: 'your account', view: 'company', ready: () => page.waitForFunction(() => document.getElementById('acctName').value !== ''), change: () => page.fill('#acctPhone', '99999 11111'), stays: '#acctPhone', value: '99999 11111' },
    { name: 'change password', view: 'company', ready: () => page.waitForSelector('#pwCurrent'), change: () => page.fill('#pwCurrent', 'half-typed'), stays: '#pwCurrent', value: 'half-typed' },
    { name: 'document defaults', view: 'doc-defaults', ready: () => page.waitForFunction((s) => document.querySelector(s) && document.querySelector(s).value !== '', days), change: () => page.fill(days, '45'), stays: days, value: '45' },
  ];
  const exits = [
    ['sidebar link', () => page.click('.side-link[data-view="dashboard"]')],
    ['Settings menu link', () => page.click('[data-subnav-view="taxes"]')],
    ['profile menu: My profile', async () => { await page.click('#profileBtn'); await page.click('[data-pm="profile"]'); }],
    ['profile menu: Sign out', async () => { await page.click('#profileBtn'); await page.click('#adminLogoutBtn'); }],
    ['browser Back', () => page.evaluate(() => history.back())],
  ];
  for (const f of forms) {
    await goTo(page, 'dashboard');
    await goTo(page, f.view);
    await f.ready();
    await wait(300);
    await f.change();
    for (const [how, act] of exits) {
      if (f.view === 'company' && how === 'profile menu: My profile') continue; // that is this page
      const asked = await promptAfter(page, act);
      if (!asked) { problems.push(`${f.name}: ${how} did not ask`); break; }
      await keepEditing(page);
      if (await page.isVisible('#profileMenu')) await page.keyboard.press('Escape');
      if ((await page.inputValue(f.stays).catch(() => '')) !== f.value) { problems.push(`${f.name}: ${how}: the typing was lost after "Keep editing"`); break; }
    }
    if (!(await refreshAsks(page))) problems.push(`${f.name}: refresh did not warn`);
    // Leave without saving.
    if (await promptAfter(page, () => page.click('.side-link[data-view="dashboard"]'))) await leaveAnyway(page);
    await page.waitForSelector('#view-dashboard:not(.hidden)');
  }
  assert.deepEqual(problems, []);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SHELL38 clicking a notification while editing asks before leaving', { skip: !LOCAL }, async () => {
  // A notification is a way to leave the page: with typing on it, the guard asks first.
  const rep = await c.rep('rahul');
  const ex = await qa.firstActiveExhibitionFor(c, rep);
  const r = await c.api('POST', '/api/enquiries', { token: rep, body: { exhibition_id: ex, company_name: 'Bell Guard Co', contact_name: `Bell Guard ${uniq()}`, mobile: qa.uniqueMobile(), products: [{ product_id: 1 }] } });
  assert.equal(r.status, 201);
  await wait(500);
  const { ctx, page } = await openAdmin({ path: '/admin/settings/company' });
  await page.waitForFunction(() => document.getElementById('cpName').value !== '');
  await page.fill('#cpAddress', 'Typed but not saved');
  await page.click('#notifBtn');
  await page.waitForSelector('#notifPanel .notif-item');
  const asked = await promptAfter(page, () => page.locator('#notifPanel .notif-item', { hasText: 'Bell Guard' }).first().click());
  const url = await where(page);
  await ctx.close();
  assert.ok(asked, `left for ${url} without asking`);
});

test('SHELL39 enquiry panel: edits on "Overview & Edit" are not dropped after looking at another tab, and Start chat asks first', { skip: !LOCAL }, async () => {
  // A form in a tab that isn't shown stays edited while the panel is open, so × after switching to History asks.
  // The panel's "Start chat"/"Open chat" button asks first too (LiscoUnsaved.ask) before it closes the panel for the chat.
  const { ctx, page } = await openAdmin({ path: '/admin/enquiries' });
  await page.waitForSelector('#enquiriesTableBody tr button');
  const openFirst = async () => {
    await page.locator('#enquiriesTableBody tr button').first().click();
    await page.waitForSelector('#drawerBackdrop.open #editEnquiryForm');
    await wait(300);
  };
  const problems = [];
  await openFirst();
  await page.fill('#edDesig', 'Purchase head');
  await page.click('[data-dtab="history"]');
  if (!(await promptAfter(page, () => page.click('#drawerCloseBtn')))) problems.push('× after switching to History closed the panel without asking');
  await closeEverything(page);
  await openFirst();
  const chat = page.locator('#drawerBody .conv-open-btn').first();
  if (await chat.count()) {
    const label = (await chat.textContent()).trim();
    await page.fill('#edDesig', 'Purchase head 2');
    if (!(await promptAfter(page, () => chat.click()))) problems.push(`"${label}" left for ${await where(page)} without asking`);
  }
  await ctx.close();
  assert.deepEqual(problems, []);
});

test('SHELL40 Escape on an open dropdown list closes just the list, even when the form has edits', async () => {
  // Was a bug during this audit: unsaved.js's Escape handler ran before dropdown.js's (both document capture,
  // unsaved.js loads first) and asked "Leave without saving?" with the list still open behind it. Fixed in the
  // working tree (unsaved.js closesOwnList()); kept as a regression test.
  const { ctx, page } = await openAdmin({ path: '/admin/exhibitions' });
  await page.waitForSelector('#exhibitionsTableBody tr[data-row-id]');
  await page.click('#openNewExhibitionBtn');
  await page.waitForSelector('#exForm');
  await page.fill('#exName', 'QA Fair with edits');
  await page.click('#exStatus');
  await page.waitForSelector('.lx-dd');
  await page.keyboard.press('Escape');
  await wait(300);
  const state = await page.evaluate(() => ({ prompt: Boolean(document.querySelector('.unsaved-layer')), list: Boolean(document.querySelector('.lx-dd')), modal: document.getElementById('modalBackdrop').classList.contains('open') }));
  await ctx.close();
  assert.deepEqual(state, { prompt: false, list: false, modal: true });
});

test('SHELL41 after "Leave" on Settings > Documents, coming back shows the saved values, not the discarded typing', async () => {
  // After "Leave" the typing is gone: opening the page again fills the form with the saved values.
  const { ctx, page } = await openAdmin({});
  const days = '[data-mount="doc-defaults"] [data-k="quotation_validity_days"]';
  await goTo(page, 'doc-defaults');
  await page.waitForFunction((s) => document.querySelector(s) && document.querySelector(s).value !== '', days);
  const saved = await page.inputValue(days);
  await page.fill(days, String(Number(saved) + 30));
  assert.ok(await promptAfter(page, () => page.click('.side-link[data-view="dashboard"]')));
  await leaveAnyway(page);
  await page.waitForSelector('#view-dashboard:not(.hidden)');
  await goTo(page, 'doc-defaults');
  await wait(800);
  const back = await page.evaluate((s) => ({ value: document.querySelector(s).value, saveOff: document.querySelector('[data-mount="doc-defaults"] [data-el="save"]').disabled }), days);
  await ctx.close();
  assert.deepEqual(back, { value: saved, saveOff: true });
});

// ==================================================================================================
// Dropdowns and layout
// ==================================================================================================

test('SHELL42 dropdowns: the styled list opens on screen, works with the keyboard, and Escape (no edits) closes only the list', async () => {
  const { ctx, page, errors } = await openAdmin({ path: '/admin/exhibitions', width: 1180, height: 720 });
  await page.waitForSelector('#exhibitionsTableBody tr[data-row-id]');
  await page.click('#openNewExhibitionBtn');
  await page.waitForSelector('#exForm');
  await page.click('#exStatus');
  await page.waitForSelector('.lx-dd');
  const box = await page.$eval('.lx-dd', (b) => { const r = b.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, vw: innerWidth, vh: innerHeight }; });
  assert.ok(box.top >= 0 && box.left >= 0 && box.bottom <= box.vh && box.right <= box.vw, `list on screen: ${JSON.stringify(box)}`);
  assert.deepEqual(await page.$$eval('.lx-dd .lx-dd-opt', (o) => o.map((x) => x.textContent.trim())), ['Active', 'Upcoming', 'Completed', 'Cancelled']);
  await page.keyboard.press('Escape');
  await page.waitForSelector('.lx-dd', { state: 'detached' });
  assert.ok(await modalOpen(page), 'the form stays open');
  assert.equal(await prompting(page), false);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'exStatus', 'focus returns to the field');
  await page.keyboard.press('Space');
  await page.waitForSelector('.lx-dd');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.lx-dd', { state: 'detached' });
  assert.equal(await page.inputValue('#exStatus'), 'upcoming', 'Space, ArrowDown, Enter picks the next option');
  assert.ok(await page.isEnabled('#exSubmitBtn'), 'a choice made with the keyboard turns Save on');
  await closeEverything(page);
  assert.deepEqual(errors, []);
  await ctx.close();
});

async function coveredHeaders(page, tbody) {
  return page.evaluate((tb) => {
    const table = document.querySelector(tb).closest('table');
    const ths = [...table.tHead.rows[0].cells];
    const last = ths[ths.length - 1].getBoundingClientRect();
    return ths.slice(0, -1).filter((th) => th.getBoundingClientRect().right > last.left + 2).map((th) => th.textContent.trim());
  }, tbody);
}

test('SHELL43 Exhibitions, Salespeople and Company profile fit 1440 and 1920 wide and a 390 phone without sideways scroll', async () => {
  for (const [width, height, mobile] of [[1440, 900, false], [1920, 1080, false], [390, 844, true]]) {
    const { ctx, page, errors } = await openAdmin({ width, height, mobile });
    for (const [path, ready] of [['/admin/exhibitions', '#exhibitionsTableBody tr[data-row-id]'], ['/admin/salespeople', '#salespeopleTableBody tr[data-row-id]'], ['/admin/settings/company', '#cpName']]) {
      await page.goto(base + path);
      await page.waitForSelector(ready);
      await wait(300);
      const sideways = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(sideways <= 1, `${width}px ${path}: page scrolls sideways by ${sideways}px`);
      if (!mobile && path !== '/admin/settings/company') assert.deepEqual(await coveredHeaders(page, ready.split(' ')[0]), [], `${width}px ${path}: no column hidden under Actions`);
    }
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

test('SHELL44 at 1180-1440 wide the Actions column covers no column of Exhibitions or Salespeople, and none is cut off', async () => {
  // The row actions are compact icon buttons with accessible names, and the tables fit their box from 1180 px, so the
  // pinned Actions column sits on nothing and no column needs sideways scrolling to be seen.
  const found = {};
  for (const width of [1180, 1280, 1366, 1440]) {
    const { ctx, page } = await openAdmin({ path: '/admin/exhibitions', width, height: 800 });
    for (const [path, tbody] of [['/admin/exhibitions', '#exhibitionsTableBody'], ['/admin/salespeople', '#salespeopleTableBody']]) {
      if (path !== '/admin/exhibitions') await page.goto(base + path);
      await page.waitForSelector(`${tbody} tr[data-row-id]`);
      await wait(300);
      const covered = await coveredHeaders(page, tbody);
      const sideways = await page.$eval(tbody, (tb) => { const box = tb.closest('.table-wrap'); return box.scrollWidth - box.clientWidth; });
      if (covered.length || sideways > 1) found[`${width} ${path}`] = { covered, sideways };
    }
    await ctx.close();
  }
  assert.deepEqual(found, {});
});

test('SHELL45 phone (390): the menu opens and closes from the overlay; profile menu and bell panel fit on screen', async () => {
  const { ctx, page, errors } = await openAdmin({ width: 390, height: 844, mobile: true });
  await page.click('#mobileMenuBtn');
  await page.waitForFunction(() => document.getElementById('adminSidebar').classList.contains('open'));
  assert.equal(await page.getAttribute('#mobileMenuBtn', 'aria-expanded'), 'true');
  await page.mouse.click(375, 420);
  await page.waitForFunction(() => !document.getElementById('adminSidebar').classList.contains('open'));
  for (const [btn, panel] of [['#profileBtn', '#profileMenu'], ['#notifBtn', '#notifPanel']]) {
    await page.click(btn);
    await page.waitForSelector(`${panel}:not(.hidden)`);
    const r = await page.$eval(panel, (el) => { const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom }; });
    assert.ok(r.left >= 0 && r.right <= 390 && r.top >= 0 && r.bottom <= 844, `${panel} on screen: ${JSON.stringify(r)}`);
    await page.keyboard.press('Escape');
    await page.waitForSelector(panel, { state: 'hidden' });
  }
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SHELL46 phone (390): Escape closes the open menu like every other pop-up', async () => {
  // Escape closes the phone menu (and its overlay), sets aria-expanded back to false and gives focus back to the
  // menu button.
  const { ctx, page, errors } = await openAdmin({ width: 390, height: 844, mobile: true });
  await page.click('#mobileMenuBtn');
  await page.waitForFunction(() => document.getElementById('adminSidebar').classList.contains('open'));
  await page.keyboard.press('Escape');
  const closed = await page.waitForFunction(() => !document.getElementById('adminSidebar').classList.contains('open'), null, { timeout: 1500 }).then(() => true, () => false);
  const after = await page.evaluate(() => ({
    overlay: document.getElementById('sidebarOverlay').classList.contains('open'),
    expanded: document.getElementById('mobileMenuBtn').getAttribute('aria-expanded'),
    focus: document.activeElement && document.activeElement.id,
  }));
  await ctx.close();
  assert.ok(closed);
  assert.deepEqual(after, { overlay: false, expanded: 'false', focus: 'mobileMenuBtn' });
  assert.deepEqual(errors, []);
});
