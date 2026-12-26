// QA NOTIF / PROF: the admin bell (new enquiries, overdue invoices) and the "My profile" page.
//   PROF03 the profile menu shows your account and its links, without the company logo or name.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const qa = require('./helpers');

let base;
let c;

test.before(async () => {
  base = await qa.start();
  c = qa.client(base);
});
test.after(() => qa.stop());

const notes = async (token) => (await c.api('GET', '/api/inbox/notifications?limit=50', { token })).body;

test('NOTIF01 a salesperson saving an enquiry alerts the admins with a link to it, not the salesperson', async () => {
  const admin = await c.admin();
  const rep = await c.rep('rahul');
  const before = await notes(admin);
  const ex = await qa.firstActiveExhibitionFor(c, rep);
  const contact = `Bell Visitor ${Date.now()}`;
  const r = await c.api('POST', '/api/enquiries', {
    token: rep,
    body: { exhibition_id: ex, company_name: 'Bell Test Co', contact_name: contact, mobile: qa.uniqueMobile(), products: [{ product_id: 1 }] },
  });
  assert.equal(r.status, 201);
  const id = r.body.enquiry?.id || r.body.id;
  let hit;
  for (let i = 0; i < 20 && !hit; i++) {
    await new Promise((res) => setTimeout(res, 100));
    hit = (await notes(admin)).notifications.find((n) => n.type === 'enquiry' && n.body.includes(contact));
  }
  assert.ok(hit, 'admin got a new-enquiry notification');
  assert.match(hit.body, /Bell Test Co/);
  assert.equal(hit.conversationId, null);
  if (id) assert.equal(hit.link, `/admin/enquiries?enquiry=${id}`);
  assert.equal(hit.read, false);
  assert.ok((await notes(admin)).unread > before.unread);
  const repNotes = await notes(rep);
  assert.ok(!repNotes.notifications.some((n) => n.type === 'enquiry' && n.body.includes(contact)), 'salesperson is not alerted');
});

test('NOTIF02 an issued invoice past its due date is announced to admins once', { skip: Boolean(process.env.QA_BASE_URL) }, async () => {
  const db = require('../../server/db');
  const { checkOverdueInvoices } = require('../../server/utils/overdue');
  const en = await db.get('SELECT id FROM enquiries ORDER BY id LIMIT 1');
  const creator = await db.get("SELECT id FROM users WHERE role = 'admin' LIMIT 1");
  const number = `INV-QA-${Date.now()}`;
  await db.run(
    `INSERT INTO sales_documents (doc_type, doc_number, enquiry_id, created_by, stage, customer_company, grand_total, amount_paid,
       payment_status, currency_code, valid_until, public_token, created_at)
     VALUES ('invoice', ?, ?, ?, 'issued', 'Overdue Traders', 11800, 1800, 'partial', 'INR', '2026-01-05', ?, '2026-01-01 10:00:00')`,
    [number, en.id, creator.id, crypto.randomBytes(24).toString('hex')]
  );
  assert.ok((await checkOverdueInvoices(new Date('2026-02-01T00:00:00Z'))) >= 1);
  assert.equal(await checkOverdueInvoices(new Date('2026-02-01T00:00:00Z')), 0, 'not announced twice');
  const admin = await c.admin();
  const hit = (await notes(admin)).notifications.find((n) => n.type === 'overdue' && n.body.includes(number));
  assert.ok(hit);
  assert.match(hit.body, /Overdue Traders/);
  assert.match(hit.body, /10,000/);
  assert.match(hit.link, /^\/admin\/tax-invoices\?doc=\d+$/);
  // Paid invoices and quotations are never announced.
  await db.run(
    `INSERT INTO sales_documents (doc_type, doc_number, enquiry_id, created_by, stage, grand_total, amount_paid, payment_status, valid_until, public_token, created_at)
     VALUES ('invoice', ?, ?, ?, 'issued', 500, 500, 'paid', '2026-01-05', ?, '2026-01-01 10:00:00')`,
    [`${number}-P`, en.id, creator.id, crypto.randomBytes(24).toString('hex')]
  );
  assert.equal(await checkOverdueInvoices(new Date('2026-02-01T00:00:00Z')), 0);
});

test('PROF01 anyone can update their own name, email and phone; bad input and a taken email are refused', async () => {
  const rep = await c.rep('rahul');
  const me = (await c.api('GET', '/api/auth/me', { token: rep })).body.user;
  assert.ok(me.created_at, 'join date is returned');
  const ok = await c.api('PUT', '/api/auth/me', { token: rep, body: { name: '  Rahul   Sharma ', email: me.email, phone: '98250 12345', role: 'admin' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.user.name, 'Rahul Sharma');
  assert.equal(ok.body.user.phone, '98250 12345');
  assert.equal(ok.body.user.role, 'salesperson', 'role cannot be changed here');
  for (const body of [{ name: 'R', email: me.email }, { name: 'Rahul', email: 'not-an-email' }, { name: 'Rahul', email: me.email, phone: '1'.repeat(30) }]) {
    assert.equal((await c.api('PUT', '/api/auth/me', { token: rep, body })).status, 400, JSON.stringify(body));
  }
  const admin = await c.admin();
  const adminEmail = (await c.api('GET', '/api/auth/me', { token: admin })).body.user.email;
  assert.equal((await c.api('PUT', '/api/auth/me', { token: rep, body: { name: 'Rahul', email: adminEmail.toUpperCase() } })).status, 409);
  assert.equal((await c.api('PUT', '/api/auth/me', { body: { name: 'Nobody', email: 'x@example.com' } })).status, 401);
});

test('PROF02 the admin top bar: bell count, and the profile menu opens Settings > Company profile', async (t) => {
  if (!qa.browserExe) return;
  const browser = await qa.launchBrowser();
  t.after(() => browser.close().catch(() => {}));
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/admin`);
  await page.fill('#adminUsername', 'admin');
  await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
  await page.click('#adminLoginBtn');
  await page.waitForSelector('#adminWorkspace:not(.hidden)');
  assert.equal(await page.locator('.sidebar-footer').count(), 0, 'account block moved out of the sidebar');
  await page.waitForFunction(() => !document.getElementById('notifBadge').classList.contains('hidden'));
  await page.click('#notifBtn');
  await page.waitForSelector('#notifPanel:not(.hidden) .notif-item');
  await page.click('#profileBtn');
  assert.ok(await page.isHidden('#notifPanel'), 'only one panel open at a time');
  assert.ok(await page.isVisible('#profileMenu'));
  assert.ok((await page.textContent('#adminNameLabel')).trim().length > 0);
  assert.equal(await page.locator('[data-pm="company"]').count(), 0, 'no separate Company details link');
  // My profile opens Settings > Company profile, with your own account filled in.
  await page.click('[data-pm="profile"]');
  await page.waitForFunction(() => location.pathname === '/admin/settings/company');
  await page.waitForFunction(() => document.getElementById('acctName').value.length > 0);
  assert.equal(await page.textContent('#pageTitle'), 'Company profile');
  assert.equal(await page.locator('#view-profile').count(), 0, 'the old My profile page is gone');
  assert.ok(await page.isVisible('#companyProfileForm'));
  assert.ok(await page.isDisabled('#acctSaveBtn'), 'Save stays off until something changes');
  await page.fill('#acctPhone', '98250 11111');
  assert.ok(await page.isEnabled('#acctSaveBtn'));
  await page.click('#acctDiscardBtn');
  assert.ok(await page.isDisabled('#acctSaveBtn'));
  // Change password goes to the password form on the same page.
  await page.click('#profileBtn');
  await page.click('[data-pm="password"]');
  await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'pwCurrent');
  assert.ok(await page.isDisabled('#pwBtn'), 'Change password stays off until typed in');
  await page.fill('#pwCurrent', 'not-the-password-1');
  await page.fill('#pwNew', 'BrandNewPass2026');
  await page.fill('#pwConfirm', 'BrandNewPass2026');
  await page.click('#pwBtn');
  await page.waitForSelector('#pwForm [data-el="error"]:not(.hidden)');
  assert.match(await page.textContent('#pwForm [data-el="error"]'), /current password is incorrect/i);
  assert.ok(await page.isVisible('#adminWorkspace'), 'a wrong current password does not sign you out');
  // The old address still works.
  await page.goto(`${base}/admin/profile`);
  await page.waitForSelector('#adminWorkspace:not(.hidden)');
  await page.waitForFunction(() => !document.getElementById('view-company').classList.contains('hidden'));
  assert.equal(await page.textContent('#pageTitle'), 'Company profile');
  await page.keyboard.press('Escape');
  assert.deepEqual(errors, []);
  await ctx.close();
  await browser.close();
});

test('PROF03 the profile menu has no company logo or name, only your account and its links', async (t) => {
  if (!qa.browserExe) return;
  const browser = await qa.launchBrowser();
  t.after(() => browser.close().catch(() => {}));
  const page = await (await browser.newContext({ viewport: { width: 1366, height: 768 } })).newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/admin`);
  await page.fill('#adminUsername', 'admin');
  await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
  await page.click('#adminLoginBtn');
  await page.waitForSelector('#adminWorkspace:not(.hidden)');
  await page.click('#profileBtn');
  await page.waitForSelector('#profileMenu:not(.hidden)');
  const menu = await page.evaluate(() => {
    const m = document.getElementById('profileMenu');
    return {
      imgs: m.querySelectorAll('img').length,
      first: m.firstElementChild.className,
      text: m.innerText,
      links: [...m.querySelectorAll('.pm-link')].map((b) => b.textContent.trim()),
    };
  });
  const company = (await c.api('GET', '/api/channels/status', { token: await c.admin() })).body.companyName;
  assert.equal(menu.imgs, 0, 'no logo in the menu');
  assert.equal(menu.first, 'pm-user', 'the menu starts with your account');
  assert.ok(company && !menu.text.includes(company), `the company name is not in the menu: ${menu.text}`);
  assert.ok(!/admin portal/i.test(menu.text));
  assert.deepEqual(menu.links, ['My profile', 'Change password', 'Open stall app', 'Sign out']);
  assert.deepEqual(errors, []);
});
