// QA FETCH INFO: the Website field's "Fetch Info" button on the stall app's visitor form.
// The browser test fakes the website's reply (no internet needed); the server's own checks are
// called directly. The saved enquiry is checked at the end.
// A website's answer belongs to the visitor it was asked for: one that comes after the visitor was
// saved, or after another address was typed, is dropped, and the "Different on <site>" list goes
// when another card is scanned or a visitor kept on the phone is put back.
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./helpers');

let base;
let c;
let browser;

test.before(async () => {
  base = await qa.start();
  c = qa.client(base);
  if (qa.browserExe) browser = await qa.launchBrowser();
});
test.after(async () => {
  if (browser) await browser.close();
  await qa.stop();
});

async function toastAfter(page, action) {
  await page.evaluate(() => document.querySelectorAll('#toastContainer .toast').forEach((t) => t.remove()));
  await action();
  const h = await page.waitForFunction(() => {
    const t = document.querySelector('#toastContainer .toast');
    return t ? { text: t.textContent, error: t.classList.contains('error') } : null;
  }, null, { timeout: 15000 });
  return h.jsonValue();
}
const value = (page, id) => page.inputValue(`#${id}`);
const panelOpen = (page) => page.evaluate(() => !document.getElementById('websiteFetchResult').classList.contains('hidden'));
const diffRows = (page) => page.$$eval('#websiteFetchResult .fetch-diff', (rows) => rows.map((r) => ({
  label: r.querySelector('.fetch-diff-label').textContent,
  site: r.querySelector('.fetch-diff-new').textContent,
  mine: r.querySelector('.fetch-diff-old').textContent,
})));

test('FETCH01 Fetch Info fills empty fields, lists differences, never overwrites without asking, and says what went wrong', async () => {
  if (!browser) return;
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const sent = [];
  let reply = { body: { fields: {} } };
  await page.route('**/api/scan/parse-text', async (route) => {
    sent.push(route.request().postDataJSON());
    const r = reply;
    if (r.abort) return route.abort('failed');
    if (r.hold) await r.hold;
    return route.fulfill({ status: r.status || 200, contentType: 'application/json', body: JSON.stringify(r.body) });
  });

  await page.goto(`${base}/app`);
  await page.fill('#loginIdentifier', 'rahul');
  await page.fill('#loginPassword', qa.SALES_PASSWORD);
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
  await page.click('#homeTypeBtn');
  await page.waitForSelector('#stepReviewPane:not(.hidden)');

  const myMobile = qa.uniqueMobile();
  let siteMobile = qa.uniqueMobile();
  while (siteMobile === myMobile) siteMobile = qa.uniqueMobile();
  const sitePhone = `+91 ${siteMobile.slice(0, 5)} ${siteMobile.slice(5)}`;
  const myEmail = `rohan${myMobile}@example.com`;
  await page.fill('#vContactName', 'Rohan Mehta');
  await page.fill('#vCompanyName', 'Kirloskar Pumps');
  await page.fill('#vMobile', myMobile);
  await page.fill('#vEmail', myEmail);
  await page.evaluate(() => { document.getElementById('moreVisitorFields').open = true; });
  assert.equal(await value(page, 'vWhatsappNumber'), myMobile, 'WhatsApp follows the mobile while "same as mobile" is ticked');

  // 1. Nothing or not a website: told what to type, nothing is sent, the cursor goes to the field.
  let t = await toastAfter(page, () => page.click('#fetchWebsiteBtn'));
  assert.deepEqual(t, { text: 'Enter the website address first', error: true });
  await page.fill('#vWebsite', 'shakti pumps');
  t = await toastAfter(page, () => page.click('#fetchWebsiteBtn'));
  assert.deepEqual(t, { text: 'Enter the website address, for example company.com', error: true });
  assert.equal(await page.evaluate(() => document.activeElement.id), 'vWebsite');
  assert.equal(sent.length, 0, 'nothing is sent for an empty or wrong address');

  // 2. The site has some details: empty fields are filled, different ones are listed, the name stays.
  const SITE = {
    companyName: 'Kirloskar Brothers Limited',
    contactName: 'Kirloskar Brothers Limited',
    designation: 'Head of Sales',
    mobile: sitePhone,
    email: 'info@kbl.example',
    address: 'Yamuna, Baner',
    city: 'Pune',
    pincode: '411045',
    website: 'https://www.kirloskarpumps.example',
  };
  reply = { body: { fields: SITE, crawlWarning: '' } };
  await page.fill('#vWebsite', 'kirloskarpumps.example');
  t = await toastAfter(page, () => page.click('#fetchWebsiteBtn'));
  assert.deepEqual(sent.at(-1), { rawText: 'kirloskarpumps.example', purpose: 'website' });
  assert.deepEqual(t, { text: 'Filled designation, address. Some details differ: see under Website.', error: false });
  assert.equal(await value(page, 'vContactName'), 'Rohan Mehta', 'a website never replaces the visitor\'s name');
  assert.equal(await value(page, 'vDesignation'), 'Head of Sales', 'an empty designation is filled');
  assert.equal(await value(page, 'vAddress'), 'Yamuna, Baner, Pune, 411045', 'city and PIN join the address');
  assert.equal(await value(page, 'vWebsite'), 'https://www.kirloskarpumps.example', 'the site\'s own address is kept');
  assert.equal(await value(page, 'vCompanyName'), 'Kirloskar Pumps', 'a different company is only listed');
  assert.equal(await value(page, 'vMobile'), myMobile);
  assert.equal(await value(page, 'vEmail'), myEmail);
  assert.equal(await panelOpen(page), true);
  assert.match(await page.textContent('#websiteFetchResult .fetch-result-head'), /Different on kirloskarpumps\.example/);
  assert.match(await page.textContent('#websiteFetchResult .fetch-result-note'), /Added designation, address\./);
  assert.deepEqual(await diffRows(page), [
    { label: 'Company', site: 'Kirloskar Brothers Limited', mine: 'You have: Kirloskar Pumps' },
    { label: 'Phone', site: sitePhone, mine: `You have: ${myMobile}` },
    { label: 'Email', site: 'info@kbl.example', mine: `You have: ${myEmail}` },
  ]);
  // On a phone the list fits the screen: nothing sticks out sideways.
  const fit = await page.evaluate(() => {
    const w = window.innerWidth;
    const rows = [...document.querySelectorAll('#websiteFetchResult .fetch-diff, #websiteFetchResult button')];
    return { page: document.documentElement.scrollWidth <= w, rows: rows.every((r) => r.getBoundingClientRect().right <= w + 0.5), tap: Math.min(...[...document.querySelectorAll('#websiteFetchResult [data-fetch-use]')].map((b) => b.getBoundingClientRect().height)) };
  });
  assert.equal(fit.page, true, 'no sideways scroll');
  assert.equal(fit.rows, true, 'every row and button is inside the screen');
  assert.ok(fit.tap >= 30, `Use buttons are easy to tap (${fit.tap}px)`);

  // Use one: only that field changes; WhatsApp follows the phone.
  t = await toastAfter(page, () => page.click('#websiteFetchResult [data-fetch-use="mobile"]'));
  assert.equal(t.text, "Used the website's phone");
  assert.equal(await value(page, 'vMobile'), sitePhone);
  assert.equal(await value(page, 'vWhatsappNumber'), sitePhone);
  assert.equal(await value(page, 'vCompanyName'), 'Kirloskar Pumps');
  assert.deepEqual((await diffRows(page)).map((r) => r.label), ['Company', 'Email']);
  assert.equal(await page.locator('#websiteFetchResult [data-fetch-use-all]').count(), 1, 'Use all shows when two or more differ');
  // Keep mine: the list closes, nothing changes.
  await page.click('#websiteFetchResult .fetch-result-actions [data-fetch-close]');
  assert.equal(await panelOpen(page), false);
  assert.equal(await value(page, 'vCompanyName'), 'Kirloskar Pumps');
  assert.equal(await value(page, 'vEmail'), myEmail);

  // 3. Again: nothing new to fill, two differences. Use all takes both.
  t = await toastAfter(page, () => page.click('#fetchWebsiteBtn'));
  assert.equal(sent.at(-1).rawText, 'https://www.kirloskarpumps.example');
  assert.deepEqual(t, { text: 'kirloskarpumps.example shows different details: see under Website.', error: false });
  assert.doesNotMatch(await page.textContent('#websiteFetchResult .fetch-result-note'), /Added/);
  t = await toastAfter(page, () => page.click('#websiteFetchResult [data-fetch-use-all]'));
  assert.equal(t.text, "Used the website's company, email");
  assert.equal(await value(page, 'vCompanyName'), 'Kirloskar Brothers Limited');
  assert.equal(await value(page, 'vEmail'), 'info@kbl.example');
  assert.equal(await panelOpen(page), false, 'the list closes when nothing is left');

  // 4. A different email turns up; editing the website address closes the old list.
  reply = { body: { fields: { ...SITE, email: 'sales@kbl.example' } } };
  await toastAfter(page, () => page.click('#fetchWebsiteBtn'));
  assert.deepEqual((await diffRows(page)).map((r) => r.label), ['Email']);
  assert.equal(await page.locator('#websiteFetchResult [data-fetch-use-all]').count(), 0, 'no Use all for a single difference');
  await page.fill('#vWebsite', 'kirloskarpumps.example/contact');
  assert.equal(await panelOpen(page), false);
  // The × closes it too.
  await toastAfter(page, () => page.click('#fetchWebsiteBtn'));
  await page.click('#websiteFetchResult .fetch-result-close');
  assert.equal(await panelOpen(page), false);

  // 5. Everything already matches (the phone written differently still counts as the same).
  reply = { body: { fields: { ...SITE, mobile: `0${siteMobile}`, address: 'Yamuna, Baner, Pune 411045' } } };
  t = await toastAfter(page, () => page.click('#fetchWebsiteBtn'));
  assert.deepEqual(t, { text: 'Your details already match kirloskarpumps.example', error: false });
  assert.equal(await panelOpen(page), false);

  // 6. The site has nothing useful.
  reply = { body: { fields: {} } };
  t = await toastAfter(page, () => page.click('#fetchWebsiteBtn'));
  assert.deepEqual(t, { text: 'No contact details found on kirloskarpumps.example. Enter them by hand.', error: false });

  // 7. The site could not be read: the server's reason is shown in red, the form is untouched.
  const before = await page.$$eval('#stepReviewPane .review-field', (els) => els.map((e) => e.value));
  const warning = 'Could not read kirloskarpumps.example: the website took too long to respond. Check the address, or type the details by hand.';
  reply = { body: { fields: { website: 'https://kirloskarpumps.example' }, crawlWarning: warning } };
  t = await toastAfter(page, () => page.click('#fetchWebsiteBtn'));
  assert.deepEqual(t, { text: warning, error: true });
  assert.deepEqual(await page.$$eval('#stepReviewPane .review-field', (els) => els.map((e) => e.value)), before);

  // 8. No signal: a clear message, entries kept, the button comes back.
  reply = { abort: true };
  t = await toastAfter(page, () => page.click('#fetchWebsiteBtn'));
  assert.deepEqual(t, { text: 'No connection. Your entries are kept on this phone. Check the network and try again.', error: true });
  assert.equal(await page.textContent('#fetchWebsiteBtn'), 'Fetch Info');
  assert.equal(await page.isEnabled('#fetchWebsiteBtn'), true);

  // 9. A slow site: the button says it is working, then that it is still reading, and can't be pressed twice.
  let release;
  reply = { hold: new Promise((r) => { release = r; }), body: { fields: { ...SITE, mobile: sitePhone, address: 'Yamuna, Baner, Pune, 411045' } } };
  const sentBefore = sent.length;
  await page.click('#fetchWebsiteBtn');
  await page.waitForFunction(() => document.getElementById('fetchWebsiteBtn').textContent === 'Fetching...');
  assert.equal(await page.isDisabled('#fetchWebsiteBtn'), true);
  await page.click('#fetchWebsiteBtn', { force: true, timeout: 1000 }).catch(() => {});
  await page.waitForFunction(() => document.getElementById('fetchWebsiteBtn').textContent === 'Still reading...', null, { timeout: 9000 });
  release();
  await page.waitForFunction(() => {
    const b = document.getElementById('fetchWebsiteBtn');
    return b.textContent === 'Fetch Info' && !b.disabled;
  });
  assert.equal(sent.length, sentBefore + 1, 'one request for two presses');

  // 10. Save: the enquiry holds exactly what the salesperson chose.
  await page.click('#goToProductsBtn');
  await page.waitForSelector('#stepProductsPane:not(.hidden)');
  await page.locator('.toggle-prod-btn').first().click();
  await page.click('#goToConfirmBtn');
  await page.waitForSelector('#stepConfirmPane:not(.hidden)');
  await page.click('#submitEnquiryBtn');
  await page.waitForSelector('#stepSuccessPane:not(.hidden)');
  const admin = await c.admin();
  const list = await c.api('GET', `/api/enquiries?search=${siteMobile}`, { token: admin });
  assert.equal(list.body.pagination.total, 1);
  const { body: { enquiry: saved } } = await c.api('GET', `/api/enquiries/${list.body.enquiries[0].id}`, { token: admin });
  assert.equal(saved.contact_name, 'Rohan Mehta');
  assert.equal(saved.company_name, 'Kirloskar Brothers Limited');
  assert.equal(saved.designation, 'Head of Sales');
  assert.equal(String(saved.mobile).replace(/\D/g, '').slice(-10), siteMobile);
  assert.equal(String(saved.whatsapp_number).replace(/\D/g, '').slice(-10), siteMobile);
  assert.equal(saved.email, 'info@kbl.example');
  assert.equal(saved.address, 'Yamuna, Baner, Pune, 411045');
  assert.match(saved.website, /kirloskarpumps\.example/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('FETCH02 the server checks a typed website address and explains a site it cannot read', async () => {
  const rep = await c.rep('rahul');
  const post = (body, token = rep) => c.api('POST', '/api/scan/parse-text', { token, body });
  let r = await post({ rawText: '', purpose: 'website' });
  assert.deepEqual([r.status, r.body.error], [400, 'Enter the website address first']);
  for (const bad of ['shakti pumps', 'shakti', 'rohan@gmail.com', 'company.com,', `https://example.com/${'a'.repeat(2100)}`]) {
    r = await post({ rawText: bad, purpose: 'website' });
    assert.deepEqual([r.status, r.body.error], [400, 'Enter the website address, for example company.com'], bad.slice(0, 30));
  }
  // Any real domain ending is accepted (not only .com/.in): this one can never exist, so it is
  // explained rather than refused.
  r = await post({ rawText: 'qa-no-such-site.invalid', purpose: 'website' });
  assert.equal(r.status, 200);
  assert.match(r.body.crawlWarning, /^Could not read qa-no-such-site\.invalid: .+\. Check the address, or type the details by hand\.$/);
  // A link the server must not open (this machine) is explained too, and never fetched.
  r = await post({ rawText: 'http://127.0.0.1:9/contact', purpose: 'website' });
  assert.equal(r.status, 200);
  assert.equal(r.body.crawled, false);
  assert.match(r.body.crawlWarning, /^Could not read http:\/\/127\.0\.0\.1:9\/contact: .+\. Check the address, or type the details by hand\.$/);
  // The same link from a QR code keeps the QR wording.
  r = await post({ rawText: 'http://127.0.0.1:9/contact' });
  assert.match(r.body.crawlWarning, /^Link found \(http:\/\/127\.0\.0\.1:9\/contact\), but .+ Check the link with the visitor or enter their details by hand\.$/);
  // Plain QR text is still read as card text, with no link fetching.
  r = await post({ rawText: 'Asha Patel\nGreen Valves Pvt Ltd\n+91 98765 43210\nasha@greenvalves.example' });
  assert.equal(r.status, 200);
  assert.equal(r.body.crawlWarning, '');
  assert.equal(r.body.crawled, false);
  assert.equal(r.body.fields.email, 'asha@greenvalves.example');
  // Signed out: refused.
  r = await post({ rawText: 'example.com', purpose: 'website' }, null);
  assert.equal(r.status, 401);
});

async function signInRahul(page) {
  await page.goto(`${base}/app`);
  await page.fill('#loginIdentifier', 'rahul');
  await page.fill('#loginPassword', qa.SALES_PASSWORD);
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
}
const formValues = (page) => page.$$eval('#stepReviewPane .review-field', (els) => Object.fromEntries(els.map((e) => [e.id, e.value])));
const fetchButton = (page) => page.$eval('#fetchWebsiteBtn', (b) => ({ text: b.textContent, off: b.disabled }));
const openMore = (page) => page.evaluate(() => { document.getElementById('moreVisitorFields').open = true; }); // "More details"

test('FETCH03 a website\'s answer that comes after the visitor changed is dropped', async () => {
  if (!browser) return;
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // Every answer waits until the test lets it go (oldest first).
  const SITES = {
    acme: { companyName: 'Acme Pumps Limited', designation: 'Director', mobile: '+91 98200 11122', email: 'sales@acme.example', address: 'MIDC, Bhosari', city: 'Pune', website: 'https://www.acme.example' },
    rao: { companyName: 'Rao Fluid Systems', email: 'hello@rao.example', address: 'Peenya', city: 'Bengaluru', website: 'https://rao.example' },
  };
  const held = [];
  await page.route('**/api/scan/parse-text', async (route) => {
    const { rawText } = route.request().postDataJSON();
    await new Promise((r) => { held.push(r); });
    const fields = /rao/.test(rawText) ? SITES.rao : SITES.acme;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ fields, crawlWarning: '' }) });
  });
  const answerNext = async () => {
    while (!held.length) await page.waitForTimeout(20);
    held.shift()();
    await page.waitForTimeout(500);
  };
  const draft = () => page.evaluate(() => {
    const key = Object.keys(sessionStorage).find((x) => x.startsWith('leadpro_sales_draft_v2_'));
    return key ? JSON.parse(sessionStorage.getItem(key)) : null;
  });
  try {
    await signInRahul(page);
    await page.click('#homeTypeBtn');
    await page.waitForSelector('#stepReviewPane:not(.hidden)');
    await page.fill('#vContactName', 'Ravi Patel');
    await page.fill('#vCompanyName', 'Patel Engineering');
    await page.fill('#vMobile', qa.uniqueMobile());
    await openMore(page);
    await page.fill('#vWebsite', 'acme.example');
    await page.click('#fetchWebsiteBtn');
    await page.waitForFunction(() => document.getElementById('fetchWebsiteBtn').textContent === 'Fetching...');

    // 1. Saved while the site is still being read: the answer lands on "Enquiry saved".
    await page.click('#goToProductsBtn');
    await page.waitForSelector('#stepProductsPane:not(.hidden)');
    await page.locator('.toggle-prod-btn').first().click();
    await page.click('#goToConfirmBtn');
    await page.waitForSelector('#stepConfirmPane:not(.hidden)');
    await page.click('#submitEnquiryBtn');
    await page.waitForSelector('#stepSuccessPane:not(.hidden)');
    assert.deepEqual(await fetchButton(page), { text: 'Fetch Info', off: false }, 'the button is free for the next visitor at once');
    await answerNext();
    assert.equal(await draft(), null, 'no unfinished enquiry is made up from the late answer');
    assert.ok(Object.values(await formValues(page)).every((v) => v === ''), 'the cleared form stays empty');
    assert.equal(await panelOpen(page), false);

    // 2. The next visitor. One address is being read when she gives another, which is read too.
    await page.click('.pwa-nav-btn[data-tab="home"]');
    await page.click('#homeTypeBtn');
    await page.waitForSelector('#stepReviewPane:not(.hidden)');
    await page.fill('#vContactName', 'Sunita Rao');
    await openMore(page);
    await page.fill('#vWebsite', 'acme.example');
    await page.click('#fetchWebsiteBtn');
    await page.waitForFunction(() => document.getElementById('fetchWebsiteBtn').textContent === 'Fetching...');
    await page.fill('#vWebsite', 'rao.example');
    assert.deepEqual(await fetchButton(page), { text: 'Fetch Info', off: false }, 'a new address frees the button');
    await page.click('#fetchWebsiteBtn');
    await answerNext(); // the first address's answer: dropped
    let v = await formValues(page);
    assert.deepEqual([v.vCompanyName, v.vDesignation, v.vMobile, v.vEmail, v.vAddress, v.vWebsite], ['', '', '', '', '', 'rao.example'], 'nothing from the first address is filled in');
    assert.equal(await panelOpen(page), false);
    assert.deepEqual(await fetchButton(page), { text: 'Fetching...', off: true }, 'the button still waits for the second address');
    await answerNext(); // the second address's answer: used
    v = await formValues(page);
    assert.deepEqual([v.vContactName, v.vCompanyName, v.vEmail, v.vAddress, v.vWebsite, v.vMobile],
      ['Sunita Rao', 'Rao Fluid Systems', 'hello@rao.example', 'Peenya, Bengaluru', 'https://rao.example', '']);
    assert.deepEqual(await fetchButton(page), { text: 'Fetch Info', off: false });
    const d = await draft();
    assert.deepEqual([d.visitor.contactName, d.visitor.companyName, d.visitor.mobile], ['Sunita Rao', 'Rao Fluid Systems', '']);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

// A camera that shows a plain picture, so "Take photo" works without a real camera.
const PORTRAIT_CAMERA = `(() => {
  const k = document.createElement('canvas'); k.width = 480; k.height = 640;
  const x = k.getContext('2d'); setInterval(() => { x.fillStyle = '#567'; x.fillRect(0, 0, 480, 640); }, 100);
  navigator.mediaDevices.getUserMedia = async () => k.captureStream(10);
})()`;

test('FETCH04 the "Different on <site>" list goes when another card is scanned or a kept visitor is put back', async () => {
  if (!browser) return;
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.addInitScript(PORTRAIT_CAMERA);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let card = {};
  await page.route('**/api/scan/ocr-image', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, fields: card, rawText: 'card', confidence: 90 }) }));
  await page.route('**/api/scan/parse-text', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ fields: { companyName: 'Kapoor Valves Private Limited', mobile: '+91 98111 99999', email: 'info@kapoorvalves.example', website: 'https://kapoorvalves.example' }, crawlWarning: '' }),
  }));
  const A = { contactName: 'Anil Kapoor', companyName: 'Kapoor Valves', mobile: '9811122233', email: 'anil@kapoorvalves.example', website: 'kapoorvalves.example' };
  const B = { contactName: 'Bina Shah', companyName: 'Shah Pumps', mobile: '9822233344', email: 'bina@shahpumps.example' };
  const scan = async (fields) => {
    card = fields;
    await page.waitForSelector('#captureOcrBtn');
    await page.click('#captureOcrBtn');
    await page.waitForSelector('#stepReviewPane:not(.hidden)');
    // A rescan keeps what is on the form and lists the new card's details: take them all.
    if (await page.isVisible('#scanDiffResult [data-scan-use-all]')) await page.click('#scanDiffResult [data-scan-use-all]');
    await page.waitForFunction((name) => document.getElementById('vContactName').value === name, fields.contactName);
  };
  const websiteList = async () => {
    await page.click('#fetchWebsiteBtn');
    await page.waitForSelector('#websiteFetchResult [data-fetch-use]');
    assert.deepEqual((await diffRows(page)).map((r) => r.label), ['Company', 'Phone', 'Email']);
  };
  try {
    await signInRahul(page);
    // Card A, and what its website says differently.
    await page.click('.pwa-nav-btn[data-tab="capture"]');
    await scan(A);
    await websiteList();

    // Rescan with card B: the list was about A's website, so it goes, and Use can't put A's details on B.
    await page.click('#backToScanBtn');
    await scan(B);
    assert.equal(await panelOpen(page), false, 'no list from the last card\'s website');
    assert.equal(await page.locator('#websiteFetchResult [data-fetch-use]').count(), 0);
    assert.deepEqual([await value(page, 'vCompanyName'), await value(page, 'vMobile'), await value(page, 'vEmail')], [B.companyName, B.mobile, B.email]);

    // Card A again with its list; signed out and back in, the visitor comes back without the list.
    await page.click('#backToScanBtn');
    await scan(A);
    await websiteList();
    await page.click('.pwa-nav-btn[data-tab="account"]');
    await page.click('#logoutBtn');
    await page.click('.unsaved-layer [data-leave]');
    await page.waitForSelector('#loginView:not(.hidden)');
    await page.fill('#loginIdentifier', 'rahul');
    await page.fill('#loginPassword', qa.SALES_PASSWORD);
    await page.click('#loginSubmitBtn');
    await page.waitForSelector('#workspaceView:not(.hidden)');
    await page.waitForFunction(() => !document.documentElement.classList.contains('auth-pending'));
    assert.equal(await value(page, 'vContactName'), 'Anil Kapoor', 'the visitor kept on the phone is back');
    assert.equal(await panelOpen(page), false, 'without the list from before');
    assert.equal(await page.locator('#websiteFetchResult [data-fetch-use]').count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});
