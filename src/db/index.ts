import postgres from "postgres";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import * as schema from "./schema";

export type DB = PostgresJsDatabase<typeof schema>;

declare global {
  // eslint-disable-next-line no-var
  var __flosDb: { sql: ReturnType<typeof postgres>; db: DB } | undefined;
}

/** Lazily create one client per process (survives Next dev hot reloads). */
export function getDb(): DB {
  if (!globalThis.__flosDb) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is not set");
    const sql = postgres(url, {
      max: process.env.NODE_ENV === "production" ? 5 : 3,
      // Neon's pooled endpoint runs PgBouncer in transaction mode: no prepared statements.
      prepare: false,
      onnotice: () => {},
    });
    globalThis.__flosDb = { sql, db: drizzle(sql, { schema }) };
  }
  return globalThis.__flosDb.db;
}

export async function closeDb() {
  if (globalThis.__flosDb) {
    await globalThis.__flosDb.sql.end({ timeout: 5 });
    globalThis.__flosDb = undefined;
  }
}

/** Convenience proxy so modules can `import { db }` without creating a client at import time. */
export const db: DB = new Proxy({} as DB, {
  get: (_t, prop) => Reflect.get(getDb() as object, prop),
});

export { schema };
