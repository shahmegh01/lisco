// QA SCAN SECURITY: what POST /api/scan/parse-text does with a scanned code or a typed website,
// sent as a salesperson's phone sends it. Nothing here needs the internet: the codes are read from
// their own text, the typed sites end in .invalid, a name that never exists, and the .example links
// get a stand-in read (READS and FAILS below).
const test = require('node:test');
const assert = require('node:assert/strict');
const qa = require('./helpers');
const crawler = require('../../server/utils/urlCrawler');
const { parseRawText } = require('../../server/utils/cardParser');

// What the website reader brings back from made-up links, put in before the server starts so the
// route uses it: a sole trader's vCard file, and a company page that repeats its own name (as a
// scanned link and as typed into Fetch Info). Every other link goes to the real reader.
const READS = {
  'https://anilshah.example/card.vcf': { sourceType: 'vcard_url', fields: { contactName: 'Anil Shah', companyName: 'Anil Shah', mobile: '+919876543210' } },
  'https://acmepumps.example/': { sourceType: 'html_url', fields: { contactName: 'Acme Pumps', companyName: 'Acme Pumps', mobile: '+919812345678' } },
  'https://acmepumps.example': { sourceType: 'rendered_html_url', fields: { contactName: 'Acme Pumps', companyName: 'Acme Pumps', mobile: '+919812345678' } },
};
// And some that fail the way a real site can: the reader's own words, and what the headless
// browser (page.goto, with its call log) and the network say when a site is down, slow or missing.
const callLog = (url) => `\nCall log:\n  - navigating to "${url}", waiting until "domcontentloaded"\n`;
const netError = (message, code) => Object.assign(new Error(message), { code });
const FAILS = {
  'https://loops.example/': 'The website redirects too many times',
  'https://cutoff.example': 'The website stopped sending the page',
  'https://down.example': `page.goto: net::ERR_EMPTY_RESPONSE at https://down.example/${callLog('https://down.example/')}`,
  'http://down.example/': `page.goto: net::ERR_HTTP_RESPONSE_CODE_FAILURE at http://down.example/${callLog('http://down.example/')}`,
  'https://tunnel.example': `page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://tunnel.example/${callLog('https://tunnel.example/')}`,
  'https://badcert.example': `page.goto: net::ERR_CERT_AUTHORITY_INVALID at https://badcert.example/${callLog('https://badcert.example/')}`,
  'https://gone.example': `page.goto: net::ERR_NAME_NOT_RESOLVED at https://gone.example/${callLog('https://gone.example/')}`,
  'https://slow.example': `page.goto: Timeout 9000ms exceeded.${callLog('https://slow.example/')}`,
  'https://slow2.example': `page.goto: net::ERR_TIMED_OUT at https://slow2.example/${callLog('https://slow2.example/')}`,
  'https://refused.example': netError('connect ECONNREFUSED 93.184.216.34:443', 'ECONNREFUSED'),
  'https://stuck.example': netError('connect ETIMEDOUT 93.184.216.34:443', 'ETIMEDOUT'),
  'https://reset.example': netError('aborted', 'ECONNRESET'),
  'https://odd.example': 'Cannot read properties of undefined (reading \'fields\')\n    at crawlQrUrlOnce (/srv/lisco/server/utils/urlCrawler.js:1012:7)',
  // The browser and the network when the stall's own connection is down or changing.
  'https://offline.example': `page.goto: net::ERR_INTERNET_DISCONNECTED at https://offline.example/${callLog('https://offline.example/')}`,
  'https://wifi-switch.example': `page.goto: net::ERR_NETWORK_CHANGED at https://wifi-switch.example/${callLog('https://wifi-switch.example/')}`,
  'https://dns-down.example': `page.goto: net::ERR_NAME_RESOLUTION_FAILED at https://dns-down.example/${callLog('https://dns-down.example/')}`,
  'https://asleep.example': `page.goto: net::ERR_NETWORK_IO_SUSPENDED at https://asleep.example/${callLog('https://asleep.example/')}`,
  'https://no-route.example': netError('connect ENETUNREACH 93.184.216.34:443 - Local (0.0.0.0:0)', 'ENETUNREACH'),
};

// Names looked up here, not by the real DNS: one whose lookup fails for the moment (EAI_AGAIN, what
// a server with no internet or no DNS gets), one that does not exist, and stand-in sites on this
// machine (given a public address, then dialled to 127.0.0.1) that show a web server's own page.
// Every other name goes to the real lookup.
const dns = require('node:dns');
const realLookup = dns.promises.lookup;
const lookupFails = (host, code) => Object.assign(new Error(`getaddrinfo ${code} ${host}`), { code, syscall: 'getaddrinfo', hostname: host });
dns.promises.lookup = async (host, opts) => {
  if (/(?:^|\.)flaky-dns\.test$/.test(host)) throw lookupFails(host, 'EAI_AGAIN');
  if (/(?:^|\.)gone-dns\.test$/.test(host)) throw lookupFails(host, 'ENOTFOUND');
  if (/(?:^|\.)(?:nginx-default|apache-default|missing-page|contacts-home|odd-status)\.test$/.test(host)) {
    const found = [{ address: '93.184.216.34', family: 4 }];
    return opts && opts.all ? found : found[0];
  }
  return realLookup.call(dns.promises, host, opts);
};
const STAND_INS = /(?:^|\.)(?:flaky-dns|gone-dns|nginx-default|apache-default|missing-page|contacts-home|odd-status)\.test$/;

const realCrawl = crawler.crawlQrUrl;
crawler.crawlQrUrl = async (url, options) => {
  if (FAILS[url]) throw FAILS[url] instanceof Error ? FAILS[url] : new Error(FAILS[url]);
  const read = READS[url];
  if (read) return { sourceType: read.sourceType, fields: { ...parseRawText(''), ...read.fields } };
  // The names above are read by the real reader, kept on this machine and without a browser.
  let host = '';
  try { host = new URL(url).hostname; } catch { /* not a URL */ }
  if (STAND_INS.test(host)) return realCrawl(url, { ...options, dial: () => '127.0.0.1', disablePython: true, disableBrowser: true });
  return realCrawl(url, options);
};

let c;
let rep;

test.before(async () => {
  const base = await qa.start();
  c = qa.client(base);
  rep = await c.rep('rahul');
});
test.after(async () => {
  await qa.stop();
});

const post = (body) => c.api('POST', '/api/scan/parse-text', { token: rep, body });

test('SCANSEC01 a visitor\'s own name in a QR code is kept, even when it matches the company', async () => {
  // A sole trader's codes: the person and the business have the same name.
  for (const rawText of [
    'BEGIN:VCARD\nVERSION:3.0\nFN:Anil Shah\nORG:Anil Shah\nTEL:+919876543210\nEND:VCARD',
    JSON.stringify({ name: 'Anil Shah', company: 'Anil Shah', phone: '+919876543210' }),
  ]) {
    const r = await post({ rawText });
    assert.equal(r.status, 200);
    assert.equal(r.body.crawled, false);
    assert.equal(r.body.fields.contactName, 'Anil Shah', rawText.slice(0, 20));
    assert.equal(r.body.fields.companyName, 'Anil Shah');
    assert.equal(r.body.fieldSources.contactName, 'extracted');
  }
  // Plain text: the company guessed from the email's domain must not wipe the name in the code.
  const r = await post({ rawText: 'Ravi Kumar\n+91 98765 43210\nravi@ravikumar.com' });
  assert.equal(r.status, 200);
  assert.equal(r.body.fields.contactName, 'Ravi Kumar');
  assert.equal(r.body.fields.mobile, '+919876543210');
});

test('SCANSEC02 Fetch Info reads a typed site with a digit after the first dot (shop.3m.com) over https://', async () => {
  for (const site of ['shop.3m.invalid', 'app.1mg.invalid', 'in.7eleven.invalid/contact']) {
    const r = await post({ rawText: site, purpose: 'website' });
    assert.equal(r.status, 200, site);
    assert.equal(r.body.crawled, false);
    // The name was looked up (and, being .invalid, not found), not refused as a broken address.
    assert.doesNotMatch(r.body.crawlWarning, /Invalid URL/i, site);
    assert.equal(
      r.body.crawlWarning,
      `Could not read ${site}: this website does not exist (the address is not registered or is misspelled). Check the address, or type the details by hand.`,
    );
  }
});

test('SCANSEC03 a name is dropped for matching the company only when it was guessed from a web page', async () => {
  // A vCard file at a QR code's link gives the name as a name: kept, as for a vCard in the code.
  let r = await post({ rawText: 'https://anilshah.example/card.vcf' });
  assert.equal(r.status, 200);
  assert.equal(r.body.crawled, true);
  assert.equal(r.body.sourceType, 'vcard_url');
  assert.equal(r.body.fields.contactName, 'Anil Shah');
  assert.equal(r.body.fields.companyName, 'Anil Shah');

  // A company page that repeats its own name where a person's would be: the name is left empty,
  // from a scanned link and from Fetch Info alike. The rest of the page is still used.
  for (const body of [{ rawText: 'https://acmepumps.example/' }, { rawText: 'acmepumps.example', purpose: 'website' }]) {
    r = await post(body);
    assert.equal(r.status, 200, body.rawText);
    assert.equal(r.body.crawled, true);
    assert.equal(r.body.fields.contactName, '', body.rawText);
    assert.equal(r.body.fields.companyName, 'Acme Pumps');
    assert.equal(r.body.fields.mobile, '+919812345678');
  }
});

test('SCANSEC04 a site the reader refuses or cannot finish is explained in plain words', async () => {
  // Private addresses are refused by the reader itself, typed into Fetch Info or in a QR code.
  let r = await post({ rawText: 'http://192.168.1.10/contact', purpose: 'website' });
  assert.equal(r.status, 200);
  assert.equal(r.body.crawled, false);
  assert.equal(r.body.crawlWarning, 'Could not read http://192.168.1.10/contact: this is not a public website, so it was not opened. Check the address, or type the details by hand.');
  r = await post({ rawText: 'http://169.254.169.254/latest/meta-data/' });
  assert.equal(r.status, 200);
  assert.equal(r.body.crawled, false);
  assert.equal(r.body.crawlWarning, 'Link found (http://169.254.169.254/latest/meta-data/), but this is not a public website, so it was not opened. Check the link with the visitor or enter their details by hand.');

  r = await post({ rawText: 'https://loops.example/' });
  assert.equal(r.body.crawlWarning, 'Link found (https://loops.example/), but the website keeps sending the reader on to other pages. Check the link with the visitor or enter their details by hand.');
  r = await post({ rawText: 'cutoff.example', purpose: 'website' });
  assert.equal(r.body.crawlWarning, 'Could not read cutoff.example: the website could not be opened. Check the address, or type the details by hand.');
});

test('SCANSEC05 a site that is down, slow or missing is explained in plain words, never in the browser\'s or the network\'s own', async () => {
  const OPENED = 'the website could not be opened';
  const SLOW = 'the website took too long to respond';
  const MISSING = 'this website does not exist (the address is not registered or is misspelled)';
  for (const [site, why] of [
    ['down.example', OPENED],
    ['tunnel.example', OPENED],
    ['badcert.example', OPENED],
    ['refused.example', OPENED],
    ['reset.example', OPENED],
    ['gone.example', MISSING],
    ['slow.example', SLOW],
    ['slow2.example', SLOW],
    ['stuck.example', SLOW],
    ['odd.example', 'the website could not be read'],
  ]) {
    const r = await post({ rawText: site, purpose: 'website' });
    assert.equal(r.status, 200, site);
    assert.equal(r.body.crawled, false, site);
    assert.equal(r.body.crawlWarning, `Could not read ${site}: ${why}. Check the address, or type the details by hand.`);
    assert.doesNotMatch(r.body.crawlWarning, /page\.goto|net::|ERR_|Call log|navigating|ECONN|ETIMEDOUT|Timeout \d|undefined|urlCrawler/, site);
  }
  // The same from a scanned link, with the wording for a QR code.
  const r = await post({ rawText: 'http://down.example/' });
  assert.equal(r.body.crawlWarning, 'Link found (http://down.example/), but the website could not be opened. Check the link with the visitor or enter their details by hand.');
});

test('SCANSEC06 when the stall\'s internet is down or the name lookup fails for now, the visitor\'s site is not called missing', async () => {
  const NO_CONNECTION = 'the website could not be reached just now (check the internet connection and try again)';
  const MISSING = 'this website does not exist (the address is not registered or is misspelled)';
  for (const [site, why] of [
    // The real reader, on a name whose lookup fails with EAI_AGAIN (its www. and http:// spellings too).
    ['flaky-dns.test', NO_CONNECTION],
    // The browser's and the network's words for the same.
    ['offline.example', NO_CONNECTION],
    ['wifi-switch.example', NO_CONNECTION],
    ['dns-down.example', NO_CONNECTION],
    ['asleep.example', NO_CONNECTION],
    ['no-route.example', NO_CONNECTION],
    // A name that is not registered still says so: the reader's ENOTFOUND, the browser's NAME_NOT_RESOLVED.
    ['gone-dns.test', MISSING],
    ['gone.example', MISSING],
  ]) {
    const r = await post({ rawText: site, purpose: 'website' });
    assert.equal(r.status, 200, site);
    assert.equal(r.body.crawled, false, site);
    assert.equal(r.body.crawlWarning, `Could not read ${site}: ${why}. Check the address, or type the details by hand.`);
    assert.doesNotMatch(r.body.crawlWarning, /EAI_|ENOTFOUND|ENETUNREACH|getaddrinfo|net::|ERR_|Call log/, site);
  }
  // A scanned link gets the QR wording.
  const r = await post({ rawText: 'https://flaky-dns.test/' });
  assert.equal(r.body.crawled, false);
  assert.equal(r.body.crawlWarning, `Link found (https://flaky-dns.test/), but ${NO_CONNECTION}. Check the link with the visitor or enter their details by hand.`);
});

test('SCANSEC07 a domain that shows only nginx\'s or Apache\'s own page is said to have no content yet', async () => {
  const pages = {
    'nginx-default.test': '<!DOCTYPE html>\n<html>\n<head>\n<title>Welcome to nginx!</title>\n</head>\n<body>\n<h1>Welcome to nginx!</h1>\n'
      + '<p>If you see this page, the nginx web server is successfully installed and\nworking. Further configuration is required.</p>\n'
      + '<p><em>Thank you for using nginx.</em></p>\n</body>\n</html>\n',
    'apache-default.test': '<html><body><h1>It works!</h1></body></html>\n',
  };
  // One stand-in server for both names: the home page is the server's own, anything else is not found.
  const http = require('node:http');
  const server = http.createServer((req, res) => {
    const body = req.url === '/' ? pages[String(req.headers.host).split(':')[0]] : '';
    res.writeHead(body ? 200 : 404, { 'Content-Type': 'text/html' });
    res.end(body || '<html><body><h1>404 Not Found</h1></body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const EMPTY = 'the website has no content yet (it shows a parked or placeholder page)';
  try {
    for (const name of Object.keys(pages)) {
      const link = `http://${name}:${port}/`;
      let r = await post({ rawText: link });
      assert.equal(r.status, 200, name);
      assert.equal(r.body.crawled, false, `${name}: not read as a company with blank details`);
      assert.equal(r.body.crawlWarning, `Link found (${link}), but ${EMPTY}. Check the link with the visitor or enter their details by hand.`);
      r = await post({ rawText: link, purpose: 'website' });
      assert.equal(r.body.crawled, false, name);
      assert.equal(r.body.crawlWarning, `Could not read ${link}: ${EMPTY}. Check the address, or type the details by hand.`);
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('SCANSEC08 a link to a page the site says is missing, or that answers with no real status, is said so; a site whose own pages have the details is still read', async () => {
  const http = require('node:http');
  const net = require('node:net');
  // missing-page.test: every page is "not found" (plain text or HTML, no details anywhere).
  // contacts-home.test: the old link is "not found", but the home page has the details.
  const server = http.createServer((req, res) => {
    const host = String(req.headers.host).split(':')[0];
    if (host === 'contacts-home.test' && req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><head><title>Acme Pumps</title></head><body><h1>Acme Pumps</h1><p>Call +91 98250 12345 or write to sales@acmepumps.example</p></body></html>');
      return;
    }
    if (req.url.startsWith('/text')) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('nope'); return; }
    res.writeHead(404, { 'Content-Type': 'text/html' });
    res.end('<html><head><title>Page not found</title></head><body><h1>404 Not Found</h1></body></html>');
  });
  // odd-status.test: answers "HTTP/1.1 000 OK", which is no real status.
  const odd = net.createServer((sock) => {
    sock.once('data', () => sock.end('HTTP/1.1 000 OK\r\nContent-Type: text/html\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi'));
    sock.on('error', () => {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => odd.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const oddPort = odd.address().port;
  const NOT_FOUND = 'this page was not found on the website (the link may be old or mistyped)';
  try {
    for (const path of ['/text/old-offer', '/old-offer']) {
      const link = `http://missing-page.test:${port}${path}`;
      let r = await post({ rawText: link });
      assert.equal(r.status, 200, path);
      assert.equal(r.body.crawled, false, `${path}: not read as a company with blank details`);
      assert.equal(r.body.crawlWarning, `Link found (${link}), but ${NOT_FOUND}. Check the link with the visitor or enter their details by hand.`);
      r = await post({ rawText: link, purpose: 'website' });
      assert.equal(r.body.crawled, false, path);
      assert.equal(r.body.crawlWarning, `Could not read ${link}: ${NOT_FOUND}. Check the address, or type the details by hand.`);
    }
    // An old link on a site that has its details on the home page: read from there, no warning.
    const r = await post({ rawText: `http://contacts-home.test:${port}/old-offer` });
    assert.equal(r.body.crawled, true, JSON.stringify(r.body.crawlWarning));
    assert.equal(r.body.crawlWarning, '');
    assert.match(String(r.body.fields.mobile || ''), /98250\s?12345/);
    assert.equal(r.body.fields.email, 'sales@acmepumps.example');
    // No real status: not a read.
    const link = `http://odd-status.test:${oddPort}/`;
    const o = await post({ rawText: link });
    assert.equal(o.body.crawled, false);
    assert.equal(o.body.crawlWarning, `Link found (${link}), but the website could not be read. Check the link with the visitor or enter their details by hand.`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => odd.close(resolve));
  }
});
