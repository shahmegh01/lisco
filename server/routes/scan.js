const path = require('node:path');
const express = require('express');
const multer = require('multer');
const { createWorker } = require('tesseract.js');
const { requireAuth } = require('../middleware/auth');
const { parseRawText, validateExtractedFields, isSingleUrl, detectQrFormat } = require('../utils/cardParser');
const { crawlQrUrl } = require('../utils/urlCrawler');
const { columnAwareText } = require('../utils/ocrLayout');

// The English OCR model ships with the app (@tesseract.js-data/eng), the same file tesseract.js
// would otherwise download from a public CDN on the first scan. Read from disk, OCR works on a
// server with no internet access, and nothing is written into the app's working folder.
const OCR_LANG_PATH = path.join(path.dirname(require.resolve('@tesseract.js-data/eng/package.json')), '4.0.0_best_int');
const OCR_WORKER_OPTIONS = { langPath: OCR_LANG_PATH, cacheMethod: 'none', gzip: true, errorHandler: () => {} };

const ALLOWED_OCR_MIME = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/bmp',
]);

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!file.mimetype || ALLOWED_OCR_MIME.has(file.mimetype.toLowerCase())) {
      return cb(null, true);
    }
    const err = new Error('Unsupported image format. Please upload JPG, PNG, WEBP, GIF, or BMP.');
    err.statusCode = 400;
    cb(err);
  },
});

function buildExtractedFieldSources(fields) {
  const sources = {};
  const trackKeys = [
    'contactName',
    'companyName',
    'mobile',
    'email',
    'designation',
    'website',
    'address',
    'city',
    'state',
    'country',
    'pincode',
  ];
  for (const key of trackKeys) {
    if (fields && fields[key] && String(fields[key]).trim()) {
      sources[key] = 'extracted';
    }
  }
  return sources;
}

// The salesperson sees this at the stall, so it says what happened in plain words (the warning
// around it says what to do), never the error's own text: not a network code, and not a browser's
// "page.goto: net::ERR_EMPTY_RESPONSE at ... Call log: ...". Only an error's first line is read.
function crawlProblem(err) {
  const NOT_REGISTERED = 'this website does not exist (the address is not registered or is misspelled)';
  // The server could not look the name up or reach the internet just now (EAI_AGAIN is a lookup
  // that failed for the moment). On an exhibition's patchy connection that says nothing about the
  // visitor's site, so it is never called missing.
  const NO_CONNECTION = 'the website could not be reached just now (check the internet connection and try again)';
  const TOO_SLOW = 'the website took too long to respond';
  const NOT_OPENED = 'the website could not be opened';
  const msg = String((err && err.message) || '').split('\n')[0];
  const code = String((err && (err.code || err.cause?.code)) || '');
  const text = `${msg} ${code}`;
  if (err && err.refused) {
    // The reader's safety check: the address, or a page it was sent on to, is inside a private network.
    return 'this is not a public website, so it was not opened';
  }
  // The headless browser's own errors: net::ERR_NAME_NOT_RESOLVED, net::ERR_TIMED_OUT, ...
  const browserCode = /net::(ERR_[A-Z0-9_]+)/.exec(msg);
  if (browserCode) {
    if (/^ERR_(?:INTERNET_DISCONNECTED|NETWORK_CHANGED|NAME_RESOLUTION_FAILED|NETWORK_IO_SUSPENDED)$/.test(browserCode[1])) return NO_CONNECTION;
    if (/NAME_NOT_RESOLVED/.test(browserCode[1])) return NOT_REGISTERED;
    if (/TIMED_OUT/.test(browserCode[1])) return TOO_SLOW;
    if (/TOO_MANY_REDIRECTS/.test(browserCode[1])) return 'the website keeps sending the reader on to other pages';
    return NOT_OPENED;
  }
  // Before "does not exist": the lookup failed with "getaddrinfo EAI_AGAIN", or this machine has no
  // route to the internet at all.
  if (/EAI_AGAIN|ENETUNREACH|ENETDOWN/.test(text)) return NO_CONNECTION;
  if (/ENOTFOUND|EAI_NONAME|EAI_NODATA|getaddrinfo/i.test(text)) return NOT_REGISTERED;
  if (/redirects too many times/i.test(msg)) return 'the website keeps sending the reader on to other pages';
  // Before the time-outs: a page cut off halfway is Node's "aborted" with ECONNRESET.
  if (/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|EPIPE|EPROTO|socket hang up|certificate|SSL|TLS|stopped sending/i.test(text)) {
    return NOT_OPENED;
  }
  if (/timeout|timed out|TIMEDOUT|aborted/i.test(text)) return TOO_SLOW;
  if (/placeholder|parked|no content/i.test(msg)) return 'the website has no content yet (it shows a parked or placeholder page)';
  if (/CAPTCHA|anti-bot/i.test(msg)) return 'the website blocks automatic reading';
  if (/\bHTTP (?:404|410)\b/.test(msg)) return 'this page was not found on the website (the link may be old or mistyped)';
  const status = /\bHTTP (\d{3})\b/.exec(msg);
  if (status) return `the website returned an error (HTTP ${status[1]})`;
  return 'the website could not be read';
}

// A link read from a QR code or card.
function friendlyCrawlWarning(link, err) {
  return `Link found (${link}), but ${crawlProblem(err)}. Check the link with the visitor or enter their details by hand.`;
}

// A website address a salesperson typed: any host name with a dot and a letter ending (pumps.ae,
// kbl.co.uk, vguard.store), with or without http(s):// and a page path. QR text keeps the stricter
// isSingleUrl, so ordinary card text is never mistaken for a link. With http(s):// any host is
// accepted here; the crawler's address guard then refuses private and local ones.
function isWebsiteAddress(text) {
  const t = String(text || '').trim();
  if (!t || /\s/.test(t) || t.includes('@')) return false;
  const withScheme = /^https?:\/\//i.test(t);
  let u;
  try { u = new URL(withScheme ? t : `https://${t}`); } catch { return false; }
  if (!u.hostname) return false;
  return withScheme || /^([a-z0-9-]+\.)+([a-z]{2,}|xn--[a-z0-9-]+)$/i.test(u.hostname);
}

// A website the salesperson typed and asked to read (Fetch Info).
function websiteWarning(link, err) {
  return `Could not read ${link}: ${crawlProblem(err)}. Check the address, or type the details by hand.`;
}

// Reading a site stops after this long, so the stall never waits minutes for a slow or broken site.
const CRAWL_BUDGET_MS = 30000;
const sameText = (a, b) => String(a || '').trim().toLowerCase().replace(/\s+/g, ' ') === String(b || '').trim().toLowerCase().replace(/\s+/g, ' ');

router.post('/parse-text', requireAuth, async (req, res) => {
  const { rawText } = req.body || {};
  // purpose 'website': the Fetch Info button, so the text must be a website address.
  const forWebsite = req.body?.purpose === 'website';
  if (!rawText || typeof rawText !== 'string') {
    return res.status(400).json({ error: forWebsite ? 'Enter the website address first' : 'rawText is required' });
  }
  const isLink = forWebsite ? isWebsiteAddress(rawText) : isSingleUrl(rawText);
  if (forWebsite && (rawText.length > 2000 || !isLink)) {
    return res.status(400).json({ error: 'Enter the website address, for example company.com' });
  }
  // A QR code holds at most about 4 KB; anything far beyond that is not a scan.
  if (rawText.length > 10000) {
    return res.status(400).json({ error: 'Scanned text is too long (max 10000 characters)' });
  }

  const qrFormat = detectQrFormat(rawText);
  let fields = parseRawText(rawText);
  let crawled = false;
  let sourceType = qrFormat === 'text' ? 'text' : qrFormat;
  let crawlWarning = '';

  // A wa.me link already holds the number; fetching the WhatsApp page only added a second or more.
  if (isLink && qrFormat !== 'whatsapp_url') {
    const link = rawText.trim();
    // A typed site is read as https:// unless it says otherwise: the same address isWebsiteAddress
    // accepted, including names with a digit after the first dot (shop.3m.com).
    const target = forWebsite && !/^https?:\/\//i.test(link) ? `https://${link}` : link;
    try {
      const crawlRes = await crawlQrUrl(target, { budgetMs: CRAWL_BUDGET_MS });
      fields = crawlRes.fields;
      crawled = true;
      sourceType = crawlRes.sourceType;
    } catch (err) {
      crawlWarning = forWebsite ? websiteWarning(link, err) : friendlyCrawlWarning(link, err);
    }
  }
  // A web page often repeats its own name where a person's name would be; that is not a contact.
  // A name given as a name is kept: a sole trader's vCard ("Anil Shah" of "Anil Shah") in the code
  // itself or at its link.
  const readFromWebPage = crawled && /html/.test(sourceType);
  if (readFromWebPage && fields && fields.contactName && sameText(fields.contactName, fields.companyName)) fields.contactName = '';

  const fieldSources = buildExtractedFieldSources(fields);
  res.json({
    rawText,
    qrFormat,
    fields,
    fieldSources,
    fieldWarnings: validateExtractedFields(fields),
    crawled,
    sourceType,
    crawlWarning,
  });
});

function hasValidImageSignature(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return true;
  // JPEG: FF D8 FF
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return true;
  // GIF: GIF87a / GIF89a
  if (buf.subarray(0, 4).toString('ascii') === 'GIF8') return true;
  // BMP: BM
  if (buf[0] === 0x42 && buf[1] === 0x4D) return true;
  // WEBP: RIFF....WEBP
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return true;
  return false;
}

// How much of a lead a read gives the salesperson: the fields the form needs, then the OCR's own
// confidence to break ties.
function readScore(fields, confidence) {
  const found = ['contactName', 'companyName', 'mobile', 'email'].filter((k) => fields[k]).length;
  return found * 25 + Number(confidence || 0);
}
const GOOD_ENOUGH_SCORE = 4 * 25 + 85;

router.post('/ocr-image', requireAuth, (req, res, next) => {
  // cardImage: the photo. cleanImage (optional): the same photo after the app evened out its
  // lighting, which reads better when the card is dim or half in shadow and worse when it is not.
  upload.fields([{ name: 'cardImage', maxCount: 1 }, { name: 'cleanImage', maxCount: 1 }])(req, res, (err) => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE'
        ? 'Business card image exceeds 8 MB upload limit'
        : err.message;
      return res.status(400).json({ error: msg });
    }
    next();
  });
}, async (req, res) => {
  const card = req.files && req.files.cardImage && req.files.cardImage[0];
  const clean = req.files && req.files.cleanImage && req.files.cleanImage[0];
  if (!card || !card.buffer || card.buffer.length === 0) {
    return res.status(400).json({ error: 'No business card image uploaded' });
  }
  if (!hasValidImageSignature(card.buffer) || (clean && !hasValidImageSignature(clean.buffer))) {
    return res.status(400).json({ error: 'Corrupted or unrecognized image file bytes' });
  }

  let worker = null;
  try {
    worker = await createWorker('eng', 1, OCR_WORKER_OPTIONS);
    const readImage = async (buffer, variant) => {
      const { data } = await worker.recognize(buffer, {}, { text: true, blocks: true });
      const rawText = columnAwareText(data) || data?.text || '';
      const confidence = Number(data?.confidence || 0);
      const fields = parseRawText(rawText);
      return { rawText, confidence, fields, variant, score: readScore(fields, confidence) };
    };
    // Read the photo as taken; only when that read is weak, read the cleaned copy and keep the better.
    let best = await readImage(card.buffer, 'original');
    if (clean && best.score < GOOD_ENOUGH_SCORE) {
      const second = await readImage(clean.buffer, 'cleaned');
      if (second.score > best.score) best = second;
    }
    const { rawText, confidence, fields } = best;
    const fieldSources = buildExtractedFieldSources(fields);
    // Below 80% the read is a draft, not an answer: the app says so and asks for a check.
    res.json({
      rawText,
      confidence,
      lowConfidence: confidence > 0 && confidence < 80,
      fields,
      fieldSources,
      fieldWarnings: validateExtractedFields(fields, rawText),
      imageUsed: best.variant,
    });
  } catch (err) {
    res.status(400).json({ error: `OCR could not process this image: ${err.message}` });
  } finally {
    if (worker) {
      await worker.terminate().catch(() => {});
    }
  }
});

module.exports = router;
