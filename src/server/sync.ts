import { and, desc, eq, gt, max } from "drizzle-orm";
import { schema, type DB } from "@/db";
import { transactionKey } from "@/lib/import/keys";
import { EnableBankingAdapter, type EnableBankingApp, type EnableBankingSession } from "@/lib/providers/enablebanking";
import { FreeAgentAdapter, type FreeAgentCredentials } from "@/lib/providers/freeagent";
import { MonzoAdapter, type MonzoCredentials } from "@/lib/providers/monzo";
import { Trading212Adapter, type Trading212Credentials } from "@/lib/providers/trading212";
import { NeedsReauthError, ProviderError, type Adapter, type FetchLike, type RemoteAccount, type RemoteTxn } from "@/lib/providers/types";
import { LIABILITY_TYPES, audit } from "./accounts";
import { familyOf, getConnectionRow, isFeed, linkedAccounts, readCredentials, saveConnection, type ConnectionStatus } from "./connections";
import { insertTransactions, lockAccount } from "./ingest";
import { getSetting } from "./overview";
import { refreshTransferSuggestions } from "./transactions";

type Row = NonNullable<Awaited<ReturnType<typeof getConnectionRow>>>;

const DAY = 86_400_000;
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const today = () => new Date().toISOString().slice(0, 10);

/** Re-read this many days before the newest synced transaction, to pick up late-settling ones. */
const OVERLAP_DAYS = 14;

export async function buildAdapter(db: DB, row: Row, fetchImpl: FetchLike): Promise<Adapter> {
  switch (familyOf(row.provider)) {
    case "monzo":
      return new MonzoAdapter(readCredentials<MonzoCredentials>(row)!, fetchImpl);
    case "freeagent":
      return new FreeAgentAdapter(readCredentials<FreeAgentCredentials>(row)!, fetchImpl);
    case "trading212":
      return new Trading212Adapter(readCredentials<Trading212Credentials>(row)!, fetchImpl);
    case "enablebanking": {
      const app = readCredentials<EnableBankingApp>(await getConnectionRow(db, "enablebanking"));
      if (!app) throw new NeedsReauthError("Enable Banking app credentials are missing. Add them under Connections.");
      return new EnableBankingAdapter(app, readCredentials<EnableBankingSession>(row)!, (row.remoteAccounts as RemoteAccount[]) ?? [], fetchImpl);
    }
  }
}

/** Newest transaction date per source kind for one account. */
async function lastDates(db: DB, accountId: string) {
  const rows = await db
    .select({ kind: schema.importBatches.kind, last: max(schema.transactions.postedOn) })
    .from(schema.transactions)
    .innerJoin(schema.importBatches, eq(schema.importBatches.id, schema.transactions.batchId))
    .where(eq(schema.transactions.accountId, accountId))
    .groupBy(schema.importBatches.kind);
  const get = (k: string) => (rows.find((r) => r.kind === k)?.last as string | null) ?? null;
  return { api: get("api"), file: get("csv") };
}

/**
 * Where to start reading:
 *  - already synced → a little before the newest synced transaction;
 *  - only CSV/PDF data → the day after it (unless the provider's IDs match its CSV export);
 *  - nothing yet → the review period start.
 * Providers that only give 90 days after the first minutes of a consent are clamped.
 */
export function syncStart(opts: { lastApi: string | null; lastFile: string | null; csvCompatibleIds: boolean; reviewStart: string; historyDays: number; freshConsent: boolean; today: string }) {
  let since: string;
  if (opts.lastApi) since = addDays(opts.lastApi, -OVERLAP_DAYS);
  else if (opts.lastFile) since = opts.csvCompatibleIds ? addDays(opts.lastFile, -OVERLAP_DAYS) : addDays(opts.lastFile, 1);
  else since = opts.reviewStart;
  const oldest = addDays(opts.today, -opts.historyDays);
  if (!opts.freshConsent && since < oldest) since = oldest;
  return since > opts.today ? opts.today : since;
}

/** Stable keys: provider ID when present, else a content hash numbered within the day. */
export function keyRows(rows: RemoteTxn[]) {
  const seen = new Map<string, number>();
  return rows.map((r) => {
    const base = transactionKey({ postedOn: r.postedOn, amountMinor: r.amountMinor, description: r.description, balanceMinor: null, providerId: r.providerId, occurrence: 0 });
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    const externalKey = r.providerId ? base : transactionKey({ postedOn: r.postedOn, amountMinor: r.amountMinor, description: r.description, balanceMinor: null, providerId: null, occurrence: n });
    return { ...r, externalKey };
  });
}

export type AccountResult = { accountId: string; name: string; fetched: number; inserted: number; since: string | null; balance: boolean; error?: string };
export type SyncResult = { key: string; status: "success" | "partial" | "failed" | "skipped"; message?: string; accounts: AccountResult[]; inserted: number };

/** Claim the connection so overlapping runs (schedule + button) don't both sync it. */
async function claim(db: DB, key: string) {
  const [running] = await db
    .select({ id: schema.syncRuns.id })
    .from(schema.syncRuns)
    .where(and(eq(schema.syncRuns.provider, key), eq(schema.syncRuns.status, "running"), gt(schema.syncRuns.startedAt, new Date(Date.now() - 10 * 60_000))))
    .limit(1);
  if (running) return null;
  const [run] = await db.insert(schema.syncRuns).values({ provider: key }).returning({ id: schema.syncRuns.id });
  return run.id;
}

export async function syncConnection(db: DB, key: string, opts: { fetchImpl?: FetchLike; adapter?: Adapter } = {}): Promise<SyncResult> {
  const row = await getConnectionRow(db, key);
  if (!row || !isFeed(key) || !row.credentialsEnc) return { key, status: "skipped", message: "Not connected", accounts: [], inserted: 0 };
  if (!["connected", "awaiting_approval", "error", "needs_reauth"].includes(row.status)) return { key, status: "skipped", message: `Status is ${row.status}`, accounts: [], inserted: 0 };

  const runId = await claim(db, key);
  if (!runId) return { key, status: "skipped", message: "A sync is already running", accounts: [], inserted: 0 };
  await db.update(schema.connections).set({ lastAttemptAt: new Date() }).where(eq(schema.connections.provider, key));

  const accounts: AccountResult[] = [];
  let adapter: Adapter | null = null;
  try {
    adapter = opts.adapter ?? (await buildAdapter(db, row, opts.fetchImpl ?? fetch));
    const remote = await adapter.listAccounts();
    await saveConnection(db, key, { remoteAccounts: remote });

    const meta = (row.meta as Record<string, unknown>) ?? {};
    const authorizedAt = typeof meta.authorizedAt === "string" ? Date.parse(meta.authorizedAt) : 0;
    const freshConsent = Date.now() - authorizedAt < 5 * 60_000;
    const reviewStart = await getSetting<string>(db, "review_period_start", "2026-04-06");

    for (const acc of await linkedAccounts(db, key)) {
      const remoteId = acc.externalId!.slice(key.length + 1);
      const ra = remote.find((r) => r.remoteId === remoteId);
      const result: AccountResult = { accountId: acc.id, name: acc.name, fetched: 0, inserted: 0, since: null, balance: false };
      accounts.push(result);
      if (!ra) {
        result.error = "The provider no longer lists this account";
        continue;
      }
      try {
        // Balance
        const bal = await adapter.balance(ra, LIABILITY_TYPES.has(acc.type));
        if (bal) {
          await recordBalance(db, acc.id, bal);
          result.balance = true;
        }
        // Transactions
        if (!ra.balanceOnly) {
          const last = await lastDates(db, acc.id);
          const since = syncStart({
            lastApi: last.api,
            lastFile: last.file,
            csvCompatibleIds: adapter.csvCompatibleIds,
            reviewStart,
            historyDays: adapter.historyDays,
            freshConsent,
            today: today(),
          });
          result.since = since;
          let rows: RemoteTxn[];
          try {
            rows = await adapter.transactions(ra, since);
          } catch (e) {
            // Some banks refuse history older than 90 days outside the first minutes of a consent.
            const retry = addDays(today(), -89);
            if (e instanceof ProviderError && e.status >= 400 && e.status < 500 && since < retry) {
              result.since = retry;
              rows = await adapter.transactions(ra, retry);
            } else throw e;
          }
          // Never double up with a CSV/PDF import of the same days (keys differ between sources).
          if (!adapter.csvCompatibleIds && last.file) rows = rows.filter((r) => r.postedOn > last.file!);
          result.fetched = rows.length;
          result.inserted = await storeTransactions(db, acc.id, key, keyRows(rows));
        }
      } catch (e) {
        if (e instanceof NeedsReauthError) throw e;
        result.error = e instanceof Error ? e.message : "Failed";
      }
    }

    const failed = accounts.filter((a) => a.error);
    const status = failed.length === 0 ? "success" : failed.length === accounts.length ? "failed" : "partial";
    await saveConnection(db, key, {
      credentials: adapter.credentials(),
      status: "connected",
      lastError: failed.length ? failed.map((f) => `${f.name}: ${f.error}`).join("; ").slice(0, 500) : null,
    });
    if (status !== "failed") await db.update(schema.connections).set({ lastSuccessAt: new Date() }).where(eq(schema.connections.provider, key));
    const inserted = accounts.reduce((s, a) => s + a.inserted, 0);
    await finish(db, runId, status, { accounts });
    return { key, status, accounts, inserted };
  } catch (e) {
    const reauth = e instanceof NeedsReauthError;
    const message = e instanceof Error ? e.message.slice(0, 500) : "Sync failed";
    const keepStatus: ConnectionStatus = reauth ? (row.status === "awaiting_approval" ? "awaiting_approval" : "needs_reauth") : "error";
    // Persist refreshed tokens even on failure, so a rotated refresh token isn't lost.
    await saveConnection(db, key, { status: keepStatus, lastError: message, ...(adapter ? { credentials: adapter.credentials() } : {}) });
    await finish(db, runId, "failed", { error: message, accounts });
    return { key, status: "failed", message, accounts, inserted: 0 };
  }
}

async function finish(db: DB, runId: string, status: string, detail: unknown) {
  await db.update(schema.syncRuns).set({ status, finishedAt: new Date(), detail }).where(eq(schema.syncRuns.id, runId));
}

async function recordBalance(db: DB, accountId: string, bal: NonNullable<Awaited<ReturnType<Adapter["balance"]>>>) {
  // One API snapshot per account per ~day unless the balance changed.
  const [latest] = await db
    .select()
    .from(schema.balanceSnapshots)
    .where(and(eq(schema.balanceSnapshots.accountId, accountId), eq(schema.balanceSnapshots.source, "api")))
    .orderBy(desc(schema.balanceSnapshots.asOf))
    .limit(1);
  if (latest && Number(latest.balanceMinor) === bal.balanceMinor && Date.now() - latest.createdAt.getTime() < 20 * 3_600_000) return;
  await db.insert(schema.balanceSnapshots).values({
    accountId,
    asOf: bal.asOf,
    balanceMinor: bal.balanceMinor,
    availableMinor: bal.availableMinor,
    currency: bal.currency,
    source: "api",
    kind: bal.kind,
    note: "Synced",
  });
}

async function storeTransactions(db: DB, accountId: string, key: string, rows: (RemoteTxn & { externalKey: string })[]) {
  if (rows.length === 0) return 0;
  return db.transaction(async (tx) => {
    const acc = await lockAccount(tx, accountId);
    const dates = rows.map((r) => r.postedOn).sort();
    const [batch] = await tx
      .insert(schema.importBatches)
      .values({ accountId, kind: "api", filename: `Sync: ${key}`, periodFrom: dates[0], periodTo: dates.at(-1), rowsTotal: rows.length })
      .returning();
    const inserted = await insertTransactions(tx, { accountId, accountType: acc.account.type, entityKind: acc.entity.kind, batchId: batch.id, rows });
    await tx
      .update(schema.importBatches)
      .set({ rowsNew: inserted, rowsDuplicate: rows.length - inserted })
      .where(eq(schema.importBatches.id, batch.id));
    if (inserted === 0) {
      // Nothing new: don't keep an empty batch (raw records for duplicates go with it).
      await tx.delete(schema.importBatches).where(eq(schema.importBatches.id, batch.id));
    } else {
      await audit(tx, "sync.import", accountId, { key, inserted, duplicates: rows.length - inserted });
    }
    return inserted;
  });
}

/** Sync every connected feed, one at a time, then refresh transfer suggestions once. */
export async function syncAll(db: DB, opts: { fetchImpl?: FetchLike } = {}) {
  const rows = await db.select({ key: schema.connections.provider, status: schema.connections.status }).from(schema.connections);
  const results: SyncResult[] = [];
  for (const r of rows) {
    if (!isFeed(r.key)) continue;
    results.push(await syncConnection(db, r.key, opts));
  }
  if (results.some((r) => r.inserted > 0)) await refreshTransferSuggestions(db);
  return results;
}

