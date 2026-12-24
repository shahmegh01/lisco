// Camera capture: the saved photo must be the camera's whole frame, not the shape of the on-screen
// preview. A fake camera is injected (a canvas stream with coloured corner markers) so the test can
// prove the four corners of the frame survive the capture on both landscape and portrait streams.
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

const testDbPath = path.join(__dirname, '..', 'data', `ui-cam-${Date.now()}.db`);
process.env.SQLITE_PATH = testDbPath;
process.env.DB_CLIENT = 'sqlite';
// Tests choose the first password; a real first run generates a random one.
process.env.INITIAL_ADMIN_PASSWORD = 'admin123';
process.env.INITIAL_SALES_PASSWORD = 'sales123';
process.env.PORT = '0';

const db = require('../server/db');
const { createApp } = require('../server/index');

const CHROME_PATHS = [
  process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
];
const browserExe = CHROME_PATHS.find((p) => p && fs.existsSync(p));

const MARKERS = {
  topLeft: [254, 0, 0],
  topRight: [0, 254, 0],
  bottomLeft: [0, 0, 254],
  bottomRight: [255, 255, 0],
};

let server;
let baseUrl;
let browser;

test.before(async () => {
  assert.ok(browserExe, 'Chrome or Edge binary must be installed to run UI tests');
  await db.initDb({ seed: true });
  const app = createApp();
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
  browser = await chromium.launch({
    executablePath: browserExe,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu'],
  });
});

test.after(async () => {
  if (browser) await browser.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.closeDb();
  if (fs.existsSync(testDbPath)) {
    try { fs.unlinkSync(testDbPath); } catch {}
  }
});

// Replace the camera with a canvas stream of an exact size, with a coloured block in each corner.
function fakeCamera(width, height) {
  return `(() => {
    const W = ${width}, H = ${height};
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    const mark = Math.max(8, Math.round(Math.min(W, H) * 0.12));
    function paint() {
      ctx.fillStyle = '#202020';
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = 'rgb(254,0,0)';   ctx.fillRect(0, 0, mark, mark);
      ctx.fillStyle = 'rgb(0,254,0)';   ctx.fillRect(W - mark, 0, mark, mark);
      ctx.fillStyle = 'rgb(0,0,254)';   ctx.fillRect(0, H - mark, mark, mark);
      ctx.fillStyle = 'rgb(255,255,0)'; ctx.fillRect(W - mark, H - mark, mark, mark);
    }
    paint();
    setInterval(paint, 150);
    const stream = canvas.captureStream(10);
    navigator.mediaDevices.getUserMedia = async () => stream;
    navigator.mediaDevices.enumerateDevices = async () => [];
  })();`;
}

async function captureFrame(page) {
  return page.evaluate(async () => {
    const img = document.getElementById('previewImage');
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const px = (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data).slice(0, 3);
    const box = document.getElementById('cameraBox').getBoundingClientRect();
    return {
      width: img.naturalWidth,
      height: img.naturalHeight,
      corners: {
        topLeft: px(2, 2),
        topRight: px(img.naturalWidth - 3, 2),
        bottomLeft: px(2, img.naturalHeight - 3),
        bottomRight: px(img.naturalWidth - 3, img.naturalHeight - 3),
      },
      box: { width: Math.round(box.width), height: Math.round(box.height) },
    };
  });
}

function assertColour(actual, expected, label) {
  const close = actual.every((v, i) => Math.abs(v - expected[i]) <= 40);
  assert.ok(close, `${label} corner should be rgb(${expected.join(',')}), got rgb(${actual.join(',')})`);
}

async function runCameraCase({ width, height, viewport, label }) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await page.addInitScript(fakeCamera(width, height));

  await page.goto(`${baseUrl}/app`, { waitUntil: 'networkidle' });
  await page.fill('#loginIdentifier', 'rahul');
  await page.fill('#loginPassword', 'sales123');
  await page.click('#loginSubmitBtn');
  await page.waitForSelector('#homeScreenPane:not(.hidden)');
  await page.click('#startNewEnquiryBtn');
  await page.waitForSelector('#stepScanPane:not(.hidden)');

  // "Scan visiting card" on Home opens the camera by itself.
  await page.waitForSelector('#cameraVideo:not(.hidden)');
  await page.waitForFunction(() => {
    const v = document.getElementById('cameraVideo');
    return v.videoWidth > 0;
  }, null, { timeout: 10000 });

  // The viewfinder must show the whole frame: its box takes the stream's shape, not a fixed crop.
  const live = await page.evaluate(() => {
    const box = document.getElementById('cameraBox');
    const rect = box.getBoundingClientRect();
    const video = document.getElementById('cameraVideo');
    return {
      boxAspect: rect.width / rect.height,
      frameAspect: video.videoWidth / video.videoHeight,
      objectFit: getComputedStyle(video).objectFit,
      boxHeight: Math.round(rect.height),
      viewportHeight: window.innerHeight,
    };
  });
  assert.ok(
    Math.abs(live.boxAspect - live.frameAspect) / live.frameAspect < 0.03,
    `${label}: viewfinder box should match the frame shape (box ${live.boxAspect.toFixed(3)} vs frame ${live.frameAspect.toFixed(3)})`,
  );
  assert.notEqual(live.objectFit, 'cover', `${label}: viewfinder must not crop with object-fit: cover`);
  assert.ok(live.boxHeight <= live.viewportHeight * 0.6, `${label}: viewfinder should leave the Capture button on screen`);

  await page.click('#captureOcrBtn');
  await page.waitForSelector('#previewImage:not(.hidden)');
  const shot = await captureFrame(page);

  assert.equal(shot.width, width, `${label}: captured image width should match the camera track`);
  assert.equal(shot.height, height, `${label}: captured image height should match the camera track`);
  for (const [name, colour] of Object.entries(MARKERS)) {
    assertColour(shot.corners[name], colour, `${label}: ${name}`);
  }
  assert.ok(
    Math.abs(shot.box.width / shot.box.height - width / height) / (width / height) < 0.03,
    `${label}: preview keeps the captured frame's shape after capture`,
  );
  assert.deepEqual(pageErrors, [], `${label}: no page errors`);
  await context.close();
}

test('UI CAM10: camera capture keeps the full landscape frame on a phone viewport', async () => {
  await runCameraCase({
    width: 640,
    height: 480,
    viewport: { width: 390, height: 844 },
    label: 'landscape 640x480',
  });
});

test('UI CAM20: camera capture keeps the full portrait frame on a phone viewport', async () => {
  await runCameraCase({
    width: 360,
    height: 640,
    viewport: { width: 390, height: 844 },
    label: 'portrait 360x640',
  });
});
