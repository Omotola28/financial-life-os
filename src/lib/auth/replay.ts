import "server-only";
import { and, eq, isNull, lt, or } from "drizzle-orm";
import { schema, type DB } from "@/db";

/**
 * Records `step` as the user's last TOTP step, only if it is newer than the stored one.
 * One conditional UPDATE, so two logins racing with the same code can't both win.
 * Returns false when the code's step was already used (a replay).
 */
export async function claimTotpStep(db: DB, userId: string, step: number): Promise<boolean> {
  const rows = await db
    .update(schema.users)
    .set({ totpLastStep: step })
    .where(and(eq(schema.users.id, userId), or(isNull(schema.users.totpLastStep), lt(schema.users.totpLastStep, step))))
    .returning({ id: schema.users.id });
  return rows.length === 1;
}
