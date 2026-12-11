// Scan benchmark: how often QR and OCR scanning read a visitor correctly, and how long it takes.
//
//   QA_BASE_URL=http://localhost:3100 node tests/qa/scan-benchmark/run-benchmark.js
//   (QA_SALES_PASSWORD if the salesperson password is not the QA default; with no QA_BASE_URL a
//   throwaway server and database are started, as in the rest of tests/qa.)
//
// It never saves an enquiry: every scan stops at the review screen. Results go to
// qa-reports/scan-benchmark/results.json and summary.md.
//
// QR decoding happens in the phone's browser, so it is run in Chrome with the app's own jsQR and the
// same steps as tryQrOnImage() in public/js/app.js, once at full desktop speed and once with the CPU
// slowed 4x (Chrome's usual stand-in for a mid-range phone). OCR runs on the server, so it is timed
// through POST /api/scan/ocr-image. A few images also go through the real app, upload to review screen.
const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');
const qa = require('../helpers');
const people = require('./people');

const FIX = path.join(__dirname, 'fixtures');
const OUT = path.join(__dirname, '..', '..', '..', 'qa-reports', 'scan-benchmark');
const manifest = JSON.parse(fs.readFileSync(path.join(FIX, 'manifest.json'), 'utf8'));
const PHONE_CPU_SLOWDOWN = 4;

// ---------- scoring ----------
const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').replace(/^[\s,.;:|-]+|[\s,.;:|-]+$/g, '').trim();
const site = (s) => norm(s).replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/$/, '');
const digits10 = (s) => String(s || '').replace(/\D/g, '').slice(-10);

function similarity(a, b) {
  if (!a && !b) return 1;
  const m = a.length; const n = b.length;
  const d = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 1; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return 1 - d[m][n] / Math.max(m, n);
}

const SCORED_FIELDS = ['contactName', 'companyName', 'designation', 'mobile', 'email', 'website', 'city', 'pincode'];
const REQUIRED = ['contactName', 'companyName', 'mobile'];

// correct | close (one or two characters off, the salesperson must notice and fix it) | wrong | missing
function scoreField(key, got, fields, truth) {
  let g = got;
  let t = truth[key];
  if (key === 'city' && !norm(g) && norm(fields.address).includes(norm(t))) g = t; // the app folds city into the address box
  if (!norm(g)) return 'missing';
  if (key === 'mobile') return digits10(g) === digits10(t) && digits10(g).length === 10 ? 'correct' : 'wrong';
  if (key === 'website') { g = site(g); t = site(t); } else { g = norm(g); t = norm(t); }
  if (g === t) return 'correct';
  return similarity(g, t) >= 0.85 ? 'close' : 'wrong';
}

function scoreFields(fields, truth, keys, warnings = {}) {
  const out = {};
  for (const k of keys) out[k] = scoreField(k, fields[k], fields, truth);
  const leadReady = REQUIRED.filter((k) => keys.includes(k)).every((k) => out[k] === 'correct');
  // A wrong value the app does not warn about is the costly case: it looks fine and gets saved.
  const silentErrors = keys.filter((k) => (out[k] === 'wrong' || out[k] === 'close') && !warnings[k]);
  return { fields: out, leadReady, silentErrors };
}

function cardWords(p) {
  return [p.contactName, p.designation, p.companyName, p.email, p.website, p.address, p.city, p.pincode, p.mobile.slice(3)]
    .join(' ').toLowerCase().split(/[\s,]+/).filter((w) => w.length > 1);
}
function wordRecall(raw, p) {
  const text = String(raw || '').toLowerCase().replace(/\s+/g, ' ');
  const flat = text.replace(/\s/g, '');
  const words = cardWords(p);
  const hit = words.filter((w) => (/^\d+$/.test(w) ? flat.includes(w) : text.includes(w))).length;
  return hit / words.length;
}

const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : 0);
function stats(arr) {
  const a = arr.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const q = (p) => a[Math.min(a.length - 1, Math.floor(p * a.length))];
  return { n: a.length, min: Math.round(a[0]), median: Math.round(q(0.5)), p90: Math.round(q(0.9)), max: Math.round(a[a.length - 1]), mean: Math.round(a.reduce((s, x) => s + x, 0) / a.length) };
}

function serverRssMb(base) {
  try {
    const port = new URL(base).port;
    const pid = execSync(`lsof -ti tcp:${port} -sTCP:LISTEN`).toString().trim().split('\n')[0];
    return Math.round(Number(execSync(`ps -o rss= -p ${pid}`).toString().trim()) / 1024);
  } catch { return null; }
}

// ---------- in-browser QR decoding, same steps as tryQrOnImage() in public/js/app.js ----------
async function decodeInBrowser(page, dataUrl) {
  return page.evaluate(async (src) => {
    const img = await new Promise((resolve, reject) => { const el = new Image(); el.onload = () => resolve(el); el.onerror = reject; el.src = src; });
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const maxDim = Math.max(img.width, img.height);
    const targetSizes = maxDim > 1400 ? [1200, 800, Math.min(maxDim, 2000)] : [maxDim, 800];
    const t0 = performance.now();
    const passes = [];
    for (const limit of targetSizes) {
      const p0 = performance.now();
      const scale = limit < maxDim ? limit / maxDim : 1;
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const decoded = window.jsQR(imageData.data, imageData.width, imageData.height, { inversionAttempts: 'attemptBoth' });
      passes.push({ width: canvas.width, ms: performance.now() - p0, found: !!(decoded && decoded.data) });
      if (decoded && decoded.data) return { data: decoded.data, ms: performance.now() - t0, passes, width: img.width, height: img.height };
    }
    return { data: null, ms: performance.now() - t0, passes, width: img.width, height: img.height };
  }, dataUrl);
}

// One frame of the live camera loop: draw, read pixels, run jsQR, as startQrScanLoop() does.
// maxSide: the app scans each camera frame shrunk to at most this many pixels (startQrScanLoop).
async function cameraFrameCost(page, w, h, withQrSrc, maxSide = Infinity) {
  return page.evaluate(async ({ w, h, src, maxSide }) => {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#6b6259'; ctx.fillRect(0, 0, w, h);
    if (src) {
      const img = await new Promise((r) => { const el = new Image(); el.onload = () => r(el); el.src = src; });
      const s = Math.min(w, h) * 0.5 / img.height;
      ctx.drawImage(img, (w - img.width * s) / 2, (h - img.height * s) / 2, img.width * s, img.height * s);
    } else {
      for (let i = 0; i < 400; i++) { ctx.fillStyle = `hsl(${i * 37 % 360},20%,${30 + (i * 13) % 40}%)`; ctx.fillRect((i * 97) % w, (i * 53) % h, 40, 25); }
    }
    const src2 = document.createElement('canvas'); src2.width = w; src2.height = h; src2.getContext('2d').drawImage(c, 0, 0);
    const k = Math.min(1, maxSide / Math.max(w, h));
    const fw = Math.round(w * k); const fh = Math.round(h * k);
    const frame = document.createElement('canvas'); frame.width = fw; frame.height = fh;
    const fctx = frame.getContext('2d', { willReadFrequently: true });
    const times = []; let found = false;
    for (let i = 0; i < 8; i++) {
      const t0 = performance.now();
      fctx.drawImage(src2, 0, 0, fw, fh);
      const d = fctx.getImageData(0, 0, fw, fh);
      const r = window.jsQR(d.data, fw, fh, { inversionAttempts: 'attemptBoth' });
      times.push(performance.now() - t0);
      found = !!(r && r.data);
    }
    times.sort((a, b) => a - b);
    return { median: times[4], found };
  }, { w, h, src: withQrSrc, maxSide: Number.isFinite(maxSide) ? maxSide : 1e9 });
}

const dataUrlOf = (file) => `data:${file.endsWith('.jpg') ? 'image/jpeg' : 'image/png'};base64,${fs.readFileSync(path.join(FIX, file)).toString('base64')}`;

// What the app sends for a card photo: the photo (scaled down when huge) and its cleaned copy,
// made in the browser by public/js/scan-prep.js exactly as the app does. Timed at phone speed.
async function prepareInBrowser(page, file) {
  const b64 = fs.readFileSync(path.join(FIX, file)).toString('base64');
  return page.evaluate(async ({ b64, type }) => {
    const blob = await (await fetch(`data:${type};base64,${b64}`)).blob();
    const out = await window.LeadProScanPrep.prepareCardImage(blob);
    const enc = async (b) => {
      if (!b) return null;
      const buf = new Uint8Array(await b.arrayBuffer());
      let s = ''; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      return btoa(s);
    };
    return { clean: await enc(out.blob), resized: await enc(out.resized), ms: out.ms };
  }, { b64, type: file.endsWith('.jpg') ? 'image/jpeg' : 'image/png' });
}

async function ocrUpload(c, token, file, prepared) {
  let buf = fs.readFileSync(path.join(FIX, file));
  let type = file.endsWith('.jpg') ? 'image/jpeg' : 'image/png';
  if (prepared && prepared.resized) { buf = Buffer.from(prepared.resized, 'base64'); type = 'image/jpeg'; }
  const fd = new FormData();
  fd.append('cardImage', new Blob([buf], { type }), type === 'image/jpeg' ? 'card.jpg' : 'card.png');
  let bytes = buf.length;
  if (prepared && prepared.clean) {
    const clean = Buffer.from(prepared.clean, 'base64');
    fd.append('cleanImage', new Blob([clean], { type: 'image/png' }), 'card-clean.png');
    bytes += clean.length;
  }
  const t0 = performance.now();
  const r = await c.api('POST', '/api/scan/ocr-image', { token, body: fd });
  return { ms: performance.now() - t0, status: r.status, body: r.body, bytes, originalBytes: fs.statSync(path.join(FIX, file)).size };
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const base = await qa.start();
  const c = qa.client(base);
  const token = await c.rep('rahul');
  const browser = await qa.launchBrowser();
  const results = { generatedAt: new Date().toISOString(), base, machine: `${process.platform} ${process.arch}, Node ${process.version}`, qr: [], qrNoCode: [], camera: [], ocr: [], ocrConcurrency: null, e2e: [] };

  // ---------- QR: decode in the browser at desktop and phone speed, then parse on the server ----------
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`${base}/app`, { waitUntil: 'networkidle' });
  const cdp = await ctx.newCDPSession(page);
  const setCpu = (rate) => cdp.send('Emulation.setCPUThrottlingRate', { rate });

  for (const item of manifest.qr) {
    const src = dataUrlOf(item.file);
    await setCpu(1);
    const fast = await decodeInBrowser(page, src);
    await setCpu(PHONE_CPU_SLOWDOWN);
    const slow = await decodeInBrowser(page, src);
    await setCpu(1);
    const decodedExact = fast.data === item.payload;
    let parse = null;
    if (fast.data) {
      const t0 = performance.now();
      const r = await c.api('POST', '/api/scan/parse-text', { token, body: { rawText: fast.data, mode: 'qr' } });
      const ms = performance.now() - t0;
      const truth = people[item.person];
      parse = { ms, status: r.status, crawled: r.body.crawled, crawlWarning: r.body.crawlWarning || '', qrFormat: r.body.qrFormat, ...scoreFields(r.body.fields || {}, truth, item.fieldsCarried, r.body.fieldWarnings), values: r.body.fields };
    }
    results.qr.push({ id: item.id, format: item.format, condition: item.condition, conditionDesc: item.conditionDesc, ecc: item.ecc, qrVersion: item.qrVersion, image: `${fast.width}x${fast.height}`, decoded: !!fast.data, decodedExact, decodedOnPhoneCpu: !!slow.data, decodeMsDesktop: fast.ms, decodeMsPhone: slow.ms, passes: fast.passes.length, parse });
    process.stdout.write(fast.data ? '.' : 'x');
  }
  process.stdout.write('\n');

  // Every card photo is searched for a QR before OCR starts. Time that search on images with none.
  for (const item of manifest.ocr.filter((o) => ['scan', 'photo'].includes(o.condition) || o.condition === 'photo12mp')) {
    const src = dataUrlOf(item.file);
    await setCpu(1);
    const fast = await decodeInBrowser(page, src);
    await setCpu(PHONE_CPU_SLOWDOWN);
    const slow = await decodeInBrowser(page, src);
    await setCpu(1);
    results.qrNoCode.push({ id: item.id, image: `${fast.width}x${fast.height}`, falsePositive: !!fast.data, msDesktop: fast.ms, msPhone: slow.ms, passes: fast.passes.map((p) => p.width) });
  }

  // Live camera: cost of one scanned frame at common phone camera sizes, with and without a code.
  const qrSrc = dataUrlOf(manifest.qr.find((q) => q.id.startsWith('qr-vcard-clean')).file);
  for (const [w, h] of [[640, 480], [1280, 720], [1920, 1080]]) {
    for (const withCode of [false, true]) {
      await setCpu(1);
      const fast = await cameraFrameCost(page, w, h, withCode ? qrSrc : null, 960);
      await setCpu(PHONE_CPU_SLOWDOWN);
      const slow = await cameraFrameCost(page, w, h, withCode ? qrSrc : null, 960);
      const slowFull = await cameraFrameCost(page, w, h, withCode ? qrSrc : null);
      await setCpu(1);
      results.camera.push({ frame: `${w}x${h}`, scannedAt: Math.max(w, h) > 960 ? '960 px' : 'full', codeInFrame: withCode, found: fast.found, msDesktop: fast.median, msPhone: slow.median, msPhoneFullFrame: slowFull.median, fpsPhoneCap: Math.min(Math.round(1000 / 120 * 10) / 10, Math.round(1000 / slow.median * 10) / 10) });
    }
  }
  // How often one camera check finds a code, across code sizes and positions: the old full-frame
  // scan against the app's alternating shrunk-frame / sharp-centre checks (startQrScanLoop).
  results.cameraDetection = {};
  for (const item of manifest.qr.filter((q) => q.condition === 'clean')) {
    const src = dataUrlOf(item.file);
    for (const [w, h] of [[640, 480], [1280, 720], [1920, 1080]]) {
      const r = await page.evaluate(async ({ src, w, h }) => {
        const img = await new Promise((res) => { const e = new Image(); e.onload = () => res(e); e.src = src; });
        const view = (c, sx, sy, sw, sh, fw, fh) => {
          const c2 = document.createElement('canvas'); c2.width = fw; c2.height = fh;
          const y = c2.getContext('2d', { willReadFrequently: true }); y.drawImage(c, sx, sy, sw, sh, 0, 0, fw, fh);
          const d = y.getImageData(0, 0, fw, fh); const q = window.jsQR(d.data, fw, fh, { inversionAttempts: 'attemptBoth' });
          return !!(q && q.data);
        };
        let full = 0; let app = 0; let n = 0;
        for (let frac = 0.12; frac <= 0.9; frac += 0.02) {
          for (const dx of [0, 0.07, 0.13]) {
            const c = document.createElement('canvas'); c.width = w; c.height = h; const x = c.getContext('2d');
            x.fillStyle = '#6b6259'; x.fillRect(0, 0, w, h); const s = (h * frac) / img.height;
            x.drawImage(img, (w - img.width * s) / 2 + dx * w * 0.3, (h - img.height * s) / 2, img.width * s, img.height * s);
            n++;
            if (view(c, 0, 0, w, h, w, h)) full++;
            const k = Math.min(1, 960 / Math.max(w, h));
            const cw = Math.min(w, 960); const ch = Math.min(h, Math.round((960 * h) / w));
            if (view(c, 0, 0, w, h, Math.round(w * k), Math.round(h * k)) || (k < 1 && view(c, (w - cw) / 2, (h - ch) / 2, cw, ch, cw, ch))) app++;
          }
        }
        return { full, app, n };
      }, { src, w, h });
      const key = `${w}x${h}`;
      const t = (results.cameraDetection[key] ||= { fullFrame: 0, app: 0, n: 0 });
      t.fullFrame += r.full; t.app += r.app; t.n += r.n;
    }
  }

  await page.addScriptTag({ url: '/js/scan-prep.js' });

  // ---------- OCR on the server, one image at a time ----------
  const rssBefore = serverRssMb(base);
  let rssPeak = rssBefore;
  for (const item of manifest.ocr) {
    await setCpu(PHONE_CPU_SLOWDOWN);
    const prepared = await prepareInBrowser(page, item.file);
    await setCpu(1);
    const r = await ocrUpload(c, token, item.file, prepared);
    const rss = serverRssMb(base);
    if (rss && rss > rssPeak) rssPeak = rss;
    const truth = people[item.person];
    const b = r.body || {};
    const scored = r.status === 200 ? scoreFields(b.fields || {}, truth, SCORED_FIELDS, b.fieldWarnings) : null;
    results.ocr.push({ id: item.id, layout: item.layout, condition: item.condition, conditionDesc: item.conditionDesc, bytes: r.bytes, status: r.status, error: r.status === 200 ? '' : b.error, ms: r.ms, prepMsPhone: prepared.ms, uploadBytes: r.bytes, imageUsed: b.imageUsed, rawText: b.rawText, confidence: b.confidence, lowConfidence: b.lowConfidence, wordRecall: r.status === 200 ? wordRecall(b.rawText, truth) : 0, warnings: Object.keys(b.fieldWarnings || {}), ...(scored || {}), values: b.fields });
    process.stdout.write(r.status === 200 ? (scored.leadReady ? '+' : '.') : 'x');
  }
  process.stdout.write('\n');

  // Several salespeople upload at once: each request starts its own OCR worker.
  {
    const file = manifest.ocr.find((o) => o.condition === 'dim').file;
    const prepared = await prepareInBrowser(page, file);
    const single = await ocrUpload(c, token, file, prepared);
    const t0 = performance.now();
    const many = await Promise.all(Array.from({ length: 4 }, () => ocrUpload(c, token, file, prepared)));
    const wall = performance.now() - t0;
    results.ocrConcurrency = { file, singleMs: single.ms, parallel: 4, wallMs: wall, eachMs: many.map((m) => Math.round(m.ms)), allOk: many.every((m) => m.status === 200), rssPeakMb: serverRssMb(base) };
  }
  results.serverRss = { beforeMb: rssBefore, peakMb: rssPeak };
  await ctx.close();

  // ---------- End to end in the real app: upload from the phone screen until the review form fills ----------
  const e2eFiles = [
    ...['qr-vcard-clean', 'qr-vcard-small', 'qr-vcard-photo12mp', 'qr-mecard-blur2'].map((p) => manifest.qr.find((q) => q.id.startsWith(p))),
    ...['ocr-classic-scan', 'ocr-twocol-photo', 'ocr-classic-dim', 'ocr-classic-photo12mp'].map((p) => manifest.ocr.find((o) => o.id.startsWith(p))),
  ];
  const ectx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
  await ectx.addInitScript((t) => { try { localStorage.setItem('leadpro_sales_token', t); } catch {} }, token);
  for (const item of e2eFiles) {
    const p = await ectx.newPage();
    const errors = [];
    p.on('pageerror', (e) => errors.push(e.message));
    await p.goto(`${base}/app`, { waitUntil: 'networkidle' });
    if (await p.locator('#loginForm').isVisible().catch(() => false)) {
      await p.fill('#loginIdentifier', 'rahul');
      await p.fill('#loginPassword', qa.SALES_PASSWORD);
      await p.click('#loginSubmitBtn');
    }
    await p.waitForSelector('#homeScreenPane:not(.hidden)');
    await p.click('.pwa-nav-btn[data-tab="capture"]');
    await p.waitForSelector('#stepScanPane:not(.hidden)');
    const pcdp = await ectx.newCDPSession(p);
    await pcdp.send('Emulation.setCPUThrottlingRate', { rate: PHONE_CPU_SLOWDOWN });
    const t0 = Date.now();
    await p.setInputFiles('#cardFileInput', path.join(FIX, item.file));
    let ok = true;
    await p.waitForSelector('#stepReviewPane:not(.hidden)', { timeout: 120000 }).catch(() => { ok = false; });
    const ms = Date.now() - t0;
    const values = await p.evaluate(() => Object.fromEntries(['vContactName', 'vCompanyName', 'vMobile', 'vEmail', 'vDesignation', 'vWebsite', 'vAddress'].map((id) => [id, document.getElementById(id)?.value || ''])));
    const badge = await p.locator('#scanMethodBadge').textContent().catch(() => '');
    const fields = { contactName: values.vContactName, companyName: values.vCompanyName, mobile: values.vMobile, email: values.vEmail, designation: values.vDesignation, website: values.vWebsite, address: values.vAddress };
    const truth = people[item.person];
    const keys = item.fieldsCarried ? item.fieldsCarried.filter((k) => k in fields) : ['contactName', 'companyName', 'designation', 'mobile', 'email', 'website'];
    results.e2e.push({ id: item.id, kind: item.id.startsWith('qr') ? 'qr' : 'ocr', reachedReview: ok, ms, method: (badge || '').trim(), pageErrors: errors, ...scoreFields(fields, truth, keys) });
    await p.close();
  }
  // Live camera in the real app: a fake 1080p camera showing a badge's QR code a little way off.
  results.liveCamera = [];
  for (const [w, h, frac] of [[1920, 1080, 0.25], [1920, 1080, 0.5], [1280, 720, 0.3]]) {
    const item = manifest.qr.find((q) => q.id.startsWith('qr-vcard-clean'));
    const src = dataUrlOf(item.file);
    const p = await ectx.newPage();
    await p.addInitScript(({ src, w, h, frac }) => {
      navigator.mediaDevices.getUserMedia = async () => {
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        const x = c.getContext('2d');
        const img = new Image(); img.src = src; await img.decode();
        const paint = () => { x.fillStyle = '#6b6259'; x.fillRect(0, 0, w, h); const s = (h * frac) / img.height; x.drawImage(img, (w - img.width * s) / 2, (h - img.height * s) / 2, img.width * s, img.height * s); };
        paint(); setInterval(paint, 100);
        return c.captureStream(15);
      };
    }, { src, w, h, frac });
    await p.goto(`${base}/app`, { waitUntil: 'networkidle' });
    if (await p.locator('#loginForm').isVisible().catch(() => false)) {
      await p.fill('#loginIdentifier', 'rahul');
      await p.fill('#loginPassword', qa.SALES_PASSWORD);
      await p.click('#loginSubmitBtn');
    }
    await p.waitForSelector('#homeScreenPane:not(.hidden)');
    await p.click('.pwa-nav-btn[data-tab="capture"]');
    await p.waitForSelector('#stepScanPane:not(.hidden)');
    await p.click('.scan-mode-btn[data-mode="qr"]');
    const pcdp = await ectx.newCDPSession(p);
    await pcdp.send('Emulation.setCPUThrottlingRate', { rate: PHONE_CPU_SLOWDOWN });
    const t0 = Date.now();
    await p.click('#startCameraBtn');
    let ok = true;
    await p.waitForSelector('#stepReviewPane:not(.hidden)', { timeout: 30000 }).catch(() => { ok = false; });
    const name = ok ? await p.inputValue('#vContactName') : '';
    results.liveCamera.push({ camera: `${w}x${h}`, codeHeight: `${Math.round(frac * 100)}% of frame`, found: ok, ms: Date.now() - t0, contactNameCorrect: name === people[item.person].contactName });
    await p.close();
  }
  await ectx.close();
  await browser.close();
  await qa.stop();

  // ---------- summary ----------
  const S = {};
  const qrDecoded = results.qr.filter((r) => r.decoded);
  S.qr = {
    images: results.qr.length,
    decoded: qrDecoded.length,
    decodeRate: pct(qrDecoded.length, results.qr.length),
    decodedExact: results.qr.filter((r) => r.decodedExact).length,
    decodeMsDesktop: stats(qrDecoded.map((r) => r.decodeMsDesktop)),
    decodeMsPhone: stats(qrDecoded.map((r) => r.decodeMsPhone)),
    failMsPhone: stats(results.qr.filter((r) => !r.decoded).map((r) => r.decodeMsPhone)),
    parseMs: stats(qrDecoded.filter((r) => r.parse && !r.parse.crawled && !/wa\.me/.test(r.id) && r.format !== 'whatsapp').map((r) => r.parse.ms)),
    crawlMs: stats(qrDecoded.filter((r) => r.format === 'whatsapp').map((r) => r.parse.ms)),
  };
  const byKey = (rows, key) => {
    const g = {};
    for (const r of rows) (g[r[key]] ||= []).push(r);
    return g;
  };
  S.qrByCondition = Object.fromEntries(Object.entries(byKey(results.qr, 'condition')).map(([k, rows]) => [k, { n: rows.length, decoded: rows.filter((r) => r.decoded).length, desc: rows[0].conditionDesc }]));
  S.qrByFormat = Object.fromEntries(Object.entries(byKey(qrDecoded, 'format')).map(([k, rows]) => {
    const f = {};
    let cells = 0; let correct = 0;
    for (const r of rows) for (const [fk, v] of Object.entries(r.parse.fields)) { f[fk] ||= { correct: 0, n: 0 }; f[fk].n += 1; cells += 1; if (v === 'correct') { f[fk].correct += 1; correct += 1; } }
    return [k, { decoded: rows.length, fieldAccuracy: pct(correct, cells), leadReady: rows.filter((r) => r.parse.leadReady).length, perField: f, crawled: rows.filter((r) => r.parse.crawled).length }];
  }));

  const ocrOk = results.ocr.filter((r) => r.status === 200);
  const fieldTally = {};
  for (const r of ocrOk) for (const [k, v] of Object.entries(r.fields)) { fieldTally[k] ||= { correct: 0, close: 0, wrong: 0, missing: 0 }; fieldTally[k][v] += 1; }
  S.ocr = {
    images: results.ocr.length,
    ok: ocrOk.length,
    leadReady: ocrOk.filter((r) => r.leadReady).length,
    leadReadyRate: pct(ocrOk.filter((r) => r.leadReady).length, results.ocr.length),
    fieldAccuracy: pct(Object.values(fieldTally).reduce((s, t) => s + t.correct, 0), Object.values(fieldTally).reduce((s, t) => s + t.correct + t.close + t.wrong + t.missing, 0)),
    perField: fieldTally,
    silentErrorCards: ocrOk.filter((r) => r.silentErrors.length).length,
    silentErrorsTotal: ocrOk.reduce((s, r) => s + r.silentErrors.length, 0),
    lowConfidenceFlagged: ocrOk.filter((r) => r.lowConfidence).length,
    lowConfidenceButLeadReady: ocrOk.filter((r) => r.lowConfidence && r.leadReady).length,
    highConfidenceButWrong: ocrOk.filter((r) => !r.lowConfidence && r.silentErrors.length).length,
    wordRecall: Math.round(ocrOk.reduce((s, r) => s + r.wordRecall, 0) / (ocrOk.length || 1) * 1000) / 10,
    ms: stats(ocrOk.map((r) => r.ms)),
    prepMsPhone: stats(ocrOk.map((r) => r.prepMsPhone)),
    cleanedImageUsed: ocrOk.filter((r) => r.imageUsed === 'cleaned').length,
    uploadKb: stats(ocrOk.map((r) => r.uploadBytes / 1024)),
  };
  S.ocrByCondition = Object.fromEntries(Object.entries(byKey(results.ocr, 'condition')).map(([k, rows]) => [k, { n: rows.length, leadReady: rows.filter((r) => r.leadReady).length, desc: rows[0].conditionDesc, medianMs: stats(rows.map((r) => r.ms))?.median, meanConfidence: Math.round(rows.reduce((s, r) => s + (r.confidence || 0), 0) / rows.length), wordRecall: Math.round(rows.reduce((s, r) => s + r.wordRecall, 0) / rows.length * 100) }]));
  S.ocrByLayout = Object.fromEntries(Object.entries(byKey(results.ocr, 'layout')).map(([k, rows]) => [k, { n: rows.length, leadReady: rows.filter((r) => r.leadReady).length, wordRecall: Math.round(rows.reduce((s, r) => s + r.wordRecall, 0) / rows.length * 100) }]));
  results.summary = S;

  fs.writeFileSync(path.join(OUT, 'results.json'), `${JSON.stringify(results, null, 2)}\n`);
  console.log(JSON.stringify({ summary: S, camera: results.camera, qrNoCode: results.qrNoCode, ocrConcurrency: results.ocrConcurrency, serverRss: results.serverRss, e2e: results.e2e }, null, 1));
})().catch(async (e) => { console.error(e); await qa.stop().catch(() => {}); process.exit(1); });
