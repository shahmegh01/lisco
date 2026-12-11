// Cleans up a business card photo before it is sent for OCR, in the phone's browser.
// The OCR engine turns an image black and white with one threshold for the whole picture, so a dim
// card on a lighter table goes entirely black and a shadow wipes out half the card. Here every pixel
// is compared with its own surroundings instead: ink differs from the paper next to it, whatever the
// lighting, and white-on-dark text comes out as dark-on-white like the rest. The image is also
// brought to a size the OCR reads well (small photos up, 12 MP photos down, which also makes the
// upload smaller).
(function (global) {
  const TARGET_LONG_SIDE = 1600;
  const MIN_LONG_SIDE = 1200;
  const MAX_LONG_SIDE = 2000;

  function loadImage(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Image could not be read')); };
      img.src = url;
    });
  }

  // Median grey level of each tile: ink covers a minority of any patch of card, so the median is
  // the paper (or the dark card) under it, and is not pulled toward the text the way an average is.
  function tilePercentile(values, w, h, tile, pct) {
    const tw = Math.ceil(w / tile); const th = Math.ceil(h / tile);
    const out = new Float32Array(tw * th);
    const hist = new Uint32Array(256);
    for (let ty = 0; ty < th; ty++) {
      for (let tx = 0; tx < tw; tx++) {
        hist.fill(0);
        let count = 0;
        for (let y = ty * tile; y < Math.min(h, (ty + 1) * tile); y++) {
          for (let x = tx * tile; x < Math.min(w, (tx + 1) * tile); x++) { hist[Math.min(255, values[y * w + x] | 0)]++; count++; }
        }
        let target = count * pct; let v = 0;
        while (v < 255 && target > hist[v]) { target -= hist[v]; v++; }
        out[ty * tw + tx] = v;
      }
    }
    return { grid: out, tw, th };
  }

  // Spread a tile grid back over every pixel, blending neighbouring tiles so no seams show.
  function smoothGrid({ grid, tw, th }, w, h, tile, spread = 1) {
    const sm = new Float32Array(tw * th);
    for (let ty = 0; ty < th; ty++) for (let tx = 0; tx < tw; tx++) {
      let s = 0; let n = 0;
      for (let dy = -spread; dy <= spread; dy++) for (let dx = -spread; dx <= spread; dx++) {
        const x = tx + dx; const y = ty + dy;
        if (x >= 0 && y >= 0 && x < tw && y < th) { s += grid[y * tw + x]; n++; }
      }
      sm[ty * tw + tx] = s / n;
    }
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const fy = Math.min(th - 1, Math.max(0, (y + 0.5) / tile - 0.5)); const y0 = Math.floor(fy); const y1 = Math.min(th - 1, y0 + 1); const ay = fy - y0;
      for (let x = 0; x < w; x++) {
        const fx = Math.min(tw - 1, Math.max(0, (x + 0.5) / tile - 0.5)); const x0 = Math.floor(fx); const x1 = Math.min(tw - 1, x0 + 1); const ax = fx - x0;
        out[y * w + x] = (sm[y0 * tw + x0] * (1 - ax) + sm[y0 * tw + x1] * ax) * (1 - ay) + (sm[y1 * tw + x0] * (1 - ax) + sm[y1 * tw + x1] * ax) * ay;
      }
    }
    return out;
  }

  // Returns { blob: the cleaned image (PNG), resized: the photo itself scaled down (JPEG), or null
  // when it was not too big, width, height, ms }.
  async function prepareCardImage(blobOrFile) {
    const t0 = performance.now();
    const img = await loadImage(blobOrFile);
    const long = Math.max(img.width, img.height);
    let scale = 1;
    if (long > MAX_LONG_SIDE) scale = TARGET_LONG_SIDE / long;
    else if (long < MIN_LONG_SIDE) scale = TARGET_LONG_SIDE / long;
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    // A 12 MP photo is sent at the reduced size too: the same text, a fraction of the upload.
    let resized = null;
    if (scale < 1) {
      ctx.drawImage(img, 0, 0, w, h);
      resized = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
    }
    // A touch of blur first, so sensor grain is not mistaken for ink.
    ctx.filter = 'blur(0.7px)';
    ctx.drawImage(img, 0, 0, w, h);
    ctx.filter = 'none';
    const frame = ctx.getImageData(0, 0, w, h);
    const px = frame.data;

    const n = w * h;
    const grey = new Float32Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 4) grey[i] = 0.299 * px[j] + 0.587 * px[j + 1] + 0.114 * px[j + 2];

    // The local paper, then how far each pixel stands out from it (ink is dark on a light card and
    // light on a dark one; both become dark here).
    const tile = Math.max(24, Math.round(Math.max(w, h) / 36));
    const bg = smoothGrid(tilePercentile(grey, w, h, tile, 0.5), w, h, tile, 1);
    const diff = new Float32Array(n);
    for (let i = 0; i < n; i++) diff[i] = Math.abs(grey[i] - bg[i]);

    // How strongly the ink stands out in this part of the card, so faint text in a dim corner is
    // stretched as far as crisp text in good light. The floor keeps sensor grain in blank areas
    // from being stretched into specks.
    const contrast = smoothGrid(tilePercentile(diff, w, h, tile * 2, 0.97), w, h, tile * 2, 1);
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      const ink = Math.min(1, Math.max(0, (diff[i] / Math.max(28, contrast[i]) - 0.2) / 0.6));
      const v = 255 - Math.round(255 * ink);
      px[j] = px[j + 1] = px[j + 2] = v;
      px[j + 3] = 255;
    }
    ctx.putImageData(frame, 0, 0);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    return { blob, resized, width: w, height: h, ms: performance.now() - t0 };
  }

  global.LeadProScanPrep = { prepareCardImage };
})(window);
