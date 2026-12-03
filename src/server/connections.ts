import { and, desc, eq, gt, isNull, like, sql } from "drizzle-orm";
import { schema, type DB } from "@/db";
import { decrypt, encrypt, randomToken, sha256 } from "@/lib/crypto";
import type { RemoteAccount } from "@/lib/providers/types";
import { audit } from "./accounts";

export type ConnectionStatus = "disconnected" | "configured" | "awaiting_approval" | "connected" | "needs_reauth" | "error";

/** Provider family from a connection key ("enablebanking:lloyds" → "enablebanking"). */
export function familyOf(key: string) {
  return key.split(":")[0] as "monzo" | "freeagent" | "enablebanking" | "trading212";
}

/** Holds the API key for AI suggestions in Review. Not a data feed. */
export const AI_CONNECTION = "groq";

/** Keys that hold data feeds (the bare "enablebanking" row only holds app credentials). */
export function isFeed(key: string) {
  return key !== "enablebanking" && key !== AI_CONNECTION;
}

export function slug(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "account";
}

export type ConnectionView = {
  key: string;
  family: ReturnType<typeof familyOf>;
  label: string | null;
  status: ConnectionStatus;
  hasCredentials: boolean;
  meta: Record<string, unknown>;
  remoteAccounts: RemoteAccount[];
  lastAttemptAt: Date | null;
  lastSuccessAt: Date | null;
  lastError: string | null;
};

/** Everything the UI needs, never the credentials themselves. */
export async function listConnections(db: DB): Promise<ConnectionView[]> {
  const rows = await db.select().from(schema.connections).orderBy(schema.connections.provider);
  return rows.map((r) => ({
    key: r.provider,
    family: familyOf(r.provider),
    label: r.label,
    status: r.status as ConnectionStatus,
    hasCredentials: !!r.credentialsEnc,
    meta: (r.meta as Record<string, unknown>) ?? {},
    remoteAccounts: (r.remoteAccounts as RemoteAccount[]) ?? [],
    lastAttemptAt: r.lastAttemptAt,
    lastSuccessAt: r.lastSuccessAt,
    lastError: r.lastError,
  }));
}

export async function getConnectionRow(db: DB, key: string) {
  const [row] = await db.select().from(schema.connections).where(eq(schema.connections.provider, key));
  return row ?? null;
}

export function readCredentials<T>(row: { credentialsEnc: string | null } | null): T | null {
  return row?.credentialsEnc ? (JSON.parse(decrypt(row.credentialsEnc)) as T) : null;
}

export async function saveConnection(
  db: Pick<DB, "insert">,
  key: string,
  patch: { credentials?: unknown; status?: ConnectionStatus; label?: string | null; meta?: Record<string, unknown>; lastError?: string | null; remoteAccounts?: RemoteAccount[] },
) {
  const set: Partial<typeof schema.connections.$inferInsert> = { updatedAt: new Date() };
  if (patch.credentials !== undefined) set.credentialsEnc = patch.credentials === null ? null : encrypt(JSON.stringify(patch.credentials));
  if (patch.status) set.status = patch.status;
  if (patch.label !== undefined) set.label = patch.label;
  if (patch.meta !== undefined) set.meta = patch.meta;
  if (patch.lastError !== undefined) set.lastError = patch.lastError;
  if (patch.remoteAccounts !== undefined) set.remoteAccounts = patch.remoteAccounts;
  await db
    .insert(schema.connections)
    .values({ provider: key, status: patch.status ?? "configured", ...set })
    .onConflictDoUpdate({ target: schema.connections.provider, set: { ...set, version: sql`${schema.connections.version} + 1` } });
}

/** Remove credentials and links. Linked accounts keep their history and fall back to manual/CSV. */
export async function removeConnection(db: DB, key: string) {
  await db.transaction(async (tx) => {
    await tx
      .update(schema.accounts)
      .set({ externalId: null, source: "csv", version: sql`${schema.accounts.version} + 1` })
      .where(like(schema.accounts.externalId, `${key.replace(/[%_]/g, "\\$&")}|%`));
    await tx.delete(schema.connections).where(eq(schema.connections.provider, key));
    await audit(tx, "connection.remove", null, { key });
  });
}

// ---------- OAuth state (CSRF protection for provider redirects) ----------

export async function createOAuthState(db: DB, key: string, context: Record<string, unknown> = {}) {
  const state = randomToken(24);
  await db.insert(schema.oauthStates).values({
    stateHash: sha256(state),
    provider: key,
    codeVerifierEnc: encrypt(JSON.stringify(context)),
    expiresAt: new Date(Date.now() + 15 * 60_000),
  });
  return state;
}

/** One-time use; returns null when unknown, expired or already used. */
export async function consumeOAuthState(db: DB, state: string) {
  const [row] = await db
    .update(schema.oauthStates)
    .set({ usedAt: new Date() })
    .where(and(eq(schema.oauthStates.stateHash, sha256(state)), isNull(schema.oauthStates.usedAt), gt(schema.oauthStates.expiresAt, new Date())))
    .returning();
  if (!row) return null;
  return { key: row.provider, context: row.codeVerifierEnc ? (JSON.parse(decrypt(row.codeVerifierEnc)) as Record<string, unknown>) : {} };
}

// ---------- Linking provider accounts to app accounts ----------

export function externalIdFor(key: string, remoteId: string) {
  return `${key}|${remoteId}`;
}

export async function linkAccount(db: DB, accountId: string, externalId: string | null) {
  await db.transaction(async (tx) => {
    if (externalId) {
      // A provider account feeds at most one app account.
      await tx.update(schema.accounts).set({ externalId: null }).where(eq(schema.accounts.externalId, externalId));
    }
    await tx
      .update(schema.accounts)
      .set({ externalId, source: externalId ? "api" : "csv", version: sql`${schema.accounts.version} + 1` })
      .where(eq(schema.accounts.id, accountId));
    await audit(tx, externalId ? "connection.link" : "connection.unlink", accountId, { externalId });
  });
}

export async function linkedAccounts(db: DB, key: string) {
  return db
    .select()
    .from(schema.accounts)
    .where(and(like(schema.accounts.externalId, `${key.replace(/[%_]/g, "\\$&")}|%`), eq(schema.accounts.archived, false)));
}

export async function recentSyncRuns(db: DB, limit = 15) {
  return db.select().from(schema.syncRuns).orderBy(desc(schema.syncRuns.startedAt)).limit(limit);
}
