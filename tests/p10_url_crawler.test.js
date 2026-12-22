// Website link reading: the rules that decide which text on a company's page becomes the lead's
// company, phone, email and address. Each case is a small page shaped like ones seen on real
// company sites; none needs the network.
const test = require('node:test');
const assert = require('node:assert');
const { extractHtmlCardFields } = require('../server/utils/urlCrawler');

const page = ({ title = '', meta = '', body = '' }) =>
  `<html><head><title>${title}</title><meta name="description" content="${meta}"></head><body>${body}</body></html>`;

test('URL-1: a tagline or meta description is never taken as the address', () => {
  const { fields } = extractHtmlCardFields(
    page({
      title: 'Astral Pipes',
      meta: "Astral Pipes India's leading pipe manufacturer company offering quality plumbing products",
      body: '<p>Call +91 79 6621 2000</p>',
    }),
    'https://astralpipes.example/'
  );
  assert.equal(fields.address, '');
});

test('URL-2: an address line with a PIN code in the footer is found', () => {
  const { fields } = extractHtmlCardFields(
    page({
      title: 'Supreme Industries',
      meta: 'Plastic products since 1942',
      body: '<main><p>We were the first in the plastic sector to accomplish ISO 14001 certification.</p></main>'
        + '<footer><p>Registered Office:</p><p>612, Raheja Chambers, Nariman Point,</p><p>Mumbai - 400021</p></footer>',
    }),
    'https://supreme.example/'
  );
  assert.match(fields.address, /Mumbai - 400021/);
  assert.doesNotMatch(fields.address, /ISO/);
});

test('URL-3: "ISO 14001" and hex ids are not PIN codes', () => {
  const { fields } = extractHtmlCardFields(
    page({
      title: 'Acme',
      body: '<div id="text-19d847743f">Certified to ISO 14001 and ISO 9001 across our plants and sector.</div>',
    }),
    'https://acme.example/'
  );
  assert.equal(fields.address, '');
});

test('URL-4: a labelled "Address:" line wins over other address-like text', () => {
  const { fields } = extractHtmlCardFields(
    page({
      title: 'E-Mess - Mess Management System',
      meta: 'Manage daily menus, track payments and view reports',
      body: '<footer><p>Address: Shamlaji Rd, Modasa, Gujarat 383315</p><p>Contact No.: 9978362723</p></footer>',
    }),
    'https://emess.example/'
  );
  assert.equal(fields.address.startsWith('Shamlaji Rd, Modasa, Gujarat 383315'), true);
  assert.equal(fields.mobile, '9978362723');
});

test('URL-5: a hyphenated brand in the title is not split into a person\'s name', () => {
  const { fields } = extractHtmlCardFields(page({ title: 'E-Mess - Mess Management System' }), 'https://emess.example/');
  assert.equal(fields.contactName, '');
  assert.equal(fields.companyName, 'E-Mess');
});

test('URL-6: a person in a digital-card title is still read as the contact', () => {
  const { fields } = extractHtmlCardFields(page({ title: 'Ravi Kumar | Acme Robotics' }), 'https://acme.example/');
  assert.equal(fields.contactName, 'Ravi Kumar');
});

test('URL-7: "Welcome to" and taglines are trimmed from the company name', () => {
  const welcome = extractHtmlCardFields(page({ title: 'Welcome to Finolex Cables' }), 'https://finolex.example/');
  assert.equal(welcome.fields.companyName, 'Finolex Cables');
  const tagline = extractHtmlCardFields(
    page({ title: 'Havells India - Leading Manufacturer of Electrical Equipment & Home Appliances' }),
    'https://www.havells.example/'
  );
  assert.equal(tagline.fields.companyName, 'Havells India');
});

test('URL-8: a firewall\'s name or block message is never the company', () => {
  const { fields } = extractHtmlCardFields(
    page({
      title: 'Attention Required! | Cloudflare',
      body: '<h1>This website is using a security service to protect itself from online attacks.</h1>',
    }),
    'https://thermax.example/'
  );
  assert.notEqual(fields.companyName, 'Cloudflare');
  assert.doesNotMatch(fields.companyName, /security service/i);
});

test('URL-9: Cloudflare-hidden email addresses are decoded', () => {
  // "enquiry@elgi.com" XOR 0x2a, as Cloudflare writes it.
  const key = 0x2a;
  const hex = key.toString(16).padStart(2, '0')
    + Buffer.from('enquiry@elgi.com').map((b) => b ^ key).toString('hex');
  const { fields } = extractHtmlCardFields(
    page({
      title: 'Elgi Equipments Limited',
      body: `<a href="/cdn-cgi/l/email-protection#${hex}"><span class="__cf_email__" data-cfemail="${hex}">[email&#160;protected]</span></a>`,
    }),
    'https://elgi.example/'
  );
  assert.equal(fields.email, 'enquiry@elgi.com');
});

test('URL-10: an email that did not come out whole is left blank, not half-filled', () => {
  const { fields } = extractHtmlCardFields(
    page({ title: 'Acme', body: '<p>Mail: [email&#160;protected]</p>' }),
    'https://acme.example/'
  );
  assert.equal(fields.email, '');
});

test('URL-11: "+91 0..." loses the doubled trunk zero', () => {
  const { fields } = extractHtmlCardFields(
    page({ title: 'Polycab', body: '<a href="tel:+91-02676-227600">Call</a>' }),
    'https://polycab.example/'
  );
  assert.equal(fields.mobile, '+912676227600');
});

test('URL-12: a server test page or parked domain is flagged as having no content', () => {
  const parked = extractHtmlCardFields(
    page({ title: 'Test Page', body: '<h1>Red Hat Enterprise Linux Test Page</h1><p>This page is used to test the HTTP server.</p>' }),
    'http://old.example/'
  );
  assert.equal(parked.placeholder, true);
  const real = extractHtmlCardFields(page({ title: 'Acme', body: '<p>Acme makes pumps.</p>' }), 'https://acme.example/');
  assert.equal(real.placeholder, false);
});
