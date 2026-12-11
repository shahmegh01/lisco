// Tesseract's default (Otsu, 0) against Sauvola (2) thresholding, same OCR + parser as POST /api/scan/ocr-image.
// node tests/qa/scan-benchmark/compare-thresholding.js
const { createWorker } = require('tesseract.js');
const { parseRawText } = require('../../../server/utils/cardParser');
const people = require('./people');
const fs = require('fs');
const path = require('node:path');
const FIX = require('node:path').join(__dirname, 'fixtures') + '/';
const m = JSON.parse(fs.readFileSync(FIX + 'manifest.json'));
const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').replace(/^[\s,.;:|-]+|[\s,.;:|-]+$/g, '').trim();
const site = (s) => norm(s).replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/$/, '');
const d10 = (s) => String(s || '').replace(/\D/g, '').slice(-10);
const ok = (k, f, t) => {
  if (k === 'mobile') return d10(f[k]) === d10(t[k]);
  if (k === 'website') return site(f[k]) === site(t[k]);
  if (k === 'city') return norm(f.city) === norm(t.city) || norm(f.address).includes(norm(t.city));
  return norm(f[k]) === norm(t[k]);
};
const KEYS = ['contactName', 'companyName', 'designation', 'mobile', 'email', 'website', 'city', 'pincode'];
(async () => {
  const out = {};
  for (const method of ['0', '2']) {
    const w = await createWorker('eng', 1, { langPath: require('node:path').join(path.dirname(require.resolve('@tesseract.js-data/eng/package.json')), '4.0.0_best_int'), cacheMethod: 'none', errorHandler: () => {} });
    await w.setParameters({ thresholding_method: method });
    let cells = 0, good = 0, lead = 0, ms = 0; const byCond = {};
    for (const item of m.ocr) {
      const t0 = Date.now();
      const { data } = await w.recognize(fs.readFileSync(FIX + item.file));
      ms += Date.now() - t0;
      const f = parseRawText(data.text); const t = people[item.person];
      const g = KEYS.filter((k) => ok(k, f, t)).length; cells += KEYS.length; good += g;
      const lr = ['contactName', 'companyName', 'mobile'].every((k) => ok(k, f, t)); if (lr) lead++;
      (byCond[item.condition] ||= [0, 0]); byCond[item.condition][0] += lr ? 1 : 0; byCond[item.condition][1]++;
    }
    await w.terminate();
    out[method] = { fieldAccuracy: Math.round(good / cells * 1000) / 10, leadReady: `${lead}/${m.ocr.length}`, avgRecognizeMs: Math.round(ms / m.ocr.length), byCondition: Object.fromEntries(Object.entries(byCond).map(([k, v]) => [k, `${v[0]}/${v[1]}`])) };
  }
  console.log(JSON.stringify(out, null, 1));
  fs.writeFileSync(require('node:path').join(__dirname, '..', '..', '..', 'qa-reports', 'scan-benchmark', 'thresholding-comparison.json'), JSON.stringify(out, null, 1) + '\n');
})();
