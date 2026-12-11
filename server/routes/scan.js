const express = require('express');
const multer = require('multer');
const { createWorker } = require('tesseract.js');
const { requireAuth } = require('../middleware/auth');
const { parseRawText, validateExtractedFields, isSingleUrl, detectQrFormat } = require('../utils/cardParser');
const { crawlQrUrl } = require('../utils/urlCrawler');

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

  if (isSingleUrl(rawText)) {
    try {
      const crawlRes = await crawlQrUrl(rawText);
      fields = crawlRes.fields;
      crawled = true;
      sourceType = crawlRes.sourceType;
    } catch (err) {
      crawlWarning = `QR link detected (${rawText.trim()}), auto-crawl skipped: ${err.message}`;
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

router.post('/ocr-image', requireAuth, (req, res, next) => {
  upload.single('cardImage')(req, res, (err) => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE'
        ? 'Business card image exceeds 8 MB upload limit'
        : err.message;
      return res.status(400).json({ error: msg });
    }
    next();
  });
}, async (req, res) => {
  if (!req.file || !req.file.buffer || req.file.buffer.length === 0) {
    return res.status(400).json({ error: 'No business card image uploaded' });
  }
  if (!hasValidImageSignature(req.file.buffer)) {
    return res.status(400).json({ error: 'Corrupted or unrecognized image file bytes' });
  }

  let worker = null;
  try {
    worker = await createWorker('eng', 1, { errorHandler: () => {} });
    const { data } = await worker.recognize(req.file.buffer);
    const rawText = data?.text || '';
    const confidence = Number(data?.confidence || 0);
    const fields = parseRawText(rawText);
    const fieldSources = buildExtractedFieldSources(fields);
    // Below 80% the read is a draft, not an answer: the app says so and asks for a check.
    res.json({
      rawText,
      confidence,
      lowConfidence: confidence > 0 && confidence < 80,
      fields,
      fieldSources,
      fieldWarnings: validateExtractedFields(fields),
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
