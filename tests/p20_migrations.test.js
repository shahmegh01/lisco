// Starting LISCO brings its database up to date (server/migrations). That must still work when
// copies of LISCO start at the same moment, and after a start that stopped part-way.
//
// The SQLite tests always run. The PostgreSQL ones need a PostgreSQL server: they make their own
// databases on it (named lisco_fix_p20_...) and drop them at the end. TEST_DATABASE_URL is only
// used to reach the server; as for p17 it must name a throwaway database with "test" in its name:
//   TEST_DATABASE_URL=postgres://user:password@127.0.0.1:5432/lisco_test node --test tests/p20_migrations.test.js
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const PG_URL = process.env.TEST_DATABASE_URL || '';
const pgSkip = !PG_URL
  ? 'set TEST_DATABASE_URL to a throwaway PostgreSQL database to run this'
  : (!/test/i.test(new URL(PG_URL).pathname) && 'TEST_DATABASE_URL must name a database with "test" in it');

// Runs in its own process (node -e), as the app does: opens the database and brings it up to date,
// then prints one line, "P20 {...}". Settings come from the environment:
//   P20_KEEP=13     only migrations 001-013 exist (to make a database as it was before 014)
//   P20_SEED=1      add the demo data
//   P20_FAIL_AT=x   migration 014 stops part-way, at the first statement containing x
//   P20_WAIT=1      print "ready", then start only when told to on stdin
function child() {
  const env = process.env;
  const report = (r) => process.stdout.write(`P20 ${JSON.stringify(r)}\n`);
  const migrations = require('./server/migrations');
  if (env.P20_KEEP) migrations.MIGRATIONS.splice(Number(env.P20_KEEP));
  if (env.P20_FAIL_AT) {
    const m = migrations.MIGRATIONS.find((x) => x.version === '014');
    const up = m.up;
    m.up = (ctx) => up({
      ...ctx,
      run: async (sql, params) => {
        if (sql.includes(env.P20_FAIL_AT)) throw new Error('stopped part-way');
        return ctx.run(sql, params);
      },
    });
  }

  // PostgreSQL: which connection runs each statement, and whether it belongs to the migrations.
  const statements = [];
  let migrating = false;
  if (env.DB_CLIENT === 'postgres') {
    const { Client } = require('pg');
    const ids = new Map();
    const query = Client.prototype.query;
    Client.prototype.query = function (q, ...rest) {
      if (!ids.has(this)) ids.set(this, ids.size + 1);
      statements.push({ conn: ids.get(this), sql: String(typeof q === 'string' ? q : (q && q.text) || '').trim(), migrating });
      return query.call(this, q, ...rest);
    };
  }
  const runMigrations = migrations.runMigrations;
  migrations.runMigrations = async (ctx) => {
    migrating = true;
    try {
      return await runMigrations(ctx);
    } finally {
      migrating = false;
    }
  };

  // Did every statement of the migrations run on one connection, inside one transaction that
  // took LISCO's write lock before anything else?
  function oneLockedTransaction() {
    const control = (sql) => /^(BEGIN|COMMIT|ROLLBACK)$/.test(sql) || sql.includes('pg_advisory_xact_lock');
    const work = statements.filter((s) => s.migrating && !control(s.sql));
    const conns = new Set(work.map((s) => s.conn));
    if (conns.size !== 1) return { connections: conns.size, locked: false };
    const own = statements.filter((s) => s.conn === work[0].conn);
    const first = own.indexOf(work[0]);
    const last = own.indexOf(work[work.length - 1]);
    const begin = own.slice(0, first).map((s) => s.sql).lastIndexOf('BEGIN');
    const controls = (from, to) => own.slice(from, to).filter((s) => control(s.sql)).map((s) => s.sql);
    return {
      connections: 1,
      locked: begin !== -1
        && controls(begin + 1, first).join() === 'SELECT pg_advisory_xact_lock(7311002)'
        && controls(first, last + 1).length === 0
        && controls(last + 1)[0] === 'COMMIT',
    };
  }

  const db = require('./server/db');
  (async () => {
    if (env.P20_WAIT) {
      report({ ready: true });
      await new Promise((resolve) => process.stdin.once('data', resolve));
      process.stdin.destroy();
    }
    try {
      await db.initDb({ seed: env.P20_SEED === '1' });
      report({ ok: true, ...(env.DB_CLIENT === 'postgres' ? oneLockedTransaction() : {}) });
    } catch (err) {
      report({ ok: false, error: err.message });
      process.exitCode = 1;
    } finally {
      await db.closeDb().catch(() => {});
    }
  })();
}

// Starts one copy. With wait, it loads everything and then waits for go(), so several copies can
// be let go at the same moment.
function start(env, { wait = false } = {}) {
  const proc = spawn(process.execPath, ['-e', `(${child})()`], {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_TEST_CONTEXT: '1',
      AUTO_SEED: 'false',
      INITIAL_ADMIN_PASSWORD: 'admin123',
      INITIAL_SALES_PASSWORD: 'sales123',
      P20_KEEP: '',
      P20_SEED: '',
      P20_FAIL_AT: '',
      P20_WAIT: wait ? '1' : '',
      ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  let onReady;
  const ready = new Promise((resolve) => { onReady = resolve; });
  proc.stdout.on('data', (d) => {
    out += d;
    if (out.includes('P20 {"ready":true}')) onReady();
  });
  proc.stderr.on('data', (d) => { err += d; });
  proc.stdin.on('error', () => {}); // it stopped before reading "go"; close reports it
  const timer = setTimeout(() => proc.kill('SIGKILL'), 60000);
  const done = new Promise((resolve) => {
    proc.on('close', (code) => {
      clearTimeout(timer);
      onReady();
      const line = out.split('\n').reverse().find((l) => l.startsWith('P20 {') && !l.includes('"ready"'));
      resolve(line ? JSON.parse(line.slice(4)) : { ok: false, error: `stopped with code ${code}: ${err.slice(-400)}` });
    });
  });
  if (!wait) proc.stdin.end();
  return { ready, done, go: () => proc.stdin.end('go\n') };
}

const startOnce = (env) => start(env).done;

// Several copies starting at the same moment.
async function startTogether(env, copies = 3) {
  const procs = Array.from({ length: copies }, () => start(env, { wait: true }));
  await Promise.all(procs.map((p) => p.ready));
  for (const p of procs) p.go();
  return Promise.all(procs.map((p) => p.done));
}

// Follow-ups as LISCO kept them before migration 014 ...
const OLD_FOLLOWUPS = [
  { followup_type: 'call', scheduled_at: '2026-12-20T10:00', notes: 'Call about the PLC prices', status: 'pending', outcome: '' },
  { followup_type: 'meeting', scheduled_at: '2026-12-21', notes: 'Visit the plant', status: 'completed', outcome: 'Met the buyer' },
  { followup_type: 'email', scheduled_at: '', notes: '', status: 'pending', outcome: '', nobody: true },
];
// ... and as 014 leaves them: title, notes, scheduled_at, all_day.
const NEW_FOLLOWUPS = [
  ['Call about the PLC prices', '', '2026-12-20 10:00:00', 0],
  ['Visit the plant', '', '2026-12-21 00:00:00', 1],
  ['Follow-up', '', null, 0],
];
const num = (v) => (v === null || v === undefined ? null : Number(v));

// rows: the follow-ups after 014; before: the same follow-ups before it.
function assertConverted(rows, before) {
  assert.deepEqual(rows.map((r) => num(r.id)), before.map((r) => num(r.id)), 'the same follow-ups, with the same ids');
  rows.forEach((r, i) => {
    const b = before[i];
    assert.deepEqual([r.title, r.notes, r.scheduled_at, num(r.all_day)], NEW_FOLLOWUPS[i], `follow-up ${i + 1}`);
    assert.deepEqual(
      [num(r.enquiry_id), num(r.user_id), num(r.assigned_to), r.followup_type, r.status, r.outcome, r.created_at, r.updated_at],
      [num(b.enquiry_id), num(b.user_id), num(b.user_id), b.followup_type, b.status, b.outcome, b.created_at, b.created_at],
      `follow-up ${i + 1}`
    );
  });
}

const FOLLOWUP_INDEXES = ['idx_followups_assigned', 'idx_followups_conversation', 'idx_followups_enquiry', 'idx_followups_scheduled'];

// ---------------------------------------------------------------------------------------------
// SQLite
// ---------------------------------------------------------------------------------------------
const tmpFiles = [];
const tmpDb = (label) => {
  const file = path.join(os.tmpdir(), `lisco-p20-${label}-${process.pid}-${crypto.randomBytes(4).toString('hex')}.db`);
  tmpFiles.push(file);
  return file;
};
test.after(() => {
  for (const f of tmpFiles) for (const x of [f, `${f}-wal`, `${f}-shm`, `${f}-journal`]) fs.rmSync(x, { force: true });
});

const withSqlite = (file, fn) => {
  const db = new DatabaseSync(file);
  try {
    return fn(db);
  } finally {
    db.close();
  }
};
const sqliteRows = (file) => withSqlite(file, (db) => db.prepare('SELECT * FROM enquiry_followups ORDER BY id').all().map((r) => ({ ...r })));
const sqliteColumns = (file) => withSqlite(file, (db) => db.prepare("SELECT name FROM pragma_table_info('enquiry_followups')").all().map((c) => c.name));
const sqliteTables = (file) => withSqlite(file, (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name));
const sqliteVersions = (file) => withSqlite(file, (db) => db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((r) => r.version));

// A SQLite database as it was before 014: demo data and three follow-ups. Made once, copied per test.
let sqliteBase = '';
async function sqliteAt013() {
  if (!sqliteBase) {
    const file = tmpDb('base');
    const made = await startOnce({ DB_CLIENT: 'sqlite', SQLITE_PATH: file, P20_KEEP: '13', P20_SEED: '1' });
    assert.ok(made.ok, made.error);
    withSqlite(file, (db) => {
      const enquiries = db.prepare('SELECT id, salesperson_id FROM enquiries ORDER BY id LIMIT 2').all();
      const add = db.prepare(`INSERT INTO enquiry_followups (enquiry_id, user_id, followup_type, scheduled_at, outcome, notes, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      OLD_FOLLOWUPS.forEach((f, i) => {
        const e = enquiries[i % enquiries.length];
        add.run(e.id, f.nobody ? null : e.salesperson_id, f.followup_type, f.scheduled_at, f.outcome, f.notes, f.status, `2026-11-0${i + 1} 09:00:00`);
      });
    });
    assert.equal(sqliteVersions(file).at(-1), '013');
    sqliteBase = file;
  }
  const copy = tmpDb('copy');
  fs.copyFileSync(sqliteBase, copy);
  return copy;
}

// What the first version of migration 014 did on SQLite, one statement at a time and with no
// transaction around them. A start that stopped part-way left enquiry_followups_new behind.
const FIRST_014_COPY = `
  CREATE TABLE enquiry_followups_new (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    enquiry_id INTEGER NULL,
    conversation_id INTEGER NULL,
    user_id INTEGER NULL,
    assigned_to INTEGER NULL,
    followup_type VARCHAR(40) NOT NULL DEFAULT 'call',
    title TEXT DEFAULT '',
    scheduled_at TEXT NULL,
    all_day INTEGER NOT NULL DEFAULT 0,
    outcome VARCHAR(160) DEFAULT '',
    notes TEXT,
    status VARCHAR(30) NOT NULL DEFAULT 'pending',
    completed_at TEXT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NULL,
    FOREIGN KEY (enquiry_id) REFERENCES enquiries(id) ON DELETE CASCADE,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE SET NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
    FOREIGN KEY (assigned_to) REFERENCES users(id) ON DELETE SET NULL
  );`;
const FIRST_014_FILL = `
  INSERT INTO enquiry_followups_new (id, enquiry_id, user_id, followup_type, scheduled_at, outcome, notes, status, created_at)
    SELECT id, enquiry_id, user_id, followup_type, scheduled_at, outcome, notes, status, created_at FROM enquiry_followups`;

async function assertSqliteUpToDate(file, before) {
  assert.ok(!sqliteTables(file).includes('enquiry_followups_new'), 'no copy is left behind');
  assert.ok(sqliteColumns(file).includes('assigned_to'));
  assert.equal(sqliteVersions(file).filter((v) => v === '014').length, 1, '014 is recorded once');
  assertConverted(sqliteRows(file), before);
  const indexes = withSqlite(file, (db) => db.prepare("SELECT name FROM pragma_index_list('enquiry_followups')").all().map((i) => i.name));
  for (const name of FOLLOWUP_INDEXES) assert.ok(indexes.includes(name), name);
}

test('P20-1 SQLite: a copy of the follow-ups table left by an earlier start does not stop the next one', async () => {
  const file = await sqliteAt013();
  const before = sqliteRows(file);
  // That start stopped before removing the old table: its copy holds only some of the rows.
  withSqlite(file, (db) => db.exec(`${FIRST_014_COPY}${FIRST_014_FILL} WHERE id = ${before[0].id};`));

  const started = await startOnce({ DB_CLIENT: 'sqlite', SQLITE_PATH: file });
  assert.ok(started.ok, started.error);
  await assertSqliteUpToDate(file, before);

  // A database already at 014 starts again and changes nothing.
  const versions = sqliteVersions(file);
  const again = await startOnce({ DB_CLIENT: 'sqlite', SQLITE_PATH: file });
  assert.ok(again.ok, again.error);
  assert.deepEqual(sqliteVersions(file), versions);
  assertConverted(sqliteRows(file), before);
});

test('P20-7 SQLite: follow-ups left pointing at a removed visitor or user do not stop the start', async () => {
  const file = await sqliteAt013();
  const before = sqliteRows(file);
  withSqlite(file, (db) => {
    db.exec('PRAGMA foreign_keys = OFF');
    // A visitor removed with the foreign keys off (the sqlite3 tool, say) leaves its follow-up behind ...
    const gone = db.prepare('SELECT COALESCE(MAX(id), 0) + 1000 AS id FROM enquiries').get().id;
    db.prepare(`INSERT INTO enquiry_followups (enquiry_id, user_id, followup_type, scheduled_at, outcome, notes, status, created_at)
      VALUES (?, ?, 'call', '2026-12-22 11:00', '', 'Orphan', 'pending', '2026-11-05 09:00:00')`).run(gone, before[0].user_id);
    // ... and so does a removed user.
    db.prepare('UPDATE enquiry_followups SET user_id = 99999 WHERE id = ?').run(before[1].id);
  });
  const started = await startOnce({ DB_CLIENT: 'sqlite', SQLITE_PATH: file });
  assert.ok(started.ok, started.error);
  const rows = sqliteRows(file);
  assert.deepEqual(rows.map((r) => num(r.id)), before.map((r) => num(r.id)), "the removed visitor's follow-up goes, the others stay");
  const second = rows.find((r) => num(r.id) === num(before[1].id));
  assert.equal(second.user_id, null, 'a removed user is cleared');
  assert.equal(second.assigned_to, null);
  assert.ok(sqliteVersions(file).includes('014'));
});

test('P20-2 SQLite: when that start stopped after removing the old table, its copy becomes the table', async () => {
  const file = await sqliteAt013();
  const before = sqliteRows(file);
  withSqlite(file, (db) => db.exec(`${FIRST_014_COPY}${FIRST_014_FILL}; DROP TABLE enquiry_followups;`));
  assert.ok(!sqliteTables(file).includes('enquiry_followups'));

  const started = await startOnce({ DB_CLIENT: 'sqlite', SQLITE_PATH: file });
  assert.ok(started.ok, started.error);
  await assertSqliteUpToDate(file, before);
});

test('P20-3 SQLite: migration 014 stopping part-way changes nothing; the next start does all of it', async () => {
  const file = await sqliteAt013();
  const before = sqliteRows(file);
  const columns = sqliteColumns(file);

  const stopped = await startOnce({ DB_CLIENT: 'sqlite', SQLITE_PATH: file, P20_FAIL_AT: 'SET assigned_to = user_id' });
  assert.equal(stopped.ok, false);
  assert.match(stopped.error, /stopped part-way/);
  assert.deepEqual(sqliteColumns(file), columns, 'the table is as it was');
  assert.deepEqual(sqliteRows(file), before, 'every follow-up is as it was');
  assert.ok(!sqliteTables(file).includes('enquiry_followups_new'));
  assert.ok(!sqliteVersions(file).includes('014'));

  const started = await startOnce({ DB_CLIENT: 'sqlite', SQLITE_PATH: file });
  assert.ok(started.ok, started.error);
  await assertSqliteUpToDate(file, before);
});

// ---------------------------------------------------------------------------------------------
// PostgreSQL
// ---------------------------------------------------------------------------------------------
async function pgConnect(url) {
  const { Client } = require('pg');
  const client = new Client({ connectionString: url });
  await client.connect();
  return client;
}
async function onPg(url, fn) {
  const client = await pgConnect(url);
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

// A new database on the test server, dropped after the tests (an existing one can be its template).
const pgMade = [];
async function pgScratch(template) {
  const name = `lisco_fix_p20_${crypto.randomBytes(5).toString('hex')}`;
  await onPg(PG_URL, (c) => c.query(`CREATE DATABASE ${name}${template ? ` TEMPLATE ${template}` : ''}`));
  pgMade.push(name);
  const url = new URL(PG_URL);
  url.pathname = `/${name}`;
  return { name, url: url.toString() };
}
// These tests make their own databases. A test database user without CREATEDB can't, so they skip
// with that reason instead of failing.
async function withPgScratch(t, make) {
  try {
    return await make();
  } catch (err) {
    if (err && err.code === '42501') {
      t.skip('the TEST_DATABASE_URL user may not create databases (it needs CREATEDB)');
      return null;
    }
    throw err;
  }
}
test.after(async () => {
  if (!pgMade.length) return;
  await onPg(PG_URL, async (c) => {
    for (const name of pgMade.reverse()) await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  });
});

const pgRows = (url) => onPg(url, async (c) => (await c.query('SELECT * FROM enquiry_followups ORDER BY id')).rows);
const pgColumns = (url) => onPg(url, async (c) => (await c.query(
  "SELECT column_name, is_nullable FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'enquiry_followups' ORDER BY column_name"
)).rows);
const pgVersions = (url) => onPg(url, async (c) => (await c.query('SELECT version FROM schema_migrations ORDER BY version')).rows.map((r) => r.version));

// Every copy started, and each ran its migrations on one connection, in one transaction that held
// LISCO's write lock: so nothing ran twice, or half way.
function assertAllStarted(results) {
  const failed = results.map((r, i) => (r.ok ? '' : `copy ${i + 1}: ${r.error}`)).filter(Boolean);
  assert.deepEqual(failed, [], 'every copy started');
  results.forEach((r, i) => {
    assert.deepEqual([r.connections, r.locked], [1, true], `copy ${i + 1}: the migrations ran in one locked transaction`);
  });
}

async function assertPgUpToDate(url) {
  const versions = await pgVersions(url);
  assert.equal(versions.filter((v) => v === '014').length, 1, '014 is recorded once');
  assert.equal(new Set(versions).size, versions.length);
  const cols = Object.fromEntries((await pgColumns(url)).map((c) => [c.column_name, c.is_nullable]));
  for (const c of ['title', 'assigned_to', 'conversation_id', 'all_day', 'completed_at', 'updated_at']) assert.ok(cols[c], c);
  assert.equal(cols.enquiry_id, 'YES', 'a follow-up no longer needs a visitor');
  const indexes = await onPg(url, async (c) => (await c.query(
    "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'enquiry_followups'"
  )).rows.map((r) => r.indexname));
  for (const name of FOLLOWUP_INDEXES) assert.ok(indexes.includes(name), name);
}

// A PostgreSQL database as it was before 014 (the schema file has 001-013), with demo data and
// three follow-ups. Made once; each test gets a copy.
let pgBase = '';
async function pgAt013() {
  if (!pgBase) {
    const base = await pgScratch();
    const made = await startOnce({ DB_CLIENT: 'postgres', DATABASE_URL: base.url, P20_KEEP: '13', P20_SEED: '1' });
    assert.ok(made.ok, made.error);
    await onPg(base.url, async (c) => {
      const enquiries = (await c.query('SELECT id, salesperson_id FROM enquiries ORDER BY id LIMIT 2')).rows;
      for (const [i, f] of OLD_FOLLOWUPS.entries()) {
        const e = enquiries[i % enquiries.length];
        await c.query(
          `INSERT INTO enquiry_followups (enquiry_id, user_id, followup_type, scheduled_at, outcome, notes, status, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [e.id, f.nobody ? null : e.salesperson_id, f.followup_type, f.scheduled_at, f.outcome, f.notes, f.status, `2026-11-0${i + 1} 09:00:00`]
        );
      }
    });
    assert.equal((await pgVersions(base.url)).at(-1), '013');
    pgBase = base.name;
  }
  return pgScratch(pgBase);
}

test('P20-4 PostgreSQL: three copies starting together on a new database all start, and 014 runs once', { skip: pgSkip }, async (t) => {
  const made = await withPgScratch(t, () => pgScratch());
  if (!made) return;
  const { url } = made;
  assertAllStarted(await startTogether({ DB_CLIENT: 'postgres', DATABASE_URL: url }));
  await assertPgUpToDate(url);
});

test('P20-5 PostgreSQL: three copies starting together on a database at 013 all start, and its follow-ups move over once', { skip: pgSkip }, async (t) => {
  const made = await withPgScratch(t, () => pgAt013());
  if (!made) return;
  const { url } = made;
  const before = await pgRows(url);
  assertAllStarted(await startTogether({ DB_CLIENT: 'postgres', DATABASE_URL: url }));
  await assertPgUpToDate(url);
  assertConverted(await pgRows(url), before);

  // Already at 014: the next start changes nothing.
  const versions = await pgVersions(url);
  assertAllStarted([await startOnce({ DB_CLIENT: 'postgres', DATABASE_URL: url })]);
  assert.deepEqual(await pgVersions(url), versions);
  assertConverted(await pgRows(url), before);
});

test('P20-6 PostgreSQL: migration 014 stopping part-way changes nothing; the next start does all of it', { skip: pgSkip }, async (t) => {
  const made = await withPgScratch(t, () => pgAt013());
  if (!made) return;
  const { url } = made;
  const before = await pgRows(url);
  const columns = await pgColumns(url);

  const stopped = await startOnce({ DB_CLIENT: 'postgres', DATABASE_URL: url, P20_FAIL_AT: 'SET assigned_to = user_id' });
  assert.equal(stopped.ok, false);
  assert.match(stopped.error, /stopped part-way/);
  assert.deepEqual(await pgColumns(url), columns, 'the table is as it was');
  assert.deepEqual(await pgRows(url), before, 'every follow-up is as it was');
  assert.ok(!(await pgVersions(url)).includes('014'));

  assertAllStarted([await startOnce({ DB_CLIENT: 'postgres', DATABASE_URL: url })]);
  await assertPgUpToDate(url);
  assertConverted(await pgRows(url), before);
});
