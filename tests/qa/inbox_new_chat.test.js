// QA INBOX: an admin starts a new WhatsApp chat or email from the Conversations page ("New chat").
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./helpers');

let base;
let c;

test.before(async () => {
  base = await qa.start();
  c = qa.client(base);
});
test.after(() => qa.stop());

test('INBOX01 "New chat": pick a visitor or type a new address; Start stays off until someone is chosen', async (t) => {
  if (!qa.browserExe) return;
  // A visitor with an email address to find in the popup.
  const rep = await c.rep('rahul');
  const ex = await qa.firstActiveExhibitionFor(c, rep);
  const stamp = Date.now();
  const r = await c.api('POST', '/api/enquiries', {
    token: rep,
    body: { exhibition_id: ex, company_name: 'Newchat Works', contact_name: `Chat Visitor ${stamp}`, mobile: qa.uniqueMobile(), email: `visitor${stamp}@newchat.test`, products: [{ product_id: 1 }] },
  });
  assert.equal(r.status, 201);

  const browser = await qa.launchBrowser();
  t.after(() => browser.close());
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/admin`);
  await page.fill('#adminUsername', 'admin');
  await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
  await page.click('#adminLoginBtn');
  await page.waitForSelector('#adminWorkspace:not(.hidden)');
  await page.goto(`${base}/admin/conversations/email`);
  await page.waitForSelector('#lxNewChat');

  await page.click('#lxNewChat');
  await page.waitForSelector('.lx-dialog-newchat');
  assert.equal(await page.getAttribute('[data-nc-channel="email"]', 'aria-checked'), 'true', 'opens on the channel you are looking at');
  assert.ok(await page.isDisabled('.lx-dialog-newchat [data-ok]'), 'Start chat stays off until someone is chosen');

  // A visitor from the enquiries.
  await page.fill('#lxNcSearch', `Chat Visitor ${stamp}`);
  await page.waitForSelector(`.lx-nc-item:has-text("Chat Visitor ${stamp}")`);
  await page.click(`.lx-nc-item:has-text("Chat Visitor ${stamp}")`);
  assert.ok(await page.isEnabled('.lx-dialog-newchat [data-ok]'));
  assert.ok(await page.isHidden('#lxNcNameWrap'), 'no name to type for a known visitor');
  await page.click('.lx-dialog-newchat [data-ok]');
  await page.waitForSelector('.lx-dialog-newchat', { state: 'detached' });
  await page.waitForFunction((addr) => document.querySelector('.lx-head-sub') && document.querySelector('.lx-head-sub').textContent.includes(addr), `visitor${stamp}@newchat.test`);
  assert.match(await page.getAttribute('#lxSubject', 'placeholder'), /^Subject \(if left empty: "Following up on your visit"\)$/, 'the first email says what an empty subject becomes');
  assert.match(new URL(page.url()).pathname, /^\/admin\/conversations\/email\/\d+$/);

  // Someone new, on WhatsApp: the typed number becomes a "New contact" row.
  await page.click('#lxNewChat');
  await page.waitForSelector('.lx-dialog-newchat');
  await page.click('[data-nc-channel="whatsapp"]');
  const number = qa.uniqueMobile();
  await page.fill('#lxNcSearch', number);
  await page.waitForSelector('[data-nc-new]');
  await page.click('[data-nc-new]');
  assert.ok(await page.isVisible('#lxNcNameWrap'), 'a name can be given to a new contact');
  await page.fill('#lxNcName', 'Walk-in Buyer');
  await page.click('.lx-dialog-newchat [data-ok]');
  await page.waitForSelector('.lx-closed');
  assert.equal((await page.textContent('.lx-head-name')).trim(), 'Walk-in Buyer');
  assert.match(await page.textContent('.lx-closed'), /only with an approved template/);
  assert.match(new URL(page.url()).pathname, /^\/admin\/conversations\/whatsapp\/\d+$/, 'switches to the WhatsApp list');

  assert.deepEqual(errors, []);
  await ctx.close();
});

test('INBOX02 "New chat" with the address of someone who already has a chat opens that chat; an empty first subject is explained', async () => {
  if (!qa.browserExe) return;
  const admin = await c.admin();
  const email = `known${Date.now()}@newchat.test`;
  const made = await c.api('POST', '/api/inbox/conversations', { token: admin, body: { channel: 'email', email, name: 'Known Contact' } });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.equal(made.body.created, true);

  const browser = await qa.launchBrowser();
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.goto(`${base}/admin`);
    await page.fill('#adminUsername', 'admin');
    await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
    await page.click('#adminLoginBtn');
    await page.waitForSelector('#adminWorkspace:not(.hidden)');
    await page.goto(`${base}/admin/conversations/email`);
    await page.waitForSelector('#lxNewChat');
    await page.click('#lxNewChat');
    await page.waitForSelector('#lxNcSearch');
    await page.fill('#lxNcSearch', email.toUpperCase());
    // Not "New contact": the existing chat, with its name, and no Name box.
    await page.waitForSelector('[data-nc-known]');
    assert.equal(await page.locator('[data-nc-new]').count(), 0, 'no "New contact" row for an address that already has a chat');
    assert.match(await page.textContent('[data-nc-known]'), /Known Contact[\s\S]*Has a chat/);
    await page.click('[data-nc-known]');
    assert.equal(await page.isHidden('#lxNcNameWrap'), true, 'no Name box for an existing chat');
    assert.equal((await page.textContent('.lx-dialog [data-ok]')).trim(), 'Open chat');
    await page.click('.lx-dialog [data-ok]');
    await page.waitForFunction((id) => new RegExp(`/admin/conversations/email/${id}$`).test(window.location.pathname), made.body.id);

    // No email sent yet: the Subject box says what an empty subject becomes.
    await page.waitForSelector('#lxSubject');
    assert.match(await page.getAttribute('#lxSubject', 'placeholder'), /Following up on your visit/);
    const again = await c.api('POST', '/api/inbox/conversations', { token: admin, body: { channel: 'email', email } });
    assert.equal(again.body.id, made.body.id, 'still one chat');
    assert.equal(again.body.created, false);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await browser.close();
  }
});
