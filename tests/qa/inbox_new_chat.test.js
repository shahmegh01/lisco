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

test('INBOX01 "New chat": pick a visitor or type a new address; Start stays off until someone is chosen', async () => {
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
  assert.equal(await page.getAttribute('#lxSubject', 'placeholder'), 'Subject', 'the first email asks for a subject');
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
  await browser.close();
});
