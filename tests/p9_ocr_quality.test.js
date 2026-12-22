// OCR quality: a noisy card must not turn its email and website into the address, and a phone
// number that lost a digit must come back flagged instead of looking like a clean read.
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseRawText, validateExtractedFields } = require('../server/utils/cardParser');

test('OCR-1: email and website lines never end up in the address, even when OCR mangles them', () => {
  const noisy = [
    'Kavita Menon',
    'VP Operations',
    'Titan Hydraulics India Pvt Ltd',
    '+91 98450 11223',
    'kavita@titanhydraufics,in',
    'www, titanhydraulics. in',
    'Plot 9, Peenya Industria Area',
    'Bengalury, Kamataka 560058',
  ].join('\n');
  const fields = parseRawText(noisy);
  assert.match(fields.address, /Peenya/);
  assert.match(fields.address, /560058/);
  assert.ok(!/@/.test(fields.address), `address must not carry the email: ${fields.address}`);
  assert.ok(!/www/i.test(fields.address), `address must not carry the website: ${fields.address}`);
  assert.equal(fields.mobile, '+919845011223');
});

test('OCR-2: a phone number with the wrong digit count is flagged, a good one is not', () => {
  const bad = validateExtractedFields({ mobile: '+91984501223' });
  assert.ok(bad.mobile, 'an 11-digit number is flagged');
  assert.match(bad.mobile, /not a valid Indian mobile number/);

  for (const good of ['+919845011223', '9845011223', '09845011223', '+91 98450 11223']) {
    assert.deepEqual(validateExtractedFields({ mobile: good }), {}, `${good} is accepted`);
  }
  assert.ok(validateExtractedFields({ mobile: '+919845011' }).mobile);
  assert.ok(validateExtractedFields({ mobile: '+911234567890' }).mobile);
});

test('OCR-3: a broken email is reported rather than passed through as good', () => {
  assert.ok(validateExtractedFields({ email: 'kavita@titanhydraulics' }).email);
  assert.deepEqual(validateExtractedFields({ email: 'kavita@titanhydraulics.in' }), {});
});

test('OCR-4: the email decides which line is the person and which the company', () => {
  const f = parseRawText(['MYSORE PRECISION TOOLS', 'Lakshmi Rao', 'Quality Assurance Lead', 'M: +91 98864 20157', 'E: lakshmi.rao@mysoreprecision.com'].join('\n'));
  assert.equal(f.contactName, 'Lakshmi Rao');
  assert.equal(f.companyName, 'Mysore Precision Tools'); // all-caps cards are stored in Title Case
  // A surname that is also in the company name does not stop the company being found.
  const g = parseRawText(['Rohan Desai', 'Sales Director', 'Desai Fabrication Works', '+91 98220 43318', 'rohan.desai@desaifab.co.in'].join('\n'));
  assert.equal(g.contactName, 'Rohan Desai');
  assert.equal(g.companyName, 'Desai Fabrication Works');
  // A free-mail address says nothing about the company; the old rules still apply.
  const h = parseRawText(['Amit Shah', 'Owner', 'Shah Traders', '+91 98220 43318', 'amitshah77@gmail.com'].join('\n'));
  assert.equal(h.companyName, 'Shah Traders');
});

test('OCR-5: "Designation, Company" on one line is split in two', () => {
  const f = parseRawText(['Vikram Desai', 'Managing Director, Desai Fabrication Works', '+91 98220 43318', 'vikram@desaifab.co.in'].join('\n'));
  assert.equal(f.designation, 'Managing Director');
  assert.equal(f.companyName, 'Desai Fabrication Works');
});

test('OCR-6: a two-column card read straight across is pulled apart again', () => {
  const f = parseRawText('Mysore Precision Tel: +91 98864 20157\nTools\nEmail:\nlakshmi.rao@mysoreprecision.com\nLakshmi Rao Web: www.mysoreprecision.com\nQuality Assurance Lead 61 Hebbal Industrial Area,\nMysuru - 570016');
  assert.equal(f.contactName, 'Lakshmi Rao');
  assert.equal(f.companyName, 'Mysore Precision Tools');
  assert.equal(f.designation, 'Quality Assurance Lead');
  assert.match(f.address, /Hebbal/);
});

test('OCR-7: a look-alike letter in the name is corrected from the email', () => {
  const f = parseRawText(['Ananya lyer', 'Senior Engineer', 'Coromandel Valves Ltd', '+91 98402 76651', 'ananya.iyer@coromandelvalves.com'].join('\n'));
  assert.equal(f.contactName, 'Ananya Iyer');
});

test('OCR-8: word positions with a shared gap are read column by column', () => {
  const { columnAwareText } = require('../server/utils/ocrLayout');
  const word = (text, x0, x1, y) => ({ text, bbox: { x0, x1, y0: y, y1: y + 40 } });
  const line = (...words) => ({ words });
  const data = { blocks: [{ paragraphs: [{ lines: [
    line(word('Mysore', 80, 200, 80), word('Precision', 215, 370, 80), word('Tel:', 560, 600, 80), word('+91', 610, 650, 80)),
    line(word('Lakshmi', 80, 200, 200), word('Rao', 215, 280, 200), word('Web:', 560, 610, 200), word('www.x.com', 620, 800, 200)),
    line(word('Quality', 80, 190, 260), word('Lead', 200, 260, 260), word('61', 560, 590, 260), word('Hebbal', 600, 700, 260)),
  ] }] }] };
  assert.equal(columnAwareText(data), 'Mysore Precision\nLakshmi Rao\nQuality Lead\nTel: +91\nWeb: www.x.com\n61 Hebbal');
  // A one-column card has no such gap and is left to Tesseract's own reading.
  const single = { blocks: [{ paragraphs: [{ lines: [
    line(word('Rohan', 80, 200, 80), word('Mehta', 215, 330, 80)),
    line(word('Purchase', 80, 220, 140), word('Manager', 235, 380, 140)),
    line(word('+91', 80, 130, 200), word('98245', 145, 240, 200)),
  ] }] }] };
  assert.equal(columnAwareText(single), null);
});
