import "server-only";
import { cookies } from "next/headers";
import { sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { decrypt } from "@/lib/crypto";

export const SETUP_COOKIE = "flos_setup";

export async function readPendingSetup() {
  const raw = (await cookies()).get(SETUP_COOKIE)?.value;
  if (!raw) return null;
  try {
    const p = JSON.parse(decrypt(raw)) as { email: string; passwordHash: string; totpSecret: string; exp: number };
    return p.exp > Date.now() ? p : null;
  } catch {
    return null;
  }
}

export async function isSetupComplete() {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.users);
  return (r?.n ?? 0) > 0;
}
