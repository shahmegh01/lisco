'use strict';
// public/js/ist.js: every screen shows India time and counts India days, whatever the browser's zone.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const SRC = path.join(__dirname, '..', '..', 'public', 'js', 'ist.js');

function load() {
  const ctx = { window: {}, Intl, Date, Number, String, Map, JSON };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(SRC, 'utf8'), ctx);
  return ctx.window.LiscoTime;
}

test('IST01 stored UTC text is shown in India time', () => {
  const T = load();
  assert.equal(T.dateTime('2026-12-25 08:01:00'), '25 Dec 2026, 1:31 pm');
  assert.equal(T.time('2026-12-25 08:01:00'), '1:31 pm');
  assert.equal(T.date('2026-12-25 20:00:00'), '26 Dec 2026', '20:00 UTC is 01:30 the next day in India');
  assert.equal(T.dateTime('2026-12-25T08:01:00Z'), '25 Dec 2026, 1:31 pm', 'ISO with Z');
  assert.equal(T.dateTime('2026-12-25T13:31:00+05:30'), '25 Dec 2026, 1:31 pm', 'ISO with an offset');
  assert.equal(T.dateTime(''), '');
  assert.equal(T.dateTime(null), '');
  assert.equal(T.dateTime('not a date'), '');
  assert.equal(T.parse('garbage'), null);
});

test('IST02 India days: today, day of a moment, day bounds, adding days', () => {
  const T = load();
  assert.equal(T.dayOf('2026-12-17 19:30:00'), '2026-12-18', '01:00 IST on the 18th');
  assert.equal(T.dayOf('2026-12-17 18:29:59'), '2026-12-17', '23:59:59 IST on the 17th');
  assert.equal(T.dayOf('2026-12-17 18:30:00'), '2026-12-18', 'midnight IST');
  assert.equal(T.dayStartUtc('2026-12-18'), '2026-12-17 18:30:00');
  assert.equal(T.dayStartUtc('2026-02-30'), '');
  assert.equal(T.addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(T.addDays('2027-03-01', -1), '2027-02-28');
  assert.equal(T.addDays('2026-02-30', 1), '', 'not a real date');
  assert.equal(T.isDay('2028-02-29'), true);
  assert.equal(T.isDay('2026-02-29'), false);
  assert.equal(T.isDay('2026-1-5'), false);
  assert.equal(T.monthStart('2026-12-18', 1), '2027-01-01');
  assert.equal(T.monthStart('2026-01-31', -1), '2025-12-01');
  assert.equal(T.today(), T.dayOf(new Date()));
  assert.equal(T.fileDay(), T.today());
});

test('IST03 calendar dates are never moved by time zones', () => {
  const T = load();
  assert.equal(T.day('2026-12-25'), '25 Dec 2026');
  assert.equal(T.day('2026-12-25', { year: undefined }), '25 Dec');
  assert.equal(T.day(''), '');
  assert.equal(T.day('soon'), 'soon', 'text that is not a date is shown as it is');
});

test('IST04 the answers are the same when the computer is set to another time zone', () => {
  const script = `
    const vm = require('node:vm'); const fs = require('node:fs');
    const ctx = { window: {}, Intl, Date, Number, String, Map, JSON }; vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(${JSON.stringify(SRC)}, 'utf8'), ctx);
    const T = ctx.window.LiscoTime;
    process.stdout.write(JSON.stringify([T.dateTime('2026-12-25 08:01:00'), T.day('2026-12-25'), T.dayOf('2026-12-17 19:30:00'), T.dayStartUtc('2026-12-18')]));`;
  for (const tz of ['America/Los_Angeles', 'Pacific/Kiritimati', 'UTC']) {
    const out = execFileSync(process.execPath, ['-e', script], { env: { ...process.env, TZ: tz } }).toString();
    assert.deepEqual(JSON.parse(out), ['25 Dec 2026, 1:31 pm', '25 Dec 2026', '2026-12-18', '2026-12-17 18:30:00'], tz);
  }
});

// A1: Chrome hands a date input's value over while the year is still being typed ('0002-12-15',
// '0020-12-15', '0202-12-15'). Date.UTC maps years 0-99 to 1900-1999, which made isDay call those
// half-typed dates invalid; isDay is now right for every year, and isFullDay says whether the
// date is finished (a year from 1900 on) before a screen loads figures for it.
test('IST05 dates with a year below 100 are judged by their own year; isFullDay waits for the whole year', () => {
  const T = load();
  assert.equal(T.isDay('0002-12-15'), true, 'year 2 is a real year');
  assert.equal(T.isDay('0020-12-15'), true);
  assert.equal(T.isDay('0202-12-15'), true);
  assert.equal(T.isDay('0099-02-29'), false, '99 is not a leap year');
  assert.equal(T.isDay('0096-02-29'), true, '96 is a leap year');
  assert.equal(T.isDay('0002-02-30'), false);
  assert.equal(T.isFullDay('0002-12-15'), false, 'still being typed');
  assert.equal(T.isFullDay('0202-12-15'), false, 'still being typed');
  assert.equal(T.isFullDay('1899-12-31'), false);
  assert.equal(T.isFullDay('1900-01-01'), true);
  assert.equal(T.isFullDay('2026-12-15'), true);
  assert.equal(T.isFullDay('2026-02-29'), false);
  assert.equal(T.isFullDay(''), false);
  assert.equal(T.monthStart('0002-12-15', 1), '0003-01-01');
});

// A7: the short date-time for narrow screens leaves the year out only when it is this year in India.
test('IST06 shortDateTime: day, month and time, with the year only when it is not this year', () => {
  const T = load();
  const year = Number(T.today().slice(0, 4));
  assert.equal(T.shortDateTime(`${year}-06-15 10:55:00`), '15 Jun, 4:25 pm');
  assert.equal(T.shortDateTime(`${year - 1}-12-25 10:55:00`), `25 Dec ${year - 1}, 4:25 pm`);
  assert.equal(T.shortDateTime(''), '');
  assert.equal(T.shortDateTime('not a date'), '');
});
