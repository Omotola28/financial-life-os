import { migrate } from "drizzle-orm/postgres-js/migrator";
import { getDb, closeDb } from "../src/db";
import { seedDefaults } from "../src/lib/seed";

async function main() {
  const db = getDb();
  await migrate(db, { migrationsFolder: "./drizzle" });
  await seedDefaults(db);
  console.log("Migrations applied and defaults seeded.");
  await closeDb();
}

main().catch(async (e) => {
  console.error(e);
  await closeDb();
  process.exit(1);
});
