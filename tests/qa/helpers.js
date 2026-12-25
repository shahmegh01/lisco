// Shared setup for the QA audit suite (tests/qa/*.test.js).
//
// Two ways to run:
//   1. Against a server that is already running (the local site under test):
//        QA_BASE_URL=http://localhost:3100 QA_ADMIN_PASSWORD=... QA_SALES_PASSWORD=... npm run test:qa
//      The accounts admin / rahul / priya / arjun / neha from `npm run seed` must exist with those passwords.
//   2. With no QA_BASE_URL: each file starts its own app on a throwaway SQLite database seeded with
//      the demo data, so the suite can run anywhere (CI, a fresh clone) without touching real data.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ADMIN_PASSWORD = process.env.QA_ADMIN_PASSWORD || 'AdminQa2026x';
const SALES_PASSWORD = process.env.QA_SALES_PASSWORD || 'SalesQa2026x';

const CHROME_PATHS = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
];
const browserExe = CHROME_PATHS.find((p) => p && fs.existsSync(p));

let server = null;
let db = null;
let tmpDb = null;
let tmpBranding = null;

async function start() {
  if (process.env.QA_BASE_URL) {
    return process.env.QA_BASE_URL.replace(/\/$/, '');
  }
  tmpDb = path.join(os.tmpdir(), `leadpro-qa-${process.pid}-${Date.now()}.db`);
  process.env.SQLITE_PATH = tmpDb;
  process.env.DB_CLIENT = 'sqlite';
  process.env.INITIAL_ADMIN_PASSWORD = ADMIN_PASSWORD;
  process.env.INITIAL_SALES_PASSWORD = SALES_PASSWORD;
  // A logo or signature a test uploads or removes lives in its own throwaway folder, never in the
  // live app's data/branding.
  tmpBranding = fs.mkdtempSync(path.join(os.tmpdir(), `leadpro-qa-branding-${process.pid}-`));
  process.env.BRANDING_DIR = tmpBranding;
  require('../../server/config').brandingDir = tmpBranding; // also when the config was loaded earlier
  db = require('../../server/db');
  const { createApp } = require('../../server/index');
  await db.initDb({ seed: true });
  const app = createApp();
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  return `http://127.0.0.1:${server.address().port}`;
}

async function stop() {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (db) await db.closeDb().catch(() => {});
  if (tmpDb) for (const f of [tmpDb, `${tmpDb}-wal`, `${tmpDb}-shm`]) fs.rmSync(f, { force: true });
  if (tmpBranding) fs.rmSync(tmpBranding, { recursive: true, force: true });
}

function client(base) {
  async function api(method, url, { token, body, headers = {} } = {}) {
    const h = { ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    let payload;
    if (body !== undefined) {
      if (typeof body === 'string' || body instanceof FormData) payload = body;
      else { payload = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
    }
    const res = await fetch(base + url, { method, headers: h, body: payload });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json, headers: res.headers };
  }
  async function login(identifier, password) {
    const r = await api('POST', '/api/auth/login', { body: { identifier, password } });
    if (r.status !== 200) throw new Error(`login ${identifier} failed: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.token;
  }
  return {
    api,
    login,
    admin: () => login('admin', ADMIN_PASSWORD),
    rep: (u = 'rahul') => login(u, SALES_PASSWORD),
  };
}

// A unique 10-digit Indian mobile so duplicate detection never trips between runs.
function uniqueMobile() {
  const n = String(Date.now()).slice(-8) + String(Math.floor(Math.random() * 10));
  return `9${n.slice(0, 9)}`;
}

async function firstActiveExhibitionFor(c, token) {
  const r = await c.api('GET', '/api/auth/me', { token });
  const ex = r.body.exhibitions.find((e) => e.status === 'active');
  return ex && ex.id;
}

async function launchBrowser() {
  const { chromium } = require('playwright-core');
  return chromium.launch({ executablePath: browserExe });
}

module.exports = {
  ADMIN_PASSWORD,
  SALES_PASSWORD,
  browserExe,
  start,
  stop,
  client,
  uniqueMobile,
  firstActiveExhibitionFor,
  launchBrowser,
};
