/**
 * Smart Business Card & QR Code Parser
 * Supports:
 * 1. vCard (BEGIN:VCARD ... END:VCARD, including ITEM1. prefixes & escaped chars)
 * 2. MECARD (MECARD:N:...;ORG:...;)
 * 3. JSON payloads
 * 4. Key-value labeled QR text & single-line delimited text (|, ;, tab)
 * 5. WhatsApp URLs (wa.me / api.whatsapp.com)
 * 6. Raw OCR text from printed visiting cards
 */

const DESIGNATION_KEYWORDS = [
  'chief executive officer', 'ceo', 'cto', 'cfo', 'coo', 'vp', 'vice president',
  'managing director', 'director', 'founder', 'co-founder', 'partner', 'owner',
  'general manager', 'manager', 'assistant manager', 'senior engineer', 'engineer',
  'architect', 'consultant', 'specialist', 'head of', 'lead', 'team lead',
  'executive', 'officer', 'coordinator', 'supervisor', 'analyst', 'developer',
  'president', 'proprietor', 'sales', 'marketing', 'procurement', 'purchase',
];

const COMPANY_SUFFIXES = [
  'pvt ltd', 'pvt. ltd.', 'private limited', 'ltd', 'ltd.', 'limited',
  'llp', 'llc', 'inc', 'inc.', 'corp', 'corporation', 'technologies',
  'tech', 'solutions', 'systems', 'industries', 'enterprises', 'engineering',
  'exports', 'imports', 'group', 'services', 'manufacturing', 'works',
  'automation', 'controls', 'associates', 'traders', 'global', 'india',
  // Words that end the names of the manufacturers and suppliers who visit industrial exhibitions.
  'tools', 'pumps', 'valves', 'polymers', 'plastics', 'chemicals', 'fabrication', 'robotics',
  'packaging', 'textiles', 'steels', 'machines', 'machinery', 'motors', 'castings', 'forgings',
  'instruments', 'electricals', 'electronics', 'pharma', 'foods', 'agro',
];

// OCR reads a two-column card straight across, so one line holds the left column's text and the
// right column's: "Lakshmi Rao Web: www.mysoreprecision.com". A contact label part-way along a line
// marks where the right column starts; so does an address that starts after a job title.
const COLUMN_LABEL_RE = /\s+(?=(?:tel|phone|ph|mob|mobile|cell|m|email|e-mail|e|web|website|w)\s*:)/i;
function splitAcrossColumns(line) {
  const parts = line.split(COLUMN_LABEL_RE).map((p) => p.trim()).filter(Boolean);
  return parts.flatMap((part) => {
    const m = part.match(/^([A-Za-z][A-Za-z&.,' -]{2,48}?)\s+(\d[\w/-]*,?\s.*)$/);
    if (m && hasDesignationWord(m[1]) && (/\b[1-9]\d{5}\b/.test(m[2]) || ADDRESS_KEYWORDS.some((kw) => new RegExp(`\\b${kw}\\b`, 'i').test(m[2])))) {
      return [m[1].trim(), m[2].trim()];
    }
    return [part];
  });
}

// Mailboxes that belong to a team, not a person, so their local part names nobody.
const GENERIC_MAILBOXES = new Set(['info', 'sales', 'contact', 'admin', 'office', 'enquiry', 'enquiries', 'support', 'hr', 'mail', 'hello', 'marketing', 'accounts', 'purchase', 'export', 'exports']);
const FREE_MAIL_DOMAINS = new Set(['gmail', 'yahoo', 'outlook', 'hotmail', 'icloud', 'proton', 'protonmail', 'rediffmail', 'live', 'ymail', 'aol', 'zoho']);

const lettersOnly = (s) => String(s || '').toLowerCase().replace(/[^a-z]/g, '');

// Length of the longest run of letters two strings share.
function commonRun(a, b) {
  let best = 0;
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) {
      let k = 0;
      while (a[i + k] && a[i + k] === b[j + k]) k++;
      if (k > best) best = k;
    }
  }
  return best;
}

// What the email address says about the card: the person's name parts and the company's domain.
function emailHints(email) {
  const [local = '', domain = ''] = String(email || '').toLowerCase().split('@');
  const domainBase = lettersOnly(domain.split('.')[0]);
  const nameParts = GENERIC_MAILBOXES.has(local) ? [] : local.split(/[._-]+/).map(lettersOnly).filter((t) => t.length >= 3);
  return { nameParts, domainBase: FREE_MAIL_DOMAINS.has(domainBase) ? '' : domainBase };
}

// A line names the company when it shares most of the email's domain: "Mysore Precision Tools"
// and mysoreprecision.com, "Desai Fabrication Works" and desaifab.co.in.
function matchesDomain(line, domainBase) {
  if (!domainBase || domainBase.length < 4 || /\d|@/.test(line)) return false;
  const run = commonRun(lettersOnly(line), domainBase);
  return run >= Math.min(domainBase.length, 6) && run >= domainBase.length * 0.5;
}

// A line names the person when one of its words is a name part of the email's local part.
function matchesPerson(line, nameParts) {
  if (!nameParts.length || /\d|@/.test(line)) return false;
  const words = line.split(/\s+/).filter(Boolean);
  if (words.length < 1 || words.length > 4 || line.length > 40) return false;
  return words.some((w) => {
    const lw = lettersOnly(w);
    return lw.length >= 3 && nameParts.some((p) => p === lw || (p.length >= 4 && (lw.startsWith(p) || p.startsWith(lw))));
  });
}

const hasDesignationWord = (l) => DESIGNATION_KEYWORDS.some((kw) => new RegExp(`\\b${kw}\\b`, 'i').test(l));
const looksLikeCompany = (l, domainBase) => matchesDomain(l, domainBase) || COMPANY_SUFFIXES.some((sfx) => l.toLowerCase().includes(sfx));

// ---------- Company name clean-up for OCR text ----------
// Words that make up Indian company names. OCR misreads them in the same few ways (a cut-off
// ending, one wrong letter), and a known spelling is the safe repair.
const BUSINESS_WORDS = new Set([
  ...COMPANY_SUFFIXES.filter((s) => /^[a-z]+$/.test(s)),
  'private', 'limited', 'international', 'products', 'components', 'equipments', 'equipment',
  'engineers', 'consultants', 'consultancy', 'infotech', 'infra', 'infrastructure', 'logistics',
  'company', 'corporation', 'industrial', 'precision', 'hydraulics', 'pneumatics', 'automobiles',
  'agencies', 'distributors', 'suppliers', 'manufacturers', 'fabricators', 'enterprise', 'trading',
  'packaging', 'packers', 'printers', 'pharmaceuticals', 'laboratories', 'healthcare', 'ceramics',
  'cables', 'wires', 'pipes', 'fittings', 'bearings', 'fasteners', 'metals', 'alloys', 'rubber',
  'paper', 'glass', 'furniture', 'interiors', 'construction', 'builders', 'developers', 'energy',
  'power', 'solar', 'electric', 'electricals', 'lighting', 'software', 'digital', 'networks',
  'communications', 'marketing', 'creations', 'designs', 'studio', 'spices', 'spice', 'organics',
  'fertilizers', 'seeds', 'dairy', 'beverages', 'garments', 'fabrics', 'apparel', 'exim', 'overseas',
  'ventures', 'holdings', 'partners', 'brothers', 'sons', 'and', 'the', 'of',
  'steel', 'iron', 'motor', 'auto', 'chem', 'plast', 'pack', 'food', 'agri', 'bio', 'pharm', 'med',
  'tex', 'fab', 'engg', 'infosys', 'soft', 'labs', 'lab', 'water', 'oil', 'gas', 'petro', 'agrotech',
]);
const SUFFIX_FIXES = { ltd: 'Ltd', itd: 'Ltd', ltg: 'Ltd', lid: 'Ltd', ltdd: 'Ltd', td: 'Ltd', pvt: 'Pvt', pyt: 'Pvt', pvl: 'Pvt', pvi: 'Pvt', llp: 'LLP', llc: 'LLC', inc: 'Inc' };

function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}

// The known spelling of a misread business word, or '' when there is no single safe match.
function repairBusinessWord(word) {
  const w = word.toLowerCase();
  if (w.length < 5 || BUSINESS_WORDS.has(w)) return '';
  const matches = [];
  for (const d of BUSINESS_WORDS) {
    if (d.length < 5) continue;
    const cutOff = d.startsWith(w) && d.length - w.length <= 3 && w.length >= 6; // "Corporati"
    const dist = editDistance(w, d);
    if (cutOff || dist === 1 || (dist === 2 && w.length >= 8)) matches.push(d);
  }
  return matches.length === 1 ? matches[0] : '';
}

const titleWord = (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();

// The registrable part of a domain: "desaifab" from vikram@desaifab.co.in or www.desaifab.co.in.
function domainBaseOf(fields) {
  const fromEmail = emailHints(fields.email).domainBase;
  if (fromEmail) return fromEmail;
  const host = String(fields.website || '').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0];
  const base = lettersOnly(host.split('.')[0]);
  return FREE_MAIL_DOMAINS.has(base) ? '' : base;
}

// Split a domain into words: "crescentpumps" -> "Crescent Pumps". Known words cut the domain;
// what is left between them stays as one word.
function splitDomainWords(base, extraWords = []) {
  const known = new Set([...BUSINESS_WORDS, ...extraWords].filter((w) => w.length >= 3));
  const n = base.length;
  // best[i] = [cost, pieces] for base.slice(0, i)
  const best = Array(n + 1).fill(null);
  best[0] = [0, []];
  for (let i = 1; i <= n; i++) {
    for (let j = 0; j < i; j++) {
      if (!best[j]) continue;
      const piece = base.slice(j, i);
      const isKnown = known.has(piece);
      const prevPieces = best[j][1];
      // Unknown letters next to unknown letters are one word, not two.
      const last = prevPieces[prevPieces.length - 1];
      const merge = !isKnown && last && !last.known;
      const pieces = merge
        ? [...prevPieces.slice(0, -1), { text: last.text + piece, known: false }]
        : [...prevPieces, { text: piece, known: isKnown }];
      // Fewest letters left unexplained first, then fewest words.
      const cost = best[j][0] + (isKnown ? 0 : piece.length * 10) + (merge ? 0 : 1);
      if (!best[i] || cost < best[i][0]) best[i] = [cost, pieces];
    }
  }
  return (best[n] ? best[n][1] : [{ text: base }]).map((p) => titleWord(p.text)).join(' ');
}

// Tidy a company name read by OCR: stray symbols, misread business words, broken suffixes,
// shouting or jumbled capitals, and a first word cut off by the card's edge.
function polishCompanyName(name, domainBase) {
  if (!name) return name;
  let words = name
    .replace(/[\]\[|{}<>"`~_\\]/g, ' ')
    .replace(/\s*,\s*/g, ' ')
    .replace(/[.\-:;]+$/, '')
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return name;

  words = words.map((word, idx) => {
    const lw = word.toLowerCase().replace(/[^a-z&.]/g, '');
    const bare = lw.replace(/\./g, '');
    // Suffixes only count at the end of the name, where "Ltg" can only be "Ltd".
    if (idx >= words.length - 2 && SUFFIX_FIXES[bare] && (bare.length >= 3 || idx === words.length - 1)) {
      return SUFFIX_FIXES[bare];
    }
    const fixed = repairBusinessWord(bare);
    if (fixed && /^[A-Za-z]+[.,]?$/.test(word)) return word === word.toUpperCase() ? fixed.toUpperCase() : titleWord(fixed);
    return word;
  });

  // "Pvt" on its own ends a name only when OCR lost the "Ltd" on the next line.
  const lastLower = words[words.length - 1].toLowerCase().replace(/\./g, '');
  if (lastLower === 'pvt') words.push('Ltd');
  if (lastLower === 'private') words.push('Limited');

  // A first word cut off by the card's edge ("sal Fabrication") is rebuilt from the domain
  // ("desaifab"): what the domain holds before the rest of the name starts is the lost word.
  if (domainBase && words.length >= 2 && /^[a-z]{1,4}$/.test(words[0])) {
    const rest = lettersOnly(words.slice(1).join(''));
    for (let k = Math.min(rest.length, domainBase.length); k >= 3; k--) {
      if (domainBase.endsWith(rest.slice(0, k))) {
        const lost = domainBase.slice(0, domainBase.length - k);
        if (lost.length >= 3 && lost.includes(words[0].slice(0, 2))) words[0] = titleWord(lost);
        break;
      }
    }
  }

  // ALL CAPS or jumbled capitals ("POLYMERs", "PvT") become Title Case. Short all-caps words that
  // are not business words stay, since they are initials: "ABC Industries", "KSB Pumps".
  const shouting = words.filter((w) => /[A-Z]{2}/.test(w)).length >= Math.ceil(words.length / 2);
  words = words.map((w) => {
    const letters = w.replace(/[^A-Za-z]/g, '');
    if (!letters) return w;
    const jumbled = /[a-z][A-Z]/.test(w) && !/^Mc[A-Z]/.test(w);
    if (!shouting && !jumbled) return w;
    if (/^(?:LLP|LLC)$/.test(w)) return w;
    if (letters === letters.toUpperCase() && letters.length <= 3 && !BUSINESS_WORDS.has(letters.toLowerCase()) && !SUFFIX_FIXES[letters.toLowerCase()]) return w;
    if (w.includes('&')) return w;
    return titleWord(w);
  });
  return words.join(' ');
}

const ADDRESS_KEYWORDS = [
  'road', 'rd', 'street', 'st', 'avenue', 'ave', 'lane', 'plot', 'sector',
  'phase', 'industrial', 'estate', 'park', 'floor', 'building', 'bldg',
  'tower', 'complex', 'nagar', 'colony', 'midc', 'gidc', 'pincode', 'pin',
  'india', 'mumbai', 'pune', 'delhi', 'bengaluru', 'bangalore', 'chennai',
  'hyderabad', 'ahmedabad', 'surat', 'kolkata', 'noida', 'gurugram', 'gurgaon',
  'maharashtra', 'gujarat', 'karnataka', 'tamil nadu',
];

// A card's contact lines are not part of its postal address, however noisy the OCR is.
// Anything with an @ in it is a contact line, even when OCR mangles the dot into a comma.
const EMAIL_LINE_RE = /@/;
const URL_LINE_RE = /(?:https?:\/\/|\bwww[.,]\s?|[a-z0-9-]+\.(?:com|in|net|org|co|io|ai|biz|info)\b)/i;
const PHONE_ONLY_LINE_RE = /^[+(]?[\d][\d\s().+-]{7,}$/;

const NON_PERSON_TITLES = /^(?:contact\s*us|about\s*us|home|welcome|connect|get\s*in\s*touch|page\s*not\s*found|404|services|products|solutions|careers|blog|menu|open\s*menu|close\s*menu|login|sign\s*in|get\s*started|book\s*now|learn\s*more|read\s*more|the\s+special\s+character)$/i;
const PROMO_OR_NAV_REGEX = /\b(?:internship|fellowship|course|bootcamp|workshop|curriculum|syllabus|apply\s*now|read\s*more|learn\s*more|privacy\s*policy|terms\s*of|all\s*rights|copyright|hire\s+a\b|book\s+a\b|open\s+menu|close\s+menu|get\s+started|quick\s+links|follow\s+us)\b/i;

function cleanPhone(raw) {
  if (!raw) return '';
  const trimmed = String(raw)
    .replace(/^(tel|phone|mob|mobile|cell|ph|m|whatsapp|wa|call)[:.\s-]*/i, '')
    .trim();
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return '';
  return hasPlus ? `+${digits}` : digits;
}

function normalizeUrl(url) {
  if (!url) return '';
  const cleaned = String(url).trim().replace(/[,;)\]]+$/, '');
  if (/^https?:\/\//i.test(cleaned)) return cleaned;
  if (/^www\./i.test(cleaned) || /^[a-z0-9-]+\.[a-z]{2,}/i.test(cleaned)) {
    return `https://${cleaned}`;
  }
  return cleaned;
}

function unescapeVCard(val) {
  return String(val || '')
    .replace(/\\n/gi, ', ')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .trim();
}

function parseVCard(text) {
  const result = {
    companyName: '',
    contactName: '',
    mobile: '',
    email: '',
    designation: '',
    website: '',
    address: '',
    city: '',
    state: '',
    country: '',
    pincode: '',
  };

  // Unfold folded lines (RFC 2426 / 6350)
  const lines = text.replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '').split('\n');
  for (const line of lines) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const keyPart = line.slice(0, idx).toUpperCase().replace(/^ITEM\d+\./i, '');
    const rawVal = line.slice(idx + 1).trim();
    if (!rawVal) continue;
    const val = unescapeVCard(rawVal);

    const key = keyPart.split(';')[0];
    if (key === 'FN') {
      result.contactName = val;
    } else if (key === 'N' && !result.contactName) {
      const parts = rawVal.split(';').map((p) => p.trim()).filter(Boolean);
      if (parts.length >= 2) result.contactName = `${parts[1]} ${parts[0]}`.trim();
      else result.contactName = parts[0] || '';
    } else if (key === 'ORG') {
      result.companyName = rawVal.split(';').map((s) => s.trim()).filter(Boolean).join(' ');
    } else if (key === 'TITLE' || key === 'ROLE') {
      if (!result.designation) result.designation = val;
    } else if (key === 'TEL') {
      const phone = cleanPhone(val);
      if (phone && (!result.mobile || keyPart.includes('CELL') || keyPart.includes('MOBILE') || keyPart.includes('PREF'))) {
        result.mobile = phone;
      }
    } else if (key === 'EMAIL' && !result.email) {
      result.email = val.replace(/^mailto:/i, '').toLowerCase();
    } else if (key === 'URL' && isWhatsAppLink(val)) {
      // A WhatsApp chat link holds the visitor's WhatsApp number; it is never their website.
      const waPhone = extractWhatsAppPhone(val);
      if (waPhone && !result.whatsappNumber) result.whatsappNumber = waPhone;
    } else if (key === 'URL' && !result.website) {
      result.website = normalizeUrl(val);
    } else if (key === 'ADR' && !result.address) {
      const adrCols = rawVal.split(';').map((p) => unescapeVCard(p));
      if (adrCols[3] && !result.city) result.city = adrCols[3];
      if (adrCols[4] && !result.state) result.state = adrCols[4];
      if (adrCols[5] && !result.pincode) result.pincode = adrCols[5];
      if (adrCols[6] && !result.country) result.country = adrCols[6];
      const parts = adrCols.filter(Boolean);
      if (parts.length) result.address = parts.join(', ');
    }
  }
  return extractAddressParts(result);
}

const KNOWN_CITIES = [
  'Mumbai', 'Pune', 'Bengaluru', 'Bangalore', 'Chennai', 'Hyderabad',
  'Ahmedabad', 'Surat', 'Kolkata', 'New Delhi', 'Delhi', 'Noida',
  'Gurugram', 'Gurgaon', 'Vadodara', 'Rajkot', 'Coimbatore', 'Nashik',
  'Faridabad', 'Indore', 'Jaipur', 'Nagpur', 'Thane', 'Navi Mumbai',
  'San Jose', 'New York', 'London', 'Dubai', 'Singapore',
];

const KNOWN_STATES = [
  'Maharashtra', 'Gujarat', 'Karnataka', 'Tamil Nadu', 'Telangana',
  'Haryana', 'Uttar Pradesh', 'Rajasthan', 'West Bengal', 'Kerala',
  'Madhya Pradesh', 'Punjab', 'Andhra Pradesh',
];

const KNOWN_COUNTRIES = ['India', 'United States', 'USA', 'UAE', 'United Arab Emirates', 'United Kingdom', 'UK', 'Germany', 'Singapore'];

function extractAddressParts(result) {
  const addr = String(result.address || '').trim();
  if (!addr) return result;
  if (!result.pincode) {
    const pinMatch = addr.match(/\b([1-9]\d{5})\b/) || addr.match(/\b(\d{5}(?:-\d{4})?)\b/);
    if (pinMatch) result.pincode = pinMatch[1];
  }
  if (!result.city) {
    const cityHit = KNOWN_CITIES.find((c) => new RegExp(`\\b${c}\\b`, 'i').test(addr));
    if (cityHit) result.city = cityHit;
  }
  if (!result.state) {
    const stateHit = KNOWN_STATES.find((s) => new RegExp(`\\b${s}\\b`, 'i').test(addr));
    if (stateHit) result.state = stateHit;
  }
  if (!result.country) {
    const countryHit = KNOWN_COUNTRIES.find((c) => new RegExp(`\\b${c}\\b`, 'i').test(addr));
    if (countryHit) result.country = countryHit;
  }
  return result;
}

function detectQrFormat(rawText) {
  const t = String(rawText || '').trim();
  if (!t) return 'empty';
  if (/BEGIN:VCARD/i.test(t)) return 'vcard';
  if (/^MECARD:/i.test(t)) return 'mecard';
  if (t.startsWith('{') && t.endsWith('}')) return 'json';
  if (/^mailto:/i.test(t) || /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(t)) return 'email';
  if (/^tel:/i.test(t) || (/^[\d\s+()-]{7,20}$/.test(t) && cleanPhone(t))) return 'phone';
  if (/(?:wa\.me\/|whatsapp\.com\/send)/i.test(t) || isWhatsAppLink(t)) return 'whatsapp_url';
  if (isNotAContact(t)) return 'not_contact';
  if (isSingleUrl(t)) return 'url';
  return 'text';
}

function parseMeCard(text) {
  const result = {
    companyName: '',
    contactName: '',
    mobile: '',
    email: '',
    designation: '',
    website: '',
    address: '',
    city: '',
    state: '',
    country: '',
    pincode: '',
  };
  const body = text.replace(/^MECARD:/i, '');
  const tokens = body.split(';');
  for (const token of tokens) {
    const idx = token.indexOf(':');
    if (idx === -1) continue;
    const key = token.slice(0, idx).toUpperCase().trim();
    const val = token.slice(idx + 1).trim();
    if (!val) continue;
    if (key === 'N') result.contactName = val.replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
    else if (key === 'ORG' || key === 'C') result.companyName = val;
    else if ((key === 'TEL' || key === 'TEL-AV' || key === 'M') && !result.mobile) result.mobile = cleanPhone(val);
    else if ((key === 'EMAIL' || key === 'E') && !result.email) result.email = val.toLowerCase();
    else if (key === 'URL' || key === 'W') {
      const url = val.replace(/\\([\\:;,])/g, '$1'); // MECARD escapes ":" as "\:"
      if (isWhatsAppLink(url)) { // a WhatsApp chat link: the WhatsApp number, not the website
        const waPhone = extractWhatsAppPhone(url);
        if (waPhone && !result.whatsappNumber) result.whatsappNumber = waPhone;
      } else if (!result.website) result.website = normalizeUrl(url);
    } else if ((key === 'ADR' || key === 'A') && !result.address) result.address = val.replace(/,/g, ', ');
    else if ((key === 'TITLE' || key === 'NOTE') && !result.designation) result.designation = val;
  }
  return extractAddressParts(result);
}

function isSingleUrl(text) {
  const t = String(text || '').trim();
  if (!t || t.includes('\n') || /\s/.test(t) || t.includes('@')) return false;
  return /^(?:https?:\/\/|www\.)[^\s]+$/i.test(t) ||
    /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\.(?:com|in|co\.in|org|net|io|co|biz|info|ai|tech|me|link|dev|app|xyz)(?:\/[^\s]*)?$/i.test(t) ||
    /^[a-z0-9-]+\.(?:com|in|org|net|io|co|biz|info|ai|tech|me|link|dev|app|xyz)(?:\/[^\s]*)?$/i.test(t);
}

// A link that opens a WhatsApp chat (wa.me/919820144556, api.whatsapp.com/send?phone=...,
// whatsapp://send?phone=...). It holds the visitor's WhatsApp number; it is never their website.
const WHATSAPP_LINK_RE = /^(?:(?:https?:\/\/)?(?:www\.)?(?:wa\.me|(?:api\.|web\.)?whatsapp\.com)(?:\/|$)|whatsapp:\/\/)/i;
function isWhatsAppLink(text) {
  return WHATSAPP_LINK_RE.test(String(text || '').trim());
}

// The number in a WhatsApp link, with its + (WhatsApp links always carry the country code; in a
// link's query the + may be written %2B).
function extractWhatsAppPhone(urlText) {
  const waMatch = String(urlText || '').match(/(?:wa\.me\/|whatsapp\.com\/send\/?\?(?:[^#\s]*&)?phone=|whatsapp:\/\/send\/?\?(?:[^#\s]*&)?phone=)(?:\+|%2B)?(\d{7,15})(?!\d)/i);
  return waMatch ? cleanPhone(`+${waMatch[1]}`) : '';
}

// QR codes that are about a payment, a Wi-Fi network, a login, an app, a text message, an email to
// send, a calendar event or a place on a map, not about a person.
const NOT_A_CONTACT_RE = /^(?:(?:upi|bitcoin|ethereum|litecoin|wifi|otpauth|market|intent|smsto|sms|mmsto|matmsg|geo):|begin:(?:vevent|vcalendar)\b)/i;
// A single "word:CODE" token (ticket:ABC123, order:AX-2291) is a ticket or product code. A detail with
// its label ("Name:Asha", "Mob:9811122233") is not one of these.
const CODE_TOKEN_RE = /^([a-z][a-z0-9_-]+):([a-z0-9][a-z0-9_-]*)$/i;
const CONTACT_LABEL_RE = /^(?:name|fullname|contact|person|company|org|organi[sz]ation|firm|business|designation|title|role|position|job|address|addr|location|office|city|email|e-mail|mail|web|website|url|site|phone|mobile|mob|tel|telephone|cell|ph|whatsapp|wa|call|fax)$/i;
function isNotAContact(text) {
  const t = String(text || '').trim();
  if (NOT_A_CONTACT_RE.test(t)) return true;
  const code = CODE_TOKEN_RE.exec(t);
  return Boolean(code) && !CONTACT_LABEL_RE.test(code[1]) && !cleanPhone(code[2]);
}

function parseRawText(rawText) {
  const result = {
    companyName: '',
    contactName: '',
    mobile: '',
    email: '',
    designation: '',
    website: '',
    address: '',
    city: '',
    state: '',
    country: '',
    pincode: '',
  };

  if (!rawText || typeof rawText !== 'string') return result;

  const trimmed = rawText.trim();

  // Check JSON
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed);
      return extractAddressParts({
        companyName: obj.companyName || obj.company || obj.org || obj.organization || '',
        contactName: obj.contactName || obj.name || obj.fullName || '',
        mobile: cleanPhone(obj.mobile || obj.phone || obj.tel || obj.whatsapp || ''),
        email: (obj.email || '').toLowerCase(),
        designation: obj.designation || obj.title || obj.role || obj.jobTitle || '',
        website: normalizeUrl(obj.website || obj.url || ''),
        address: obj.address || obj.location || '',
        city: obj.city || '',
        state: obj.state || '',
        country: obj.country || '',
        pincode: obj.pincode || obj.postalCode || obj.zip || '',
      });
    } catch {
      // Fall through
    }
  }

  // Check vCard
  if (/BEGIN:VCARD/i.test(trimmed)) {
    return parseVCard(trimmed);
  }

  // Check MECARD
  if (/^MECARD:/i.test(trimmed)) {
    return parseMeCard(trimmed);
  }

  // Check pure phone QR (e.g. tel:+919820012345)
  if (/^tel:/i.test(trimmed) || (/^[\d\s+()-]{7,20}$/.test(trimmed) && cleanPhone(trimmed))) {
    result.mobile = cleanPhone(trimmed);
    return result;
  }

  // Check pure email QR (e.g. mailto:visitor@company.com)
  if (/^mailto:/i.test(trimmed) || /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(trimmed)) {
    result.email = trimmed.replace(/^mailto:/i, '').split('?')[0].trim().toLowerCase();
    return result;
  }

  // A WhatsApp link fills only the WhatsApp number (the app also puts it in an empty mobile box).
  if (!/\s/.test(trimmed) && isWhatsAppLink(trimmed)) {
    const waPhone = extractWhatsAppPhone(trimmed);
    if (waPhone) result.whatsappNumber = waPhone;
    return result;
  }

  // A payment (UPI), Wi-Fi, app, text-message, calendar, map or ticket code holds no contact details.
  if (isNotAContact(trimmed)) return result;

  // Check single URL (website QR)
  if (isSingleUrl(trimmed)) {
    result.website = normalizeUrl(trimmed);
    return result;
  }

  // One word that is none of the above ("HELLO-STALL-42", a product or ticket code) names nobody.
  if (!/[\s|;:=]/.test(trimmed)) return result;

  // Expand single-line delimited text (|, ;, tab) into virtual lines
  const lines = trimmed
    .replace(/\r\n/g, '\n')
    .split(/\n+|\s*\|\s*|\s*;\s*|\t+/)
    .map((l) => l.replace(/[•·]/g, ' ').replace(/\s+/g, ' ').trim())
    .flatMap(splitAcrossColumns)
    .filter((l) => l.length >= 2);

  // 0. Check explicit labeled key-value lines first (e.g. "Name: John Doe", "Company: Acme")
  const consumedIndices = new Set();
  const labelRules = [
    [/^(?:name|contact(?:\s*person)?|full\s*name)\s*[:=-]\s*(.+)$/i, 'contactName'],
    [/^(?:company|organization|org|firm|business)\s*[:=-]\s*(.+)$/i, 'companyName'],
    [/^(?:designation|title|role|position|job\s*title)\s*[:=-]\s*(.+)$/i, 'designation'],
    [/^(?:address|addr|location|office)\s*[:=-]\s*(.+)$/i, 'address'],
    [/^(?:email|e-mail|mail)\s*[:=-]\s*(.+)$/i, 'email'],
    [/^(?:web|website|url|site)\s*[:=-]\s*(.+)$/i, 'website'],
  ];

  for (let i = 0; i < lines.length; i++) {
    for (const [regex, field] of labelRules) {
      const m = lines[i].match(regex);
      if (m && m[1] && !result[field]) {
        let val = m[1].trim();
        if (field === 'email') val = val.toLowerCase();
        if (field === 'website') val = normalizeUrl(val);
        result[field] = val;
        consumedIndices.add(i);
        break;
      }
    }
  }

  const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;
  const urlRegex = /(?:https?:\/\/|www\.)[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+(?:\/[^\s]*)?|\b[a-zA-Z0-9-]+\.(?:com|in|co\.in|org|net|io|co|biz|info|ai|tech|me|link)(?:\/[^\s]*)?/i;
  const phoneRegex = /(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{2,5}\)?[\s.-]?)?\d{3,5}[\s.-]?\d{4,6}/g;

  // Strip matched contact tokens per line so other fields on the same line remain available
  const residualLines = lines.map((line, i) => {
    if (consumedIndices.has(i)) return '';
    let working = line;

    // 1. Email
    const emailMatch = working.match(emailRegex);
    if (emailMatch) {
      if (!result.email) result.email = emailMatch[0].toLowerCase();
      working = working.replace(emailMatch[0], '').replace(/^(?:email|e-mail|mail)[:.\s-]*/i, '').trim();
    }

    // 2. Website (skip if it was part of an email)
    const urlMatch = working.match(urlRegex);
    if (urlMatch) {
      // A WhatsApp link on a card is the WhatsApp number, not the website.
      if (isWhatsAppLink(urlMatch[0])) {
        const waPhone = extractWhatsAppPhone(urlMatch[0]);
        if (waPhone && !result.whatsappNumber) result.whatsappNumber = waPhone;
      } else if (!result.website) {
        result.website = normalizeUrl(urlMatch[0]);
      }
      working = working.replace(urlMatch[0], '').replace(/^(?:web|website|url|site|whatsapp|wa)[:.\s-]*/i, '').trim();
    }

    // 3. Phone
    const phoneMatches = working.match(phoneRegex);
    if (phoneMatches) {
      for (const m of phoneMatches) {
        const cleaned = cleanPhone(m);
        const digitCount = cleaned.replace(/\D/g, '').length;
        if (digitCount >= 10 && digitCount <= 14) {
          if (!result.mobile || /mob|cell|wa|whatsapp|\+/i.test(line)) {
            result.mobile = cleaned;
          }
          working = working.replace(m, '').replace(/^(?:tel|phone|mob|mobile|cell|ph|m|whatsapp|wa)[:.\s-]*/i, '').trim();
        }
      }
    }

    return working.replace(/^[,:\-|\s]+|[,:\-|\s]+$/g, '').trim();
  });

  const usedLines = new Set();
  const hints = emailHints(result.email);
  // A Gmail address says nothing about the company; the card's website still does.
  if (!hints.domainBase) hints.domainBase = domainBaseOf({ website: result.website });

  // 3a. "Managing Director, Desai Fabrication Works" on one line is a designation and a company.
  for (let i = 0; i < residualLines.length; i++) {
    const l = residualLines[i];
    if (!l || result.designation || result.companyName) break;
    const m = l.match(/^([^,]{3,50}),\s*(.{3,65})$/);
    if (m && hasDesignationWord(m[1]) && !hasDesignationWord(m[2]) && looksLikeCompany(m[2], hints.domainBase)) {
      result.designation = m[1].trim();
      result.companyName = m[2].trim();
      usedLines.add(i);
    }
  }

  // 3b. The email says which line is the company and which is the person. OCR reads both lines
  // well; without this the parser can only guess from word endings and swaps them.
  if (!result.companyName && hints.domainBase) {
    const i = residualLines.findIndex((l, idx) => l && !usedLines.has(idx) && matchesDomain(l, hints.domainBase)
      && !(matchesPerson(l, hints.nameParts) && !COMPANY_SUFFIXES.some((sfx) => l.toLowerCase().includes(sfx))));
    if (i !== -1) {
      result.companyName = residualLines[i];
      usedLines.add(i);
      // A long company name wraps: "Mysore Precision" then "Tools" on the next line of the column.
      const next = residualLines.findIndex((l, idx) => idx > i && l);
      if (next !== -1 && !usedLines.has(next)) {
        // Only the company ending itself is taken ("Systems" from "Systems Co Co", "Pvt Ltd" whole),
        // never the rest of a line that OCR filled with specks.
        const words = residualLines[next].split(' ').map((w) => w.replace(/[^A-Za-z&]/g, ''));
        const isSuffix = (w) => w && COMPANY_SUFFIXES.includes(w.toLowerCase());
        if (words.length <= 3 && isSuffix(words[0]) && !/\b(?:ltd|limited|llp|llc|inc|corp)\.?$/i.test(result.companyName)) {
          const pair = `${words[0]} ${words[1] || ''}`.toLowerCase();
          const tail = ['pvt ltd', 'private limited'].includes(pair) ? `${words[0]} ${words[1]}` : words[0];
          result.companyName = `${result.companyName} ${tail}`;
          usedLines.add(next);
        }
      }
    }
  }
  if (!result.contactName && hints.nameParts.length) {
    const i = residualLines.findIndex((l, idx) => l && !usedLines.has(idx) && matchesPerson(l, hints.nameParts) && !hasDesignationWord(l));
    if (i !== -1) {
      result.contactName = residualLines[i];
      usedLines.add(i);
    }
  }
  // OCR mixes up look-alike letters ("lyer" for "Iyer"). When a name word is one letter away from
  // the same part of the email address, the email's spelling is the one to trust.
  if (result.contactName && hints.nameParts.length) {
    result.contactName = result.contactName.split(' ').map((word) => {
      const lw = word.toLowerCase();
      const part = hints.nameParts.find((p) => p.length === lw.length && p.length >= 3 && p !== lw
        && [...p].filter((ch, k) => ch !== lw[k]).length === 1 && /^[a-z]+$/i.test(word));
      if (!part) return word;
      return word === word.toUpperCase() ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1);
    }).join(' ');
  }

  // 4. Designation
  if (!result.designation) {
    for (let i = 0; i < residualLines.length; i++) {
      const l = residualLines[i];
      if (!l || usedLines.has(i)) continue;
      const lower = l.toLowerCase();
      if (PROMO_OR_NAV_REGEX.test(l) || /\(.*\)/.test(l)) continue;
      if (DESIGNATION_KEYWORDS.some((kw) => new RegExp(`\\b${kw}\\b`, 'i').test(lower)) && l.length <= 50) {
        result.designation = l;
        usedLines.add(i);
        break;
      }
    }
  }

  // 5. Company name
  if (!result.companyName) {
    for (let i = 0; i < residualLines.length; i++) {
      const l = residualLines[i];
      if (!l || usedLines.has(i)) continue;
      const lower = l.toLowerCase();
      if (COMPANY_SUFFIXES.some((s) => lower.includes(s))) {
        result.companyName = l;
        usedLines.add(i);
        break;
      }
    }
  }

  // 6. Address
  if (!result.address) {
    const addressParts = [];
    for (let i = 0; i < residualLines.length; i++) {
      const l = residualLines[i];
      if (!l || usedLines.has(i)) continue;
      const lower = l.toLowerCase();
      // Email, website and bare phone lines are contact details, not the address. Noisy OCR
      // turns them into commas and stray words that used to be swallowed into the address.
      if (EMAIL_LINE_RE.test(l) || URL_LINE_RE.test(l) || PHONE_ONLY_LINE_RE.test(l)) continue;
      const hasPin = /\b\d{5,6}\b/.test(l);
      const hasAddrKw = ADDRESS_KEYWORDS.some((kw) => new RegExp(`\\b${kw}\\b`, 'i').test(lower));
      if (hasPin || hasAddrKw || (l.includes(',') && l.length > 18)) {
        addressParts.push(l.replace(/^(address|addr|office|works)[:.\s-]*/i, '').trim());
        usedLines.add(i);
      }
    }
    if (addressParts.length > 0) {
      result.address = addressParts.join(', ');
    }
  }

  // 7. Remaining lines -> Contact Name & Company fallback
  for (let i = 0; i < residualLines.length; i++) {
    const line = residualLines[i];
    if (!line || usedLines.has(i)) continue;
    if (NON_PERSON_TITLES.test(line) || PROMO_OR_NAV_REGEX.test(line)) continue;
    const words = line.split(' ').filter(Boolean);
    const hasDigits = /\d/.test(line);
    if (!result.contactName && !hasDigits && words.length >= 2 && words.length <= 4 && line.length <= 40) {
      if (!result.companyName || result.companyName.toLowerCase() !== line.toLowerCase()) {
        result.contactName = line;
      }
    } else if (!result.companyName && line.length >= 3 && line.length <= 65 && !/^404\b/i.test(line)) {
      result.companyName = line;
    }
  }

  // No line names the company: the email or website domain is the best guess, split into words
  // ("crescentpumps" -> "Crescent Pumps"). The API flags it for a check against the card.
  if (!result.companyName && hints.domainBase.length >= 3) {
    // Words printed elsewhere on the card help ("Desai" in the person's name), but never the
    // email or website, which hold the whole domain as one word.
    const cardWords = lines.filter((l) => !EMAIL_LINE_RE.test(l) && !URL_LINE_RE.test(l))
      .join(' ').toLowerCase().split(/[^a-z]+/)
      .filter((w) => w.length >= 3 && w !== hints.domainBase);
    result.companyName = splitDomainWords(hints.domainBase, cardWords);
  }
  result.companyName = polishCompanyName(result.companyName, hints.domainBase);

  return extractAddressParts(result);
}

// Fields a scan produced but a human should not trust yet. Used by the API so the app can
// flag a number that lost a digit instead of filling it in as if it were read cleanly.
function validateExtractedFields(fields, rawText) {
  const warnings = {};
  const f = fields || {};
  // A company name whose first word is printed nowhere on the card (outside the email and
  // website) was guessed from the domain, or rebuilt from a cut-off line.
  if (rawText && f.companyName) {
    const printed = lettersOnly(String(rawText).split('\n').filter((l) => !EMAIL_LINE_RE.test(l) && !URL_LINE_RE.test(l)).join(' '));
    const first = lettersOnly(String(f.companyName).split(/\s+/)[0]);
    if (first.length >= 3 && !printed.includes(first)) {
      warnings.companyName = `"${f.companyName}" was not read from the card's text; it was guessed from the email or website address. Check it against the card.`;
    }
  }
  const digits = String(f.mobile || '').replace(/\D/g, '');
  if (digits) {
    // An Indian mobile is ten digits starting 6-9, optionally with 91 or a leading 0 in front.
    let national = digits;
    if (national.length === 12 && national.startsWith('91')) national = national.slice(2);
    else if (national.length === 11 && national.startsWith('0')) national = national.slice(1);
    if (!/^[6-9]\d{9}$/.test(national)) {
      warnings.mobile = `Read ${digits.length} digits (${f.mobile}), which is not a valid Indian mobile number (10 digits starting 6-9, optionally with +91). Check it against the card.`;
    }
  }
  if (f.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(f.email).trim())) {
    warnings.email = `Read "${f.email}", which is not a usable email address. Check it against the card.`;
  }
  return warnings;
}

module.exports = {
  parseRawText,
  validateExtractedFields,
  extractAddressParts,
  detectQrFormat,
  cleanPhone,
  isSingleUrl,
  normalizeUrl,
};
