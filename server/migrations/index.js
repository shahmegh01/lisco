const { isPostgres, columnTypes } = require('./helpers');
const migration001 = require('./001_p0_enterprise_integrity');
const migration002 = require('./002_p1_crm_and_followups');
const migration003 = require('./003_p2_password_hygiene');
const migration004 = require('./004_p2_whatsapp_regeneration');
const migration005 = require('./005_chatwoot');
const migration006 = require('./006_sales_documents');
const migration007 = require('./007_welcome_templates');
const migration008 = require('./008_native_inbox');
const migration009 = require('./009_exhibition_welcome_switch');
const migration010 = require('./010_sales_suite');
const migration011 = require('./011_branches_banks');
const migration012 = require('./012_admin_notifications');
const migration013 = require('./013_schema_cleanup');
const migration014 = require('./014_followup_calendar');
const migration015 = require('./015_sales_orders');

// Writing a new migration: it must work on SQLite and on PostgreSQL. Use the helpers in
// ./helpers.js (tableExists, columnExists, indexExists, addColumnIfMissing, columnTypes) rather than
// PRAGMA or sqlite_master, which only SQLite has. Make up() safe to run again, and wrap its work in
// ctx.transaction so that on SQLite too a start that stops part-way changes nothing (see 014).
// On PostgreSQL every pending migration runs inside one transaction, so a statement that fails
// can't be caught and carried on from (the whole transaction is aborted): check first with the
// helpers above, or wrap the attempt in a SAVEPOINT and ROLLBACK TO it. Statements that can't run
// inside a transaction (CREATE INDEX CONCURRENTLY, VACUUM) can't be used in a migration.
// A SQLite file must be used by one LISCO process at a time: copies started together on one file
// can fail to start with "UNIQUE constraint failed: schema_migrations.version" (start them one
// after another; the data is not harmed).
// Migrations 001-013 are SQLite-only history: a new PostgreSQL database starts from
// database/schema.postgres.sql, which already includes them.
const MIGRATIONS = [migration001, migration002, migration003, migration004, migration005, migration006, migration007, migration008, migration009, migration010, migration011, migration012, migration013, migration014, migration015];

// Runs, in order, each migration not yet recorded in schema_migrations. ctx.transaction is
// db.transaction().
//
// On PostgreSQL all of it is one transaction, which first takes LISCO's write lock, and
// schema_migrations is only read once that lock is held. So when two copies of LISCO start at
// once, the second waits for the first and then finds nothing left to do; and a start that stops
// part-way leaves nothing half done (PostgreSQL undoes table changes too). On SQLite, a migration
// that must not stop half way uses ctx.transaction itself (see 014).
async function runMigrations(ctx) {
  if (isPostgres(ctx)) return ctx.transaction(() => applyPending(ctx));
  return applyPending(ctx);
}

async function applyPending(ctx) {
  const dtNow = `TEXT NOT NULL DEFAULT ${columnTypes(ctx).now}`;

  await ctx.execRaw(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version VARCHAR(32) PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      applied_at ${dtNow}
    );
  `);

  for (const m of MIGRATIONS) {
    const applied = await ctx.get('SELECT version FROM schema_migrations WHERE version = ?', [m.version]);
    if (!applied) {
      await m.up(ctx);
      await ctx.run('INSERT INTO schema_migrations (version, name) VALUES (?, ?)', [m.version, m.name]);
    }
  }
}

module.exports = {
  runMigrations,
  MIGRATIONS,
};
