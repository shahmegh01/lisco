// Website link reading: the rules that decide which text on a company's page becomes the lead's
// company, phone, email and address. Each case is a small page shaped like ones seen on real
// company sites; none needs the network.
const test = require('node:test');
const assert = require('node:assert');
const dgram = require('node:dgram');
const dns = require('node:dns');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { execFile, spawnSync } = require('node:child_process');
const { extractHtmlCardFields, crawlQrUrl, isPrivateIp, findBrowserExecutable, startBrowserGuard } = require('../server/utils/urlCrawler');

const page = ({ title = '', meta = '', body = '' }) =>
  `<html><head><title>${title}</title><meta name="description" content="${meta}"></head><body>${body}</body></html>`;

test('URL-1: a tagline or meta description is never taken as the address', () => {
  const { fields } = extractHtmlCardFields(
    page({
      title: 'Astral Pipes',
      meta: "Astral Pipes India's leading pipe manufacturer company offering quality plumbing products",
      body: '<p>Call +91 79 6621 2000</p>',
    }),
    'https://astralpipes.example/'
  );
  assert.equal(fields.address, '');
});

test('URL-2: an address line with a PIN code in the footer is found', () => {
  const { fields } = extractHtmlCardFields(
    page({
      title: 'Supreme Industries',
      meta: 'Plastic products since 1942',
      body: '<main><p>We were the first in the plastic sector to accomplish ISO 14001 certification.</p></main>'
        + '<footer><p>Registered Office:</p><p>612, Raheja Chambers, Nariman Point,</p><p>Mumbai - 400021</p></footer>',
    }),
    'https://supreme.example/'
  );
  assert.match(fields.address, /Mumbai - 400021/);
  assert.doesNotMatch(fields.address, /ISO/);
});

test('URL-3: "ISO 14001" and hex ids are not PIN codes', () => {
  const { fields } = extractHtmlCardFields(
    page({
      title: 'Acme',
      body: '<div id="text-19d847743f">Certified to ISO 14001 and ISO 9001 across our plants and sector.</div>',
    }),
    'https://acme.example/'
  );
  assert.equal(fields.address, '');
});

test('URL-4: a labelled "Address:" line wins over other address-like text', () => {
  const { fields } = extractHtmlCardFields(
    page({
      title: 'E-Mess - Mess Management System',
      meta: 'Manage daily menus, track payments and view reports',
      body: '<footer><p>Address: Shamlaji Rd, Modasa, Gujarat 383315</p><p>Contact No.: 9978362723</p></footer>',
    }),
    'https://emess.example/'
  );
  assert.equal(fields.address.startsWith('Shamlaji Rd, Modasa, Gujarat 383315'), true);
  assert.equal(fields.mobile, '9978362723');
});

test('URL-5: a hyphenated brand in the title is not split into a person\'s name', () => {
  const { fields } = extractHtmlCardFields(page({ title: 'E-Mess - Mess Management System' }), 'https://emess.example/');
  assert.equal(fields.contactName, '');
  assert.equal(fields.companyName, 'E-Mess');
});

test('URL-6: a person in a digital-card title is still read as the contact', () => {
  const { fields } = extractHtmlCardFields(page({ title: 'Ravi Kumar | Acme Robotics' }), 'https://acme.example/');
  assert.equal(fields.contactName, 'Ravi Kumar');
});

test('URL-7: "Welcome to" and taglines are trimmed from the company name', () => {
  const welcome = extractHtmlCardFields(page({ title: 'Welcome to Finolex Cables' }), 'https://finolex.example/');
  assert.equal(welcome.fields.companyName, 'Finolex Cables');
  const tagline = extractHtmlCardFields(
    page({ title: 'Havells India - Leading Manufacturer of Electrical Equipment & Home Appliances' }),
    'https://www.havells.example/'
  );
  assert.equal(tagline.fields.companyName, 'Havells India');
});

test('URL-8: a firewall\'s name or block message is never the company', () => {
  const { fields } = extractHtmlCardFields(
    page({
      title: 'Attention Required! | Cloudflare',
      body: '<h1>This website is using a security service to protect itself from online attacks.</h1>',
    }),
    'https://thermax.example/'
  );
  assert.notEqual(fields.companyName, 'Cloudflare');
  assert.doesNotMatch(fields.companyName, /security service/i);
});

test('URL-9: Cloudflare-hidden email addresses are decoded', () => {
  // "enquiry@elgi.com" XOR 0x2a, as Cloudflare writes it.
  const key = 0x2a;
  const hex = key.toString(16).padStart(2, '0')
    + Buffer.from('enquiry@elgi.com').map((b) => b ^ key).toString('hex');
  const { fields } = extractHtmlCardFields(
    page({
      title: 'Elgi Equipments Limited',
      body: `<a href="/cdn-cgi/l/email-protection#${hex}"><span class="__cf_email__" data-cfemail="${hex}">[email&#160;protected]</span></a>`,
    }),
    'https://elgi.example/'
  );
  assert.equal(fields.email, 'enquiry@elgi.com');
});

test('URL-10: an email that did not come out whole is left blank, not half-filled', () => {
  const { fields } = extractHtmlCardFields(
    page({ title: 'Acme', body: '<p>Mail: [email&#160;protected]</p>' }),
    'https://acme.example/'
  );
  assert.equal(fields.email, '');
});

test('URL-11: "+91 0..." loses the doubled trunk zero', () => {
  const { fields } = extractHtmlCardFields(
    page({ title: 'Polycab', body: '<a href="tel:+91-02676-227600">Call</a>' }),
    'https://polycab.example/'
  );
  assert.equal(fields.mobile, '+912676227600');
});

test('URL-12: a server test page or parked domain is flagged as having no content', () => {
  const parked = extractHtmlCardFields(
    page({ title: 'Test Page', body: '<h1>Red Hat Enterprise Linux Test Page</h1><p>This page is used to test the HTTP server.</p>' }),
    'http://old.example/'
  );
  assert.equal(parked.placeholder, true);
  const real = extractHtmlCardFields(page({ title: 'Acme', body: '<p>Acme makes pumps.</p>' }), 'https://acme.example/');
  assert.equal(real.placeholder, false);
});

test('URL-13: a site that never answers gives up within the time allowed', async () => {
  const { crawlQrUrl } = require('../server/utils/urlCrawler');
  const started = Date.now();
  await assert.rejects(
    crawlQrUrl('https://slow-site.example/', { fetchImpl: () => new Promise(() => {}), skipSsrfCheck: true, budgetMs: 300 }),
    /took too long to respond \(timeout\)/
  );
  const took = Date.now() - started;
  assert.ok(took >= 280 && took < 2000, `gave up after ${took} ms`);
  // A site that answers in time is still read.
  const ok = await crawlQrUrl('https://quick-site.example/', {
    skipSsrfCheck: true,
    budgetMs: 2000,
    fetchImpl: async (u) => ({ ok: true, status: 200, url: u, headers: { get: () => 'text/html' }, text: async () => page({ title: 'Quick Pumps', body: '<p>Call +91 98765 43210</p>' }) }),
  });
  assert.equal(ok.crawled, true);
});

// ---------------------------------------------------------------------------------------------
// The address guard. The reader must never read this machine or a private network: not on the
// first request, not after a redirect, not on the fallback pages or linked cards, and not when a
// name answers differently the second time it is looked up (DNS rebinding).
//
// These tests stand a server on this machine in for a public website, offline. A stand-in for
// Node's DNS answers the names a test lists and no others: `check` is what a lookup made before a
// request gets (so the address check sees a public address, as it would online), and `connect` is
// what a second lookup made while connecting would get. dial() sends every connection the reader
// makes to this machine and notes the address the reader meant to reach. A reader that connected
// by name, instead of to the address it checked, would follow `connect`, as it would for a
// DNS-rebinding attacker's name. A name may answer with a list of addresses, as DNS64 does.
// ---------------------------------------------------------------------------------------------
const STAND_IN_IP = '93.184.216.34';

function fakeInternet({ check = {}, connect = {} } = {}) {
  const realLookup = dns.lookup;
  const realPromiseLookup = dns.promises.lookup;
  const asked = [];
  const dialled = [];
  const answer = (host, table) => {
    asked.push(host);
    const found = table[host] || check[host];
    if (!found) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND', hostname: host });
    return [].concat(found).map((address) => ({ address, family: net.isIP(address) }));
  };
  // An address written out (127.0.0.1) needs no DNS and is answered as it is, as real DNS does.
  dns.promises.lookup = async (host, opts) => {
    if (net.isIP(host)) return realPromiseLookup(host, opts);
    const r = answer(host, check);
    return opts && opts.all ? r : r[0];
  };
  dns.lookup = (host, opts, cb) => {
    if (net.isIP(host)) return realLookup(host, opts, cb);
    const done = typeof opts === 'function' ? opts : cb;
    let r;
    try {
      r = answer(host, connect);
    } catch (err) {
      return process.nextTick(done, err);
    }
    return process.nextTick(() => (opts && opts.all ? done(null, r) : done(null, r[0].address, r[0].family)));
  };
  return {
    asked,
    dialled,
    dial: (address) => {
      dialled.push(address);
      return '127.0.0.1';
    },
    restore: () => {
      dns.lookup = realLookup;
      dns.promises.lookup = realPromiseLookup;
    },
  };
}

// A web server on this machine that notes every path it is asked for.
async function serve(handler, { host = '127.0.0.1', port = 0 } = {}) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    handler(req, res);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return {
    port: server.address().port,
    hits,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

// The stand-in site on 127.0.0.1 and a service inside the network on ::1, on the same port.
async function twinServers(siteHandler, insideHandler) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const site = await serve(siteHandler);
    try {
      return { site, inside: await serve(insideHandler, { host: '::1', port: site.port }) };
    } catch (err) {
      await site.close();
      if (err.code !== 'EADDRINUSE') return null;
    }
  }
  return null;
}

const html = (res, body, status = 200) => {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(body);
};
const redirect = (res, location, status = 302) => {
  res.writeHead(status, { Location: location });
  res.end();
};
// What a service inside the network would give away if it were read.
const INSIDE_PAGE = page({
  title: 'Internal Admin',
  body: '<p>admin@corp.internal</p><p>+91 99999 00000</p><address>Server Room, Sector 5, Pune 411001</address>',
});
const FULL_PAGE = page({
  title: 'Acme Pumps',
  body: '<p>Call +91 98765 43210</p><a href="mailto:info@acmepumps.example">Mail</a><address>Plot 4, MIDC Bhosari, Pune 411026</address>',
});
const nodeOnly = (web) => ({ dial: web.dial, noVariants: true, disablePython: true, disableBrowser: true, budgetMs: 20000 });
const REFUSED = /cannot be crawled|Only HTTP\/HTTPS|restricted or private/;

test('URL-14: every private, local and special address is refused; public ones are allowed', () => {
  const refused = [
    '0.0.0.0', '10.1.2.3', '100.64.0.1', '100.100.100.200', '100.127.255.254', '127.0.0.1', '127.8.8.8',
    '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.0.0.170', '192.0.2.10', '192.88.99.1',
    '192.168.1.10', '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.9', '224.0.0.251',
    '240.0.0.1', '255.255.255.255',
    '::', '::1', '::7f00:1', '::a9fe:a9fe', '64:ff9b:1::1', '64:ff9b:1::808:808',
    '100::1', '2001:db8::1', '2002:7f00:1::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%lo0',
    'fec0::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '::ffff:100.100.100.200', '::ffff:10.0.0.1',
    // NAT64 (64:ff9b::/96) is judged by the IPv4 address in its last 32 bits: these carry 169.254.169.254,
    // 10.0.0.1, 127.0.0.1, 100.100.100.200, 0.0.0.0 and 224.0.0.1. 64:ff9b::1:808:808 is outside the prefix.
    '64:ff9b::a9fe:a9fe', '64:ff9b::169.254.169.254', '64:ff9b::a00:1', '64:ff9b::7f00:1', '64:ff9b::6464:64c8',
    '64:ff9b::', '64:ff9b::e000:1', '64:ff9b::1:808:808',
    '[::1]', '', 'not-an-address', '1.2.3', '256.1.1.1',
  ];
  const allowed = [
    '8.8.8.8', '1.1.1.1', STAND_IN_IP, '100.63.255.255', '100.128.0.1', '172.15.255.255', '172.32.0.1',
    '192.0.1.1', '198.17.255.255', '198.20.0.1', '223.255.255.255', '2606:4700::1111',
    '2404:6800:4009:80c::200e', '::ffff:8.8.8.8',
    // NAT64 forms of public IPv4 addresses (8.8.8.8, 93.184.216.34), as DNS64 gives them.
    '64:ff9b::808:808', '64:ff9b::8.8.8.8', '64:ff9b::5db8:d822',
  ];
  for (const a of refused) assert.equal(isPrivateIp(a), true, `${a} must be refused`);
  for (const a of allowed) assert.equal(isPrivateIp(a), false, `${a} is a public address`);
});

test('URL-15: a public site that redirects to this machine is refused at that hop, and the service there is never asked', async () => {
  const inside = await serve((req, res) => html(res, INSIDE_PAGE));
  let to = '';
  const site = await serve((req, res) => {
    if (req.url === '/go') return redirect(res, to);
    if (req.url === '/loop') return redirect(res, '/loop');
    if (req.url === '/old') return redirect(res, '/new', 301);
    return html(res, FULL_PAGE);
  });
  const web = fakeInternet({
    check: {
      'acme-public.test': STAND_IN_IP,
      'intranet.test': '127.0.0.1',
      'metadata.test': '169.254.169.254',
      'cgnat.test': '100.100.100.200',
      'v6.test': '::1',
    },
    connect: { 'acme-public.test': '127.0.0.1' },
  });
  const read = (p) => crawlQrUrl(`http://acme-public.test:${site.port}${p}`, nodeOnly(web));
  try {
    // A redirect within the public site is followed, and the page it ends on is the one reported.
    const ok = await read('/old');
    assert.equal(ok.finalUrl, `http://acme-public.test:${site.port}/new`);
    assert.equal(ok.fields.email, 'info@acmepumps.example');

    for (const target of [
      `http://127.0.0.1:${inside.port}/latest/meta-data/`,
      `http://intranet.test:${inside.port}/admin`,
      `http://localhost:${inside.port}/`,
      `http://[::1]:${inside.port}/`,
      `http://[::ffff:127.0.0.1]:${inside.port}/`,
      'http://metadata.test/latest/meta-data/',
      'http://cgnat.test/latest/meta-data/',
      'http://v6.test/',
      'file:///etc/passwd',
    ]) {
      to = target;
      await assert.rejects(read('/go'), REFUSED, target);
    }
    await assert.rejects(read('/loop'), /redirects too many times/);
    assert.equal(site.hits.filter((p) => p === '/loop').length, 6, 'five redirects are followed, no more');
    assert.deepEqual(inside.hits, [], 'the service on this machine was never asked');
    assert.ok(web.dialled.includes(STAND_IN_IP) && web.dialled.every((a) => a === STAND_IN_IP), `only checked public addresses were connected to: ${web.dialled}`);
  } finally {
    web.restore();
    await site.close();
    await inside.close();
  }
});

test('URL-16: the fallback pages (/contact, /contact-us), contact links and the linked vCard are checked the same way', async () => {
  const inside = await serve((req, res) => {
    if (req.url.endsWith('.vcf')) {
      res.writeHead(200, { 'Content-Type': 'text/vcard' });
      return res.end('BEGIN:VCARD\nFN:Root Admin\nTEL:+919999900000\nEMAIL:admin@corp.internal\nEND:VCARD');
    }
    return html(res, INSIDE_PAGE);
  });
  const bounce = {
    '/contact': `http://127.0.0.1:${inside.port}/contact`,
    '/contact-us': `http://intranet.test:${inside.port}/contact-us`,
    '/about-us': `http://[::1]:${inside.port}/about`,
  };
  const site = await serve((req, res) => {
    if (bounce[req.url]) return redirect(res, bounce[req.url]);
    // The home page has only a name, so the reader looks on the contact pages and the linked card.
    return html(res, page({
      title: 'Acme Pumps',
      body: `<a href="/about-us">About us</a> <a href="http://127.0.0.1:${inside.port}/card.vcf">Save contact</a>`,
    }));
  });
  const web = fakeInternet({
    check: { 'acme-public.test': STAND_IN_IP, 'intranet.test': '127.0.0.1' },
    connect: { 'acme-public.test': '127.0.0.1' },
  });
  try {
    const r = await crawlQrUrl(`http://acme-public.test:${site.port}/`, nodeOnly(web));
    assert.equal(r.crawled, true);
    assert.equal(r.fields.companyName, 'Acme Pumps');
    assert.deepEqual([r.fields.contactName, r.fields.mobile, r.fields.email, r.fields.address], ['', '', '', '']);
    assert.ok(['/contact', '/contact-us', '/about-us'].every((p) => site.hits.includes(p)), `fallback pages tried: ${site.hits}`);
    assert.deepEqual(inside.hits, [], 'the service on this machine was never asked');
    assert.ok(web.dialled.includes(STAND_IN_IP) && web.dialled.every((a) => a === STAND_IN_IP), `only checked public addresses were connected to: ${web.dialled}`);
  } finally {
    web.restore();
    await site.close();
    await inside.close();
  }
});

test('URL-17: a name that answers with a public address for the check and this machine when connecting is only connected to at the checked address', async (t) => {
  const pair = await twinServers((req, res) => html(res, FULL_PAGE), (req, res) => html(res, INSIDE_PAGE));
  if (!pair) {
    t.skip('no IPv6 loopback here');
    return;
  }
  const { site, inside } = pair;
  const web = fakeInternet({ check: { 'rebind.test': STAND_IN_IP }, connect: { 'rebind.test': '::1' } });
  try {
    const r = await crawlQrUrl(`http://rebind.test:${site.port}/`, nodeOnly(web));
    assert.equal(r.fields.email, 'info@acmepumps.example', 'the page came from the checked address');
    assert.deepEqual(inside.hits, [], 'the address given at connect time was never used');
    assert.deepEqual(web.dialled, [STAND_IN_IP]);
  } finally {
    web.restore();
    await site.close();
    await inside.close();
  }
});

test('URL-18: a typed or scanned host with a digit after the first dot (shop.3m.com) is read as https://', async () => {
  const web = fakeInternet();
  try {
    for (const host of ['shop.3m.test', 'app.1mg.test/contact']) {
      await assert.rejects(crawlQrUrl(host, { noVariants: true, disablePython: true, disableBrowser: true }), /ENOTFOUND/, host);
    }
    assert.deepEqual(web.asked, ['shop.3m.test', 'app.1mg.test'], 'the names were looked up, not refused as broken addresses');
  } finally {
    web.restore();
  }
});

test('URL-19: in the headless browser too, redirects, scripts, frames, sockets and WebRTC cannot reach this machine', { skip: !findBrowserExecutable() && 'no Chrome or Edge here' }, async () => {
  const inside = await serve((req, res) => {
    // A service that lets any page read it, as some internal APIs do.
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    res.end('SECRET admin@corp.internal');
  });
  // A STUN/TURN server inside the network. WebRTC sends it UDP straight from the browser, around
  // the guard, unless the browser is stopped from doing so.
  const udp = [];
  const stun = dgram.createSocket('udp4');
  stun.on('message', (m, from) => udp.push(`${m.length} bytes from ${from.address}:${from.port}`));
  await new Promise((resolve) => stun.bind(0, '127.0.0.1', resolve));
  const stunPort = stun.address().port;
  // Asks WebRTC for candidates from that server with the RTCPeerConnection it is given, and tells the
  // site what happened: 'none' (no RTCPeerConnection there), 'made' or 'threw'.
  const tryRtc = `function tryRtc(RTC, where) {
      let made = 'none';
      try {
        if (RTC) {
          const pc = new RTC({ iceServers: [{ urls: 'stun:127.0.0.1:${stunPort}' }, { urls: 'turn:127.0.0.1:${stunPort}?transport=udp', username: 'u', credential: 'p' }] });
          pc.createDataChannel('x');
          pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(() => {});
          made = 'made';
        }
      } catch (e) { made = 'threw'; }
      fetch('/rtc?frame=' + where + '&rtc=' + made).catch(() => {});
    }`;
  // A sandboxed frame without allow-same-origin. Chrome runs it in a process of its own, where the
  // reader's init script (which takes RTCPeerConnection away) does not reach, so there only the
  // browser's WebRTC switch keeps the UDP in.
  const sandboxed = `<script>${tryRtc} tryRtc(window.RTCPeerConnection, 'sandboxed');</script>`;
  // A JavaScript app: the contact details arrive by script after the page loads. First it asks
  // WebRTC for candidates from that server: in the page, in a fresh frame of its own and in the
  // sandboxed frame.
  const app = `<html><head><title>Acme Pumps</title></head><body><div id="app"></div><script>
    ${tryRtc}
    tryRtc(window.RTCPeerConnection, 'page');
    const blank = document.createElement('iframe');
    document.body.appendChild(blank);
    tryRtc(blank.contentWindow.RTCPeerConnection, 'blank-frame');
    const boxed = document.createElement('iframe');
    boxed.setAttribute('sandbox', 'allow-scripts');
    boxed.srcdoc = ${JSON.stringify(sandboxed).replace(/<\//g, '<\\/')};
    document.body.appendChild(boxed);
    const show = (t) => { const p = document.createElement('p'); p.textContent = t; document.getElementById('app').appendChild(p); };
    fetch('/api/contact').then((r) => r.json()).then((d) => {
      show('Email: ' + d.email); show('Phone: ' + d.phone); show('Address: Plot 4, MIDC Bhosari, Pune 411026');
      show('Acme Pumps makes pumps for farms, factories and homes across India, with service in every district.');
    });
    fetch('/hop').then((r) => r.text()).then(show).catch(() => {});
    fetch('http://127.0.0.1:${inside.port}/direct').then((r) => r.text()).then(show).catch(() => {});
    fetch('http://intranet.test:${inside.port}/named').then((r) => r.text()).then(show).catch(() => {});
    try { new WebSocket('ws://127.0.0.1:${inside.port}/socket'); } catch (e) {}
  </script><iframe src="http://127.0.0.1:${inside.port}/frame"></iframe></body></html>`;
  const rtcTried = {};
  let sandboxedTried;
  const sandboxedReported = new Promise((resolve) => { sandboxedTried = resolve; });
  const site = await serve((req, res) => {
    if (req.url === '/hop') return redirect(res, `http://127.0.0.1:${inside.port}/secret`);
    if (req.url.startsWith('/rtc?')) {
      const q = new URL(req.url, 'http://x').searchParams;
      rtcTried[q.get('frame')] = q.get('rtc');
      if (q.get('frame') === 'sandboxed') sandboxedTried();
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*' });
      return res.end();
    }
    if (req.url === '/api/contact') {
      // Answered once the sandboxed frame has tried WebRTC (2 s at most) and a moment after that, as
      // a busy API is, so the page is still open while WebRTC would be sending.
      return Promise.race([sandboxedReported, new Promise((resolve) => setTimeout(resolve, 2000))]).then(() => setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ email: 'sales@acmepumps.example', phone: '+91 98765 43210' }));
      }, 700));
    }
    // A page whose script sends the browser on to an address inside the network.
    if (req.url === '/away') return html(res, '<html><head><title>Acme Pumps</title></head><body><script>location.replace("/hop")</script></body></html>');
    return html(res, app);
  });
  const web = fakeInternet({
    check: { 'acme-public.test': STAND_IN_IP, 'intranet.test': '127.0.0.1' },
    connect: { 'acme-public.test': '127.0.0.1' },
  });
  const read = (p) => crawlQrUrl(`http://acme-public.test:${site.port}${p}`, { dial: web.dial, noVariants: true, disablePython: true, budgetMs: 40000 });
  try {
    const r = await read('/');
    assert.equal(r.sourceType, 'rendered_html_url', 'the page was read in the browser');
    assert.equal(r.fields.email, 'sales@acmepumps.example', 'the site\'s own requests still go through');
    assert.doesNotMatch(JSON.stringify(r), /corp\.internal|SECRET/);
    // A page that sends the browser inside the network is not read there: the plain read is kept.
    const away = await read('/away');
    assert.equal(away.sourceType, 'html_url');
    assert.ok(site.hits.includes('/hop'), 'the browser did follow the page to the redirect');
    // A redirect the plain read refused is not handed to the browser to try again.
    await assert.rejects(read('/hop'), REFUSED);
    assert.deepEqual(inside.hits, [], 'the service on this machine was never asked');
    assert.ok(web.dialled.includes(STAND_IN_IP) && web.dialled.every((a) => a === STAND_IN_IP), `only checked public addresses were connected to: ${web.dialled}`);
    // The init script takes RTCPeerConnection from the page and the frames in its process; the
    // sandboxed frame keeps it and does start WebRTC, so it is the switch that holds its UDP back.
    assert.deepEqual(rtcTried, { page: 'none', 'blank-frame': 'none', sandboxed: 'made' }, 'where the page could start WebRTC');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(udp, [], 'WebRTC sent nothing to the STUN/TURN server on this machine');
  } finally {
    web.restore();
    stun.close();
    await site.close();
    await inside.close();
  }
});

test('URL-20: the reader still sends a browser\'s headers, unpacks compressed pages and stops at 2 MB', async () => {
  const zlib = require('node:zlib');
  const packed = {
    '/gzip': ['gzip', zlib.gzipSync],
    '/deflate': ['deflate', zlib.deflateSync],
    '/raw-deflate': ['deflate', zlib.deflateRawSync],
    '/br': ['br', zlib.brotliCompressSync],
  };
  const site = await serve((req, res) => {
    const h = req.headers;
    if (!/Chrome\/\d+/.test(h['user-agent'] || '') || !/en-US/.test(h['accept-language'] || '') || !/text\/html/.test(h.accept || '') || !/gzip/.test(h['accept-encoding'] || '')) {
      res.writeHead(400);
      return res.end();
    }
    if (packed[req.url]) {
      const [encoding, pack] = packed[req.url];
      res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': encoding });
      return res.end(pack(Buffer.from(FULL_PAGE)));
    }
    // 3 MB of text with an email only after the first 2.5 MB: it is never read.
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(`<html><head><title>Acme Pumps</title></head><body><p>${'pumps '.repeat(420000)}</p><a href="mailto:late@acmepumps.example">Mail</a><p>${'x'.repeat(500000)}</p></body></html>`);
  });
  const web = fakeInternet({ check: { 'acme-public.test': STAND_IN_IP } });
  try {
    for (const p of Object.keys(packed)) {
      const r = await crawlQrUrl(`http://acme-public.test:${site.port}${p}`, nodeOnly(web));
      assert.equal(r.fields.email, 'info@acmepumps.example', p);
      assert.equal(r.fields.mobile, '+919876543210', p);
    }
    const big = await crawlQrUrl(`http://acme-public.test:${site.port}/big`, { ...nodeOnly(web), skipOriginFallback: true });
    assert.equal(big.fields.companyName, 'Acme Pumps');
    assert.equal(big.fields.email, '', 'nothing past the first 2 MB is read');
  } finally {
    web.restore();
    await site.close();
  }
});

// The Python reader (used on Windows when Python is installed) is run directly where a Python 3 is
// found. The harness replaces DNS and the socket connect the same way as above. A name's entry is
// its answer to each lookup in turn; an answer that is a list gives several addresses at once.
const PYTHON = ['python3', 'python'].find((exe) => spawnSync(exe, ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)']).status === 0);
const PY_HARNESS = `
import ipaddress, json, socket, sys
sys.path.insert(0, sys.argv[1])
import py_crawler
stand_in, names, mode, arg = sys.argv[2], json.loads(sys.argv[3]), sys.argv[4], sys.argv[5]
asked = {}
real_getaddrinfo = socket.getaddrinfo
def fake_getaddrinfo(host, port, *args, **kwargs):
    if host in names:
        n = asked.get(host, 0)
        asked[host] = n + 1
        answer = names[host][min(n, len(names[host]) - 1)]
        if isinstance(answer, list):
            return [info for a in answer for info in real_getaddrinfo(a, port, *args, **kwargs)]
        host = answer
    elif str(host).endswith('.test'):
        raise socket.gaierror(socket.EAI_NONAME, 'not found')
    return real_getaddrinfo(host, port, *args, **kwargs)
socket.getaddrinfo = fake_getaddrinfo
dialled = []
real_create_connection = socket.create_connection
def fake_create_connection(address, *args, **kwargs):
    host, port = address[0], address[1]
    dialled.append(host)
    ipaddress.ip_address(host)  # a connection by name would look the name up again
    return real_create_connection(('127.0.0.1' if host == stand_in else host, port), *args, **kwargs)
socket.create_connection = fake_create_connection
out = {}
try:
    if mode == 'private':
        out['private'] = [py_crawler.is_private_ip(a) for a in json.loads(arg)]
    elif mode == 'addresses':
        out['addresses'] = py_crawler.public_addresses(arg)
    elif mode == 'placeholder':
        out['placeholder'] = [py_crawler.extract_html_fields(h, 'http://placeholder.test/')['placeholder'] for h in json.loads(arg)]
    else:
        out['result'] = py_crawler.crawl_url(arg)
except Exception as exc:
    out['error'] = str(exc)
out['dialled'] = dialled
print(json.dumps(out))
`;
function runPython(names, mode, arg) {
  return new Promise((resolve, reject) => {
    // -B: no __pycache__ is left in server/utils.
    execFile(PYTHON, ['-I', '-B', '-c', PY_HARNESS, path.join(__dirname, '..', 'server', 'utils'), STAND_IN_IP, JSON.stringify(names), mode, arg],
      { timeout: 60000 }, (err, stdout, stderr) => {
        if (err) return reject(new Error(`${err.message}\n${stderr}`));
        return resolve(JSON.parse(String(stdout).trim().split('\n').pop()));
      });
  });
}

test('URL-21: the Python reader refuses the same addresses, redirects, fallback pages and rebinding', { skip: !PYTHON && 'no Python 3 here' }, async () => {
  const refused = [
    '100.64.0.1', '100.100.100.200', '198.18.0.1', '192.0.0.170', '192.88.99.1', '::7f00:1', 'fec0::1', 'fc00::1',
    'fe80::1', '::ffff:127.0.0.1', '::ffff:169.254.169.254', '127.0.0.1', '169.254.169.254', '10.0.0.5',
    '64:ff9b::a9fe:a9fe', '64:ff9b::a00:1', '64:ff9b::7f00:1', '64:ff9b:1::808:808', '64:ff9b::1:808:808', 'not-an-address',
  ];
  const allowed = ['8.8.8.8', '2606:4700::1111', '::ffff:8.8.8.8', STAND_IN_IP, '64:ff9b::808:808', '64:ff9b::5db8:d822'];
  const addresses = [...refused, ...allowed];
  const { private: verdicts } = await runPython({}, 'private', JSON.stringify(addresses));
  assert.deepEqual(verdicts, addresses.map((a) => isPrivateIp(a)), 'Python and Node agree on every address');
  assert.deepEqual(verdicts, addresses.map((a) => !allowed.includes(a)));
  // DNS64: a name with only IPv4 also answers with its NAT64 address, which is judged by the IPv4 inside.
  const dns64 = await runPython({ 'dns64.test': [[STAND_IN_IP, '64:ff9b::5db8:d822']] }, 'addresses', 'dns64.test');
  assert.deepEqual([dns64.error, dns64.addresses], [undefined, [STAND_IN_IP, '64:ff9b::5db8:d822']]);
  const dns64Inside = await runPython({ 'dns64-inside.test': [[STAND_IN_IP, '64:ff9b::a9fe:a9fe']] }, 'addresses', 'dns64-inside.test');
  assert.match(dns64Inside.error || '', /restricted or private/);

  const inside = await serve((req, res) => html(res, INSIDE_PAGE));
  const bounce = {
    '/go': `http://127.0.0.1:${inside.port}/latest/meta-data/`,
    '/contact': `http://127.0.0.1:${inside.port}/contact`,
    '/contact-us': `http://intranet.test:${inside.port}/contact-us`,
  };
  const site = await serve((req, res) => {
    if (bounce[req.url]) return redirect(res, bounce[req.url]);
    return html(res, page({ title: 'Acme Pumps', body: `<p>Call +91 98765 43210</p><a href="http://127.0.0.1:${inside.port}/card.vcf">Save contact</a>` }));
  });
  const names = { 'acme-public.test': [STAND_IN_IP], 'intranet.test': ['127.0.0.1'], 'rebind.test': [STAND_IN_IP, STAND_IN_IP, '127.0.0.1'] };
  try {
    // A redirect to this machine.
    let out = await runPython(names, 'crawl', `http://acme-public.test:${site.port}/go`);
    assert.match(out.error || '', /cannot be crawled|restricted or private/);
    assert.deepEqual(out.dialled, [STAND_IN_IP]);
    // The fallback pages and the linked card.
    out = await runPython(names, 'crawl', `http://acme-public.test:${site.port}/`);
    assert.equal(out.error, undefined);
    assert.equal(out.result.fields.mobile, '+919876543210');
    assert.equal(out.result.fields.email, '');
    assert.ok(site.hits.includes('/contact') && site.hits.includes('/contact-us'), `fallback pages tried: ${site.hits}`);
    // Rebinding: public for the check and the connection, this machine afterwards.
    out = await runPython(names, 'crawl', `http://rebind.test:${site.port}/`);
    assert.equal(out.result.fields.mobile, '+919876543210');
    assert.ok(out.dialled.every((a) => a === STAND_IN_IP), `only checked public addresses were connected to: ${out.dialled}`);
    assert.deepEqual(inside.hits, [], 'the service on this machine was never asked');
  } finally {
    await site.close();
    await inside.close();
  }
});

test('URL-22: on a DNS64 network a site with only IPv4 is still read; a NAT64 form of a private address is refused', async () => {
  const site = await serve((req, res) => html(res, FULL_PAGE));
  // DNS64 answers with the site's IPv4 address and the same address under 64:ff9b::/96.
  const web = fakeInternet({
    check: {
      'ipv4only.test': [STAND_IN_IP, '64:ff9b::5db8:d822'],
      'nat64-metadata.test': [STAND_IN_IP, '64:ff9b::a9fe:a9fe'],
      'nat64-local.test': '64:ff9b::7f00:1',
    },
  });
  try {
    const r = await crawlQrUrl(`http://ipv4only.test:${site.port}/`, nodeOnly(web));
    assert.equal(r.fields.email, 'info@acmepumps.example');
    const asked = site.hits.length;
    for (const host of ['nat64-metadata.test', 'nat64-local.test']) {
      await assert.rejects(crawlQrUrl(`http://${host}:${site.port}/`, nodeOnly(web)), REFUSED, host);
    }
    assert.equal(site.hits.length, asked, 'nothing was asked for the refused names');
  } finally {
    web.restore();
    await site.close();
  }
});

// A port nothing listens on.
function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

// A raw site on this machine: answer(head, socket) is given each request's head as it arrived.
async function rawSite(answer) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let head = '';
    socket.on('data', (d) => {
      head += d;
      if (head.includes('\r\n\r\n')) answer(head, socket);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    close: () => new Promise((resolve) => {
      sockets.forEach((s) => s.destroy());
      server.close(() => resolve());
    }),
  };
}

// One raw request to the browser guard, as the browser (or anything else on this machine) can send
// it. Gives the first line of the answer, or "(no answer)" when none comes within 3 seconds.
function askGuard(guard, text) {
  const [host, port] = guard.address.split(':');
  return new Promise((resolve) => {
    let out = '';
    const socket = net.connect(Number(port), host, () => socket.write(text));
    const timer = setTimeout(() => socket.destroy(), 3000);
    socket.on('data', (d) => { out += d; });
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(timer);
      resolve(out.split('\r\n')[0] || '(no answer)');
    });
  });
}

test('URL-23: the browser guard answers an odd site or request with 403 or 502 and never throws', async () => {
  // A site that answers with the status line the path asks for; any other path is hung up on.
  const lines = {
    '/000': 'HTTP/1.1 000 OK',
    '/042': 'HTTP/1.1 042 Odd',
    '/099': 'HTTP/1.1 099 Odd',
    '/101': 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade',
    '/101-bare': 'HTTP/1.1 101 Switching Protocols',
    '/600': 'HTTP/1.1 600 Odd',
    '/999': 'HTTP/1.1 999 Odd',
    '/ok': 'HTTP/1.1 200 OK',
  };
  const site = await rawSite((head, socket) => {
    const line = lines[head.split(' ')[1]];
    if (!line) return socket.destroy();
    return socket.end(`${line}\r\nContent-Type: text/html\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi`);
  });
  const closedPort = await freePort();
  const web = fakeInternet({ check: { 'odd-site.test': STAND_IN_IP } });
  const guard = await startBrowserGuard({ dial: web.dial });
  const get = (p) => askGuard(guard, `GET http://odd-site.test:${site.port}${p} HTTP/1.1\r\nHost: odd-site.test:${site.port}\r\nConnection: close\r\n\r\n`);
  const connect = (where) => askGuard(guard, `CONNECT ${where} HTTP/1.1\r\nHost: ${where}\r\n\r\n`);
  try {
    // Status lines Node reads but cannot pass on (000-099), a protocol switch nobody asked for (101,
    // with and without Upgrade), statuses past 599, and a site that hangs up: all 502, none waits.
    for (const p of ['/000', '/042', '/099', '/101', '/101-bare', '/600', '/999', '/hang-up']) {
      assert.equal(await get(p), 'HTTP/1.1 502 Bad Gateway', p);
    }
    // Ports that cannot exist are refused before any connection is tried.
    for (const p of ['99999', '0', '65536', '123456789012345678901234567890']) {
      assert.equal(await connect(`odd-site.test:${p}`), 'HTTP/1.1 403 Forbidden', p);
    }
    // A site that is down is answered, not left waiting.
    assert.equal(await connect(`odd-site.test:${closedPort}`), 'HTTP/1.1 502 Bad Gateway');
    // A request that is not for a website at all.
    assert.equal(await askGuard(guard, 'GET /etc/passwd HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'), 'HTTP/1.1 403 Forbidden');
    // And the guard still passes an ordinary answer on.
    assert.equal(await get('/ok'), 'HTTP/1.1 200 OK');
  } finally {
    await guard.close();
    web.restore();
    await site.close();
  }
});

test('URL-24: a site that answers the headless browser with a broken status line does not stop the server', { skip: !findBrowserExecutable() && 'no Chrome or Edge here' }, async () => {
  // The plain read (told apart by the Accept header it sends) gets a thin page, so the reader opens
  // the browser; the browser gets the status line its path asks for: "HTTP/1.1 000 Odd" for /000.
  const seen = [];
  const site = await rawSite((head, socket) => {
    const fromReader = /^accept: text\/vcard/im.test(head);
    const p = head.split(' ')[1];
    seen.push(`${fromReader ? 'reader' : 'browser'} ${p}`);
    const body = '<html><head><title>Acme Pumps</title></head><body></body></html>';
    const status = fromReader ? '200 OK' : `${p.slice(1, 4)} Odd`;
    socket.end(`HTTP/1.1 ${status}\r\nContent-Type: text/html\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
  });
  const web = fakeInternet({ check: { 'odd-site.test': STAND_IN_IP } });
  try {
    for (const p of ['/000', '/099']) {
      const r = await crawlQrUrl(`http://odd-site.test:${site.port}${p}`, { dial: web.dial, noVariants: true, disablePython: true, budgetMs: 40000 });
      assert.equal(r.sourceType, 'html_url', 'the plain read is kept');
      assert.equal(r.fields.companyName, 'Acme Pumps');
      assert.ok(seen.includes(`browser ${p}`), `the browser asked too: ${seen}`);
    }
  } finally {
    web.restore();
    await site.close();
  }
});

test('URL-25: a site that is down is reported with the plain read\'s error, not the browser\'s', { skip: !findBrowserExecutable() && 'no Chrome or Edge here' }, async () => {
  const closedPort = await freePort();
  const web = fakeInternet({ check: { 'down-site.test': STAND_IN_IP } });
  try {
    for (const scheme of ['http', 'https']) {
      const before = web.dialled.length;
      const err = await crawlQrUrl(`${scheme}://down-site.test:${closedPort}/`, { dial: web.dial, noVariants: true, disablePython: true, budgetMs: 40000 })
        .then(() => null, (e) => e);
      assert.ok(err, `${scheme}: the read fails`);
      assert.equal(err.code, 'ECONNREFUSED', `${scheme}: ${err.message}`);
      assert.doesNotMatch(err.message, /page\.goto|net::|Call log/);
      assert.ok(web.dialled.length - before >= 2, `${scheme}: the browser was tried too, through the guard`);
    }
  } finally {
    web.restore();
  }
});

// A web server's own pages, as nginx and Apache send them for a domain with no site on it yet.
const NGINX_DEFAULT = `<!DOCTYPE html>
<html>
<head>
<title>Welcome to nginx!</title>
<style>
html { color-scheme: light dark; }
body { width: 35em; margin: 0 auto;
font-family: Tahoma, Verdana, Arial, sans-serif; }
</style>
</head>
<body>
<h1>Welcome to nginx!</h1>
<p>If you see this page, the nginx web server is successfully installed and
working. Further configuration is required.</p>

<p>For online documentation and support please refer to
<a href="http://nginx.org/">nginx.org</a>.<br/>
Commercial support is available at
<a href="http://nginx.com/">nginx.com</a>.</p>

<p><em>Thank you for using nginx.</em></p>
</body>
</html>
`;
const NGINX_404 = '<html>\r\n<head><title>404 Not Found</title></head>\r\n<body>\r\n<center><h1>404 Not Found</h1></center>\r\n<hr><center>nginx</center>\r\n</body>\r\n</html>\r\n';
const APACHE_DEFAULT = '<html><body><h1>It works!</h1></body></html>\n';
const APACHE_404 = '<!DOCTYPE HTML PUBLIC "-//IETF//DTD HTML 2.0//EN">\n<html><head>\n<title>404 Not Found</title>\n</head><body>\n<h1>Not Found</h1>\n<p>The requested URL was not found on this server.</p>\n</body></html>\n';

test('URL-26: nginx\'s and Apache\'s own pages ("Welcome to nginx!", "It works!") are a site with no content yet, for both readers', async () => {
  // Each page with its verdict. The phrases are followed by a line break, a space or nothing.
  const pages = [
    [NGINX_DEFAULT, true],
    ['<html><head><title>Welcome to nginx!</title></head><body><h1>Welcome to nginx!</h1></body></html>', true],
    ['<html><head><title>Welcome to nginx on Fedora!</title></head><body><h1>Welcome to <strong>nginx</strong> on Fedora!</h1></body></html>', true],
    [APACHE_DEFAULT, true],
    ['<html><body><h1>It works!</h1> <p>This is the default web page for this server.</p></body></html>', true],
    ['<html><head><title>Index of /</title></head><body><h1>Index of /</h1><ul><li><a href="cgi-bin/"> cgi-bin/</a></li></ul></body></html>', true],
    // The Red Hat family's own pages: nginx names the whole system, Apache says "HTTP Server Test Page".
    ['<html><head><title></title></head><body><h1>Welcome to <strong>nginx</strong> on Red Hat Enterprise Linux!</h1><p>This page is used to test the proper operation of the nginx HTTP server after it has been installed.</p></body></html>', true],
    ['<html><head><title>Apache HTTP Server Test Page powered by CentOS</title></head><body><h1>Testing 123..</h1><p>This page is used to test the proper operation of the Apache HTTP server after it has been installed.</p></body></html>', true],
    ['<html><head><title>HTTP Server Test Page powered by: Rocky Linux</title></head><body><h1>HTTP Server <strong>Test Page</strong></h1><p>This page is used to test the proper operation of an HTTP server after it has been installed on a Rocky Linux system.</p></body></html>', true],
    // A long default page, deeply indented: its length is counted the same way by both readers.
    [`<html><body><h1>Apache2 Ubuntu Default Page</h1>${'\n                <p>This is the default welcome page used to test the correct operation of the Apache2 server.</p>'.repeat(30)}</body></html>`, true],
    // Company pages that only sound alike.
    [FULL_PAGE, false],
    [page({ title: 'Acme Hosting | Blog', body: '<h1>Deploying your site</h1><p>When you open the server you should see "Welcome to nginx!" which means it is running.</p>' }), false],
    [page({ title: 'Acme', body: '<p>Index of /products: pumps, valves</p>' }), false],
    [page({ title: 'Welcome to Acme Pumps!', body: '<p>It worked! Our pumps run day and night.</p>' }), false],
    [page({ title: 'Acme Pumps', body: '<h1>Acme Pumps</h1><p>Pumps for farms. See how <span>it works!</span></p>' }), false],
    [page({ title: 'Acme Pumps', body: '<h2>How it works!</h2><p>Pick a pump and we deliver it.</p>' }), false],
  ];
  const expected = pages.map(([, verdict]) => verdict);
  assert.deepEqual(pages.map(([h]) => extractHtmlCardFields(h, 'http://placeholder.test/').placeholder), expected, 'the Node reader');
  if (PYTHON) {
    const out = await runPython({}, 'placeholder', JSON.stringify(pages.map(([h]) => h)));
    assert.deepEqual([out.error, out.placeholder], [undefined, expected], 'the Python reader');
  }

  // Read whole: the site answers its home page with the server's own page and anything else with
  // the server's own 404, as a fresh nginx or Apache does. The salesperson is told there is nothing
  // there yet, not given a lead with blank fields.
  const site = await serve((req, res) => {
    const nginx = /^nginx-site\.test/.test(req.headers.host || '');
    if (req.url === '/') return html(res, nginx ? NGINX_DEFAULT : APACHE_DEFAULT);
    return html(res, nginx ? NGINX_404 : APACHE_404, 404);
  });
  const web = fakeInternet({ check: { 'nginx-site.test': STAND_IN_IP, 'apache-site.test': STAND_IN_IP } });
  try {
    for (const host of ['nginx-site.test', 'apache-site.test']) {
      const url = `http://${host}:${site.port}/`;
      await assert.rejects(crawlQrUrl(url, nodeOnly(web)), /no content yet \(placeholder or parked page\)/, host);
      // With the headless browser as well, when there is one: it finds no contact details either.
      if (findBrowserExecutable()) {
        await assert.rejects(crawlQrUrl(url, { dial: web.dial, noVariants: true, disablePython: true, budgetMs: 20000 }), /no content yet/, `${host}, browser too`);
      }
      if (PYTHON) {
        const out = await runPython({ [host]: [STAND_IN_IP] }, 'crawl', url);
        assert.equal(out.error, undefined, host);
        assert.equal(out.result.placeholder, true, `${host}: the Python reader marks it for urlCrawler.js`);
        assert.deepEqual([out.result.fields.mobile, out.result.fields.email, out.result.fields.address], ['', '', ''], host);
      }
    }
  } finally {
    web.restore();
    await site.close();
  }
});

// Every process on this machine (all), and those this test's own process started and theirs in turn
// (mine: the headless Chrome a read launches, and its helpers), as ps lists them. ps itself is left out.
function listProcesses() {
  return new Promise((resolve) => {
    const ps = execFile('ps', ['-A', '-ww', '-o', 'pid=,ppid=,command='], { maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      const all = String(stdout || '').split('\n')
        .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
        .filter(Boolean)
        .map(([, pid, ppid, command]) => ({ pid: Number(pid), ppid: Number(ppid), command }))
        .filter((p) => p.pid !== ps.pid);
      const tree = new Set([process.pid]);
      for (let grew = true; grew;) {
        grew = false;
        for (const p of all) {
          if (tree.has(p.ppid) && !tree.has(p.pid)) {
            tree.add(p.pid);
            grew = true;
          }
        }
      }
      resolve({ all, mine: all.filter((p) => p.pid !== process.pid && tree.has(p.pid)) });
    });
  });
}

function isListening(port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Watches what one read starts: every new process under this test's process, and the browser guard
// its Chrome was told to use (--proxy-server=http://127.0.0.1:<port>), with whether the guard was
// listening when Chrome was first seen.
async function watchRead() {
  const before = new Set((await listProcesses()).mine.map((p) => p.pid));
  const seen = new Map();
  const guards = new Map();
  let watching = true;
  const loop = (async () => {
    while (watching) {
      for (const p of (await listProcesses()).mine) {
        if (before.has(p.pid)) continue;
        seen.set(p.pid, p.command);
        const port = Number((/--proxy-server=http:\/\/127\.0\.0\.1:(\d+)/.exec(p.command) || [])[1]);
        if (port && !guards.has(port)) guards.set(port, await isListening(port));
      }
      await sleep(150);
    }
  })();
  return {
    seen,
    guards,
    stop: async () => {
      watching = false;
      await loop;
    },
    // What the read left behind: its processes still running (same pid, same command line) and its
    // guards still listening, asked again for up to ms until nothing is left.
    leftAfter: async (ms) => {
      const end = Date.now() + ms;
      for (;;) {
        const { all } = await listProcesses();
        const running = all.filter((p) => seen.get(p.pid) === p.command).map((p) => `${p.pid} ${p.command.slice(0, 120)}`);
        const listening = [];
        for (const port of guards.keys()) if (await isListening(port)) listening.push(port);
        if ((!running.length && !listening.length) || Date.now() > end) return { running, listening };
        await sleep(100);
      }
    },
  };
}

test('URL-27: a page whose script never stops, and a read that runs out of time, leave no Chrome running and no guard listening', {
  skip: (!findBrowserExecutable() && 'no Chrome or Edge here') || (process.platform === 'win32' && 'the processes are listed with ps'),
  timeout: 120000,
}, async () => {
  // The plain reads (told apart by the Accept header they send) get a page with only a title, so the
  // reader opens the page in the browser too. The browser gets /spin, whose script loops forever once
  // the page has loaded, or /hold, a page that never comes.
  const asked = [];
  const site = await serve((req, res) => {
    if (/text\/vcard/.test(req.headers.accept || '')) return html(res, page({ title: 'Acme Pumps' }));
    asked.push(req.url);
    if (req.url === '/hold') return undefined;
    return html(res, '<html><head><title>Acme Pumps</title></head><body><div id="app"></div><script>addEventListener("DOMContentLoaded", () => setTimeout(() => { for (;;) {} }, 50));</script></body></html>');
  });
  const web = fakeInternet({ check: { 'acme-public.test': STAND_IN_IP } });
  const read = async (p, budgetMs) => {
    const watch = await watchRead();
    const started = Date.now();
    const outcome = await crawlQrUrl(`http://acme-public.test:${site.port}${p}`, { dial: web.dial, noVariants: true, disablePython: true, budgetMs })
      .then((r) => ({ r }), (err) => ({ err }));
    const took = Date.now() - started;
    await watch.stop();
    return { ...outcome, took, watch };
  };
  try {
    // 1. The script never stops, so the page never hands over its HTML. The browser is given up on
    // after its time limit, the plain read's details come back well within the budget, and the
    // spinning Chrome is closed.
    let { r, err, took, watch } = await read('/spin', 20000);
    assert.equal(err, undefined, `the read finished: ${err && err.message}`);
    assert.equal(r.sourceType, 'html_url', 'the plain read is kept');
    assert.equal(r.fields.companyName, 'Acme Pumps');
    assert.ok(took < 15000, `the read took ${took} ms`);
    assert.ok(asked.includes('/spin'), `the browser opened the page: ${asked}`);
    assert.deepEqual([...watch.guards.values()], [true], 'the read started one Chrome, with its guard listening');
    assert.deepEqual(await watch.leftAfter(3000), { running: [], listening: [] }, 'no process the read started is running, and its guard is closed');

    // 2. Time runs out while the browser still waits for a page that never comes: Chrome and its
    // guard are closed then, not when the browser would have given up by itself (9 s on).
    asked.length = 0;
    ({ r, err, took, watch } = await read('/hold', 4000));
    assert.match(err ? err.message : `no error, took ${took} ms`, /took too long to respond/);
    assert.ok(asked.includes('/hold'), `the browser was waiting for the page when time ran out: ${asked}`);
    assert.deepEqual([...watch.guards.values()], [true], 'the read started one Chrome, with its guard listening');
    assert.deepEqual(await watch.leftAfter(3000), { running: [], listening: [] }, 'no process the read started is running, and its guard is closed');
  } finally {
    web.restore();
    await site.close();
  }
});
