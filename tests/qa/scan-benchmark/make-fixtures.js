// Builds the scan benchmark images: printed business cards for OCR and QR codes, each in a clean
// version and in the ways a phone photo at a busy stall goes wrong (blur, tilt, glare, noise, small
// or far-away codes, heavy JPEG). Writes fixtures/qr/*, fixtures/ocr/* and fixtures/manifest.json.
//
// Needs the `qrcode` encoder, which the app itself does not use, so it is not a project dependency:
//   npm install --no-save qrcode && node tests/qa/scan-benchmark/make-fixtures.js
// The generated images are kept in the repo, so running the benchmark does not need this step.
const fs = require('node:fs');
const path = require('node:path');
const QRCode = require('qrcode');
const { chromium } = require('playwright-core');
const people = require('./people');
const { browserExe } = require('../helpers');

const OUT = path.join(__dirname, 'fixtures');

const fmtPhone = (m) => `+91 ${m.slice(3, 8)} ${m.slice(8)}`;

// ---------- QR payloads in the formats visitors' phones and badges actually produce ----------
const qrPayloads = {
  vcard: (p) => [
    'BEGIN:VCARD', 'VERSION:3.0', `N:${p.contactName.split(' ').slice(1).join(' ')};${p.contactName.split(' ')[0]};;;`,
    `FN:${p.contactName}`, `ORG:${p.companyName}`, `TITLE:${p.designation}`, `TEL;TYPE=CELL:${p.mobile}`,
    `EMAIL:${p.email}`, `URL:https://${p.website}`, `ADR;TYPE=WORK:;;${p.address.replace(/,/g, '\\,')};${p.city};${p.state};${p.pincode};India`,
    'END:VCARD',
  ].join('\n'),
  mecard: (p) => `MECARD:N:${p.contactName};ORG:${p.companyName};TEL:${p.mobile};EMAIL:${p.email};URL:https://${p.website};ADR:${p.address}, ${p.city}, ${p.state} ${p.pincode};NOTE:${p.designation};;`,
  json: (p) => JSON.stringify({ name: p.contactName, company: p.companyName, title: p.designation, mobile: p.mobile, email: p.email, website: p.website, address: `${p.address}, ${p.city}`, city: p.city, state: p.state, pincode: p.pincode }),
  labelled: (p) => [`Name: ${p.contactName}`, `Company: ${p.companyName}`, `Designation: ${p.designation}`, `Mobile: ${fmtPhone(p.mobile)}`, `Email: ${p.email}`, `Website: ${p.website}`, `Address: ${p.address}, ${p.city} ${p.pincode}`].join('\n'),
  whatsapp: (p) => `https://wa.me/${p.mobile.slice(1)}`,
};
// Fields each format can carry, so a vCard is not marked wrong for a field a wa.me link never holds.
const qrFieldsCarried = {
  vcard: ['contactName', 'companyName', 'designation', 'mobile', 'email', 'website', 'city', 'pincode'],
  mecard: ['contactName', 'companyName', 'designation', 'mobile', 'email', 'website', 'city', 'pincode'],
  json: ['contactName', 'companyName', 'designation', 'mobile', 'email', 'website', 'city', 'pincode'],
  labelled: ['contactName', 'companyName', 'designation', 'mobile', 'email', 'website', 'pincode'],
  whatsapp: ['mobile'],
};

// How the QR is photographed. size = QR module size in px in the final image.
const qrConditions = [
  { id: 'clean', module: 8, desc: 'Sharp, straight, well lit' },
  { id: 'small', module: 3, desc: 'Far away: 3 px per module' },
  { id: 'tiny', module: 2, desc: 'Very far: 2 px per module' },
  { id: 'rot20', module: 6, rotate: 20, desc: 'Tilted 20 degrees' },
  { id: 'rot45', module: 6, rotate: 45, desc: 'Tilted 45 degrees' },
  { id: 'skew', module: 6, skew: 0.35, desc: 'Held at an angle (perspective skew)' },
  { id: 'blur2', module: 6, blur: 2, desc: 'Out of focus (2 px blur)' },
  { id: 'blur4', module: 6, blur: 4, desc: 'Badly out of focus (4 px blur)' },
  { id: 'noise', module: 6, noise: 40, desc: 'Dim hall, grainy sensor' },
  { id: 'lowcontrast', module: 6, contrast: 0.35, brightness: 0.75, desc: 'Washed out, low contrast' },
  { id: 'shadow', module: 6, shadow: true, desc: 'Hand shadow across half the code' },
  { id: 'glare', module: 6, glare: true, desc: 'Glare spot on a glossy badge' },
  { id: 'inverted', module: 6, invert: true, desc: 'White code on a dark badge' },
  { id: 'jpeg20', module: 5, jpeg: 0.2, desc: 'Heavy JPEG compression' },
  { id: 'photo12mp', module: 7, photo: { w: 4000, h: 3000 }, jpeg: 0.85, desc: 'Code small in a 12 MP phone photo' },
];

// ---------- Business card layouts ----------
function cardHtml(p, layout) {
  const phone = fmtPhone(p.mobile);
  const addr = `${p.address}, ${p.city} - ${p.pincode}`;
  const base = 'margin:0;font-family:Arial,Helvetica,sans-serif;';
  const layouts = {
    classic: `<div id="card" style="${base}width:350px;height:200px;background:#fff;color:#111;padding:18px 20px;box-sizing:border-box;">
      <div style="font-size:19px;font-weight:bold">${p.contactName}</div>
      <div style="font-size:11px;color:#444;margin-bottom:10px">${p.designation}</div>
      <div style="font-size:13px;font-weight:bold;color:#b00020;margin-bottom:8px">${p.companyName}</div>
      <div style="font-size:10.5px;line-height:1.5">${phone}<br>${p.email}<br>${p.website}<br>${addr}</div></div>`,
    banner: `<div id="card" style="${base}width:350px;height:200px;background:#fff;color:#222;box-sizing:border-box;text-align:center;">
      <div style="background:#0b3d6e;color:#fff;font-size:14px;font-weight:bold;padding:9px 0">${p.companyName}</div>
      <div style="font-size:17px;font-weight:bold;margin-top:12px">${p.contactName}</div>
      <div style="font-size:10.5px;color:#555;margin-bottom:8px">${p.designation}</div>
      <div style="font-size:10px;line-height:1.5">Mob: ${phone} | ${p.email}<br>${p.website}<br>${addr}</div></div>`,
    dark: `<div id="card" style="${base}width:350px;height:200px;background:#1d2733;color:#f2f2f2;padding:18px 20px;box-sizing:border-box;">
      <div style="font-size:13px;font-weight:bold;color:#f5b041;letter-spacing:1px;text-transform:uppercase">${p.companyName}</div>
      <div style="font-size:18px;font-weight:bold;margin-top:14px">${p.contactName}</div>
      <div style="font-size:10.5px;color:#c9d1d9;margin-bottom:10px">${p.designation}</div>
      <div style="font-size:10px;line-height:1.5">M: ${phone}<br>E: ${p.email}<br>W: ${p.website}<br>${addr}</div></div>`,
    twocol: `<div id="card" style="${base}width:350px;height:200px;background:#f7f4ec;color:#222;padding:16px;box-sizing:border-box;display:flex;gap:14px;">
      <div style="flex:1;border-right:2px solid #b00020;padding-right:10px">
        <div style="font-size:12px;font-weight:bold;color:#b00020">${p.companyName}</div>
        <div style="font-size:16px;font-weight:bold;margin-top:26px">${p.contactName}</div>
        <div style="font-size:10px;color:#555">${p.designation}</div></div>
      <div style="flex:1.2;font-size:9.5px;line-height:1.7;padding-top:6px">Tel: ${phone}<br>Email: ${p.email}<br>Web: ${p.website}<br>${p.address},<br>${p.city} - ${p.pincode}</div></div>`,
    smallprint: `<div id="card" style="${base}width:350px;height:200px;background:#fff;color:#333;padding:14px 16px;box-sizing:border-box;">
      <div style="font-size:15px;font-weight:bold">${p.contactName}</div>
      <div style="font-size:8.5px;color:#666;margin-bottom:6px">${p.designation}, ${p.companyName}</div>
      <div style="font-size:8px;line-height:1.45;margin-top:40px">${phone} &middot; ${p.email}<br>${p.website}<br>${addr}</div></div>`,
  };
  return `<!doctype html><html><body style="margin:0;background:#fff">${layouts[layout]}</body></html>`;
}

const ocrLayouts = ['classic', 'banner', 'dark', 'twocol', 'smallprint'];
const ocrConditions = [
  { id: 'scan', desc: 'Flat scan, 1050 px wide (300 dpi)' },
  { id: 'photo', photo: { w: 1600, h: 1200 }, scale: 0.85, rotate: 3, blur: 0.6, jpeg: 0.75, desc: 'Phone photo on a table, slight tilt' },
  { id: 'lowres', scale: 0.48, desc: 'Low resolution, 500 px wide' },
  { id: 'blur', blur: 1.5, desc: 'Out of focus (1.5 px blur)' },
  { id: 'rot8', rotate: 8, desc: 'Tilted 8 degrees' },
  { id: 'skew', skew: 0.18, desc: 'Held at an angle (perspective skew)' },
  { id: 'noise', noise: 35, jpeg: 0.9, desc: 'Dim hall, grainy sensor' },
  { id: 'dim', contrast: 0.5, brightness: 0.6, desc: 'Poor lighting, low contrast' },
  { id: 'shadow', shadow: true, desc: 'Shadow across half the card' },
  { id: 'jpeg25', jpeg: 0.25, desc: 'Heavy JPEG compression' },
];

// Runs in the page: draws a source image with the condition applied and returns a data URL.
function degradeInPage({ src, cond, pad }) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const scale = cond.scale || 1;
      const sw = Math.round(img.width * scale);
      const sh = Math.round(img.height * scale);
      // A tilted or skewed image needs room around it, or its corners are cut off.
      const extra = cond.rotate || cond.skew ? Math.round(Math.max(sw, sh) * 0.3) : 0;
      const W = cond.photo ? cond.photo.w : sw + (pad + extra) * 2;
      const H = cond.photo ? cond.photo.h : sh + (pad + extra) * 2;
      const c = document.createElement('canvas');
      c.width = W; c.height = H;
      const ctx = c.getContext('2d');
      if (cond.photo) {
        const g = ctx.createLinearGradient(0, 0, W, H);
        g.addColorStop(0, '#8a7f72'); g.addColorStop(1, '#5e554c');
        ctx.fillStyle = g;
      } else {
        ctx.fillStyle = cond.invert ? '#1b2430' : '#ffffff';
      }
      ctx.fillRect(0, 0, W, H);
      const filters = [];
      if (cond.blur) filters.push(`blur(${cond.blur}px)`);
      if (cond.contrast) filters.push(`contrast(${cond.contrast})`);
      if (cond.brightness) filters.push(`brightness(${cond.brightness})`);
      if (cond.invert) filters.push('invert(1)');
      ctx.filter = filters.join(' ') || 'none';
      ctx.save();
      ctx.translate(W / 2, H / 2);
      if (cond.rotate) ctx.rotate((cond.rotate * Math.PI) / 180);
      if (cond.skew) ctx.transform(1, cond.skew * 0.25, -cond.skew, 1 - cond.skew * 0.3, 0, 0);
      ctx.drawImage(img, -sw / 2, -sh / 2, sw, sh);
      ctx.restore();
      ctx.filter = 'none';
      if (cond.contrast && !cond.photo) {
        // A dim photo is dim all over, not only where the card is.
        ctx.globalCompositeOperation = 'multiply';
        ctx.fillStyle = `rgb(${Math.round(255 * (cond.brightness || 1))},${Math.round(255 * (cond.brightness || 1))},${Math.round(255 * (cond.brightness || 1))})`;
        ctx.fillRect(0, 0, W, H);
        ctx.globalCompositeOperation = 'source-over';
      }
      if (cond.shadow) {
        const g = ctx.createLinearGradient(0, 0, W, 0);
        g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(0.45, 'rgba(0,0,0,0)'); g.addColorStop(0.6, 'rgba(0,0,0,0.55)'); g.addColorStop(1, 'rgba(0,0,0,0.6)');
        ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
      }
      if (cond.glare) {
        const r = Math.min(W, H) * 0.16;
        const g = ctx.createRadialGradient(W * 0.58, H * 0.42, 0, W * 0.58, H * 0.42, r);
        g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(0.7, 'rgba(255,255,255,0.9)'); g.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
      }
      if (cond.noise) {
        const d = ctx.getImageData(0, 0, W, H);
        let seed = 12345;
        const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
        for (let i = 0; i < d.data.length; i += 4) {
          const n = (rnd() + rnd() + rnd() - 1.5) * cond.noise * 1.4;
          d.data[i] += n; d.data[i + 1] += n; d.data[i + 2] += n;
        }
        ctx.putImageData(d, 0, 0);
      }
      resolve(cond.jpeg ? c.toDataURL('image/jpeg', cond.jpeg) : c.toDataURL('image/png'));
    };
    img.src = src;
  });
}

function saveDataUrl(dataUrl, file) {
  fs.writeFileSync(file, Buffer.from(dataUrl.split(',')[1], 'base64'));
}

(async () => {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(path.join(OUT, 'qr'), { recursive: true });
  fs.mkdirSync(path.join(OUT, 'ocr'), { recursive: true });
  const browser = await chromium.launch({ executablePath: browserExe, headless: true });
  const page = await browser.newPage();
  await page.setContent('<html><body></body></html>');
  const manifest = { qr: [], ocr: [] };

  // QR: every condition with a vCard (the common badge format), and every format in the clean,
  // small and blurred conditions. Plus dense codes with low and high error correction under glare.
  const formats = Object.keys(qrPayloads);
  const jobs = [];
  qrConditions.forEach((cond, i) => jobs.push({ fmt: 'vcard', cond, person: i % people.length, ecc: 'M' }));
  formats.filter((f) => f !== 'vcard').forEach((fmt, fi) => {
    for (const cid of ['clean', 'small', 'blur2', 'rot20', 'photo12mp']) {
      jobs.push({ fmt, cond: qrConditions.find((c) => c.id === cid), person: (fi * 3 + cid.length) % people.length, ecc: 'M' });
    }
  });
  for (const ecc of ['L', 'H']) {
    for (const cid of ['clean', 'glare', 'small']) {
      jobs.push({ fmt: 'vcard', cond: qrConditions.find((c) => c.id === cid), person: 8, ecc, tag: `ecc${ecc}` });
    }
  }
  for (const job of jobs) {
    const p = people[job.person];
    const payload = qrPayloads[job.fmt](p);
    const png = await QRCode.toDataURL(payload, { errorCorrectionLevel: job.ecc, scale: job.cond.module, margin: 4 });
    const version = QRCode.create(payload, { errorCorrectionLevel: job.ecc }).version;
    const out = await page.evaluate(degradeInPage, { src: png, cond: job.cond, pad: 24 });
    const ext = job.cond.jpeg ? 'jpg' : 'png';
    const id = `qr-${job.fmt}-${job.cond.id}${job.tag ? `-${job.tag}` : ''}-p${job.person}`;
    saveDataUrl(out, path.join(OUT, 'qr', `${id}.${ext}`));
    manifest.qr.push({ id, file: `qr/${id}.${ext}`, format: job.fmt, condition: job.cond.id, conditionDesc: job.cond.desc, ecc: job.ecc, qrVersion: version, person: job.person, payload, fieldsCarried: qrFieldsCarried[job.fmt] });
  }

  // OCR: five layouts x ten conditions, a different visitor on each card.
  const cardPage = await browser.newPage({ deviceScaleFactor: 3 });
  for (const [li, layout] of ocrLayouts.entries()) {
    for (const [ci, cond] of ocrConditions.entries()) {
      const person = (li * 3 + ci) % people.length;
      await cardPage.setContent(cardHtml(people[person], layout));
      const shot = await cardPage.locator('#card').screenshot({ type: 'png' });
      const src = `data:image/png;base64,${shot.toString('base64')}`;
      const out = await page.evaluate(degradeInPage, { src, cond, pad: cond.photo ? 0 : 30 });
      const ext = cond.jpeg ? 'jpg' : 'png';
      const id = `ocr-${layout}-${cond.id}-p${person}`;
      saveDataUrl(out, path.join(OUT, 'ocr', `${id}.${ext}`));
      manifest.ocr.push({ id, file: `ocr/${id}.${ext}`, layout, condition: cond.id, conditionDesc: cond.desc, person });
    }
  }
  // One real-size phone photo of a card (12 MP), to time the upload path on what phones send.
  {
    const person = 4;
    await cardPage.setContent(cardHtml(people[person], 'classic'));
    const shot = await cardPage.locator('#card').screenshot({ type: 'png' });
    const out = await page.evaluate(degradeInPage, { src: `data:image/png;base64,${shot.toString('base64')}`, cond: { photo: { w: 4000, h: 3000 }, scale: 3.2, rotate: 2, blur: 1, jpeg: 0.85 }, pad: 0 });
    const id = `ocr-classic-photo12mp-p${person}`;
    saveDataUrl(out, path.join(OUT, 'ocr', `${id}.jpg`));
    manifest.ocr.push({ id, file: `ocr/${id}.jpg`, layout: 'classic', condition: 'photo12mp', conditionDesc: '12 MP phone photo of the card', person });
  }

  fs.writeFileSync(path.join(OUT, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await browser.close();
  console.log(`Wrote ${manifest.qr.length} QR and ${manifest.ocr.length} OCR images to ${OUT}`);
})().catch((e) => { console.error(e); process.exit(1); });
