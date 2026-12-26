// QA NAV: every public route answers, links on the portal resolve, admin views open from the
// sidebar (desktop and the mobile menu), and the stall app's bottom tabs switch screens.
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./helpers');

let base;
let browser;

test.before(async () => {
  base = await qa.start();
  assert.ok(qa.browserExe, 'Chrome or Edge must be installed for browser tests');
  browser = await qa.launchBrowser();
});
test.after(async () => {
  if (browser) await browser.close();
  await qa.stop();
});

test('NAV01 page routes and static files respond', async () => {
  for (const [p, status, type] of [
    ['/', 200, 'text/html'], ['/admin', 200, 'text/html'], ['/app', 200, 'text/html'], ['/sales', 200, 'text/html'],
    ['/manifest.json', 200, 'application/json'], ['/sw.js', 200, 'javascript'], ['/robots.txt', 200, 'text/plain'],
    ['/favicon.ico', 200, 'svg'], ['/api/health', 200, 'application/json'],
  ]) {
    const res = await fetch(base + p);
    assert.equal(res.status, status, p);
    assert.match(res.headers.get('content-type') || '', new RegExp(type), p);
  }
});

test('NAV02 source, env and database files are not served', async () => {
  for (const p of ['/.env', '/server/config.js', '/package.json', '/data/exhibition.db', '/../server/index.js']) {
    const res = await fetch(base + p);
    assert.equal(res.status, 404, p);
  }
});

test('NAV03 unknown API paths answer 404 in JSON', async () => {
  const res = await fetch(`${base}/api/does-not-exist`);
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'Not found' });
});

test('NAV04 every link on the portal resolves', async () => {
  const page = await browser.newPage();
  await page.goto(`${base}/`, { waitUntil: 'networkidle' });
  const hrefs = await page.$$eval('a[href]', (as) => [...new Set(as.map((a) => a.getAttribute('href')))]);
  assert.ok(hrefs.length > 0);
  for (const href of hrefs) {
    if (href.startsWith('#')) {
      assert.ok(await page.$(href) || href === '#', `anchor target ${href} exists`);
      continue;
    }
    if (/^(mailto|tel|https?):/.test(href) && !href.startsWith(base)) continue;
    const res = await fetch(new URL(href, base));
    assert.equal(res.status, 200, href);
  }
  await page.close();
});

async function adminPage(width) {
  const ctx = await browser.newContext({ viewport: { width, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/admin`, { waitUntil: 'networkidle' });
  await page.fill('#adminUsername', 'admin');
  await page.fill('#adminPassword', qa.ADMIN_PASSWORD);
  await page.click('#adminLoginBtn');
  await page.waitForSelector('#view-dashboard:not(.hidden)');
  return { ctx, page, errors };
}

const VIEWS = ['dashboard', 'enquiries', 'customers', 'documents', 'payments', 'salespeople', 'exhibitions', 'products', 'inbox', 'reports',
  'company', 'billing', 'taxes', 'currencies', 'doc-defaults', 'integrations', 'canned', 'wa-templates', 'email-templates',
  'tpl-quotation', 'tpl-proforma', 'tpl-invoice', 'tpl-credit-note'];

// Template and Settings pages are reached from their one sidebar link, then the page's own menu.
const SUBNAV = {
  templates: ['wa-templates', 'email-templates', 'tpl-quotation', 'tpl-sales-order', 'tpl-proforma', 'tpl-invoice', 'tpl-credit-note'],
  settings: ['company', 'billing', 'taxes', 'currencies', 'doc-defaults', 'integrations', 'canned'],
};
const TEMPLATE_VIEWS = SUBNAV.templates;
const subnavOf = (v) => Object.keys(SUBNAV).find((g) => SUBNAV[g].includes(v));

// Links inside a folded sidebar group need the group opened first.
async function clickSideLink(page, v) {
  const group = subnavOf(v);
  if (group) {
    await page.click(`.side-link[data-view="${group}"]`);
    await page.waitForSelector(`#${group}Shell:not(.hidden)`);
    await page.click(`[data-subnav-view="${v}"]`);
    return;
  }
  const link = page.locator(`.side-link[data-view="${v}"]`).first();
  if (!(await link.isVisible())) {
    await link.evaluate((el) => el.closest('.nav-group').querySelector('.side-group-toggle').click());
  }
  await link.click();
}

test('NAV05 admin sidebar opens every view on desktop', async () => {
  const { ctx, page, errors } = await adminPage(1366);
  for (const v of VIEWS) {
    await clickSideLink(page, v);
    await page.waitForSelector(`#view-${v}:not(.hidden)`);
  }
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('NAV06 admin mobile menu opens every view and reports its state', async () => {
  const { ctx, page, errors } = await adminPage(375);
  for (const v of VIEWS) {
    await page.click('#mobileMenuBtn');
    assert.equal(await page.getAttribute('#mobileMenuBtn', 'aria-expanded'), 'true');
    await clickSideLink(page, v);
    await page.waitForSelector(`#view-${v}:not(.hidden)`);
    assert.equal(await page.getAttribute('#mobileMenuBtn', 'aria-expanded'), 'false', 'menu closes after choosing');
  }
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('NAV10 Templates: one sidebar link, its own menu in order, addresses and old links', async () => {
  const { ctx, page, errors } = await adminPage(1366);
  for (const v of TEMPLATE_VIEWS) assert.equal(await page.locator(`.sidebar .side-link[data-view="${v}"]`).count(), 0, `${v} is not in the sidebar`);
  await page.click('.side-link[data-view="templates"]');
  await page.waitForSelector('#view-wa-templates:not(.hidden)');
  assert.equal(new URL(page.url()).pathname, '/admin/templates/whatsapp');
  assert.deepEqual(await page.$$eval('#templatesShell .subnav-name', (els) => els.map((e) => e.textContent.trim())),
    ['WhatsApp', 'Email', 'Quotation', 'Sales order', 'Proforma invoice', 'Tax invoice', 'Credit note']);
  for (const [v, path] of [['email-templates', '/admin/templates/email'], ['tpl-quotation', '/admin/templates/quotation'], ['tpl-sales-order', '/admin/templates/sales-order'], ['tpl-proforma', '/admin/templates/proforma-invoice'],
    ['tpl-invoice', '/admin/templates/tax-invoice'], ['tpl-credit-note', '/admin/templates/credit-note']]) {
    await page.click(`[data-subnav-view="${v}"]`);
    await page.waitForSelector(`#view-${v}:not(.hidden)`);
    assert.equal(new URL(page.url()).pathname, path);
    assert.equal(await page.getAttribute(`[data-subnav-view="${v}"]`, 'aria-current'), 'page');
    assert.ok(await page.$eval('.side-link[data-view="templates"]', (el) => el.classList.contains('active')), 'Templates stays lit');
  }
  // Leaving and coming back opens the last template page; refresh stays on it.
  await page.click('.side-link[data-view="dashboard"]');
  await page.waitForSelector('#templatesShell.hidden', { state: 'attached' });
  await page.click('.side-link[data-view="templates"]');
  await page.waitForSelector('#view-tpl-credit-note:not(.hidden)');
  // (Signed in, the page keeps a live-updates connection open, so wait for "load", not "networkidle".)
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('#view-tpl-credit-note:not(.hidden)');
  // Old addresses still open the right page.
  for (const [old, v] of [['/admin/templates/print', 'tpl-quotation'], ['/admin/templates/quotation-invoice', 'doc-defaults'],
    ['/admin/settings/whatsapp-templates', 'wa-templates'], ['/admin/templates', 'wa-templates']]) {
    await page.goto(base + old, { waitUntil: 'load' });
    await page.waitForSelector(`#view-${v}:not(.hidden)`);
  }
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('NAV07 stall app bottom tabs switch screens', async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.goto(`${base}/app`, { waitUntil: 'networkidle' });
  await page.fill('#loginIdentifier', 'rahul');
  await page.fill('#loginPassword', qa.SALES_PASSWORD);
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
  await page.click('.pwa-nav-btn[data-tab="capture"]');
  await page.waitForSelector('#captureScreenPane:not(.hidden)');
  await page.click('.pwa-nav-btn[data-tab="history"]');
  await page.waitForSelector('#historyScreenPane:not(.hidden)');
  await page.click('.pwa-nav-btn[data-tab="home"]');
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
  await ctx.close();
});

test('NAV08 back and forward after logout never show signed-in screens', async () => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`${base}/`, { waitUntil: 'networkidle' });
  await page.goto(`${base}/app`, { waitUntil: 'networkidle' });
  await page.fill('#loginIdentifier', 'rahul');
  await page.fill('#loginPassword', qa.SALES_PASSWORD);
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
  await page.click('#profileBtn'); // Sign out lives in the profile menu beside the bell
  await page.click('#logoutBtn');
  await page.click('.unsaved-leave'); // confirm
  await page.waitForSelector('#loginForm');
  await page.goBack({ waitUntil: 'networkidle' });
  await page.goForward({ waitUntil: 'networkidle' });
  assert.ok(await page.locator('#loginForm').isVisible(), 'login form shown after forward');
  assert.equal(await page.locator('#homeScreenPane').isVisible(), false, 'signed-in home is not visible');
  await ctx.close();
});

test('NAV09 admin Back/Forward step through pages and details panels; refresh keeps the panel', async () => {
  const { ctx, page, errors } = await adminPage(1440);
  const where = () => page.evaluate(() => location.pathname + location.search);
  const drawerOpen = () => page.evaluate(() => document.getElementById('drawerBackdrop').classList.contains('open'));
  await clickSideLink(page, 'products');
  await page.waitForSelector('#view-products tbody tr[data-row-id]');
  await clickSideLink(page, 'exhibitions');
  await page.waitForSelector('#view-exhibitions tbody tr[data-row-id]');
  assert.equal(await where(), '/admin/exhibitions');

  await page.locator('#view-exhibitions tbody tr[data-row-id]').first().click();
  await page.waitForFunction(() => /\?exhibition=\d+$/.test(location.search));
  const panelUrl = await where();
  assert.ok(await drawerOpen(), 'exhibition panel open');

  await page.goBack();
  await page.waitForFunction(() => !document.getElementById('drawerBackdrop').classList.contains('open'));
  assert.equal(await where(), '/admin/exhibitions', 'Back closes the panel, same page');

  await page.goBack();
  await page.waitForSelector('#view-products:not(.hidden)');
  assert.equal(await where(), '/admin/products', 'Back again returns to the previous page');

  await page.goForward();
  await page.waitForSelector('#view-exhibitions:not(.hidden)');
  await page.goForward();
  await page.waitForFunction(() => document.getElementById('drawerBackdrop').classList.contains('open'));
  assert.equal(await where(), panelUrl, 'Forward reopens the panel');

  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => document.getElementById('drawerBackdrop').classList.contains('open'));
  assert.equal(await where(), panelUrl, 'refresh keeps the panel open');

  await page.click('#drawerCloseBtn');
  await page.waitForFunction(() => !/exhibition=/.test(location.search));
  assert.equal(await drawerOpen(), false);
  assert.equal(await where(), '/admin/exhibitions', 'closing with x clears the address');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('NAV11 Settings: one sidebar link, its own menu in order, addresses and old links', async () => {
  const { ctx, page, errors } = await adminPage(1366);
  for (const v of SUBNAV.settings) assert.equal(await page.locator(`.sidebar .side-link[data-view="${v}"]`).count(), 0, `${v} is not in the sidebar`);
  await page.click('.side-link[data-view="settings"]');
  await page.waitForSelector('#view-company:not(.hidden)');
  assert.equal(new URL(page.url()).pathname, '/admin/settings/company');
  assert.deepEqual(await page.$$eval('#settingsShell .subnav-name', (els) => els.map((e) => e.textContent.trim())),
    ['Company profile', 'Branches & banks', 'GST rates', 'Currencies', 'Documents', 'Channels', 'Saved replies & labels']);
  assert.equal(await page.locator('#templatesShell:not(.hidden)').count(), 0, 'only one inner menu shows');
  for (const [v, path] of [['billing', '/admin/settings/branches-banks'], ['taxes', '/admin/settings/gst'], ['currencies', '/admin/settings/currencies'],
    ['doc-defaults', '/admin/settings/documents'], ['integrations', '/admin/settings/channels'], ['canned', '/admin/settings/saved-replies']]) {
    await page.click(`[data-subnav-view="${v}"]`);
    await page.waitForSelector(`#view-${v}:not(.hidden)`);
    assert.equal(await page.getAttribute(`[data-subnav-view="${v}"]`, 'aria-current'), 'page');
    assert.ok(await page.$eval('.side-link[data-view="settings"]', (el) => el.classList.contains('active')), 'Settings stays lit');
    assert.equal(new URL(page.url()).pathname, path);
  }
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('#view-canned:not(.hidden)');
  for (const [old, v] of [['/admin/billing', 'billing'], ['/admin/saved-replies', 'canned'], ['/admin/settings/labels', 'canned'], ['/admin/settings', 'company']]) {
    await page.goto(base + old, { waitUntil: 'load' });
    await page.waitForSelector(`#view-${v}:not(.hidden)`);
  }
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('NAV12 Sales: one page per document type, in order, with its own address and list', async () => {
  const { ctx, page, errors } = await adminPage(1366);
  const names = await page.$$eval('#navSalesSub .side-link', (els) => els.map((e) => e.textContent.replace(/\d+/g, '').trim()));
  assert.deepEqual(names, ['Quotations', 'Sales orders', 'Proforma invoices', 'Tax invoices', 'Credit notes', 'Payments', 'Customers', 'Products']);
  assert.equal(await page.locator('#view-exhibitions').count(), 1);
  const docs = [['quotation', '/admin/quotations', 'Quotations'], ['sales_order', '/admin/sales-orders', 'Sales orders'], ['proforma', '/admin/proforma-invoices', 'Proforma invoices'],
    ['invoice', '/admin/tax-invoices', 'Tax invoices'], ['credit_note', '/admin/credit-notes', 'Credit notes']];
  for (const [type, path, title] of docs) {
    await page.click(`.side-link[data-view="documents"][data-channel="${type}"]`);
    await page.waitForFunction((t) => document.querySelector('#pageTitle').textContent === t, title);
    assert.equal(new URL(page.url()).pathname, path);
    assert.equal(await page.locator('#navSalesSub .side-link.active').count(), 1, 'one Sales link is lit');
    assert.ok(await page.$eval(`.side-link[data-view="documents"][data-channel="${type}"]`, (el) => el.classList.contains('active')));
    await page.waitForSelector('#docsList .fl-table tbody tr');
    assert.match(await page.textContent('#docsList .fl-range'), /results|of \d+/);
  }
  // Refresh stays on the page; the old address still works and keeps an open document link.
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => document.querySelector('#pageTitle').textContent === 'Credit notes');
  await page.goto(`${base}/admin/quotes`, { waitUntil: 'load' });
  await page.waitForFunction(() => document.querySelector('#pageTitle').textContent === 'Quotations');
  // Filter popup opens and closes; Export is offered.
  await page.click('#docsList .fl-filter-btn');
  await page.waitForSelector('#docsList .fl-pop:not(.hidden)');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#docsList .fl-pop.hidden', { state: 'attached' });
  assert.equal(await page.locator('#docsList .fl-export').count(), 1);
  for (const [v, path] of [['payments', '/admin/payments'], ['customers', '/admin/customers'], ['products', '/admin/products']]) {
    await page.click(`.side-link[data-view="${v}"]`);
    await page.waitForSelector(`#view-${v}:not(.hidden) .fl-table tbody tr`);
    assert.equal(new URL(page.url()).pathname, path);
  }
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('NAV13 Company profile: edit the company name and head office in one form', async () => {
  const { ctx, page, errors } = await adminPage(1366);
  await page.goto(`${base}/admin/settings/company`, { waitUntil: 'load' });
  await page.waitForSelector('#view-company:not(.hidden)');
  await page.waitForFunction(() => document.querySelector('#cpName').value !== '');
  const before = { name: await page.inputValue('#cpName'), phone: await page.inputValue('#cpPhone') };
  await page.fill('#cpName', 'QA Profile Co');
  await page.fill('#cpLegal', 'QA Profile Co Pvt Ltd');
  await page.fill('#cpPhone', '+91 99999 00000');
  await page.click('#cpSaveBtn');
  await page.waitForFunction(() => /Company profile saved/.test(document.querySelector('#toastContainer')?.textContent || ''));
  assert.equal(await page.textContent('#companyBrandLabel'), 'QA Profile Co', 'the sidebar shows the new name');
  // A bad GSTIN is refused with a message under the GSTIN field and nothing else changes.
  await page.fill('#cpGstin', 'NOTAGSTIN');
  await page.click('#cpSaveBtn');
  await page.waitForSelector('#cpGstinError');
  assert.match(await page.textContent('#cpGstinError'), /GSTIN/);
  // After a refresh the saved values are back (a leave-page question, if any, is accepted).
  page.on('dialog', (d) => d.accept());
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => document.querySelector('#cpName').value === 'QA Profile Co');
  assert.equal(await page.inputValue('#cpPhone'), '+91 99999 00000');
  await page.fill('#cpName', before.name || 'LeadPro');
  await page.fill('#cpPhone', before.phone);
  await page.click('#cpSaveBtn');
  await page.waitForFunction(() => /Company profile saved/.test(document.querySelector('#toastContainer')?.textContent || ''));
  // Saved replies and labels share one page of their own.
  await page.click('[data-subnav-view="canned"]');
  await page.waitForSelector('#view-canned:not(.hidden) #cannedAddBtn');
  assert.ok(await page.isVisible('#view-canned #labelAddBtn'), 'labels are on the same page');
  assert.equal(await page.locator('#view-integrations #cannedTableBody').count(), 0, 'Channels no longer holds saved replies');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('NAV14 Templates hold the designs of each document (wide editor with a live preview); Settings > Documents holds the defaults', async () => {
  const { ctx, page, errors } = await adminPage(1440);
  const toast = (re) => page.waitForFunction((src) => new RegExp(src, 'i').test(document.querySelector('#toastContainer')?.textContent || ''), re.source);
  // Settings > Documents: change the quotation validity, save, and find it again after a refresh.
  const dd = '[data-mount="doc-defaults"]';
  await page.goto(`${base}/admin/settings/documents`, { waitUntil: 'load' });
  await page.waitForFunction((sel) => document.querySelector(sel) && document.querySelector(sel).value !== '', `${dd} [data-k="quotation_validity_days"]`);
  assert.equal(await page.locator(`${dd} .dd-card`).count(), 5, 'one card per document type');
  assert.equal(await page.locator(`${dd} select[data-wa="credit_note"]`).count(), 1, 'the credit note picks its Meta template from a list');
  const save = `${dd} [data-el="save"]`;
  const discard = `${dd} [data-act="discard"]`;
  assert.ok(await page.isDisabled(save), 'Save is off until something changes');
  assert.ok(await page.isDisabled(discard));
  const days = page.locator(`${dd} [data-k="quotation_validity_days"]`);
  const before = await days.inputValue();
  const other = before === '21' ? '22' : '21';
  await days.fill(other);
  assert.ok(await page.isEnabled(save), 'a change turns Save on');
  assert.match(await page.textContent(`${dd} [data-save-status]`), /Unsaved changes/);
  await days.fill(before);
  assert.ok(await page.isDisabled(save), 'putting the old value back turns it off again');
  // The template list sets the language too; Discard puts the saved choice back.
  const wa = page.locator(`${dd} select[data-wa="quotation"]`);
  const waBefore = await wa.inputValue();
  await wa.selectOption('');
  assert.ok(await page.isEnabled(save));
  assert.match(await page.textContent(`${dd} select[data-wa="quotation"] + .dd-wa-status`), /open chat|last 24 hours/);
  await page.click(discard);
  assert.equal(await wa.inputValue(), waBefore);
  assert.ok(await page.isDisabled(save), 'Discard puts everything back');
  await days.fill(other);
  await page.click(save);
  await toast(/Document settings saved/);
  await page.waitForFunction((sel) => document.querySelector(sel).disabled, save);
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(([sel, v]) => document.querySelector(sel) && document.querySelector(sel).value === v, [`${dd} [data-k="quotation_validity_days"]`, other]);
  await days.fill(before);
  await page.click(save);
  await toast(/saved/);
  // Templates > Quotation: only the designs.
  const root = '[data-mount="tpl-quotation"]';
  await page.goto(`${base}/admin/templates/quotation`, { waitUntil: 'load' });
  await page.waitForSelector(`${root} tr[data-id]`);
  assert.ok(await page.locator(`${root} tr[data-id] .badge-blue`).count() >= 1, 'the default design is marked');
  assert.equal(await page.locator(`${root} [data-k]`).count(), 0, 'no settings on the Templates page');
  // Clicking a row opens the design: a wide pop-up (the WhatsApp editor's size), code on the left and
  // the preview on the right, half each.
  await page.click(`${root} tr[data-id] td:nth-child(2)`);
  await page.waitForSelector('.docs-sheet .sa-ed-left textarea[data-code="html"]');
  const [left, right, width, codeW, previewW] = await page.$eval('.docs-sheet', (el) => [el.querySelector('.sa-ed-left').getBoundingClientRect().left,
    el.querySelector('.sa-ed-right').getBoundingClientRect().left, el.getBoundingClientRect().width,
    el.querySelector('.sa-ed-left').getBoundingClientRect().width, el.querySelector('.sa-ed-right').getBoundingClientRect().width]);
  assert.ok(width > 1200 && width <= 1320 && right > left + 500, 'wide, two columns');
  assert.ok(Math.abs(codeW - previewW) <= 2, 'code and preview are the same width');
  await page.click('.docs-overlay [data-act="close"]');
  // + New design opens an unsaved copy of the default; only Save creates it.
  const rows = () => page.locator(`${root} tr[data-id]`).count();
  const n = await rows();
  await page.click(`${root} [data-act="new"]`);
  await page.waitForSelector('.docs-sheet .sa-ed');
  assert.match(await page.textContent('.docs-sheet [data-el="sub"]'), /not saved yet/);
  assert.equal(await rows(), n, 'nothing is created before Save');
  await page.fill('.docs-sheet [data-el="name"]', 'QA test design');
  await page.click('.docs-sheet [data-act="save"]');
  await toast(/Design saved/);
  await page.click('.docs-overlay [data-act="close"]');
  const row = page.locator(`${root} tr[data-id]`, { hasText: 'QA test design' });
  await row.waitFor();
  await row.locator('[data-pact="delete"]').click();
  await page.click('.docs-overlay [data-act="yes"]');
  await page.waitForFunction((src) => ![...document.querySelectorAll(src)].some((r) => /QA test design/.test(r.textContent)), `${root} tr[data-id]`);
  await page.click('[data-subnav-view="tpl-credit-note"]');
  await page.waitForSelector('[data-mount="tpl-credit-note"] tr[data-id]');
  // Email editor: a wide pop-up with the form on the left and the preview on the right.
  await page.goto(`${base}/admin/templates/email`, { waitUntil: 'load' });
  await page.waitForSelector('#etTableBody tr[data-id]');
  await page.click('#etTableBody tr[data-id] td:nth-child(2)');
  await page.waitForSelector('#etForm.tpl-split');
  const [f, pv] = await page.$$eval('#etForm > .tpl-split-form, #etForm > .tpl-split-preview', (els) => els.map((e) => e.getBoundingClientRect().left));
  assert.ok(pv > f + 300, 'preview sits beside the form');
  assert.doesNotMatch(await page.textContent('#etPreview'), /\{\{/, 'placeholders are filled in the preview');
  await page.click('[data-modal-cancel]');
  await page.waitForSelector('#modalBackdrop:not(.open)', { state: 'attached' });
  assert.deepEqual(errors, []);
  await ctx.close();
});
