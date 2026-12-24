// PostgreSQL support.
//
// The first tests always run: they check how the app's SQL is adjusted for PostgreSQL.
// The rest need a throwaway PostgreSQL database whose name contains "test" (it is wiped):
//   TEST_DATABASE_URL=postgres://user:password@127.0.0.1:5432/lisco_test npm test
// They check that a new PostgreSQL database gets exactly the tables, columns, keys and starting
// rows a new SQLite database gets, and that the copy command moves a database across unchanged.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

process.env.DB_CLIENT = 'sqlite';
const { toPostgresSql } = require('../server/db');

const ROOT = path.join(__dirname, '..');
const PG_URL = process.env.TEST_DATABASE_URL || '';
const pgSkip = !PG_URL
  ? 'set TEST_DATABASE_URL to a throwaway PostgreSQL database to run this'
  : (!/test/i.test(new URL(PG_URL).pathname) && 'TEST_DATABASE_URL must name a database with "test" in it, because the test wipes it');

test('P17-1: placeholders become $1, $2 ... and LIKE becomes ILIKE, outside quotes and comments only', () => {
  assert.equal(
    toPostgresSql("SELECT * FROM users WHERE id = ? AND name LIKE ? ESCAPE '!'"),
    "SELECT * FROM users WHERE id = $1 AND name ILIKE $2 ESCAPE '!'"
  );
  assert.equal(
    toPostgresSql("SELECT 'why?' AS q, \"odd?name\" FROM t WHERE a = ? -- and ?\n AND b NOT LIKE ? /* ? LIKE */"),
    "SELECT 'why?' AS q, \"odd?name\" FROM t WHERE a = $1 -- and ?\n AND b NOT ILIKE $2 /* ? LIKE */"
  );
  assert.equal(toPostgresSql("UPDATE t SET note = 'it''s ? fine' WHERE id = ?"), "UPDATE t SET note = 'it''s ? fine' WHERE id = $1");
  assert.equal(toPostgresSql('SELECT likes, unlike FROM x'), 'SELECT likes, unlike FROM x');
});

test('P17-2: an INSERT returns its new row, so the new id can be reported', () => {
  assert.equal(toPostgresSql('INSERT INTO t (a) VALUES (?);'), 'INSERT INTO t (a) VALUES ($1) RETURNING *');
  assert.equal(toPostgresSql('INSERT INTO t (a) VALUES (?) RETURNING id'), 'INSERT INTO t (a) VALUES ($1) RETURNING id');
  assert.equal(toPostgresSql('UPDATE t SET a = ?'), 'UPDATE t SET a = $1');
});

// Starts LISCO's database layer in a separate process, as the app does.
function initDb(env, seed = false) {
  execFileSync(process.execPath, ['-e', `const db = require('./server/db'); db.initDb({ seed: ${seed} }).then(() => db.closeDb()).catch((e) => { console.error(e); process.exit(1); });`], {
    cwd: ROOT,
    env: { ...process.env, NODE_TEST_CONTEXT: '1', AUTO_SEED: 'false', INITIAL_ADMIN_PASSWORD: 'admin123', INITIAL_SALES_PASSWORD: 'sales123', ...env },
    stdio: 'pipe',
  });
}

async function withPg(fn) {
  const { Client } = require('pg');
  const client = new Client({ connectionString: PG_URL });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}
const wipePg = () => withPg((c) => c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;'));

function sqliteStructure(file) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  const all = (sql) => db.prepare(sql).all();
  const out = {};
  for (const { name } of all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")) {
    const cols = all(`SELECT * FROM pragma_table_info('${name}')`);
    const unique = all(`SELECT * FROM pragma_index_list('${name}')`).filter((i) => i.unique && i.origin !== 'pk')
      .map((i) => all(`SELECT name FROM pragma_index_info('${i.name}') ORDER BY seqno`).map((c) => c.name).join('+')).sort();
    const indexes = all(`SELECT * FROM pragma_index_list('${name}')`).filter((i) => i.origin === 'c').map((i) => i.name).sort();
    out[name] = {
      columns: Object.fromEntries(cols.map((c) => [c.name, {
        number: /INT|REAL/i.test(c.type),
        notNull: Boolean(c.notnull || c.pk),
        hasDefault: c.dflt_value !== null,
      }])),
      key: cols.filter((c) => c.pk).sort((a, b) => a.pk - b.pk).map((c) => c.name).join('+'),
      unique,
      indexes,
      foreignKeys: all(`SELECT * FROM pragma_foreign_key_list('${name}')`).map((f) => `${f.from}>${f.table}.${f.to}:${f.on_delete}`).sort(),
    };
  }
  db.close();
  return out;
}

async function pgStructure() {
  return withPg(async (c) => {
    const q = async (sql, p = []) => (await c.query(sql, p)).rows;
    const out = {};
    for (const { table_name: name } of await q("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'")) {
      const cols = await q('SELECT column_name, data_type, is_nullable, column_default, is_identity FROM information_schema.columns WHERE table_schema = \'public\' AND table_name = $1', [name]);
      const key = (await q(`SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
        WHERE i.indrelid = $1::regclass AND i.indisprimary ORDER BY array_position(i.indkey, a.attnum)`, [name])).map((r) => r.attname).join('+');
      const idx = await q(`SELECT ix.relname AS name, i.indisunique AS uniq, i.indisprimary AS pk, con.conname IS NOT NULL AS from_constraint,
          (SELECT string_agg(a.attname, '+' ORDER BY array_position(i.indkey, a.attnum)) FROM pg_attribute a WHERE a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)) AS cols
        FROM pg_index i JOIN pg_class ix ON ix.oid = i.indexrelid
        LEFT JOIN pg_constraint con ON con.conindid = i.indexrelid AND con.contype = 'u'
        WHERE i.indrelid = $1::regclass`, [name]);
      const fks = await q(`SELECT a.attname AS col, cl.relname AS ref, af.attname AS refcol, con.confdeltype AS del
        FROM pg_constraint con
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
        JOIN pg_class cl ON cl.oid = con.confrelid
        JOIN pg_attribute af ON af.attrelid = con.confrelid AND af.attnum = con.confkey[1]
        WHERE con.conrelid = $1::regclass AND con.contype = 'f'`, [name]);
      const onDelete = { a: 'NO ACTION', c: 'CASCADE', n: 'SET NULL', r: 'RESTRICT', d: 'SET DEFAULT' };
      out[name] = {
        columns: Object.fromEntries(cols.map((col) => [col.column_name, {
          number: ['bigint', 'numeric', 'integer'].includes(col.data_type),
          notNull: col.is_nullable === 'NO',
          hasDefault: col.column_default !== null || col.is_identity === 'YES',
        }])),
        key,
        unique: idx.filter((i) => i.uniq && !i.pk).map((i) => i.cols).sort(),
        indexes: idx.filter((i) => !i.pk && !i.from_constraint).map((i) => i.name).sort(),
        foreignKeys: fks.map((f) => `${f.col}>${f.ref}.${f.refcol}:${onDelete[f.del]}`).sort(),
      };
    }
    return out;
  });
}

test('P17-3: a new PostgreSQL database matches a new SQLite database table for table', { skip: pgSkip }, async () => {
  const sqliteFile = path.join(os.tmpdir(), `lisco-p17-${Date.now()}.db`);
  try {
    initDb({ DB_CLIENT: 'sqlite', SQLITE_PATH: sqliteFile });
    await wipePg();
    initDb({ DB_CLIENT: 'postgres', DATABASE_URL: PG_URL });
    const lite = sqliteStructure(sqliteFile);
    const pg = await pgStructure();
    assert.deepEqual(Object.keys(pg).sort(), Object.keys(lite).sort(), 'same tables');
    for (const t of Object.keys(lite)) {
      // An identity id has a default on PostgreSQL; on SQLite the rowid plays that part.
      for (const [c, v] of Object.entries(lite[t].columns)) if (lite[t].key === 'id' && c === 'id') v.hasDefault = true;
      assert.deepEqual(pg[t], lite[t], `table ${t}`);
    }
    // The starting rows the migrations add.
    const { DatabaseSync } = require('node:sqlite');
    const lt = new DatabaseSync(sqliteFile, { readOnly: true });
    for (const t of ['tax_templates', 'currencies', 'inbox_labels', 'print_templates', 'email_templates', 'schema_migrations']) {
      const a = lt.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
      const b = await withPg(async (c) => Number((await c.query(`SELECT COUNT(*) AS n FROM ${t}`)).rows[0].n));
      assert.equal(b, a, `${t} starting rows`);
    }
    lt.close();
  } finally {
    fs.rmSync(sqliteFile, { force: true });
  }
});

test('P17-4: the copy command moves a SQLite database to PostgreSQL and checks every value', { skip: pgSkip }, async () => {
  const sqliteFile = path.join(os.tmpdir(), `lisco-p17-copy-${Date.now()}.db`);
  try {
    initDb({ DB_CLIENT: 'sqlite', SQLITE_PATH: sqliteFile }, true);
    await wipePg();
    const env = { ...process.env, NODE_TEST_CONTEXT: '1', DATABASE_URL: PG_URL };
    const out = execFileSync(process.execPath, ['scripts/copy-sqlite-to-postgres.js', '--from', sqliteFile], { cwd: ROOT, env, encoding: 'utf8' });
    assert.match(out, /Every row and value matches/);
    const enquiries = await withPg(async (c) => Number((await c.query('SELECT COUNT(*) AS n FROM enquiries')).rows[0].n));
    assert.ok(enquiries > 0, 'the demo enquiries arrived');
    // New rows continue after the copied ids.
    const next = await withPg(async (c) => (await c.query("INSERT INTO categories (name) VALUES ('P17 new') RETURNING id")).rows[0].id);
    const max = await withPg(async (c) => (await c.query("SELECT MAX(id) AS m FROM categories WHERE name <> 'P17 new'")).rows[0].m);
    assert.ok(Number(next) > Number(max));
    // A second copy into a database that already has data is refused.
    assert.throws(() => execFileSync(process.execPath, ['scripts/copy-sqlite-to-postgres.js', '--from', sqliteFile], { cwd: ROOT, env, stdio: 'pipe' }),
      /already has LISCO data/);
  } finally {
    fs.rmSync(sqliteFile, { force: true });
  }
});
