// Phone numbers are stored as people typed or a card showed them: "+91 98765 43210", "98250-12345",
// "(079) 2658 1234". Searching must find them by their digits, however the number was written and
// however the search is typed. Also the text-search pattern the searches share (likeContains).
const SEPARATORS = [' ', '-', '+', '(', ')', '.', '/'];

// A SQL expression for a phone column with the usual separators removed. REPLACE and COALESCE work
// the same on SQLite and PostgreSQL.
function phoneDigitsSql(column) {
  return SEPARATORS.reduce((expr, ch) => `REPLACE(${expr}, '${ch}', '')`, `COALESCE(${column}, '')`);
}

// The digits to look for when a search looks like (part of) a phone number: only phone characters
// and at least `min` digits. A country code or a trunk 0 in front of a full number is dropped, so
// "+91 98765 43210" and "098765 43210" both find "98765 43210". Anything else gives ''.
function phoneSearchDigits(search, min = 4) {
  const t = String(search || '').trim();
  if (!/^[\d\s+\-().\/]+$/.test(t)) return '';
  const d = t.replace(/\D/g, '');
  if (d.length < min) return '';
  return d.length > 10 ? d.slice(-10) : d;
}

// "Contains this text", for `LIKE ? ESCAPE '!'`. A search box is not a pattern box: % and _ typed
// by a person match themselves, and with the ESCAPE a backslash is a plain character on SQLite and
// PostgreSQL alike. ('!' as in the enquiry search; MySQL reads ESCAPE '\\' as an unfinished string.)
function likeContains(search) {
  return `%${String(search || '').replace(/[!%_]/g, (m) => `!${m}`)}%`;
}

module.exports = { phoneDigitsSql, phoneSearchDigits, likeContains };
