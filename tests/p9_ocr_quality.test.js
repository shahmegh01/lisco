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
