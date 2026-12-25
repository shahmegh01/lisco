// Follow-ups become calendar items.
//
// - enquiry_id may be empty: a follow-up can be a plain to-do ("Book the stall for the Pune expo"),
//   or belong to a chat with someone who isn't an enquiry (conversation_id).
// - title: the short "what to do" shown on the calendar. Older rows kept that in notes, so it moves
//   to title and notes is left for the details.
// - assigned_to: who should do it (an admin or a salesperson). Older rows go to whoever made them.
// - all_day: 1 when only a date was given, 0 when it has a time too.
// - completed_at / updated_at: when it was marked done and last changed.
//
// Runs on SQLite and on PostgreSQL, all in one transaction: a start that stops part-way changes
// nothing, and the next start does all of it. SQLite can't drop NOT NULL from a column, so the
// table is rebuilt there with the same rows and ids.
const { isPostgres, tableExists, columnExists, indexExists, addColumnIfMissing, columnTypes } = require('./helpers');

async function followupCalendar(ctx) {
  const t = columnTypes(ctx);

  if (isPostgres(ctx)) {
    await ctx.execRaw('ALTER TABLE enquiry_followups ALTER COLUMN enquiry_id DROP NOT NULL');
    await addColumnIfMissing(ctx, 'enquiry_followups', 'title', "TEXT DEFAULT ''");
    await addColumnIfMissing(ctx, 'enquiry_followups', 'assigned_to', 'BIGINT REFERENCES users (id) ON DELETE SET NULL');
    await addColumnIfMissing(ctx, 'enquiry_followups', 'conversation_id', 'BIGINT REFERENCES conversations (id) ON DELETE SET NULL');
    await addColumnIfMissing(ctx, 'enquiry_followups', 'all_day', 'BIGINT NOT NULL DEFAULT 0');
    await addColumnIfMissing(ctx, 'enquiry_followups', 'completed_at', 'TEXT');
    await addColumnIfMissing(ctx, 'enquiry_followups', 'updated_at', 'TEXT');
  } else {
    // The first version of this migration had no transaction, so a start that stopped part-way
    // could leave its copy of the table behind. Next to the old table the copy may be missing
    // rows: it goes, and the table is copied again. If the old table is gone the copy holds every
    // row (the old table was only removed after copying), so the copy takes its place.
    if (await tableExists(ctx, 'enquiry_followups_new')) {
      await ctx.execRaw(await tableExists(ctx, 'enquiry_followups')
        ? 'DROP TABLE enquiry_followups_new'
        : 'ALTER TABLE enquiry_followups_new RENAME TO enquiry_followups');
    }
    // Rows left pointing at a removed visitor or user (deleted while SQLite's foreign keys were off)
    // would make the copy fail on every start. They are treated as the table's own rules would
    // have: a removed visitor's follow-ups go (ON DELETE CASCADE), a removed user is cleared (SET NULL).
    if (!(await columnExists(ctx, 'enquiry_followups', 'assigned_to'))) {
      await ctx.execRaw(`
        CREATE TABLE enquiry_followups_new (
          id ${t.id},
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
          created_at TEXT NOT NULL DEFAULT ${t.now},
          updated_at TEXT NULL,
          FOREIGN KEY (enquiry_id) REFERENCES enquiries(id) ON DELETE CASCADE,
          FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE SET NULL,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
          FOREIGN KEY (assigned_to) REFERENCES users(id) ON DELETE SET NULL
        );
        INSERT INTO enquiry_followups_new (id, enquiry_id, user_id, followup_type, scheduled_at, outcome, notes, status, created_at)
          SELECT f.id, f.enquiry_id, CASE WHEN EXISTS (SELECT 1 FROM users u WHERE u.id = f.user_id) THEN f.user_id END,
                 f.followup_type, f.scheduled_at, f.outcome, f.notes, f.status, f.created_at
          FROM enquiry_followups f
          WHERE f.enquiry_id IS NULL OR EXISTS (SELECT 1 FROM enquiries e WHERE e.id = f.enquiry_id);
        DROP TABLE enquiry_followups;
        ALTER TABLE enquiry_followups_new RENAME TO enquiry_followups;
      `);
    }
  }

  // Older rows could hold "2026-12-20T10:00" or an ISO time: same wall-clock date and time,
  // written the one way the calendar reads ("2026-12-20 10:00:00"). A bare date is all day.
  await ctx.run("UPDATE enquiry_followups SET scheduled_at = NULL WHERE TRIM(COALESCE(scheduled_at, '')) = ''");
  await ctx.run("UPDATE enquiry_followups SET scheduled_at = SUBSTR(REPLACE(scheduled_at, 'T', ' '), 1, 19) WHERE scheduled_at LIKE '%T%'");
  await ctx.run("UPDATE enquiry_followups SET scheduled_at = scheduled_at || ':00' WHERE LENGTH(scheduled_at) = 16");
  await ctx.run("UPDATE enquiry_followups SET scheduled_at = scheduled_at || ' 00:00:00', all_day = 1 WHERE LENGTH(scheduled_at) = 10");

  // Older rows: the note was the "what to do".
  await ctx.run(`UPDATE enquiry_followups SET title = SUBSTR(TRIM(COALESCE(notes, '')), 1, 160)
                 WHERE COALESCE(title, '') = '' AND TRIM(COALESCE(notes, '')) <> ''`);
  await ctx.run("UPDATE enquiry_followups SET notes = '' WHERE notes = title");
  await ctx.run("UPDATE enquiry_followups SET title = 'Follow-up' WHERE COALESCE(title, '') = ''");
  await ctx.run('UPDATE enquiry_followups SET assigned_to = user_id WHERE assigned_to IS NULL');
  await ctx.run('UPDATE enquiry_followups SET updated_at = created_at WHERE updated_at IS NULL');

  const indexes = [
    ['idx_followups_enquiry', 'enquiry_id'],
    ['idx_followups_scheduled', 'scheduled_at'],
    ['idx_followups_assigned', 'assigned_to'],
    ['idx_followups_conversation', 'conversation_id'],
  ];
  for (const [name, col] of indexes) {
    if (!(await indexExists(ctx, 'enquiry_followups', name))) {
      await ctx.execRaw(`CREATE INDEX ${name} ON enquiry_followups (${col})`);
    }
  }
}

module.exports = {
  version: '014',
  name: 'followup_calendar',
  // On PostgreSQL the migrations already run in one transaction, so this simply joins it.
  up: (ctx) => ctx.transaction(() => followupCalendar(ctx)),
};
