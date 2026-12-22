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

// The salesperson sees this at the stall, so it says what happened in plain words and what to do,
// not a network error code.
function friendlyCrawlWarning(link, err) {
  const msg = String(err && err.message || '');
  const code = String(err && (err.code || err.cause?.code) || '');
  let why;
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(msg + code)) {
    why = 'this website does not exist (the address is not registered or is misspelled)';
  } else if (/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|certificate|SSL|TLS/i.test(msg + code)) {
    why = 'the website could not be opened';
  } else if (/timeout|timed out|aborted/i.test(msg + code)) {
    why = 'the website took too long to respond';
  } else if (/placeholder|parked|no content/i.test(msg)) {
    why = 'the website has no content yet (it shows a parked or placeholder page)';
  } else if (/CAPTCHA|anti-bot/i.test(msg)) {
    why = 'the website blocks automatic reading';
  } else if (/HTTP \d+/.test(msg)) {
    why = `the website returned an error (${msg.match(/HTTP \d+/)[0]})`;
  } else {
    why = msg || 'the website could not be read';
  }
  return `Link found (${link}), but ${why}. Check the link with the visitor or enter their details by hand.`;
}

router.post('/parse-text', requireAuth, async (req, res) => {
  const { rawText } = req.body || {};
  if (!rawText || typeof rawText !== 'string') {
    return res.status(400).json({ error: 'rawText is required' });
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
  if (isSingleUrl(rawText) && qrFormat !== 'whatsapp_url') {
    try {
      const crawlRes = await crawlQrUrl(rawText);
      fields = crawlRes.fields;
      crawled = true;
      sourceType = crawlRes.sourceType;
    } catch (err) {
      crawlWarning = friendlyCrawlWarning(rawText.trim(), err);
    }
  }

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
