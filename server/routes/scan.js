const express = require('express');
const multer = require('multer');
const { createWorker } = require('tesseract.js');
const { requireAuth } = require('../middleware/auth');
const { parseRawText, isSingleUrl } = require('../utils/cardParser');
const { crawlQrUrl } = require('../utils/urlCrawler');

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
});

router.post('/parse-text', requireAuth, async (req, res) => {
  const { rawText } = req.body || {};
  if (!rawText || typeof rawText !== 'string') {
    return res.status(400).json({ error: 'rawText is required' });
  }

  let fields = parseRawText(rawText);
  let crawled = false;
  let sourceType = 'text';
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

  res.json({ rawText, fields, crawled, sourceType, crawlWarning });
});

router.post('/ocr-image', requireAuth, upload.single('cardImage'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No business card image uploaded' });
  }

  let worker = null;
  try {
    worker = await createWorker('eng');
    const { data } = await worker.recognize(req.file.buffer);
    const rawText = data?.text || '';
    const fields = parseRawText(rawText);
    res.json({
      rawText,
      confidence: data?.confidence || 0,
      fields,
    });
  } catch (err) {
    res.status(500).json({ error: `OCR processing failed: ${err.message}` });
  } finally {
    if (worker) {
      await worker.terminate().catch(() => {});
    }
  }
});

module.exports = router;
