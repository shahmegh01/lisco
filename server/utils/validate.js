// Small input guards shared by the admin and enquiry routes, so a number or an array sent where
// text is expected gets a plain 400 instead of a "x.trim is not a function" message.

const EMAIL_FORMAT_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

class InputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// Returns the trimmed text, '' for null/undefined, or throws when the value is not text or too long.
function text(value, label, { max = 255, required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new InputError(`${label} is required`);
    return '';
  }
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new InputError(`${label} must be text`);
  }
  const s = String(value).trim();
  if (required && !s) throw new InputError(`${label} is required`);
  if (s.length > max) throw new InputError(`${label} is too long (max ${max} characters)`);
  return s;
}

// Same as text() but keeps the existing value when the field was not sent (PUT semantics).
function textOr(value, fallback, label, opts = {}) {
  if (value === undefined) return String(fallback ?? '');
  return text(value, label, opts);
}

// A phone number is digits plus the usual separators; letters mean the field holds something else.
function phoneHasLetters(value) {
  return /\p{L}/u.test(String(value || ''));
}

function isRealDate(value) {
  const s = String(value || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// The rule change-password already applies; admin-set passwords follow it too.
function passwordProblem(pw) {
  if (typeof pw !== 'string' || !pw) return 'Password is required';
  if (pw.length < 10) return 'The password needs at least 10 characters';
  if (pw.length > 200) return 'The password is too long (max 200 characters)';
  if (!/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) return 'The password needs at least one letter and one number';
  return '';
}

function isUniqueViolation(err) {
  const msg = String(err && err.message || '');
  // SQLite says "UNIQUE constraint failed"; PostgreSQL uses error code 23505.
  return msg.includes('UNIQUE') || (err && err.code === '23505');
}

// Query strings can arrive as arrays (?search=a&search=b); only a single string is a usable filter.
function queryString(value) {
  return typeof value === 'string' ? value : '';
}

// A record id from an address, a query or a body: a positive whole number JavaScript holds exactly
// (so "abc", "1.5", "-3" and 99999999999999999999 never reach the database, where PostgreSQL would
// fail on them). Returns the number, or null when it can't be an id.
function safeId(value) {
  let n;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && /^\s*\d{1,16}\s*$/.test(value)) n = Number(value.trim());
  else return null;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

module.exports = {
  EMAIL_FORMAT_RE,
  InputError,
  text,
  textOr,
  phoneHasLetters,
  isRealDate,
  passwordProblem,
  isUniqueViolation,
  queryString,
  safeId,
};
