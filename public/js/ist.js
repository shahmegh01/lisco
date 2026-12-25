// India time for every screen. LISCO stores times as UTC text ('YYYY-MM-DD HH:MM:SS') and the
// business runs on India time (IST, UTC+5:30, no daylight saving). Whatever time zone the browser
// is set to, every date and time people see is shown in IST, and "today" or "a day" means an
// IST calendar day, the same days the server's reports and filters use.
(function () {
  'use strict';

  const ZONE = 'Asia/Kolkata';
  const OFFSET_MS = 330 * 60000;
  const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

  // A Date from stored UTC text ('YYYY-MM-DD HH:MM[:SS]'), an ISO string with a zone, a Date or a
  // timestamp; null when it isn't a real moment. Text without a zone is UTC (that's how it's stored).
  function parse(v) {
    if (v === null || v === undefined || v === '') return null;
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
    if (typeof v === 'number') {
      const d = new Date(v);
      return Number.isNaN(d.getTime()) ? null : d;
    }
    const s = String(v).trim();
    if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(s)) return null;
    const iso = s.replace(' ', 'T');
    const d = new Date(/(Z|[+-]\d{2}:?\d{2})$/i.test(iso) ? iso : `${iso}Z`);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  // A UTC midnight Date for a year, month (0-11) and day. setUTCFullYear, unlike Date.UTC, keeps the
  // years 0-99 as they are (Date.UTC turns 2 into 1902), so a year still being typed is read right.
  function utcDate(y, m, d) {
    const out = new Date(0);
    out.setUTCFullYear(y, m, d);
    return out;
  }

  // True for a real calendar date 'YYYY-MM-DD' (no 2026-02-30), whatever the year.
  function isDay(day) {
    const m = DAY_RE.exec(String(day || ''));
    if (!m) return false;
    const d = utcDate(+m[1], +m[2] - 1, +m[3]);
    return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
  }

  // A date field's value that is a real day from 1900 on. A date input gives '0002-12-15', '0020-…'
  // and '0202-…' while the year '2026' is typed into it: such a value is not finished yet.
  function isFullDay(day) {
    return isDay(day) && String(day) >= '1900-01-01';
  }

  // The IST calendar day 'YYYY-MM-DD' of a moment (stored UTC text, ISO, Date or timestamp).
  function dayOf(v) {
    const d = parse(v);
    return d ? new Date(d.getTime() + OFFSET_MS).toISOString().slice(0, 10) : '';
  }

  // Today's IST date, e.g. at 01:00 IST on the 18th this is the 18th, although UTC is still the 17th.
  function today() {
    return dayOf(new Date());
  }

  // A calendar day moved by n days ('' for a date that isn't real).
  function addDays(day, n) {
    if (!isDay(day)) return '';
    return new Date(Date.parse(`${day}T00:00:00Z`) + Number(n || 0) * 86400000).toISOString().slice(0, 10);
  }

  // The first day of the IST month a day falls in, and of the months around it.
  function monthStart(day, plusMonths) {
    if (!isDay(day)) return '';
    const [y, m] = day.split('-').map(Number);
    return utcDate(y, m - 1 + Number(plusMonths || 0), 1).toISOString().slice(0, 10);
  }

  // Stored UTC text of the moment an IST day starts, for comparing with stored times:
  // dayStartUtc('2026-12-18') is '2026-12-17 18:30:00'.
  function dayStartUtc(day) {
    if (!isDay(day)) return '';
    return new Date(Date.parse(`${day}T00:00:00Z`) - OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
  }

  const formatters = new Map();
  function formatter(opts, zone) {
    const key = JSON.stringify([opts, zone]);
    if (!formatters.has(key)) formatters.set(key, new Intl.DateTimeFormat('en-IN', { ...opts, timeZone: zone }));
    return formatters.get(key);
  }
  const DATE = { day: 'numeric', month: 'short', year: 'numeric' };
  const TIME = { hour: 'numeric', minute: '2-digit' };

  // '25 Dec 2026, 1:31 pm' in IST ('' when it isn't a real moment).
  function dateTime(v) {
    const d = parse(v);
    return d ? formatter({ ...DATE, ...TIME }, ZONE).format(d) : '';
  }

  // The shorter '25 Dec, 1:31 pm' in IST for narrow columns, with the year only when it is not this
  // (India) year: '25 Dec 2025, 1:31 pm'.
  function shortDateTime(v) {
    const d = parse(v);
    if (!d) return '';
    const sameYear = dayOf(d).slice(0, 4) === today().slice(0, 4);
    return `${formatter(sameYear ? { day: 'numeric', month: 'short' } : DATE, ZONE).format(d)}, ${formatter(TIME, ZONE).format(d)}`;
  }

  // '25 Dec 2026' in IST.
  function date(v) {
    const d = parse(v);
    return d ? formatter(DATE, ZONE).format(d) : '';
  }

  // '1:31 pm' in IST.
  function time(v) {
    const d = parse(v);
    return d ? formatter(TIME, ZONE).format(d) : '';
  }

  // A calendar date 'YYYY-MM-DD' (no time of day, e.g. an exhibition's start date) as '25 Dec 2026'.
  // It is never moved by time zones. opts can change the parts shown, e.g. { year: undefined }.
  function day(dayStr, opts) {
    if (!isDay(dayStr)) return dayStr ? String(dayStr) : '';
    return formatter({ ...DATE, ...(opts || {}) }, 'UTC').format(new Date(`${dayStr}T00:00:00Z`));
  }

  // 'YYYY-MM-DD' for file names, in IST.
  function fileDay() {
    return today();
  }

  window.LiscoTime = { ZONE, parse, isDay, isFullDay, dayOf, today, addDays, monthStart, dayStartUtc, dateTime, shortDateTime, date, time, day, fileDay };
}());
