#!/usr/bin/env node
// Copies a LISCO SQLite database into an empty PostgreSQL database, then checks that every row
// and every value arrived unchanged. The SQLite file is only read, never changed.
//
//   DATABASE_URL=postgres://user:password@host:5432/lisco npm run db:copy-to-postgres
//   DATABASE_URL=... npm run db:copy-to-postgres -- --from /path/to/exhibition.db
//
// Stop LISCO first, so nothing is saved to SQLite while it copies. Afterwards set
// DB_CLIENT=postgres and DATABASE_URL in .env and start LISCO again.
const fs = require('node:fs');
const path = require('node:path');

process.env.DB_CLIENT = 'postgres';
process.env.AUTO_SEED = 'false';

const fromArg = process.argv.indexOf('--from');
const config = require('../server/config');
const sourcePath = path.resolve(fromArg > -1 ? process.argv[fromArg + 1] || '' : config.sqlitePath);

class CopyError extends Error {}

function quote(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

// Same value either side? Text columns compare as text (SQLite may hold a number in a text
// column), number columns as numbers.
function sameValue(src, dst, isNumber) {
  if (src === null || src === undefined) return dst === null;
  if (dst === null) return false;
  if (isNumber) return Number(src) === Number(dst);
  return String(src) === String(dst);
}

async function main() {
  if (!fs.existsSync(sourcePath)) throw new CopyError(`SQLite file not found: ${sourcePath}`);
  const { DatabaseSync } = require('node:sqlite');
  const src = new DatabaseSync(sourcePath, { readOnly: true });
  const srcAll = (sql, ...p) => src.prepare(sql).all(...p);

  // 1. The SQLite file must be up to date, so both sides have the same tables and columns.
  const { MIGRATIONS } = require('../server/migrations');
  const applied = new Set(srcAll('SELECT version FROM schema_migrations').map((r) => r.version));
  const missing = MIGRATIONS.filter((m) => !applied.has(m.version)).map((m) => m.version);
  if (missing.length) {
    throw new CopyError(`The SQLite database is not up to date (missing migrations ${missing.join(', ')}). Start LISCO once with DB_CLIENT=sqlite so it updates, stop it, then run this again.`);
  }

  // 2. Create the PostgreSQL tables (on an empty database) and run any newer migrations.
  const db = require('../server/db');
  await db.initDb();
  await db.closeDb();

  const { Pool } = require('pg');
  const toNumber = (v) => (v === null ? null : Number(v));
  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: 1,
    types: { getTypeParser: (oid, format) => ([20, 1700].includes(oid) ? toNumber : require('pg').types.getTypeParser(oid, format)) },
  });
  const client = await pool.connect();
  try {
    const counts = await client.query('SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM enquiries) AS enquiries');
    if (counts.rows[0].users > 0 || counts.rows[0].enquiries > 0) {
      throw new CopyError('This PostgreSQL database already has LISCO data (users or enquiries). Copy into an empty database.');
    }

    // 3. Same tables and columns on both sides.
    const pgTables = (await client.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' AND table_name <> 'schema_migrations'"
    )).rows.map((r) => r.table_name);
    const srcTables = srcAll("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations'").map((r) => r.name);
    const onlySrc = srcTables.filter((t) => !pgTables.includes(t));
    const onlyPg = pgTables.filter((t) => !srcTables.includes(t));
    if (onlySrc.length || onlyPg.length) {
      throw new CopyError(`The two databases have different tables. Only in SQLite: ${onlySrc.join(', ') || 'none'}. Only in PostgreSQL: ${onlyPg.join(', ') || 'none'}.`);
    }

    const columns = {};
    const keys = {};
    for (const t of pgTables) {
      const pgCols = (await client.query(
        'SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position', [t]
      )).rows;
      const srcCols = srcAll(`SELECT name, pk FROM pragma_table_info('${t}')`);
      const a = pgCols.map((c) => c.column_name).sort().join(',');
      const b = srcCols.map((c) => c.name).sort().join(',');
      if (a !== b) throw new CopyError(`Table ${t} has different columns. SQLite: ${b}. PostgreSQL: ${a}.`);
      columns[t] = pgCols.map((c) => ({ name: c.column_name, isNumber: ['bigint', 'numeric', 'integer', 'smallint', 'double precision', 'real'].includes(c.data_type), isInteger: ['bigint', 'integer', 'smallint'].includes(c.data_type) }));
      keys[t] = srcCols.filter((c) => c.pk > 0).sort((x, y) => x.pk - y.pk).map((c) => c.name);
      if (!keys[t].length) throw new CopyError(`Table ${t} has no primary key, so its rows cannot be checked.`);
    }

    // 4. Values PostgreSQL would refuse: text in a number column, a fraction in a whole-number column.
    const problems = [];
    for (const t of pgTables) {
      for (const c of columns[t].filter((x) => x.isNumber)) {
        const bad = srcAll(`SELECT COUNT(*) AS n FROM ${quote(t)} WHERE ${quote(c.name)} IS NOT NULL AND (typeof(${quote(c.name)}) NOT IN ('integer', 'real')${c.isInteger ? ` OR ${quote(c.name)} <> CAST(${quote(c.name)} AS INTEGER)` : ''})`)[0].n;
        if (bad) problems.push(`${t}.${c.name}: ${bad} row(s) hold a value that is not a ${c.isInteger ? 'whole number' : 'number'}`);
      }
    }
    if (problems.length) throw new CopyError(`Some values cannot be stored in PostgreSQL. Fix them in SQLite first:\n  ${problems.join('\n  ')}`);

    // 5. Copy, parents before children (foreign keys), all in one transaction.
    const fkRows = (await client.query(`
      SELECT tc.table_name AS child, ccu.table_name AS parent
      FROM information_schema.table_constraints tc
      JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
      WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = current_schema()`)).rows;
    const order = [];
    const placed = new Set();
    while (order.length < pgTables.length) {
      const next = pgTables.filter((t) => !placed.has(t)
        && fkRows.filter((f) => f.child === t && f.parent !== t).every((f) => placed.has(f.parent)));
      if (!next.length) throw new CopyError('The foreign keys form a loop, so there is no safe order to copy the tables in.');
      for (const t of next.sort()) { order.push(t); placed.add(t); }
    }

    await client.query('BEGIN');
    await client.query(`TRUNCATE ${pgTables.map(quote).join(', ')} RESTART IDENTITY CASCADE`);
    for (const t of order) {
      const cols = columns[t];
      const rows = srcAll(`SELECT ${cols.map((c) => quote(c.name)).join(', ')} FROM ${quote(t)}`);
      const perBatch = Math.max(1, Math.floor(30000 / cols.length));
      for (let i = 0; i < rows.length; i += perBatch) {
        const batch = rows.slice(i, i + perBatch);
        const params = [];
        const values = batch.map((r) => `(${cols.map((c) => {
          const v = r[c.name];
          params.push(v === undefined ? null : v);
          return `$${params.length}`;
        }).join(', ')})`);
        try {
          await client.query(`INSERT INTO ${quote(t)} (${cols.map((c) => quote(c.name)).join(', ')}) VALUES ${values.join(', ')}`, params);
        } catch (err) {
          throw new CopyError(`Copying ${t} failed: ${err.message}`);
        }
      }
      if (cols.some((c) => c.name === 'id') && keys[t].join() === 'id') {
        await client.query(`SELECT setval(pg_get_serial_sequence($1, 'id'), COALESCE((SELECT MAX(id) FROM ${quote(t)}), 0) + 1, false)`, [t]);
      }
    }

    // 6. Check every row and every value before keeping anything: a difference undoes the copy.
    const report = [];
    let mismatches = 0;
    for (const t of order) {
      const cols = columns[t];
      const keyOf = (r) => JSON.stringify(keys[t].map((k) => String(r[k])));
      const srcRows = srcAll(`SELECT * FROM ${quote(t)}`);
      const dstRows = (await client.query(`SELECT * FROM ${quote(t)}`)).rows;
      const dstByKey = new Map(dstRows.map((r) => [keyOf(r), r]));
      let bad = 0;
      for (const s of srcRows) {
        const d = dstByKey.get(keyOf(s));
        const diff = d ? cols.filter((c) => !sameValue(s[c.name], d[c.name], c.isNumber)) : cols;
        if (diff.length) {
          bad += 1;
          if (mismatches + bad <= 5) console.error(`  ${t} ${keyOf(s)}: ${d ? `differs in ${diff.map((c) => c.name).join(', ')}` : 'missing'}`);
        }
      }
      if (dstRows.length !== srcRows.length) bad += Math.abs(dstRows.length - srcRows.length);
      mismatches += bad;
      report.push({ table: t, sqlite: srcRows.length, postgres: dstRows.length, check: bad ? `${bad} DIFFERENT` : 'same' });
    }
    console.table(report);
    if (mismatches) throw new CopyError(`${mismatches} row(s) are different, so nothing was kept. PostgreSQL is still empty.`);
    await client.query('COMMIT');
    const total = report.reduce((n, r) => n + r.sqlite, 0);
    console.log(`\nCopied ${total} rows in ${report.length} tables from ${sourcePath}. Every row and value matches.`);
    console.log('Next: set DB_CLIENT=postgres and DATABASE_URL in .env, then start LISCO.');
    console.log('Uploaded files (logos, attachments, PDFs) stay in their folders and need no copying.');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
    await pool.end();
    src.close();
  }
}

main().catch((err) => {
  console.error(`\nCopy stopped: ${err instanceof CopyError ? err.message : err.stack || err.message}`);
  process.exit(1);
});
