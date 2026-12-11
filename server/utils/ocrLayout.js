// Tesseract reads a two-column card straight across, joining the name on the left to the website
// on the right. Where several lines share a wide empty gap at the same place, that gap is the space
// between the columns: read the left column top to bottom, then the right one.
function columnAwareText(data) {
  const lines = [];
  for (const block of data?.blocks || []) {
    for (const para of block.paragraphs || []) {
      for (const line of para.lines || []) {
        const words = (line.words || []).filter((w) => w.text && w.text.trim()).sort((a, b) => a.bbox.x0 - b.bbox.x0);
        if (words.length) lines.push(words);
      }
    }
  }
  if (lines.length < 3) return null;
  const heights = lines.flat().map((w) => w.bbox.y1 - w.bbox.y0).sort((a, b) => a - b);
  const wordHeight = heights[Math.floor(heights.length / 2)] || 1;
  const left = Math.min(...lines.map((ws) => ws[0].bbox.x0));
  const right = Math.max(...lines.map((ws) => ws[ws.length - 1].bbox.x1));
  const gaps = [];
  for (const ws of lines) {
    for (let i = 1; i < ws.length; i++) {
      const a = ws[i - 1].bbox.x1; const b = ws[i].bbox.x0;
      if (b - a > wordHeight * 2) gaps.push([a, b]);
    }
  }
  // The gutter: a point inside the most wide gaps, away from the card's edges.
  let gutter = null; let best = 0;
  for (const [a, b] of gaps) {
    const x = (a + b) / 2;
    if (x < left + (right - left) * 0.2 || x > left + (right - left) * 0.8) continue;
    const n = gaps.filter(([c, d]) => c <= x && x <= d).length;
    if (n > best) { best = n; gutter = x; }
  }
  if (best < 2) return null;
  const cols = [[], []];
  for (const ws of lines) {
    const y = ws[0].bbox.y0;
    const l = ws.filter((w) => (w.bbox.x0 + w.bbox.x1) / 2 < gutter).map((w) => w.text);
    const r = ws.filter((w) => (w.bbox.x0 + w.bbox.x1) / 2 >= gutter).map((w) => w.text);
    if (l.length) cols[0].push([y, l.join(' ')]);
    if (r.length) cols[1].push([y, r.join(' ')]);
  }
  return cols.map((c) => c.sort((a, b) => a[0] - b[0]).map(([, t]) => t).join('\n')).join('\n');
}

module.exports = { columnAwareText };
