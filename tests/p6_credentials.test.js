// A fresh install must not have a known password, and a production start must refuse the
// placeholder JWT secret. This file deliberately does NOT set INITIAL_*_PASSWORD.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');

const testDbPath = path.join(__dirname, '..', 'data', `p6-test-${Date.now()}.db`);
process.env.SQLITE_PATH = testDbPath;
process.env.DB_CLIENT = 'sqlite';
process.env.PORT = '0';

const db = require('../server/db');
const { createApp } = require('../server/index');

let server;
let baseUrl;
let seedResult;

test.before(async () => {
  seedResult = await db.initDb({ seed: true });
  const app = createApp();
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.closeDb();
  if (fs.existsSync(testDbPath)) {
    try { fs.unlinkSync(testDbPath); } catch {}
  }
});

const login = async (identifier, password) => {
  const r = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier, password }),
  });
  return { status: r.status, body: await r.json() };
};

test('P6-1: a fresh install has no known password', async () => {
  assert.equal(seedResult.seeded, true);

  const adminRow = await db.get("SELECT password_hash, must_change_password FROM users WHERE username = 'admin'");
  assert.equal(await bcrypt.compare('admin123', adminRow.password_hash), false, 'admin123 must not open a fresh install');
  assert.equal(Number(adminRow.must_change_password), 1, 'the seeded admin must change its generated password');

  for (const rep of ['rahul', 'priya', 'arjun', 'neha']) {
    const row = await db.get('SELECT password_hash, must_change_password FROM users WHERE username = ?', [rep]);
    assert.equal(await bcrypt.compare('sales123', row.password_hash), false, `${rep} must not accept sales123`);
    assert.equal(Number(row.must_change_password), 1);
  }

  assert.equal((await login('admin', 'admin123')).status, 401);
  assert.equal((await login('rahul', 'sales123')).status, 401);
  assert.equal((await login('admin', 'password')).status, 401);

  // The generated password is only printed once, and is different for the two kinds of account.
  assert.equal(seedResult.credentials.length, 5);
  const admin = seedResult.credentials.find((c) => c.username === 'admin');
  const rahul = seedResult.credentials.find((c) => c.username === 'rahul');
  assert.ok(admin.password.length >= 20, 'generated admin password is long');
  assert.notEqual(admin.password, rahul.password, 'each kind of account gets its own generated password');
  assert.equal(admin.mustChangePassword, true);
});

test('P6-2: the generated password signs in, is blocked everywhere until changed, then works', async () => {
  const admin = seedResult.credentials.find((c) => c.username === 'admin');
  const first = await login('admin', admin.password);
  assert.equal(first.status, 200);
  assert.equal(first.body.user.must_change_password, true, 'login tells the app a change is required');
  const token = first.body.token;

  // Every other endpoint refuses until the password is set.
  const blocked = await fetch(`${baseUrl}/api/enquiries`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json()).code, 'password_change_required');

  const change = (body, t = token) => fetch(`${baseUrl}/api/auth/change-password`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  // A wrong current password is a 400 (the session is fine); 401 is only for a missing or ended session.
  assert.equal((await change({ current_password: 'wrong-one', new_password: 'BrandNewPass1' })).status, 400);
  assert.equal((await change({ current_password: admin.password, new_password: 'short1' })).status, 400);
  assert.equal((await change({ current_password: admin.password, new_password: 'onlylettershere' })).status, 400);
  assert.equal((await change({ current_password: admin.password, new_password: admin.password })).status, 400);
  assert.equal((await change({})).status, 400);

  const ok = await change({ current_password: admin.password, new_password: 'BrandNewPass1' });
  assert.equal(ok.status, 200);

  const after = await fetch(`${baseUrl}/api/enquiries`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(after.status, 200, 'the same session works once the password is set');

  const reloginOld = await login('admin', admin.password);
  assert.equal(reloginOld.status, 401, 'the generated password no longer works');
  const reloginNew = await login('admin', 'BrandNewPass1');
  assert.equal(reloginNew.status, 200);
  assert.equal(reloginNew.body.user.must_change_password, false);

  const log = await db.get("SELECT action FROM activity_logs WHERE action = 'auth.password_change' ORDER BY id DESC LIMIT 1");
  assert.ok(log, 'the password change is logged');
});

test('P6-3: production refuses to start with the shipped JWT secret, and refuses to seed demo data', () => {
  const run = (env) => {
    try {
      execFileSync(process.execPath, ['-e', "require('./server/config.js')"], {
        cwd: path.join(__dirname, '..'),
        env: { ...process.env, ...env },
        stdio: 'pipe',
        timeout: 20000,
      });
      return { code: 0, stderr: '' };
    } catch (err) {
      return { code: err.status || 1, stderr: String(err.stderr || '') };
    }
  };

  const missing = run({ NODE_ENV: 'production', JWT_SECRET: '' });
  assert.notEqual(missing.code, 0, 'production without JWT_SECRET must not start');
  assert.match(missing.stderr, /JWT_SECRET/);

  const placeholder = run({ NODE_ENV: 'production', JWT_SECRET: 'exhibition-lead-dev-secret-change-me-2026' });
  assert.notEqual(placeholder.code, 0, 'production with the placeholder secret must not start');
  assert.match(placeholder.stderr, /placeholder/);

  const short = run({ NODE_ENV: 'production', JWT_SECRET: 'tooshort' });
  assert.notEqual(short.code, 0);

  const strong = run({ NODE_ENV: 'production', JWT_SECRET: 'a'.repeat(48) });
  assert.equal(strong.code, 0, 'a real secret is accepted');

  // Seeding demo data in production needs an explicit opt-in.
  const seedInProd = (() => {
    const dbPath = path.join(__dirname, '..', 'data', `p6-prod-${Date.now()}.db`);
    try {
      execFileSync(process.execPath, ['-e', `
        process.env.SQLITE_PATH = ${JSON.stringify(dbPath)};
        const db = require('./server/db');
        db.initDb({ seed: true }).then(() => { console.log('SEEDED'); process.exit(0); }).catch((e) => { console.error(e.message); process.exit(1); });
      `], {
        cwd: path.join(__dirname, '..'),
        env: { ...process.env, NODE_ENV: 'production', JWT_SECRET: 'b'.repeat(48), AUTO_SEED: '', INITIAL_ADMIN_PASSWORD: '', INITIAL_SALES_PASSWORD: '' },
        stdio: 'pipe',
        timeout: 30000,
      });
      return { code: 0, stderr: '' };
    } catch (err) {
      return { code: err.status || 1, stderr: String(err.stderr || '') };
    } finally {
      if (fs.existsSync(dbPath)) { try { fs.unlinkSync(dbPath); } catch {} }
    }
  })();
  assert.notEqual(seedInProd.code, 0, 'seeding demo accounts in production must be refused');
  assert.match(seedInProd.stderr, /demo data/i);
});
