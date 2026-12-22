// Company names read from visiting cards by OCR: repairs for the ways Tesseract misreads them,
// and the email/website domain as a guide and a last-resort guess.
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseRawText, validateExtractedFields } = require('../server/utils/cardParser');

const company = (text) => parseRawText(text).companyName;

test('CO-1: cut-off and one-letter-wrong business words are repaired', () => {
  assert.equal(company('Imran Shaikh\nCrescent Pumps Corporati\nimran@crescentpumps.com'), 'Crescent Pumps Corporation');
  assert.equal(company('Eastern, Packaging Solutiong\nSneha Banerjee\nsneha@easternpack.in'), 'Eastern Packaging Solutions');
  assert.equal(company('Arjun Kapoor\nNorthline Automatio, Systems\narjun@northline.io'), 'Northline Automation Systems');
});

test('CO-2: misread suffixes at the end are repaired, and a lone Pvt gets its Ltd back', () => {
  assert.equal(company('Karthik Reddy\nDeccan Robotics Pvt Ltg\nkarthik@deccanrobotics.com'), 'Deccan Robotics Pvt Ltd');
  assert.equal(company('Sunrise Polymers Pvt\nRohan Mehta\nrohan@sunrisepolymers.in'), 'Sunrise Polymers Pvt Ltd');
});

test('CO-3: stray symbols go and shouting or jumbled capitals become Title Case', () => {
  assert.equal(company('DESAI] FABRICATION WORKS\nVikram Desai\nvikram@desaifab.co.in'), 'Desai Fabrication Works');
  assert.equal(company('SUNRISE POLYMERs PvT LTD\nRohan Mehta\nrohan@sunrisepolymers.in'), 'Sunrise Polymers Pvt Ltd');
});

test('CO-4: initials stay in capitals', () => {
  assert.equal(company('KSB PUMPS LTD\nAmit Shah\namit@ksb.com'), 'KSB Pumps Ltd');
  assert.equal(company('Mehta & Sons\nRohan Mehta\nrohan@mehtasons.com'), 'Mehta & Sons');
});

test('CO-5: a first word cut off by the card edge is rebuilt from the domain', () => {
  assert.equal(company('sal Fabrication\nVikram Desai\nvikram@desaifab.co.in'), 'Desai Fabrication');
});

test('CO-6: with no company line, the domain is split into words', () => {
  assert.equal(company('Imran Shaikh\nSales Manager\nimran@crescentpumps.com'), 'Crescent Pumps');
  assert.equal(company('Anil Kumar\nanil@tatasteel.com'), 'Tata Steel');
});

test('CO-7: a Gmail address gives no company, but the card website does', () => {
  assert.equal(company('Ravi Kumar\n+91 98765 43210\nravi.k@gmail.com\nwww.shaktihydraulics.in'), 'Shakti Hydraulics');
  assert.equal(company('Ravi Kumar\n+91 98765 43210\nravi.k@gmail.com'), '');
});

test('CO-8: a company guessed from the domain is flagged for a check; one read from the card is not', () => {
  const guessedText = 'Imran Shaikh\nSales Manager\nimran@crescentpumps.com';
  assert.ok(validateExtractedFields(parseRawText(guessedText), guessedText).companyName);
  const readText = 'Crescent Pumps Corporation\nImran Shaikh\nimran@crescentpumps.com';
  assert.equal(validateExtractedFields(parseRawText(readText), readText).companyName, undefined);
});

test('CO-9: clean company names are left exactly as printed', () => {
  assert.equal(company('Rohan Mehta\nPurchase Manager\nSunrise Polymers Pvt Ltd\nrohan@sunrisepolymers.in'), 'Sunrise Polymers Pvt Ltd');
  assert.equal(company('Lakshmi Rao\nMysore Precision Tools\nlakshmi@mysoreprecision.com'), 'Mysore Precision Tools');
});
