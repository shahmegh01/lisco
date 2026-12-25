const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const zlib = require('node:zlib');
const { execFile } = require('node:child_process');
const dns = require('node:dns').promises;
const net = require('node:net');
const { parseRawText, extractAddressParts, cleanPhone, normalizeUrl } = require('./cardParser');

const PY_CRAWLER_PATH = path.join(__dirname, 'py_crawler.py');

function findPythonExecutable() {
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates = [
    path.join(localAppData, 'Programs', 'Python', 'Python313', 'python.exe'),
    path.join(localAppData, 'Programs', 'Python', 'Python312', 'python.exe'),
    path.join(localAppData, 'Programs', 'Python', 'Python311', 'python.exe'),
    'C:\\Program Files\\Python313\\python.exe',
    'C:\\Program Files\\Python312\\python.exe',
    'C:\\Program Files\\Python311\\python.exe',
    'C:\\Python312\\python.exe',
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

// signal: the read this belongs to has stopped (out of time); the Python process is ended with it.
function runPythonCrawler(urlStr, signal) {
  return new Promise((resolve, reject) => {
    const pyExe = findPythonExecutable();
    if (!pyExe || !fs.existsSync(PY_CRAWLER_PATH)) {
      return resolve(null);
    }
    execFile(
      pyExe,
      [PY_CRAWLER_PATH, urlStr],
      { timeout: 15000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, signal },
      (err, stdout) => {
        const out = String(stdout || '').trim();
        if (out) {
          try {
            const parsed = JSON.parse(out);
            if (parsed.error) return reject(new Error(parsed.error));
            return resolve(parsed);
          } catch {
            // Fall through
          }
        }
        if (err) return reject(err);
        resolve(null);
      }
    );
  });
}

const CHROME_PATHS = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

function findBrowserExecutable() {
  return CHROME_PATHS.find((p) => p && fs.existsSync(p)) || null;
}

// Addresses the website reader never connects to, whatever a name resolves to: this machine,
// private and shared networks (carrier-grade NAT, where Alibaba Cloud's metadata service
// 100.100.100.200 sits), link-local (cloud metadata at 169.254.169.254), test and benchmark ranges,
// multicast, and the IPv6 forms that wrap an IPv4 address (IPv4-compatible ::/96, 6to4, the local
// NAT64 prefix 64:ff9b:1::/48). py_crawler.py keeps the same list.
const BLOCKED_IPV4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
];
const BLOCKED_ADDRESSES = new net.BlockList();
BLOCKED_IPV4.forEach(([address, bits]) => BLOCKED_ADDRESSES.addSubnet(address, bits, 'ipv4'));
[
  ['::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23], ['2001:db8::', 32],
  ['2002::', 16], ['3fff::', 20], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
].forEach(([address, bits]) => BLOCKED_ADDRESSES.addSubnet(address, bits, 'ipv6'));
// An IPv4-mapped IPv6 address (::ffff:127.0.0.1) is judged by the IPv4 address inside it.
const IPV4_MAPPED = new net.BlockList();
IPV4_MAPPED.addSubnet('::ffff:0:0', 96, 'ipv6');
// So is an address under the well-known NAT64 prefix, by its last 32 bits (64:ff9b::808:808 is
// 8.8.8.8): on an IPv6-only network, DNS64 gives one for every site that has only IPv4. NAT64_REFUSED
// is the refused IPv4 ranges above behind that prefix (64:ff9b::169.254.0.0/112, and so on).
const NAT64 = new net.BlockList();
NAT64.addSubnet('64:ff9b::', 96, 'ipv6');
const NAT64_REFUSED = new net.BlockList();
BLOCKED_IPV4.forEach(([address, bits]) => NAT64_REFUSED.addSubnet(`64:ff9b::${address}`, 96 + bits, 'ipv6'));
// Every public IPv6 address is in 2000::/3; anything outside it is local or reserved.
const PUBLIC_IPV6 = new net.BlockList();
PUBLIC_IPV6.addSubnet('2000::', 3, 'ipv6');

function isPrivateIp(ip) {
  const address = String(ip || '').replace(/^\[|\]$/g, '');
  try {
    const family = net.isIP(address);
    if (family === 4) return BLOCKED_ADDRESSES.check(address, 'ipv4');
    if (family === 6) {
      if (IPV4_MAPPED.check(address, 'ipv6')) return BLOCKED_ADDRESSES.check(address, 'ipv6');
      if (NAT64.check(address, 'ipv6')) return NAT64_REFUSED.check(address, 'ipv6');
      return !PUBLIC_IPV6.check(address, 'ipv6') || BLOCKED_ADDRESSES.check(address, 'ipv6');
    }
  } catch {
    // Not readable as an address: refused below.
  }
  return true;
}

// A refusal by the address check. It is final: never retried with another spelling of the
// address, and never handed to the headless browser.
function refusal(message) {
  const err = new Error(message);
  err.refused = true;
  return err;
}

// Looks a host up and returns the addresses to connect to. Every answer must be public, not only
// the first.
async function checkHost(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '');
  if (!host || host.toLowerCase() === 'localhost') {
    throw refusal('Localhost URLs cannot be crawled');
  }
  const family = net.isIP(host);
  if (family) {
    if (isPrivateIp(host)) throw refusal('Private network IP addresses cannot be crawled');
    return { host, records: [{ address: host, family }] };
  }
  const records = await dns.lookup(host, { all: true });
  if (!records || records.length === 0 || records.some((r) => isPrivateIp(r.address))) {
    throw refusal('URL resolves to a restricted or private address');
  }
  return { host, records: records.map((r) => ({ address: r.address, family: r.family || net.isIP(r.address) })) };
}

// Checked before any request is made to a URL: http(s) only, and only to public addresses.
async function checkUrl(urlStr) {
  const url = new URL(urlStr);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw refusal('Only HTTP/HTTPS URLs can be crawled');
  }
  return { url, ...(await checkHost(url.hostname)) };
}

async function assertSafePublicUrl(urlStr) {
  return (await checkUrl(urlStr)).url;
}

// The connection goes to the addresses that passed the check; the name is not looked up again,
// so a name that answered with a public address for the check cannot answer with a private one
// for the connection. options.dial lets a test stand a server on this machine in for a public
// site; the check itself is never skipped.
function connectionLookup(target, dial) {
  const records = dial
    ? target.records.map((r) => {
      const address = dial(r.address, r.family);
      return { address, family: net.isIP(address) };
    })
    : target.records;
  return (hostname, opts, cb) => {
    const done = typeof opts === 'function' ? opts : cb;
    if (opts && opts.all) return done(null, records);
    return done(null, records[0].address, records[0].family);
  };
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ');
}

function extractMeta(html, key) {
  const regex = new RegExp(
    `<meta[^>]+(?:name|property)=["']${key}["'][^>]+content=["']([^"']+)["']|<meta[^>]+content=["']([^"']+)["'][^>]+(?:name|property)=["']${key}["']`,
    'i'
  );
  const m = html.match(regex);
  return m ? decodeHtmlEntities((m[1] || m[2] || '').trim()) : '';
}

function extractJsonLd(html) {
  const fields = {};
  const scriptRegex = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = scriptRegex.exec(html)) !== null) {
    try {
      const data = JSON.parse(match[1].trim());
      const items = Array.isArray(data) ? data : (Array.isArray(data?.['@graph']) ? data['@graph'] : [data]);
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const type = String(item['@type'] || '');

        const contactPoints = Array.isArray(item.contactPoint)
          ? item.contactPoint
          : (item.contactPoint ? [item.contactPoint] : []);

        for (const cp of contactPoints) {
          if (cp?.telephone && !fields.mobile) fields.mobile = cleanPhone(String(cp.telephone));
          if (cp?.email && !fields.email) fields.email = String(cp.email).toLowerCase();
        }

        if (/Person/i.test(type)) {
          if (item.name && !fields.contactName) fields.contactName = String(item.name);
          if (item.jobTitle && !fields.designation) fields.designation = String(item.jobTitle);
          if (item.worksFor?.name && !fields.companyName) fields.companyName = String(item.worksFor.name);
          if (item.telephone && !fields.mobile) fields.mobile = cleanPhone(String(item.telephone));
          if (item.email && !fields.email) fields.email = String(item.email).toLowerCase();
          if (item.url && !fields.website) fields.website = normalizeUrl(String(item.url));
        } else if (/Organization|LocalBusiness|Corporation|ProfessionalService|Store|MedicalBusiness/i.test(type)) {
          if (item.name && !fields.companyName) fields.companyName = String(item.name);
          if (item.telephone && !fields.mobile) fields.mobile = cleanPhone(String(item.telephone));
          if (item.email && !fields.email) fields.email = String(item.email).toLowerCase();
          if (item.url && !fields.website) fields.website = normalizeUrl(String(item.url));
          if (item.address && !fields.address) {
            if (typeof item.address === 'string') {
              fields.address = item.address.trim();
            } else if (typeof item.address === 'object') {
              const addrParts = [
                item.address.streetAddress,
                item.address.addressLocality,
                item.address.addressRegion,
                item.address.postalCode,
                item.address.addressCountry,
              ].filter(Boolean);
              if (addrParts.length) fields.address = addrParts.join(', ');
            }
          }
        }
      }
    } catch {
      // Ignore malformed JSON-LD
    }
  }
  return fields;
}

const GENERIC_HEADINGS = /^(?:contact\s*us|about\s*us|home|welcome|connect|get\s*in\s*touch|page\s*not\s*found|404|services|products)$/i;

function cleanTitleText(raw) {
  return String(raw || '')
    .replace(/^(?:404\s*[-–|:]\s*)?(?:page\s*not\s*found\s*[-–|:]?\s*)/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTagsToLines(fragment) {
  return decodeHtmlEntities(
    String(fragment || '')
      .replace(/<script[\s\S]*?<\/script>/gi, '\n')
      .replace(/<style[\s\S]*?<\/style>/gi, '\n')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, '\n')
      .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
      .replace(/<nav[\s\S]*?<\/nav>/gi, '\n')
      .replace(/<button[\s\S]*?<\/button>/gi, '\n')
      .replace(/<\/(?:p|div|li|h[1-6]|tr|br|section|article|header|footer|address|span)[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n\s*\n+/g, '\n')
  ).trim();
}

function pickBestEmail(emails) {
  if (!emails.length) return '';
  const priorityPrefixes = ['contact@', 'info@', 'hello@', 'sales@', 'enquiry@', 'inquiry@', 'support@', 'office@'];
  for (const prefix of priorityPrefixes) {
    const match = emails.find((e) => e.startsWith(prefix));
    if (match) return match;
  }
  const nonHr = emails.find((e) => !/^(?:hr|careers?|jobs?|noreply|no-reply|donotreply)@/i.test(e));
  return nonHr || emails[0];
}

function discoverContactLinks(html, baseUrl) {
  const links = new Set();
  const hrefRegex = /href=["']([^"']+)["']/gi;
  let m;
  while ((m = hrefRegex.exec(html)) !== null) {
    const href = m[1].trim();
    if (/contact|reach|get-in-touch|about|connect/i.test(href) && !href.startsWith('#') && !href.startsWith('mailto:') && !href.startsWith('tel:')) {
      try {
        const resolved = new URL(href, baseUrl);
        if (resolved.origin === new URL(baseUrl).origin) {
          links.add(resolved.toString());
        }
      } catch {
        // Ignore invalid relative URL
      }
    }
  }
  return Array.from(links).slice(0, 4);
}

// A page title's first part is taken as a person only when it reads like a name: 2 to 4 words of
// letters, each capitalised ("Ravi Kumar", "Dr. A. Shah"), not a brand like "E-Mess" or "Acme123".
function looksLikePersonName(s) {
  const words = String(s || '').trim().split(/\s+/);
  return words.length >= 2 && words.length <= 4 && words.every((w) => /^[A-Z][A-Za-z.']*$/.test(w));
}

// An "Address: ..." line in the footer or page text is the site's own statement of where it is, and
// beats whatever address-like line the generic parser finds first (often the meta description).
function labelledAddress(...texts) {
  for (const t of texts) {
    const m = String(t || '').match(/^\s*(?:address|office|location|addr\.?)\s*[:\-]\s*(.{8,200})$/im);
    if (m) return m[1].trim();
  }
  return '';
}

// An address has to read like one: a postcode, or address words (road, plot, floor, MIDC...) beside
// a number or comma. A site's tagline or meta description ("India's leading pipe manufacturer...")
// is not one, and a blank field is better than a wrong one the salesperson has to notice.
const ADDRESS_WORDS = /\b(?:road|rd|street|st|lane|ln|marg|path|nagar|plot|floor|flr|sector|sec|block|bldg|building|tower|complex|estate|midc|gidc|phase|near|nr|opp|opposite|district|dist|taluka|tal|village|po|p\.o|box|highway|hwy|avenue|ave|suite|chowk|colony|society|bazar|bazaar|industrial|area|park|plaza|house|bhavan|bhawan|wing|unit|survey|gali|cross|main|layout|enclave|vihar|puram|pur|ganj|wadi|peth)\b/i;
// An Indian PIN (411 045, 383315) or a US ZIP after its state code (CA 94105). Bare 5-digit numbers
// are not postcodes: "ISO 14001" is not an address.
const POSTCODE = /(?:^|[^\w])(?:[1-9]\d{2}\s?\d{3}(?![\w])|[A-Z]{2}\s+\d{5}(?:-\d{4})?(?![\w]))/;
function looksLikeAddress(s) {
  const t = String(s || '').trim();
  if (t.length < 10 || t.length > 250) return false;
  if (t.split(/\s+/).length > 35) return false;
  if (/@|https?:\/\/|www\./i.test(t)) return false;
  // Leftover markup or code from a page's attributes and scripts.
  if (/[{}<>=\\]|&#?\w+;|\b(?:class|id|style|href)\s*=|function\s*\(/i.test(t)) return false;
  if (/\b(?:ISO|certif\w*|copyright|all rights reserved|GSTIN?|CIN)\b/i.test(t)) return false;
  // Marketing copy: "is a leading", "we offer", "welcome to"...
  if (/\b(?:is a|are a|leading|we (?:are|offer|provide)|welcome to|our (?:mission|vision)|manufacturer of|offering)\b/i.test(t) && !POSTCODE.test(t)) return false;
  if (POSTCODE.test(t)) return true;
  return ADDRESS_WORDS.test(t) && /\d|,/.test(t);
}

// The best address on a page: one marked up as such, then a labelled one, then the first line of the
// footer or page that reads like an address (joined to the line before it when it is only the
// "City - 411018" tail).
function findAddressInText(...texts) {
  for (const text of texts) {
    const lines = String(text || '').split(/\n+/).map((l) => l.trim()).filter(Boolean);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].replace(/^(?:address|office|location|addr\.?|regd\.? office|registered office|head office|corporate office|factory|works)\s*[:\-]\s*/i, '');
      if (!POSTCODE.test(line) || !looksLikeAddress(line.length < 30 && i > 0 ? `${lines[i - 1]}, ${line}` : line)) continue;
      if (/^(?:\+?\d[\d\s\-()]{6,}|tel|phone|mob|fax|cin|gst)/i.test(line)) continue;
      const joined = line.length < 30 && i > 0 && looksLikeAddress(`${lines[i - 1]}, ${line}`) ? `${lines[i - 1]}, ${line}` : line;
      return joined.slice(0, 250);
    }
  }
  return '';
}

// Addresses from JSON-LD or page markup can carry tags and escaped line breaks ("</h3>\\r\\n<p>").
function cleanAddress(a) {
  return decodeHtmlEntities(String(a || ''))
    .replace(/\\[rnt]/g, ', ')
    .replace(/<[^>]+>/g, ', ')
    .replace(/[\r\n\t]+/g, ', ')
    .replace(/\s*,\s*(?:,\s*)+/g, ', ')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s,]+|[\s,]+$/g, '')
    .slice(0, 250);
}

// "Welcome to Finolex Cables", "Home | Acme Ltd", "Acme Ltd | Official Website" -> the company itself.
function cleanCompanyName(name) {
  let n = String(name || '').trim();
  n = n.replace(/^(?:welcome\s+to\s+(?:the\s+)?|home\s*[|\-–:]\s*|official\s+(?:web\s*)?site\s+(?:of\s+)?)/i, '');
  n = n.replace(/\s*[|\-–:]\s*(?:home(?:\s*page)?|official\s+(?:web\s*)?site|welcome)\s*$/i, '');
  return n.trim();
}

// Cloudflare hides addresses on a page as "[email protected]" with the real address XOR-encoded in
// data-cfemail or an /cdn-cgi/l/email-protection#... link. Decoding it is what a browser does anyway.
function decodeCfHex(hex) {
  try {
    const key = parseInt(hex.slice(0, 2), 16);
    let out = '';
    for (let i = 2; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16) ^ key);
    return /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(out) ? out : '';
  } catch {
    return '';
  }
}
function decodeCloudflareEmails(html) {
  return String(html || '')
    .replace(/<([a-z]+)[^>]*data-cfemail=["']([0-9a-f]+)["'][^>]*>[\s\S]*?<\/\1>/gi, (m, tag, hex) => decodeCfHex(hex) || m)
    .replace(/href=["'][^"']*\/cdn-cgi\/l\/email-protection#([0-9a-f]+)["']/gi, (m, hex) => {
      const email = decodeCfHex(hex);
      return email ? `href="mailto:${email}"` : m;
    });
}

const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;

// Indian numbers written "+91 0..." carry the trunk 0 twice over; the 0 is dropped once +91 is there.
function tidyPhone(p) {
  const v = String(p || '');
  return /^\+910\d{9,11}$/.test(v) ? `+91${v.slice(4)}` : v;
}

// The company is a short name, not a page's tagline or a firewall's block message. Of the parts of a
// title ("Havells India - Leading Manufacturer of ..."), the one carrying the site's own name wins.
function plausibleCompany(n) {
  const t = String(n || '').trim();
  return t.length >= 2 && t.length <= 80 && t.split(/\s+/).length <= 10 && !/[.!?]\s+\S/.test(t)
    && !/\b(?:security service|access denied|forbidden|not found|error|just a moment|attention required)\b/i.test(t)
    && !/^(?:cloudflare|sucuri|incapsula|imperva|akamai|wordfence|godaddy|hostinger|bluehost|plesk|cpanel|nginx|apache)$/i.test(t)
    && !GENERIC_HEADINGS.test(t);
}
function siteWord(pageUrl) {
  try {
    const host = new URL(pageUrl).hostname.replace(/^www\./, '');
    return host.split('.')[0].replace(/[^a-z0-9]/gi, '').toLowerCase();
  } catch {
    return '';
  }
}
function chooseCompanyName(candidates, pageUrl) {
  const word = siteWord(pageUrl);
  const squash = (x) => x.toLowerCase().replace(/[^a-z0-9]/g, '');
  for (const raw of candidates) {
    const name = cleanCompanyName(raw);
    if (!name) continue;
    const parts = name.split(/\s+[|\-–:]\s+|\s*[|•]\s*/).map((x) => x.trim()).filter(Boolean);
    if (parts.length > 1) {
      const own = word && parts.find((x) => plausibleCompany(x) && (squash(x).includes(word.slice(0, 5)) || word.includes(squash(x).slice(0, 5))));
      if (own) return own;
    }
    if (plausibleCompany(name)) return name;
    const firstOk = parts.find(plausibleCompany);
    if (firstOk) return firstOk;
  }
  return '';
}

// A domain with nothing on it yet: a parked page, a hosting company's placeholder, or a web server's
// own test page. There is no company to read there, and the salesperson should be told so.
// A word boundary closes the phrases that end in a letter. Those that end in "!" or "/" ("Welcome
// to nginx!", Apache's "It works!", "Index of /") take none: after "!" a boundary needs a letter
// next, so the line break, space or end of text that really follows them never matched. Those
// three are headings of their own, so they count only at the start of a line: a company's "See how
// it works!", a blog quoting "Welcome to nginx!" or "Index of /products: pumps" does not. "Welcome
// to nginx on Red Hat Enterprise Linux!" names a system of several words. CentOS and Rocky/Alma
// say "HTTP Server Test Page". py_crawler.py keeps the same list.
const PLACEHOLDER_PAGE = /\b(?:Test Page for (?:the )?(?:Apache|Nginx)|Red Hat Enterprise Linux Test Page|Apache2 (?:Ubuntu|Debian) Default Page|This domain (?:is|may be) (?:parked|for sale)|domain (?:is )?for sale|Buy this domain|parked (?:free|domain)|Website (?:is )?coming soon|Under construction|Account Suspended|This Account has been suspended|cgi-sys\/defaultwebpage)\b|\b(?:Apache )?HTTP Server Test Page\b|^[ \t]*Welcome to nginx(?: on [A-Za-z][A-Za-z .]{0,40})?!|^[ \t]*It works!|^[ \t]*Index of \/\S*(?=[ \t]*$|[ \t]+Index of \/)/im;
function isPlaceholderPage(text) {
  const t = String(text || '');
  // Length is counted with runs of spaces and line breaks as one, so both readers agree however
  // the page was indented.
  return t.replace(/\s+/g, ' ').trim().length < 4000 && PLACEHOLDER_PAGE.test(t);
}

function extractHtmlCardFields(html, pageUrl, renderedInnerText = '') {
  html = decodeCloudflareEmails(html);
  const jsonLd = extractJsonLd(html);

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const pageTitle = cleanTitleText(titleMatch ? decodeHtmlEntities(titleMatch[1]) : '');
  const ogTitle = cleanTitleText(extractMeta(html, 'og:title'));
  const ogSite = cleanTitleText(extractMeta(html, 'og:site_name'));
  const metaDesc = extractMeta(html, 'og:description') || extractMeta(html, 'description');

  // Extract explicit mailto:, tel:, wa.me, microdata, <address>, and <footer>
  const mailtoMatches = [...html.matchAll(/mailto:([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/gi)]
    .map((m) => m[1].toLowerCase())
    .filter((e) => !e.startsWith('noreply@') && !e.startsWith('no-reply@'));
  const telMatches = [...html.matchAll(/tel:(\+?[\d\s\-()]{7,18})/gi)]
    .map((m) => cleanPhone(m[1]))
    .filter(Boolean);
  const waMatch = html.match(/(?:wa\.me\/|whatsapp\.com\/send\?phone=)(\+?\d{7,15})/i);
  const vcfMatch = html.match(/href=["']([^"']+\.vcf(?:\?[^"']*)?)["']/i);
  const microPhone = html.match(/itemprop=["']telephone["'][^>]*>([^<]+)</i)?.[1]?.trim() || '';
  const microEmail = html.match(/itemprop=["']email["'][^>]*>([^<]+)</i)?.[1]?.trim() || '';
  const microName = html.match(/itemprop=["']name["'][^>]*>([^<]+)</i)?.[1]?.trim() || '';

  const addressTags = [...html.matchAll(/<address[^>]*>([\s\S]*?)<\/address>/gi)]
    .map((m) => stripTagsToLines(m[1]).replace(/\n+/g, ', '))
    .filter((t) => t.length >= 8);

  const footerTags = [...html.matchAll(/<footer[^>]*>([\s\S]*?)<\/footer>/gi)]
    .map((m) => stripTagsToLines(m[1]))
    .join('\n');

  const visibleText = renderedInnerText
    ? renderedInnerText.trim()
    : stripTagsToLines(html);

  // Put title, meta, <address>, and <footer> FIRST so they are never truncated out by long page copy
  const combinedText = [
    ogTitle || pageTitle,
    metaDesc,
    addressTags.join('\n'),
    footerTags,
    visibleText.slice(0, 10000),
  ]
    .filter(Boolean)
    .join('\n');

  const bodyParsed = parseRawText(combinedText);

  const hasExplicitNameLabel = /^(?:name|contact(?:\s*person)?|full\s*name)\s*[:=-]/im.test(combinedText);
  const hasExplicitDesigLabel = /^(?:designation|title|role|position|job\s*title)\s*[:=-]/im.test(combinedText);

  const merged = {
    companyName: jsonLd.companyName || ogSite || bodyParsed.companyName || (microName && !GENERIC_HEADINGS.test(microName) ? microName : '') || '',
    contactName: jsonLd.contactName || (hasExplicitNameLabel ? bodyParsed.contactName : '') || '',
    mobile: jsonLd.mobile || telMatches[0] || cleanPhone(microPhone) || (waMatch ? cleanPhone(waMatch[1]) : '') || bodyParsed.mobile || '',
    email: jsonLd.email || pickBestEmail(mailtoMatches) || (microEmail.includes('@') ? microEmail.toLowerCase() : '') || bodyParsed.email || '',
    designation: jsonLd.designation || (hasExplicitDesigLabel ? bodyParsed.designation : '') || '',
    website: jsonLd.website || pageUrl,
    address: jsonLd.address
      || addressTags.find(looksLikeAddress)
      || [labelledAddress(footerTags, visibleText)].find(looksLikeAddress)
      || findAddressInText(footerTags, visibleText)
      || [bodyParsed.address].find(looksLikeAddress)
      || '',
  };

  const titleCandidate = ogTitle || pageTitle;
  if (titleCandidate) {
    // A hyphen splits the title only with spaces round it, so "E-Mess - Mess System" stays "E-Mess".
    const parts = titleCandidate.split(/\s*[|•]\s*|\s+[-–]\s+|\s*–\s*/).map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 2) {
      if (!merged.contactName && !GENERIC_HEADINGS.test(parts[0]) && looksLikePersonName(parts[0])) {
        merged.contactName = parts[0];
      }
      if (!merged.companyName || GENERIC_HEADINGS.test(merged.companyName)) {
        merged.companyName = parts[parts.length - 1];
      }
    } else if ((!merged.companyName || GENERIC_HEADINGS.test(merged.companyName)) && !GENERIC_HEADINGS.test(titleCandidate)) {
      merged.companyName = titleCandidate;
    }
  }

  if (merged.contactName && (GENERIC_HEADINGS.test(merged.contactName) ||
      (merged.companyName && merged.contactName.toLowerCase() === merged.companyName.toLowerCase()))) {
    merged.contactName = '';
  }

  merged.companyName = chooseCompanyName([merged.companyName, jsonLd.companyName, ogSite, ogTitle, pageTitle, microName], pageUrl);
  merged.mobile = tidyPhone(merged.mobile);
  if (merged.email && !EMAIL_RE.test(merged.email)) merged.email = '';
  merged.address = cleanAddress(merged.address);
  extractAddressParts(merged);
  return {
    fields: merged,
    placeholder: isPlaceholderPage(visibleText),
    blocked: /security service to protect itself|attention required|access denied|request blocked|has been blocked/i.test(`${pageTitle}\n${visibleText.slice(0, 1500)}`),
    visibleTextLength: visibleText.length,
    visibleSnippet: combinedText.slice(0, 1200),
    vcfUrl: vcfMatch ? new URL(vcfMatch[1], pageUrl).toString() : null,
    contactLinks: discoverContactLinks(html, pageUrl),
  };
}

// A page is a bot check only when the check is all there is: a Cloudflare / Sucuri / Akamai
// interstitial, or a CAPTCHA widget on a page with almost no other text. A full company page with a
// reCAPTCHA on its enquiry form is still a page worth reading.
function hasCaptchaChallenge(html) {
  const raw = String(html || '');
  const lower = raw.toLowerCase();
  if (/<title>\s*just a moment\.\.\.\s*<\/title>/i.test(raw)) return true;
  const markers = [
    'cf-chl-', 'cf-turnstile', 'g-recaptcha', 'hcaptcha.com', 'attention required! | cloudflare',
    'sucuri website firewall', 'access denied', '_incapsula_resource', 'please enable js and disable any ad blocker', 'this website is using a security service to protect itself',
  ];
  if (!markers.some((m) => lower.includes(m))) return false;
  // Cloudflare and form CAPTCHAs sit on plenty of ordinary pages; it is a wall only when there is
  // nothing else on the page to read.
  const visible = raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return visible.length < 600;
}

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Headers that belong to one connection, not to the request or response passed along.
const HOP_HEADERS = ['connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
function endToEndHeaders(headers) {
  const out = { ...headers };
  for (const name of String(headers.connection || '').split(',')) delete out[name.trim().toLowerCase()];
  for (const name of HOP_HEADERS) delete out[name];
  return out;
}

// "host:port" of a URL, the way the browser guard records the places it refused.
function endpointOf(urlStr) {
  try {
    const u = new URL(urlStr);
    return `${u.hostname.replace(/^\[|\]$/g, '').toLowerCase()}:${u.port || (u.protocol === 'https:' || u.protocol === 'wss:' ? '443' : '80')}`;
  } catch {
    return '';
  }
}

// The statuses a site's answer is passed on with: final ones (RFC 9110 allows 100-599, and 1xx is
// never final). Anything else ("HTTP/1.1 000 OK", a 101 nobody asked for, 600-999) becomes 502.
function isFinalStatus(code) {
  return Number.isInteger(code) && code >= 200 && code <= 599;
}

// Ends a plain-http request to the browser guard with an error status, or cuts the answer off when
// it has already begun, so the browser is never left waiting. Never throws.
function failRequest(res, status) {
  try {
    if (res.writableEnded) return;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(status, { 'Content-Type': 'text/plain' });
    res.end();
  } catch {
    res.destroy();
  }
}

// Answers a CONNECT the browser guard does not open. Never throws.
function failTunnel(socket, status) {
  try {
    if (socket.destroyed || socket.writableEnded) return;
    socket.end(status === 403 ? 'HTTP/1.1 403 Forbidden\r\n\r\n' : 'HTTP/1.1 502 Bad Gateway\r\n\r\n');
  } catch {
    socket.destroy();
  }
}

// While the headless browser reads a page, all of its traffic goes through this proxy on this
// machine: the page itself, every redirect hop, scripts, fetches and WebSockets. Each request gets
// the same address check as the reader's own and is connected only to the address that passed it.
// (The browser's own request interception is not called for redirect hops, so it cannot do this.)
// The proxy runs inside the LISCO server, and what it is sent comes from websites, so nothing a
// site or a request does may throw here: anything odd is answered 403 or 502 instead.
async function startBrowserGuard({ dial } = {}) {
  const refused = new Set();
  const sockets = new Set();
  const track = (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    return socket;
  };
  const noteRefused = (endpoint) => {
    if (endpoint) refused.add(endpoint);
  };

  // Plain http:// requests arrive whole: "GET http://site/path".
  const onRequest = async (req, res) => {
    let upstream = null;
    let gone = false;
    req.on('error', () => {});
    res.on('error', () => {});
    res.on('close', () => {
      gone = true;
      if (upstream) upstream.destroy();
    });
    let target;
    try {
      if (!/^http:\/\//i.test(req.url)) throw refusal('Only HTTP/HTTPS URLs can be crawled');
      target = await checkUrl(req.url);
    } catch (err) {
      // A refused address is noted; a name that does not resolve is just a failed request.
      if (err.refused) noteRefused(endpointOf(req.url));
      failRequest(res, err.refused ? 403 : 502);
      return;
    }
    // The browser gave up (or the read ended) while the name was being looked up.
    if (gone) return;
    let answer = null;
    upstream = http.request({
      hostname: target.host,
      port: target.url.port || 80,
      method: req.method,
      path: `${target.url.pathname}${target.url.search}`,
      headers: endToEndHeaders(req.headers),
      agent: false,
      lookup: connectionLookup(target, dial),
    }, (up) => {
      answer = up;
      try {
        up.on('error', () => {});
        if (!isFinalStatus(up.statusCode)) {
          up.destroy();
          failRequest(res, 502);
          return;
        }
        res.writeHead(up.statusCode, endToEndHeaders(up.headers));
        // An answer cut off halfway is cut off for the browser too, not ended as if it were whole.
        up.on('close', () => {
          if (!up.complete) res.destroy();
        });
        up.pipe(res);
      } catch {
        up.destroy();
        failRequest(res, 502);
      }
    });
    // A site that switches protocols (101 with Upgrade) has nothing for a page read: closed, 502.
    upstream.on('upgrade', (up, socket) => {
      socket.destroy();
      failRequest(res, 502);
    });
    // An error after the whole answer came in (bytes after a HEAD answer, say) leaves it to be passed on.
    upstream.on('error', () => {
      if (!(answer && answer.complete)) failRequest(res, 502);
    });
    // However else the request ends without an answer, the browser is told, not left waiting.
    upstream.on('close', () => {
      if (!res.headersSent) failRequest(res, 502);
    });
    req.pipe(upstream);
  };

  // https:// and wss:// arrive as "CONNECT site:443"; the browser does its own TLS inside the tunnel.
  const onConnect = async (req, client, head) => {
    track(client);
    const m = /^\[?([^\]\s]+?)\]?:(\d+)$/.exec(req.url || '');
    const port = m ? Number(m[2]) : 0;
    let target;
    try {
      // A port outside 1-65535 is refused here; the connect below would throw on it.
      if (!m || port < 1 || port > 65535) throw refusal('Only HTTP/HTTPS URLs can be crawled');
      target = await checkHost(m[1]);
    } catch (err) {
      if (err.refused && m) noteRefused(`${m[1].toLowerCase()}:${m[2]}`);
      failTunnel(client, err.refused ? 403 : 502);
      return;
    }
    if (client.destroyed) return;
    const upstream = track(net.connect({ host: target.host, port, lookup: connectionLookup(target, dial) }));
    let open = false;
    upstream.on('connect', () => {
      open = true;
      try {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      } catch {
        upstream.destroy();
        client.destroy();
      }
    });
    // A site that cannot be reached is answered 502, as a proxy does; an open tunnel just closes.
    upstream.on('close', () => (open ? client.destroy() : failTunnel(client, 502)));
    client.on('close', () => upstream.destroy());
  };

  // Neither handler's promise may reject: an unhandled rejection would stop the whole server.
  const server = http.createServer((req, res) => {
    onRequest(req, res).catch(() => failRequest(res, 502));
  });
  server.on('connect', (req, client, head) => {
    onConnect(req, client, head).catch(() => client.destroy());
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  // Once listening, a server error (a connection that could not be accepted) fails only that one.
  server.on('error', () => {});
  // Stops listening and cuts every connection. Safe to call more than once: every call gets the same
  // promise.
  let closing = null;
  return {
    address: `127.0.0.1:${server.address().port}`,
    refused: (urlStr) => refused.has(endpointOf(urlStr)),
    close: () => {
      closing = closing || new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.closeAllConnections();
        server.close(() => resolve());
      });
      return closing;
    },
  };
}

// The most the headless browser may spend on one page, from its launch to the last read of the
// page, whatever the page does. When the time is up the browser is closed, which also ends any step
// still waiting on the page.
const BROWSER_SESSION_MS = 20000;
// The most a loaded page may take to hand over its HTML, and then its text. Both come from the
// page's own process, so a page whose script never stops gives neither.
const PAGE_READ_MS = 5000;

const tooSlow = () => new Error('The website took too long to respond (timeout)');

// The promise, or a time-out error after ms (onLate is called then). Whatever the promise was waiting
// on is not stopped here: whoever started it ends it.
function timeLimit(promise, ms, onLate) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (onLate) onLate();
      reject(tooSlow());
    }, Math.max(1, ms));
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

// Reads a page in headless Chrome. Chrome and its guard are closed however the read ends: with the
// page read, with an error, when BROWSER_SESSION_MS is up, or as soon as signal (the read this belongs
// to has run out of time) is aborted. Nothing started here is left running.
async function renderWithHeadlessBrowser(urlStr, { dial, signal } = {}) {
  const executablePath = findBrowserExecutable();
  if (!executablePath) return null;

  let chromium;
  try {
    ({ chromium } = require('playwright-core'));
  } catch {
    return null;
  }
  if (signal && signal.aborted) throw tooSlow();

  const guard = await startBrowserGuard({ dial });
  let browser = null;
  let browserClosed = null;
  let cutOff = false;
  // Closing the browser ends every step still waiting on the page. Safe to call more than once.
  const shutDown = () => {
    if (browser && !browserClosed) browserClosed = browser.close().catch(() => {});
    return Promise.all([browserClosed, guard.close()]);
  };
  // Out of time: everything is closed now, not when the step under way gives up by itself (and a
  // step with no limit of its own never would).
  const stop = () => {
    cutOff = true;
    shutDown();
  };
  const timer = setTimeout(stop, BROWSER_SESSION_MS);
  if (signal) {
    signal.addEventListener('abort', stop);
    if (signal.aborted) stop();
  }
  try {
    if (cutOff) throw tooSlow();
    browser = await chromium.launch({
      executablePath,
      headless: true,
      timeout: BROWSER_SESSION_MS,
      args: [
        '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
        // Everything goes through the guard, this machine's own addresses included...
        `--proxy-server=http://${guard.address}`,
        '--proxy-bypass-list=<-loopback>',
        // ...and nothing is looked up or reached around it.
        '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
        // WebRTC sends no UDP except through the proxy, which takes none. Chrome reads the second
        // switch; it ignores the first (sent UDP straight to 127.0.0.1 with it), kept for any build
        // that does read it.
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--webrtc-ip-handling-policy=disable_non_proxied_udp',
      ],
    });
    // Stopped while Chrome was starting: it is closed below before anything is opened in it.
    if (cutOff) throw tooSlow();
    const context = await browser.newContext({ userAgent: BROWSER_UA, serviceWorkers: 'block' });
    // Reading a page needs no WebRTC, so this takes RTCPeerConnection away from the page and the
    // frames that share its process. It does not reach a frame Chrome runs in a process of its own: a
    // sandboxed frame without allow-same-origin (<iframe sandbox="allow-scripts" srcdoc=...>) still
    // has RTCPeerConnection. The switch above is what keeps WebRTC's UDP from going around the guard.
    await context.addInitScript(() => {
      for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
        try {
          delete window[name];
        } catch {
          // Not there, or cannot be removed: the switch above still holds.
        }
      }
    });
    const page = await context.newPage();

    // Skip images, video and fonts for speed; private addresses are refused here too, before the guard.
    // The handler never rejects: Playwright would rethrow that as an unhandled rejection, which
    // stops the server.
    const screen = async (route) => {
      const req = route.request();
      const type = req.resourceType();
      if (type === 'image' || type === 'media' || type === 'font') return route.abort();
      let safe = true;
      try {
        await assertSafePublicUrl(req.url());
      } catch {
        safe = false;
      }
      return safe ? route.continue() : route.abort();
    };
    await page.route('**/*', (route) => screen(route).catch(() => {}));

    // Every address the page itself was taken to, redirect hops included.
    const visited = [];
    page.on('request', (r) => {
      try {
        if (r.isNavigationRequest() && r.frame() === page.mainFrame()) visited.push(r.url());
      } catch {
        // Not a request from a page frame.
      }
    });
    const sentToRefusedPlace = () => [...visited, page.url()].some((u) => guard.refused(u));

    let response;
    try {
      response = await page.goto(urlStr, { waitUntil: 'domcontentloaded', timeout: 9000 });
    } catch (err) {
      if (sentToRefusedPlace()) throw refusal('URL resolves to a restricted or private address');
      throw err;
    }
    await page.waitForLoadState('networkidle', { timeout: 3500 }).catch(() => {});
    // A redirect or a script that took the page to a refused address leaves nothing to read.
    if (sentToRefusedPlace()) throw refusal('URL resolves to a restricted or private address');

    const html = await timeLimit(page.content(), PAGE_READ_MS);
    if (hasCaptchaChallenge(html)) {
      throw new Error('Target site is protected by a CAPTCHA / anti-bot challenge');
    }
    const innerText = await timeLimit(page.evaluate(() => document.body?.innerText || ''), PAGE_READ_MS);
    return {
      status: response ? response.status() : 200,
      finalUrl: page.url(),
      html,
      innerText,
    };
  } catch (err) {
    // A step the browser was closed under failed for lack of time, whatever its own error says.
    throw cutOff && !err.refused ? tooSlow() : err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', stop);
    await shutDown();
  }
}

const PAGE_HEADERS = {
  'User-Agent': BROWSER_UA,
  'Accept-Language': 'en-US,en;q=0.9',
  Accept: 'text/vcard, text/x-vcard, text/html, application/xhtml+xml, application/json, text/plain;q=0.9',
  'Accept-Encoding': 'gzip, deflate, br',
};
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const PAGE_TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// One GET to an address that passed the check. A redirect comes back as it is, for the caller to check.
function requestChecked(target, { dial, signal }) {
  return new Promise((resolve, reject) => {
    const { url } = target;
    const req = (url.protocol === 'https:' ? https : http).request({
      hostname: target.host,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: PAGE_HEADERS,
      agent: false,
      lookup: connectionLookup(target, dial),
      signal,
    }, resolve);
    req.on('error', reject);
    req.end();
  });
}

// Reads a stream until it ends or maxBytes have arrived; the rest is never downloaded.
function collect(stream, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(Buffer.concat(chunks).subarray(0, maxBytes));
      stream.destroy();
    };
    stream.on('data', (chunk) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= maxBytes) finish();
    });
    stream.on('end', () => finish());
    stream.on('error', finish);
    stream.on('close', () => finish(new Error('The website stopped sending the page')));
  });
}

// Unpacks a gzip, deflate or brotli page as a browser does, keeping at most maxBytes.
function unpack(raw, encoding, maxBytes) {
  if (!raw.length) return Promise.resolve(raw);
  const coding = String(encoding || '').trim().toLowerCase();
  const flush = { flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH };
  let decoder = null;
  if (coding === 'gzip' || coding === 'x-gzip') decoder = zlib.createGunzip(flush);
  // "deflate" is sent both with and without its zlib header; the first byte tells which.
  else if (coding === 'deflate') decoder = (raw[0] & 0x0f) === 0x08 ? zlib.createInflate(flush) : zlib.createInflateRaw(flush);
  else if (coding === 'br') {
    decoder = zlib.createBrotliDecompress({
      flush: zlib.constants.BROTLI_OPERATION_FLUSH,
      finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH,
    });
  }
  if (!decoder) return Promise.resolve(raw.subarray(0, maxBytes));
  const out = collect(decoder, maxBytes);
  decoder.end(raw);
  return out;
}

// Reads one page. Redirects are followed by hand (at most 5): every request, the first included,
// passes the address check and connects to the address that was checked. finalUrl is the last
// address checked and read. stop: the read this belongs to has run out of time; the request is cut.
async function fetchUrlText(urlStr, allowNotFoundHtml = true, { dial, signal: stop } = {}) {
  const signal = stop ? AbortSignal.any([AbortSignal.timeout(PAGE_TIMEOUT_MS), stop]) : AbortSignal.timeout(PAGE_TIMEOUT_MS);
  let url = urlStr;
  try {
    for (let hop = 0; ; hop += 1) {
      const target = await checkUrl(url);
      const resp = await requestChecked(target, { dial, signal });
      const location = resp.headers.location;
      if (REDIRECT_STATUSES.has(resp.statusCode) && location) {
        resp.destroy();
        if (hop >= MAX_REDIRECTS) throw new Error('The website redirects too many times');
        url = new URL(location, target.url).href;
        continue;
      }
      const contentType = String(resp.headers['content-type'] || '').toLowerCase();
      const ok = resp.statusCode >= 200 && resp.statusCode < 300;
      if (!ok && !(allowNotFoundHtml && contentType.includes('text/html'))) {
        resp.destroy();
        throw new Error(`Target URL returned HTTP ${resp.statusCode}`);
      }
      const raw = await collect(resp, MAX_PAGE_BYTES);
      const body = await unpack(raw, resp.headers['content-encoding'], MAX_PAGE_BYTES);
      return {
        status: resp.statusCode,
        contentType,
        finalUrl: target.url.href,
        body: body.toString('utf8'),
      };
    }
  } catch (err) {
    if (signal.aborted && !err.refused) throw new Error('The website took too long to respond (timeout)');
    throw err;
  }
}

function mergeFields(target, source, { preferSource = false } = {}) {
  for (const key of ['companyName', 'contactName', 'mobile', 'email', 'designation', 'address']) {
    if (source[key] && (preferSource || !target[key])) {
      target[key] = source[key];
    }
  }
}

// The other spellings of the same site to try when the one given will not open: with or without
// "www.", then plain http (some company sites still have a broken or missing certificate).
function urlVariants(normalized) {
  let u;
  try {
    u = new URL(normalized);
  } catch {
    return [normalized];
  }
  const host = u.hostname;
  const otherHost = host.startsWith('www.') ? host.slice(4) : `www.${host}`;
  const rest = `${u.pathname}${u.search}`;
  const list = [
    normalized,
    `${u.protocol}//${otherHost}${rest}`,
  ];
  if (u.protocol === 'https:') {
    list.push(`http://${host}${rest}`, `http://${otherHost}${rest}`);
  }
  return [...new Set(list)];
}

// Errors where another spelling of the address may still work. A site that is private, blocked by a
// bot check, or refused by our own safety rules is not retried.
function isRetryableCrawlError(err) {
  if (err && err.refused) return false;
  const msg = `${err && err.message || ''} ${err && (err.code || err.cause?.code) || ''}`;
  if (/Private|restricted|CAPTCHA|not allowed|Unsupported/i.test(msg)) return false;
  return /ENOTFOUND|EAI_AGAIN|getaddrinfo|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ETIMEDOUT|timeout|aborted|certificate|SSL|TLS|CERT|ERR_|fetch failed|HTTP 5\d\d|HTTP 403/i.test(msg);
}

// Runs one attempt, attempt(signal), with ms to finish (no limit when ms is not finite). When the time
// is up the caller is answered at once and signal is aborted: the attempt closes its headless browser
// and the browser's guard, and cuts any request still open, instead of running on unseen.
function withinBudget(attempt, ms) {
  const stop = new AbortController();
  const running = attempt(stop.signal);
  return Number.isFinite(ms) ? timeLimit(running, ms, () => stop.abort()) : running;
}

// A host typed or scanned without http(s):// is read over https://, including names normalizeUrl
// leaves bare because a digit follows the first dot (shop.3m.com, app.1mg.com).
function crawlableUrl(rawUrl) {
  const url = normalizeUrl(rawUrl);
  return /^(?:[a-z0-9-]+\.)+[a-z0-9-]+(?::\d+)?(?:[/?#]|$)/i.test(url) ? `https://${url}` : url;
}

// options (all optional): budgetMs, the most time all attempts together may take; disablePython,
// disableBrowser, noVariants, skipOriginFallback. Tests only: fetchImpl and skipSsrfCheck (no real
// network), and dial (where a checked address is really connected to).
async function crawlQrUrl(rawUrl, options = {}) {
  const normalized = crawlableUrl(rawUrl);
  const readOnce = (url) => (signal) => crawlQrUrlOnce(url, { ...options, signal });
  if (options.fetchImpl || options.noVariants) {
    return withinBudget(readOnce(normalized), options.budgetMs || Infinity);
  }
  // options.budgetMs: the most time all attempts together may take.
  const deadline = options.budgetMs ? Date.now() + options.budgetMs : Infinity;
  let firstError;
  for (const candidate of urlVariants(normalized)) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    try {
      return await withinBudget(readOnce(candidate), left);
    } catch (err) {
      if (!firstError || /CAPTCHA/i.test(err.message)) firstError = err;
      if (!isRetryableCrawlError(err)) throw err;
    }
  }
  throw firstError || new Error('The website took too long to respond (timeout)');
}

const noContentYet = () => new Error('Website has no content yet (placeholder or parked page)');

async function crawlQrUrlOnce(rawUrl, options = {}) {
  const normalized = normalizeUrl(rawUrl);
  // Every request below goes through the address check; dial is a test stand-in. signal: this read
  // has run out of time (see withinBudget), so whatever it still has open is closed.
  const netOpts = { dial: options.dial, signal: options.signal };
  if (!options.skipSsrfCheck) {
    await assertSafePublicUrl(normalized);
  }

  // Prefer Python built-in standard-library crawler (urllib + html.parser) when available. It does
  // its own address checks; it cannot use the test stand-in, so it is skipped when one is given.
  if (!options.fetchImpl && !options.disablePython && !options.dial) {
    try {
      const pyRes = await runPythonCrawler(normalized, options.signal);
      if (pyRes && pyRes.crawled && pyRes.fields) {
        const f = pyRes.fields;
        const hasCore = Boolean(f.companyName && f.mobile && f.email && f.address);
        const looksSpa = !hasCore && (Number(pyRes.visibleLength || 0) < 250 || (!f.mobile && !f.email && !f.address));

        if (looksSpa && !options.disableBrowser) {
          try {
            const rendered = await renderWithHeadlessBrowser(pyRes.finalUrl || normalized, netOpts);
            if (rendered && rendered.innerText.length > 100) {
              const renderedParsed = extractHtmlCardFields(rendered.html, rendered.finalUrl, rendered.innerText);
              mergeFields(f, renderedParsed.fields, { preferSource: Number(pyRes.visibleLength || 0) < 250 });
              pyRes.sourceType = 'python_plus_rendered_html';
            }
          } catch (err) {
            if (String(err.message).includes('CAPTCHA')) throw err;
          }
        }
        // A server's test page or a parked domain, as the Node reader decides below.
        if (pyRes.placeholder && !f.mobile && !f.email && !f.address) throw noContentYet();
        extractAddressParts(pyRes.fields);
        return pyRes;
      }
    } catch (err) {
      const msg = String(err.message);
      if (/CAPTCHA|no content yet/.test(msg)) throw err;
      if (/restricted|Private|Localhost|Only HTTP/.test(msg)) throw err.refused ? err : refusal(msg);
      // Otherwise fall through to Node/Browser fallback
    }
  }

  const readTarget = async (targetUrl) => {
    if (options.fetchImpl) {
      const r = await options.fetchImpl(targetUrl);
      if (r && typeof r.text === 'function') {
        if (!r.ok && r.status !== 404) throw new Error(`Target URL returned HTTP ${r.status}`);
        return {
          status: r.status || 200,
          contentType: (r.headers?.get('content-type') || '').toLowerCase(),
          finalUrl: r.url || targetUrl,
          body: await r.text(),
        };
      }
      return r;
    }
    return fetchUrlText(targetUrl, true, netOpts);
  };

  let primaryResp;
  let usedBrowser = false;
  let renderedInnerText = '';

  try {
    primaryResp = await readTarget(normalized);
  } catch (err) {
    // If static fetch failed (e.g. 403/503 JS challenge), try headless browser render. Not when the
    // address check refused it (a redirect to a private address, say): that answer is final.
    if (err.refused || options.fetchImpl || options.disableBrowser) throw err;
    let rendered;
    try {
      rendered = await renderWithHeadlessBrowser(normalized, netOpts);
    } catch (browserErr) {
      // The browser being sent to a refused address, or stopped by a bot check, is the answer. Any
      // other failure there ("page.goto: net::ERR_EMPTY_RESPONSE ... Call log ...") says less than
      // the plain read's own error, since the browser reaches the site only through the guard.
      if (browserErr && (browserErr.refused || /CAPTCHA/i.test(String(browserErr.message)))) throw browserErr;
      throw err;
    }
    if (!rendered) throw err;
    primaryResp = {
      status: rendered.status,
      contentType: 'text/html',
      finalUrl: rendered.finalUrl,
      body: rendered.html,
    };
    renderedInnerText = rendered.innerText;
    usedBrowser = true;
  }

  const { status, contentType, finalUrl, body } = primaryResp;

  if (hasCaptchaChallenge(body)) {
    throw new Error('Target site is protected by a CAPTCHA / anti-bot challenge');
  }

  // 1. Direct vCard / .vcf response
  if (contentType.includes('vcard') || /BEGIN:VCARD/i.test(body)) {
    const fields = parseRawText(body);
    if (!fields.website) fields.website = finalUrl;
    return {
      crawled: true,
      sourceType: 'vcard_url',
      finalUrl,
      extractedText: body.slice(0, 1500),
      fields,
    };
  }

  // 2. JSON response
  if (contentType.includes('application/json') || body.trim().startsWith('{')) {
    const fields = parseRawText(body);
    if (!fields.website) fields.website = finalUrl;
    return {
      crawled: true,
      sourceType: 'json_url',
      finalUrl,
      extractedText: body.slice(0, 1500),
      fields,
    };
  }

  // 3. HTML digital card / contact page
  let htmlResult = extractHtmlCardFields(body, finalUrl, renderedInnerText);

  // Fast Tier 1b: Enrich from discovered contact links + /contact, /contact-us, / on same origin via fast fetch BEFORE browser launch
  const parsedOrigin = new URL(finalUrl);
  const needsFallback =
    (status && status >= 400) ||
    !htmlResult.fields.address ||
    !htmlResult.fields.mobile ||
    !htmlResult.fields.email ||
    !htmlResult.fields.companyName;

  if (needsFallback && !options.skipOriginFallback) {
    const candidates = new Set();
    ['/contact', '/contact-us', '/'].forEach((p) => {
      candidates.add(new URL(p, parsedOrigin.origin).toString());
    });
    (htmlResult.contactLinks || []).slice(0, 2).forEach((u) => candidates.add(u));
    candidates.delete(finalUrl);

    const fallbackResults = await Promise.allSettled(
      Array.from(candidates).slice(0, 4).map((fbUrl) => readTarget(fbUrl))
    );
    for (const r of fallbackResults) {
      if (r.status === 'fulfilled' && r.value?.body && (!r.value.status || r.value.status < 400)) {
        const fbParsed = extractHtmlCardFields(r.value.body, r.value.finalUrl || finalUrl);
        mergeFields(htmlResult.fields, fbParsed.fields);
        if (!htmlResult.vcfUrl && fbParsed.vcfUrl) {
          htmlResult.vcfUrl = fbParsed.vcfUrl;
        }
      }
    }
  }

  // Tier 2: If static HTML & origin fallbacks still look like a client-side JS SPA (missing key fields), render via headless browser
  const hasCoreContactInfo = Boolean(
    htmlResult.fields.companyName &&
    htmlResult.fields.mobile &&
    htmlResult.fields.email &&
    htmlResult.fields.address
  );
  const stillSparseOrSpa =
    !usedBrowser &&
    !options.fetchImpl &&
    !options.disableBrowser &&
    !hasCoreContactInfo &&
    (htmlResult.visibleTextLength < 250 || (!htmlResult.fields.mobile && !htmlResult.fields.email && !htmlResult.fields.address));

  if (stillSparseOrSpa) {
    try {
      const targetForBrowser = (status && status >= 400) ? parsedOrigin.origin : finalUrl;
      const rendered = await renderWithHeadlessBrowser(targetForBrowser, netOpts);
      if (rendered && rendered.innerText.length > 100) {
        const renderedParsed = extractHtmlCardFields(rendered.html, rendered.finalUrl, rendered.innerText);
        // A near-empty static page is a JavaScript app's shell: anything read from it was a guess from
        // the title and meta tags, so the rendered page, the one a visitor sees, wins.
        mergeFields(htmlResult.fields, renderedParsed.fields, { preferSource: htmlResult.visibleTextLength < 250 || htmlResult.blocked });
        if (!htmlResult.vcfUrl && renderedParsed.vcfUrl) htmlResult.vcfUrl = renderedParsed.vcfUrl;
        usedBrowser = true;
      }
    } catch (err) {
      if (String(err.message).includes('CAPTCHA')) throw err;
    }
  }

  // Follow linked .vcf card if present
  if (htmlResult.vcfUrl && (!htmlResult.fields.mobile || !htmlResult.fields.email || !htmlResult.fields.contactName)) {
    try {
      if (!options.skipSsrfCheck) await assertSafePublicUrl(htmlResult.vcfUrl);
      const vcfResp = await readTarget(htmlResult.vcfUrl);
      const vcfBody = vcfResp?.body || '';
      if (/BEGIN:VCARD/i.test(vcfBody)) {
        const vcfFields = parseRawText(vcfBody);
        mergeFields(htmlResult.fields, vcfFields);
      }
    } catch {
      // Ignore secondary .vcf fetch error
    }
  }

  const found = htmlResult.fields;
  const nothingFound = !found.mobile && !found.email && !found.address;
  if (htmlResult.placeholder && nothingFound) {
    throw noContentYet();
  }
  // The site itself said the page is missing or broken (404, 500, or no real status at all), and
  // neither it nor the site's other pages gave any contact details: that is not a successful read.
  if (nothingFound && !(Number(status) >= 200 && Number(status) < 400)) {
    const code = Number(status) >= 100 && Number(status) <= 599 ? Number(status) : 0;
    throw new Error(code === 404 || code === 410 ? `Target URL returned HTTP ${code} (page not found)`
      : code ? `Target URL returned HTTP ${code}` : 'Target URL returned no valid HTTP status');
  }
  extractAddressParts(htmlResult.fields);
  return {
    crawled: true,
    sourceType: usedBrowser ? 'rendered_html_url' : 'html_url',
    finalUrl,
    extractedText: htmlResult.visibleSnippet,
    fields: htmlResult.fields,
  };
}

module.exports = {
  findBrowserExecutable,
  crawlQrUrl,
  extractHtmlCardFields,
  isPrivateIp,
  // For tests: the browser's proxy, driven directly with requests the browser itself never sends.
  startBrowserGuard,
};
