// QA PHONE SEARCH: a phone number is found by its digits wherever it is searched, however it was saved
// ("+91 98765 43210" from a card) and however it is typed ("9876543210", "098765-43210", "43210").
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

const spaced = (m) => `+91 ${m.slice(0, 5)} ${m.slice(5)}`;
const ways = (m) => [m, m.slice(-5), `+91${m}`, `+91 ${m.slice(0, 5)}-${m.slice(5)}`, `0${m}`, spaced(m), `(${m.slice(0, 3)}) ${m.slice(3)}`];

test('PHONE01 every search finds a number saved with spaces, however it is typed', async () => {
  const admin = await c.admin();
  const rep = await c.rep('rahul');
  const ex = await qa.firstActiveExhibitionFor(c, rep);
  const m = qa.uniqueMobile();
  const company = `Spaced Phone Pumps ${m}`;
  let r = await c.api('POST', '/api/enquiries', {
    token: rep,
    body: { exhibition_id: ex, company_name: company, contact_name: 'Meera Joshi', mobile: spaced(m), whatsapp_number: spaced(m), products: [{ product_id: 1 }] },
  });
  assert.equal(r.status, 201);
  const enquiryId = Number(r.body.enquiry.id);

  for (const q of ways(m)) {
    const enc = encodeURIComponent(q);
    r = await c.api('GET', `/api/enquiries?search=${enc}`, { token: admin });
    assert.ok(r.body.enquiries.some((e) => Number(e.id) === enquiryId), `Enquiries search: "${q}"`);
    r = await c.api('GET', `/api/inbox/contacts?channel=whatsapp&q=${enc}`, { token: admin });
    assert.ok(r.body.contacts.some((x) => x.enquiryId === enquiryId), `New chat search: "${q}"`);
    r = await c.api('GET', `/api/followups/visitors?q=${enc}`, { token: admin });
    assert.ok(r.body.visitors.some((v) => v.id === enquiryId), `Calendar visitor search (admin): "${q}"`);
    r = await c.api('GET', `/api/followups/visitors?q=${enc}`, { token: rep });
    assert.ok(r.body.visitors.some((v) => v.id === enquiryId), `Calendar visitor search (salesperson): "${q}"`);
  }
  // A different number is not found, and a short or wordy search is not read as a phone number.
  r = await c.api('GET', `/api/enquiries?search=${m.slice(0, 4)}0000000`, { token: admin });
  assert.equal(r.body.enquiries.some((e) => Number(e.id) === enquiryId), false);
  r = await c.api('GET', `/api/enquiries?search=${encodeURIComponent(`plot ${m.slice(-5)}`)}`, { token: admin });
  assert.equal(r.body.enquiries.some((e) => Number(e.id) === enquiryId), false, 'text with digits is searched as text');
  // Another salesperson can't find it through the calendar search.
  const priya = await c.rep('priya');
  r = await c.api('GET', `/api/followups/visitors?q=${m}`, { token: priya });
  assert.equal(r.body.visitors.some((v) => v.id === enquiryId), false);
});

test('PHONE02 customers: searching by number, and a quotation reuses the customer saved with spaces', async () => {
  const admin = await c.admin();
  const rep = await c.rep('rahul');
  const ex = await qa.firstActiveExhibitionFor(c, rep);
  const m = qa.uniqueMobile();
  const company = `Reuse Customer Valves ${m}`;
  let r = await c.api('POST', '/api/customers', { token: rep, body: { company_name: company, contact_name: 'Anil Shah', phone: spaced(m), billing_state: 'Gujarat' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const customerId = Number(r.body.customer?.id ?? r.body.id);
  assert.ok(customerId);
  for (const q of ways(m)) {
    r = await c.api('GET', `/api/customers?search=${encodeURIComponent(q)}`, { token: admin });
    assert.ok((r.body.customers || []).some((x) => Number(x.id) === customerId), `Customers search: "${q}"`);
  }
  // The visitor's enquiry has the number written without spaces; the quotation still finds the customer.
  r = await c.api('POST', '/api/enquiries', {
    token: rep,
    body: { exhibition_id: ex, company_name: company, contact_name: 'Anil Shah', mobile: m, products: [{ product_id: 1 }] },
  });
  assert.equal(r.status, 201);
  r = await c.api('GET', `/api/documents/draft?type=quotation&enquiryId=${r.body.enquiry.id}`, { token: rep });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(Number(r.body.customerId), customerId, 'the existing customer is used, not a duplicate');
});

test('PHONE03 the stall app history search finds a number however it is typed', async () => {
  if (!qa.browserExe) return;
  const rep = await c.rep('rahul');
  const ex = await qa.firstActiveExhibitionFor(c, rep);
  const m = qa.uniqueMobile();
  const company = `History Phone Co ${m}`;
  const r = await c.api('POST', '/api/enquiries', {
    token: rep,
    body: { exhibition_id: ex, company_name: company, contact_name: 'Kiran Rao', mobile: spaced(m), products: [{ product_id: 1 }] },
  });
  assert.equal(r.status, 201);
  const browser = await qa.launchBrowser();
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${base}/app`);
    await page.fill('#loginIdentifier', 'rahul');
    await page.fill('#loginPassword', qa.SALES_PASSWORD);
    await page.click('#loginSubmitBtn');
    await page.waitForSelector('#homeScreenPane:not(.hidden)');
    await page.click('.pwa-nav-btn[data-tab="history"]');
    await page.waitForFunction((co) => document.getElementById('myEnquiriesList').innerText.includes(co), company);
    for (const q of ways(m)) {
      await page.fill('#historySearchInput', q);
      await page.waitForFunction((co) => document.getElementById('myEnquiriesList').innerText.includes(co), company, { timeout: 3000 })
        .catch(() => assert.fail(`history search "${q}" did not find the visitor`));
    }
    await page.fill('#historySearchInput', `${m.slice(0, 4)}0000000`);
    await page.waitForFunction((co) => !document.getElementById('myEnquiriesList').innerText.includes(co), company);
    assert.deepEqual(errors, []);
    await ctx.close();
  } finally {
    await browser.close();
  }
});
