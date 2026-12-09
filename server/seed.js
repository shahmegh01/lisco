const db = require('./db');

async function main() {
  try {
    await db.initDb({ seed: false });
    const res = await db.seedInitialData();
    if (res && res.seeded === false) {
      console.log(`Seed skipped: ${res.reason}`);
    } else {
      console.log('Database seed completed successfully.');
    }
  } finally {
    await db.closeDb();
  }
}

main().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
