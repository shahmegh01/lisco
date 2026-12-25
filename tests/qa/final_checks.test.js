// QA FINAL CHECKS: problems an independent review found in the last round of fixes.
//   FC01 a turned-off salesperson whose first request comes from Quotes & invoices is signed out
//        with the reason (not left in the app with a red message).
//   FC02 Edit details: the WhatsApp copy of the mobile follows the corrected mobile on screen, and a
//        WhatsApp number typed back to the old mobile is kept as typed.
//   FC03 rescan: after "Use" on the mobile (with "Same as mobile"), no WhatsApp row is left offering
//        the number already there.
//   FC04 a required text made only of NUL characters counts as empty.
//   FC05 the Python website reader treats a missing page (HTTP 404) as not read.
//   FC06 admin: a sign-in that ends while a quotation or the visitor drawer is open leaves nothing
//        over the sign-in form, and the panel leaves the address.
//   FC07 phone: the same for a quotation left open when the account is turned off.
//   FC08 inbox on screen: a notification for a chat of the other channel is one step, and Back
//        returns to the chat that was open.
//   FC09 Payments > Received with a bank reference and a lakh-size amount: nothing slides under the
//        pinned buttons at 961, 1024 or 1366 px.
//   FC10 "this visitor's / customer's documents" with an id that isn't one lists nothing.
//   FC11 a two-digit year typed and left says "Type the full year"; the admin-only sign-in message
//        is shown as written.
//   FC12 rescan: two different names in Hindi are listed as a difference, not taken as the same.
//   FC13 a deeply nested request body does not crash the NUL cleaner.
//   FC14 a live-updates stream whose page left during the sign-in check leaves no ping or listener.
//   FC15 a design name typed the moment the editor opens stays in the name box (the pop-up's own
//        first-box focus does not pull the typing into the HTML); an untouched pop-up still focuses it.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const qa = require('./helpers');

const REPO = path.join(__dirname, '..', '..');
const PORTRAIT_CAMERA = `(() => {
  const k = document.createElement('canvas'); k.width = 480; k.height = 640;
  const x = k.getContext('2d'); setInterval(() => { x.fillStyle = '#567'; x.fillRect(0, 0, 480, 640); }, 100);
  if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = async () => k.captureStream(10);
})()`;
const FAKE_QR = 'window.BarcodeDetector = class { async detect() { return window.__qr ? [{ rawValue: window.__qr }] : []; } };';
const vcard = (lines) => ['BEGIN:VCARD', 'VERSION:3.0', ...lines, 'END:VCARD'].join('\n');

let base; let c; let browser; let rep; let homeEx;
test.before(async () => {
  base = await qa.start();
  c = qa.client(base);
  rep = await c.rep('rahul');
  homeEx = (await c.api('GET', '/api/auth/me', { token: rep })).body.user.assigned_exhibition_id;
  if (qa.browserExe) browser = await qa.launchBrowser();
});
test.after(async () => {
  if (browser) await browser.close();
  await qa.stop();
});

async function phone({ user = 'rahul', password = qa.SALES_PASSWORD, init = [] } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  for (const s of init) await page.addInitScript(s);
  await page.goto(`${base}/app`);
  await page.fill('#loginIdentifier', user);
  await page.fill('#loginPassword', password);
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#workspaceView:not(.hidden)');
  return { ctx, page, errors };
}
const mobileNo = (lead) => `${lead}${String(Date.now()).slice(-8)}`;

async function openMyEnquiry(page, id) {
  await page.tap('.pwa-nav-btn[data-tab="history"]');
  await page.waitForSelector(`.inspect-my-enq-btn[data-enq-id="${id}"]`);
  await page.tap(`.inspect-my-enq-btn[data-enq-id="${id}"]`);
}

test('FC01 turned off, then "+ Quotation" first: signed out with the reason', { timeout: 120000 }, async () => {
  if (!browser) return;
  const admin = await c.admin();
  const made = await c.api('POST', '/api/salespeople', { token: admin, body: { name: 'QA Docs Off', email: 'fcdocsoff@example.com', username: 'fcdocsoff', password: 'StallQa2026x', exhibition_ids: [homeEx] } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const token = await c.login('fcdocsoff', 'StallQa2026x');
  const en = (await c.api('POST', '/api/enquiries', { token, body: { exhibition_id: homeEx, products: [{ product_id: 1 }], contact_name: 'Docs Dinesh', company_name: 'Docs Co', mobile: mobileNo('98') } })).body.enquiry;
  const { ctx, page, errors } = await phone({ user: 'fcdocsoff', password: 'StallQa2026x' });
  try {
    await openMyEnquiry(page, en.id);
    await page.waitForSelector('#spDocsPanel [data-new="quotation"]');
    const off = await c.api('PATCH', `/api/salespeople/${made.body.salesperson.id}/toggle`, { token: admin });
    assert.equal(off.status, 200);
    await page.tap('#spDocsPanel [data-new="quotation"]');
    await page.waitForSelector('#loginView:not(.hidden)', { timeout: 10000 });
    assert.match(await page.textContent('#loginErrorBox'), /turned off by the admin/i);
    const toastText = await page.evaluate(() => [...document.querySelectorAll('#toastContainer .toast')].map((t) => t.textContent).join(' '));
    assert.doesNotMatch(toastText, /inactive or not found/i, 'no raw server words on top of the sign-in page');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('FC02 Edit details: WhatsApp copy follows the corrected mobile; one typed back to the old mobile is kept', { timeout: 120000 }, async () => {
  if (!browser) return;
  const m1 = mobileNo('98');
  const m2 = mobileNo('97');
  const k1 = mobileNo('95');
  const m3 = mobileNo('96');
  const make = async (name, mobile) => {
    const r = await c.api('POST', '/api/enquiries', { token: rep, body: { exhibition_id: homeEx, products: [{ product_id: 1 }], contact_name: name, company_name: `${name} Co`, mobile, whatsapp_number: mobile } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.enquiry;
  };
  const follow = await make('Follow Farah', m1);
  const keep = await make('Keep Kavya', k1);
  const { ctx, page, errors } = await phone();
  const puts = [];
  page.on('request', (r) => { if (r.method() === 'PUT' && /\/api\/enquiries\/\d+$/.test(new URL(r.url()).pathname)) puts.push(JSON.parse(r.postData())); });
  const edit = async (id) => {
    await openMyEnquiry(page, id);
    await page.waitForSelector('#spDetailModalBackdrop.open #editMyEnqBtn');
    await page.tap('#editMyEnqBtn');
    await page.waitForSelector('#editEnqForm');
  };
  const saveAndRead = async (id) => {
    await page.tap('#saveEnqEditsBtn');
    await page.waitForSelector('#spDetailModalBackdrop.open #editMyEnqBtn');
    return (await c.api('GET', `/api/enquiries/${id}`, { token: rep })).body.enquiry;
  };
  try {
    // (a) Only the mobile is corrected: the WhatsApp box shows the new number before Save, and that is saved.
    await edit(follow.id);
    assert.equal(await page.inputValue('#ed_whatsapp_number'), m1);
    await page.fill('#ed_mobile', '');
    await page.type('#ed_mobile', m2);
    assert.equal(await page.inputValue('#ed_whatsapp_number'), m2, 'the copy follows on screen');
    const a = await saveAndRead(follow.id);
    assert.equal(a.mobile, m2);
    assert.equal(a.whatsapp_number, m2);
    await page.click('#spDetailModalBackdrop.open [data-close], #spDetailModalBackdrop.open .modal-close').catch(() => {});

    // (b) Mobile corrected, and WhatsApp typed back to the old number: kept as typed.
    await edit(keep.id);
    await page.fill('#ed_mobile', '');
    await page.type('#ed_mobile', m3);
    await page.fill('#ed_whatsapp_number', '');
    await page.type('#ed_whatsapp_number', k1);
    const b = await saveAndRead(keep.id);
    assert.equal(b.mobile, m3);
    assert.equal(b.whatsapp_number, k1, 'WhatsApp kept as the box showed at Save');
    assert.ok('whatsapp_number' in puts[puts.length - 1], 'the typed WhatsApp number is sent');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('FC03 rescan: "Use" on the mobile with "Same as mobile" leaves no WhatsApp row for the same number', { timeout: 120000 }, async () => {
  if (!browser) return;
  const { ctx, page, errors } = await phone({ init: [PORTRAIT_CAMERA, FAKE_QR] });
  const scanQr = async (q) => {
    await page.waitForSelector('#captureOcrBtn:not([disabled])');
    await page.evaluate((x) => { window.__qr = x; }, q);
    await page.waitForSelector('#stepReviewPane:not(.hidden)', { timeout: 30000 });
    await page.evaluate(() => { window.__qr = ''; });
  };
  try {
    await page.tap('#homeScanQrBtn');
    await scanQr(vcard(['FN:Asha Rao', 'ORG:Rao Pumps', 'TEL;TYPE=CELL:+91 98111 22233']));
    await page.tap('#backToScanBtn');
    await scanQr(vcard(['FN:Asha Rao', 'TEL;TYPE=CELL:+91 98222 33344', 'URL:https://wa.me/919822233344']));
    await page.waitForSelector('#scanDiffResult [data-scan-use="mobile"]');
    assert.ok(await page.isChecked('#vSameAsMobile'));
    await page.tap('#scanDiffResult [data-scan-use="mobile"]');
    await page.waitForFunction(() => !document.querySelector('#scanDiffResult [data-scan-use="mobile"]'));
    assert.equal(await page.locator('#scanDiffResult [data-scan-use="whatsappNumber"]').count(), 0, 'no row offering the number already there');
    assert.match((await page.inputValue('#vWhatsappNumber')).replace(/\D/g, ''), /9822233344$/);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('FC04 a required text made only of NUL characters counts as empty', async () => {
  const admin = await c.admin();
  const en = await c.api('POST', '/api/enquiries', { token: rep, body: { exhibition_id: homeEx, products: [{ product_id: 1 }], contact_name: '\u0000', company_name: '\u0000\u0000', mobile: mobileNo('98') } });
  assert.equal(en.status, 400, JSON.stringify(en.body));
  const cu = await c.api('POST', '/api/customers', { token: rep, body: { company_name: '\u0000' } });
  assert.equal(cu.status, 400, JSON.stringify(cu.body));
  const ex = await c.api('POST', '/api/exhibitions', { token: admin, body: { name: '\u0000', venue: 'Hall', city: 'Pune', start_date: '2027-01-02', end_date: '2027-01-03', status: 'upcoming' } });
  assert.equal(ex.status, 400, JSON.stringify(ex.body));
  // A NUL inside real text is dropped and the rest is kept.
  const ok = await c.api('POST', '/api/enquiries', { token: rep, body: { exhibition_id: homeEx, products: [{ product_id: 1 }], contact_name: 'Nu\u0000la', company_name: 'Nula Co', mobile: mobileNo('97') } });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(ok.body.enquiry.contact_name, 'Nula');
});

test('FC05 the Python website reader: a missing page (404) with no details is not a successful read', () => {
  const py = spawnSync('python3', ['--version']);
  if (py.status !== 0) return; // no Python here: the Node reader's own rule is tested in scan_security
  const script = `
import sys, json, threading, http.server
sys.path.insert(0, ${JSON.stringify(path.join(REPO, 'server', 'utils'))})
sys.dont_write_bytecode = True
import py_crawler
py_crawler.public_addresses = lambda host: ["127.0.0.1"]
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        found = self.path.startswith("/ok")
        body = (b"<html><body><h1>Asha Pumps</h1><p>Call +91 98111 22233</p></body></html>" if found
                else b"<html><head><title>Page not found</title></head><body><h1>404 Not Found</h1></body></html>")
        self.send_response(200 if found else 404)
        self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a):
        pass
srv = http.server.HTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
out = {}
for p in ("/old-offer", "/ok"):
    try:
        r = py_crawler.crawl_url(f"http://127.0.0.1:{srv.server_address[1]}{p}")
        out[p] = {"crawled": r.get("crawled"), "mobile": r["fields"].get("mobile")}
    except Exception as e:
        out[p] = {"error": str(e)}
srv.shutdown()
print(json.dumps(out))
`;
  const run = spawnSync('python3', ['-I', '-c', script], { encoding: 'utf8', timeout: 60000 });
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout.trim().split('\n').pop());
  assert.match(out['/old-offer'].error || '', /HTTP 404 \(page not found\)/, JSON.stringify(out));
  assert.equal(out['/ok'].crawled, true, JSON.stringify(out));
  assert.match(String(out['/ok'].mobile).replace(/\D/g, ''), /9811122233$/);
});

// --- Admin pages: a page signed in with its own token (so ending it doesn't touch the others). ---
async function adminPage(token, { width = 1440, height = 900 } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, locale: 'en-GB', timezoneId: 'UTC', serviceWorkers: 'block' });
  await ctx.addInitScript((t) => { if (!sessionStorage.getItem('s')) { localStorage.setItem('leadpro_admin_token', t); sessionStorage.setItem('s', '1'); } }, token);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return { ctx, page, errors };
}
const layersLeft = (page) => page.evaluate(() => ({
  overlays: document.querySelectorAll('.docs-overlay').length,
  drawer: document.getElementById('drawerBackdrop') ? document.getElementById('drawerBackdrop').classList.contains('open') : false,
  search: location.search,
}));
const quotationFor = async (token, en) => {
  const d = await c.api('POST', '/api/documents', { token, body: { type: 'quotation', enquiryId: en.id, customer: { company: en.company_name, name: en.contact_name, state: 'Gujarat' }, items: [{ name: 'Pump', quantity: 1, unit_price: 50000, gst_rate: 18, hsn_code: '8413', unit_label: 'Nos' }] } });
  assert.equal(d.status, 201, JSON.stringify(d.body));
  return d.body.document;
};

test('FC06 admin: sign-in ends with a quotation or the visitor drawer open: nothing left over the form', { timeout: 150000 }, async () => {
  if (!browser) return;
  const admin = await c.admin();
  const en = (await c.api('POST', '/api/enquiries', { token: rep, body: { exhibition_id: homeEx, products: [{ product_id: 1 }], contact_name: 'Ravi Kumar', company_name: 'Sign Out Co', mobile: mobileNo('98') } })).body.enquiry;
  const doc = await quotationFor(admin, en);

  // (a) A quotation open; the sign-in is ended elsewhere; PDF is the first request after that.
  const t1 = await c.admin();
  let { ctx, page, errors } = await adminPage(t1);
  try {
    await page.goto(`${base}/admin/quotations?doc=${doc.id}`);
    await page.waitForSelector('.docs-overlay [data-do="pdf"]');
    await page.waitForTimeout(500); // the panel has finished sliding in
    assert.equal((await c.api('POST', '/api/auth/logout', { token: t1 })).status, 200);
    const popup = ctx.waitForEvent('page', { timeout: 4000 }).catch(() => null);
    // PDF is meant to be the first request to hear "signed out"; a background one may beat it, and
    // then the panel is already gone (the same outcome), so a click that finds nothing is fine.
    await page.click('.docs-overlay [data-do="pdf"]', { timeout: 3000 }).catch(() => {});
    await page.waitForSelector('#adminLoginView:not(.hidden)', { timeout: 10000 });
    const p = await popup; if (p) await p.close().catch(() => {});
    await page.waitForTimeout(300);
    const left = await layersLeft(page);
    assert.equal(left.overlays, 0, 'no quotation panel over the sign-in form');
    assert.doesNotMatch(left.search, /doc=/, 'the panel left the address');
    assert.equal(await page.isVisible('#adminLoginBtn, #adminLoginView button[type="submit"]'), true);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }

  // (b) The visitor drawer open; the sign-in is ended; Save is the first request after that.
  const t2 = await c.admin();
  ({ ctx, page, errors } = await adminPage(t2));
  try {
    await page.goto(`${base}/admin/enquiries?enquiry=${en.id}`);
    await page.waitForSelector('#drawerBackdrop.open #edCompany');
    assert.equal((await c.api('POST', '/api/auth/logout', { token: t2 })).status, 200);
    await page.fill('#edCompany', 'Sign Out Co Pvt Ltd', { timeout: 3000 }).catch(() => {});
    await page.click('#drawerBackdrop.open button[type="submit"]:has-text("Save visitor details")', { timeout: 3000 }).catch(() => {});
    await page.waitForSelector('#adminLoginView:not(.hidden)', { timeout: 10000 });
    await page.waitForTimeout(300);
    const left = await layersLeft(page);
    assert.equal(left.drawer, false, 'the drawer is closed');
    assert.doesNotMatch(left.search, /enquiry=/);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('FC07 phone: account turned off with a quotation open: the reason shows, not the quotation', { timeout: 120000 }, async () => {
  if (!browser) return;
  const admin = await c.admin();
  const made = await c.api('POST', '/api/salespeople', { token: admin, body: { name: 'QA Panel Off', email: 'fcpaneloff@example.com', username: 'fcpaneloff', password: 'StallQa2026x', exhibition_ids: [homeEx] } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const token = await c.login('fcpaneloff', 'StallQa2026x');
  const en = (await c.api('POST', '/api/enquiries', { token, body: { exhibition_id: homeEx, products: [{ product_id: 1 }], contact_name: 'Panel Prakash', company_name: 'Panel Co', mobile: mobileNo('98') } })).body.enquiry;
  const doc = await quotationFor(token, en);
  const { ctx, page, errors } = await phone({ user: 'fcpaneloff', password: 'StallQa2026x' });
  try {
    await openMyEnquiry(page, en.id);
    await page.waitForSelector(`#spDocsPanel [data-doc-row="${doc.id}"]`);
    await page.tap(`#spDocsPanel [data-doc-row="${doc.id}"]`);
    await page.waitForSelector('.docs-overlay [data-do="pdf"]');
    await page.waitForTimeout(500);
    assert.equal((await c.api('PATCH', `/api/salespeople/${made.body.salesperson.id}/toggle`, { token: admin })).status, 200);
    const popup = ctx.waitForEvent('page', { timeout: 4000 }).catch(() => null);
    await page.tap('.docs-overlay [data-do="pdf"]', { timeout: 3000 }).catch(() => {}); // as in FC06
    await page.waitForSelector('#loginView:not(.hidden)', { timeout: 10000 });
    const p = await popup; if (p) await p.close().catch(() => {});
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.docs-overlay').count(), 0, 'no quotation panel over the sign-in page');
    assert.equal(await page.evaluate(() => document.body.classList.contains('docs-open')), false);
    assert.equal(await page.isVisible('#loginErrorBox'), true);
    assert.match(await page.textContent('#loginErrorBox'), /turned off by the admin/i);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('FC08 inbox on screen: a notification for the other channel\'s chat is one step; Back returns to the open chat', { timeout: 150000 }, async () => {
  if (!browser) return;
  const inbox = require(path.join(REPO, 'server', 'utils', 'inbox'));
  const admin = await c.admin();
  const adminId = (await c.api('GET', '/api/auth/me', { token: admin })).body.user.id;
  const cap = async (body) => {
    const r = await c.api('POST', '/api/enquiries', { token: rep, body: { exhibition_id: homeEx, products: [{ product_id: 1 }], ...body } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.enquiry;
  };
  const mailEn = await cap({ company_name: 'Mail Chat Co', contact_name: 'Mail Person', mobile: mobileNo('97'), email: 'fcmail@example.in' });
  const waEn = await cap({ company_name: 'Wa Chat Co', contact_name: 'Wa Person', mobile: mobileNo('96') });
  const mail = await inbox.conversationForEnquiry(mailEn.id, 'email');
  const wa = await inbox.conversationForEnquiry(waEn.id, 'whatsapp');
  const { ctx, page, errors } = await adminPage(admin);
  try {
    await page.goto(`${base}/admin/conversations/whatsapp/${wa.id}`);
    await page.waitForSelector('.lx-head-name');
    await page.waitForTimeout(500);
    const before = await page.evaluate(() => history.length);
    await inbox.notify([adminId], 'mention', { id: mail.id, channel: 'email' }, null, 'FC08 mention');
    await page.click('#notifBtn');
    const item = page.locator('#notifPanel .notif-item:has-text("FC08 mention")');
    await item.waitFor();
    await item.click();
    await page.waitForFunction((p) => location.pathname === p, `/admin/conversations/email/${mail.id}`);
    await page.waitForSelector('.lx-head-name');
    await page.waitForTimeout(500);
    assert.equal(await page.evaluate(() => history.length) - before, 1, 'one step in the history');
    await page.goBack();
    await page.waitForFunction((p) => location.pathname === p, `/admin/conversations/whatsapp/${wa.id}`);
    await page.waitForSelector('#view-inbox:not(.hidden) .lx-head-name');
    assert.match(await page.textContent('#view-inbox .lx-head-name'), /Wa Person|Wa Chat Co/);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('FC09 Payments > Received: a bank reference and a lakh-size amount stay clear of the pinned buttons', { timeout: 200000 }, async () => {
  if (!browser) return;
  const admin = await c.admin();
  const exs = (await c.api('GET', '/api/exhibitions', { token: admin })).body.exhibitions;
  const ex = exs.find((e) => e.id === homeEx) || exs[0];
  const en = (await c.api('POST', '/api/enquiries', { token: rep, body: { exhibition_id: ex.id, products: [{ product_id: 1 }], company_name: 'Sabarmati Textile Mills Private Limited Ahmedabad', contact_name: 'Venkataraman Subramanian', mobile: mobileNo('95') } })).body.enquiry;
  const d = await c.api('POST', '/api/documents', { token: admin, body: { type: 'proforma', enquiryId: en.id, customer: { company: en.company_name, name: en.contact_name, state: 'Maharashtra' }, items: [{ name: 'Monoblock pump', quantity: 3, unit_price: 1126976, gst_rate: 18, hsn_code: '8413', unit_label: 'Nos' }] } });
  assert.equal(d.status, 201, JSON.stringify(d.body));
  const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
  const pay = await c.api('POST', '/api/payments', { token: admin, body: { documentId: d.body.document.id, amount: 1250000, mode: 'bank', reference: 'UTR 4455667788 HDFC', paidOn: today } });
  assert.ok([200, 201].includes(pay.status), JSON.stringify(pay.body));
  for (const width of [961, 1024, 1366]) {
    const { ctx, page, errors } = await adminPage(admin, { width });
    try {
      await page.goto(`${base}/admin/payments?exhibition=${ex.id}`);
      await page.locator('[data-mount="payments"] tbody tr').first().waitFor();
      await page.waitForTimeout(400);
      const under = await page.evaluate(() => {
        const m = '[data-mount="payments"]';
        const pl = document.querySelector(`${m} tbody tr:first-child td:last-child`).getBoundingClientRect().left;
        return [...document.querySelectorAll(`${m} thead th`)].slice(0, -1)
          .filter((th) => th.getBoundingClientRect().width > 0 && th.getBoundingClientRect().right > pl + 0.5)
          .map((th) => `${th.textContent.trim()} by ${Math.round(th.getBoundingClientRect().right - pl)} px`);
      });
      assert.deepEqual(under, [], `at ${width} px nothing is under the pinned buttons`);
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
});

test('FC10 documents for a visitor or customer id that is not one: none listed', async () => {
  const admin = await c.admin();
  const en = (await c.api('POST', '/api/enquiries', { token: rep, body: { exhibition_id: homeEx, products: [{ product_id: 1 }], contact_name: 'Id Ira', company_name: 'Id Co', mobile: mobileNo('94') } })).body.enquiry;
  await quotationFor(admin, en);
  for (const tok of [admin, rep]) {
    for (const q of ['enquiryId=abc', 'enquiryId=0', 'customerId=abc', 'customerId=-1']) {
      const r = await c.api('GET', `/api/documents?${q}`, { token: tok });
      assert.equal(r.status, 200, q);
      assert.equal(r.body.documents.length, 0, `${q} lists nothing`);
    }
    const ex = await c.api('GET', '/api/documents?exhibitionId=abc', { token: tok });
    assert.ok(ex.body.documents.length > 0, 'a bad list filter (exhibition) is still just not applied');
  }
});

test('FC11 two-digit year left in a date box: "Type the full year"; the admin-only sign-in message as written', { timeout: 120000 }, async () => {
  if (!browser) return;
  const admin = await c.admin();
  let { ctx, page, errors } = await adminPage(admin);
  try {
    await page.goto(`${base}/admin`);
    await page.waitForSelector('#view-dashboard:not(.hidden)');
    await page.waitForTimeout(500);
    await page.click('#dashDateFrom', { position: { x: 14, y: 12 } });
    for (const ch of '151226') { await page.keyboard.type(ch); await page.waitForTimeout(80); }
    assert.equal(await page.isVisible('#dashRangeError'), false, 'nothing said while the year may still be going in');
    // Tab from the year can stop on the box's own calendar button first: Tab until the box is left.
    for (let i = 0; i < 4 && await page.evaluate(() => document.activeElement.id === 'dashDateFrom'); i += 1) {
      assert.equal(await page.isVisible('#dashRangeError'), false, 'still in the box: nothing said');
      await page.keyboard.press('Tab');
    }
    await page.waitForSelector('#dashRangeError:not(.hidden)');
    assert.match(await page.textContent('#dashRangeError'), /Type the full year/);
    assert.equal(await page.getAttribute('#dashDateFrom', 'aria-invalid'), 'true');
    await page.fill('#dashDateFrom', '2026-12-15');
    await page.dispatchEvent('#dashDateFrom', 'change');
    await page.waitForSelector('#dashRangeError', { state: 'hidden' });
    assert.equal(await page.getAttribute('#dashDateFrom', 'aria-invalid'), 'false');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }

  // An older server that lets a salesperson in: the page's own refusal, not "not responding".
  ({ ctx, page, errors } = await adminPage(''));
  try {
    await page.route('**/api/auth/login', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ token: 'old-server-token', user: { id: 2, role: 'sales', username: 'rahul' } }) }));
    await page.route('**/api/auth/logout', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
    await page.goto(`${base}/admin`);
    await page.waitForSelector('#adminLoginView:not(.hidden)');
    await page.fill('#adminUsername', 'rahul');
    await page.fill('#adminPassword', qa.SALES_PASSWORD);
    await page.click('#adminLoginView button[type="submit"]');
    await page.waitForFunction(() => /requires an Admin account/.test(document.body.innerText), null, { timeout: 8000 });
    assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /not responding/i);
  } finally { await ctx.close(); }
});

test('FC12 rescan: two different Hindi company names are listed as a difference', { timeout: 120000 }, async () => {
  if (!browser) return;
  const { ctx, page, errors } = await phone({ init: [PORTRAIT_CAMERA, FAKE_QR] });
  const scanQr = async (q) => {
    await page.waitForSelector('#captureOcrBtn:not([disabled])');
    await page.evaluate((x) => { window.__qr = x; }, q);
    await page.waitForSelector('#stepReviewPane:not(.hidden)', { timeout: 30000 });
    await page.evaluate(() => { window.__qr = ''; });
  };
  try {
    await page.tap('#homeScanQrBtn');
    await scanQr(vcard(['FN:Ram Lal', 'ORG:राम ट्रेडर्स', 'TEL;TYPE=CELL:+91 98111 22233']));
    assert.equal(await page.inputValue('#vCompanyName'), 'राम ट्रेडर्स');
    await page.tap('#backToScanBtn');
    await scanQr(vcard(['FN:Ram Lal', 'ORG:श्याम एंटरप्राइजेज', 'TEL;TYPE=CELL:+91 98111 22233']));
    await page.waitForSelector('#scanDiffResult [data-scan-use="companyName"]');
    assert.equal(await page.inputValue('#vCompanyName'), 'राम ट्रेडर्स', 'what was there is kept until Use');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('FC13 a deeply nested request body does not crash the NUL cleaner', async () => {
  const depth = 200000;
  const body = `{"a":${'['.repeat(depth)}"x\\u0000"${']'.repeat(depth)}}`;
  const res = await fetch(`${base}/api/not-a-route`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  const text = await res.text();
  assert.doesNotMatch(text, /call stack/i);
  assert.notEqual(res.status, 500);
});

test('FC14 a live-updates stream whose page left during the sign-in check leaves no ping or listener behind', async () => {
  const db = require('../../server/db');
  const { bus } = require('../../server/utils/inbox');
  const admin = await c.admin();
  const before = bus.listenerCount('event');
  const realGet = db.get;
  // The sign-in check is slow (as when the database is busy), and the page is reloaded meanwhile.
  db.get = async (sql, params) => {
    if (/FROM users WHERE id/i.test(sql)) await new Promise((r) => setTimeout(r, 400));
    return realGet.call(db, sql, params);
  };
  try {
    for (let i = 0; i < 3; i++) {
      const ac = new AbortController();
      const gone = fetch(`${base}/api/inbox/stream`, { headers: { Authorization: `Bearer ${admin}` }, signal: ac.signal }).catch(() => {});
      setTimeout(() => ac.abort(), 60);
      await gone;
    }
    await new Promise((r) => setTimeout(r, 900)); // every slow sign-in check has finished
  } finally {
    db.get = realGet;
  }
  assert.equal(bus.listenerCount('event'), before, 'no stream is left listening for a page that has gone');

  // A stream that did start is cleaned up when its page goes.
  const ac = new AbortController();
  const res = await fetch(`${base}/api/inbox/stream`, { headers: { Authorization: `Bearer ${admin}` }, signal: ac.signal });
  const reader = res.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: ready/);
  assert.equal(bus.listenerCount('event'), before + 1);
  ac.abort();
  await reader.read().catch(() => {});
  for (let i = 0; i < 20 && bus.listenerCount('event') !== before; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(bus.listenerCount('event'), before, 'a closed stream stops listening');
});

test('FC15 a name typed the moment the design editor opens stays in the name box', { timeout: 120000 }, async () => {
  if (!browser) return;
  const admin = await c.admin();
  const { ctx, page, errors } = await adminPage(admin);
  try {
    await page.goto(`${base}/admin/templates/quotation`);
    const root = '[data-mount="tpl-quotation"]';
    await page.waitForSelector(`${root} tr[data-id]`);
    // Nobody types: the pop-up puts the cursor in its first box (the HTML) as before.
    await page.click(`${root} [data-act="new"]`);
    await page.waitForFunction(() => document.activeElement && document.activeElement.matches('.docs-sheet textarea[data-code="html"]'));
    await page.click('.docs-overlay [data-act="close"]');
    await page.waitForFunction(() => !document.querySelector('.docs-overlay'));
    // A quick fill: the name box has the cursor as soon as the pop-up is there, and the typing arrives
    // after the pop-up's own 30 ms focus step. It must land in the name, not in the HTML.
    await page.click(`${root} [data-act="new"]`);
    await page.waitForFunction(() => {
      const n = document.querySelector('.docs-sheet [data-el="name"]');
      if (!n) return false;
      n.focus();
      n.select();
      return true;
    }, null, { polling: 'raf' });
    await page.waitForTimeout(120);
    await page.keyboard.insertText('Typed at once');
    const got = await page.evaluate(() => ({
      name: document.querySelector('.docs-sheet [data-el="name"]').value,
      inHtml: document.querySelector('.docs-sheet [data-code="html"]').value.includes('Typed at once'),
      cursor: document.activeElement && document.activeElement.dataset.el,
    }));
    assert.deepEqual(got, { name: 'Typed at once', inHtml: false, cursor: 'name' }, 'the typing stays where it started');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});
