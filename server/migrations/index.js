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

// Writing a new migration: it must work on SQLite and on PostgreSQL. Use the helpers in
// ./helpers.js (tableExists, columnExists, indexExists, addColumnIfMissing, columnTypes) rather than
// PRAGMA or sqlite_master, which only SQLite has. Migrations 001-013 are SQLite-only history:
// a new PostgreSQL database starts from database/schema.postgres.sql, which already includes them.
const MIGRATIONS = [migration001, migration002, migration003, migration004, migration005, migration006, migration007, migration008, migration009, migration010, migration011, migration012, migration013];

async function runMigrations(ctx) {
  const { columnTypes } = require('./helpers');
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
