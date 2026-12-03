/**
 * Sync engine against a real PostgreSQL database (TEST_DATABASE_URL), with fake provider
 * adapters. No provider is contacted.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { sql, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import type { Adapter, RemoteAccount, RemoteBalance, RemoteTxn } from "@/lib/providers/types";
import { NeedsReauthError } from "@/lib/providers/types";

const TEST_URL = process.env.TEST_DATABASE_URL ?? "postgres://postgres@localhost:5433/flos_test";
process.env.DATABASE_URL = TEST_URL;
process.env.ENCRYPTION_KEY = Buffer.alloc(32, 11).toString("base64");

const { getDb, closeDb, schema } = await import("@/db");
const { seedDefaults } = await import("@/lib/seed");
const { createAccount } = await import("@/server/accounts");
const { commitImport } = await import("@/server/imports");
const { detectPreset } = await import("@/lib/csv/mapping");
const { readCsv } = await import("@/lib/csv/parse");
const conn = await import("@/server/connections");
const { syncConnection } = await import("@/server/sync");

const db = getDb();

class FakeAdapter implements Adapter {
  csvCompatibleIds = false;
  historyDays = 3650;
  sinceSeen: string[] = [];
  constructor(
    public accounts: RemoteAccount[],
    public txns: RemoteTxn[],
    public bal: RemoteBalance | null = { balanceMinor: 123400, availableMinor: null, currency: "GBP", asOf: new Date(), kind: "bank" },
    public fail?: Error,
  ) {}
  async listAccounts() {
    if (this.fail) throw this.fail;
    return this.accounts;
  }
  async balance() {
    return this.bal;
  }
  async transactions(_a: RemoteAccount, since: string) {
    this.sinceSeen.push(since);
    return this.txns.filter((t) => t.postedOn >= since);
  }
  credentials() {
    return { token: "refreshed-secret-token" };
  }
}

const remote: RemoteAccount = { remoteId: "r1", name: "Bank …1234", currency: "GBP", suggestedType: "current", suggestedProvider: "lloyds" };
const txn = (postedOn: string, amountMinor: number, description: string, providerId: string | null = null): RemoteTxn => ({
  providerId, postedOn, amountMinor, currency: "GBP", description, merchant: null, providerType: null, providerCategory: null, originalAmountMinor: null, originalCurrency: null, raw: { description },
});

async function newAccount(name: string) {
  return createAccount(db, { entitySlug: "personal", provider: "lloyds", name, type: "current", currency: "GBP", source: "api", accessible: true, includeInNetWorth: true });
}

beforeAll(async () => {
  await db.execute(sql`DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS drizzle CASCADE; CREATE SCHEMA public;`);
  await migrate(db, { migrationsFolder: "./drizzle" });
  await seedDefaults(db);
});
afterAll(async () => closeDb());

describe("connections", () => {
  it("stores credentials encrypted and reads them back", async () => {
    await conn.saveConnection(db, "monzo", { credentials: { clientId: "cid", clientSecret: "very-secret-value" }, status: "configured" });
    const row = await conn.getConnectionRow(db, "monzo");
    expect(row!.credentialsEnc).not.toContain("very-secret-value");
    expect(conn.readCredentials<{ clientSecret: string }>(row)!.clientSecret).toBe("very-secret-value");
    const views = await conn.listConnections(db);
    expect(JSON.stringify(views)).not.toContain("very-secret-value");
  });

  it("OAuth states are single-use", async () => {
    const state = await conn.createOAuthState(db, "enablebanking:lloyds", { aspspName: "Lloyds" });
    expect(await conn.consumeOAuthState(db, state)).toEqual({ key: "enablebanking:lloyds", context: { aspspName: "Lloyds" } });
    expect(await conn.consumeOAuthState(db, state)).toBeNull();
    expect(await conn.consumeOAuthState(db, "made-up")).toBeNull();
  });
});

describe("sync", () => {
  it("syncs balance and transactions into a linked account, idempotently", async () => {
    const acc = await newAccount("Synced current");
    const key = "enablebanking:test-bank";
    await conn.saveConnection(db, key, { credentials: { sessionId: "s" }, status: "connected" });
    await conn.linkAccount(db, acc.id, conn.externalIdFor(key, "r1"));
    const adapter = new FakeAdapter([remote], [txn("2026-11-01", -4520, "TESCO"), txn("2026-11-02", 250000, "SALARY"), txn("2026-11-02", -300, "COFFEE"), txn("2026-11-02", -300, "COFFEE")]);

    const first = await syncConnection(db, key, { adapter });
    expect(first.status).toBe("success");
    expect(first.inserted).toBe(4); // the two identical coffees are both kept
    const txns = await db.select().from(schema.transactions).where(eq(schema.transactions.accountId, acc.id));
    expect(txns).toHaveLength(4);
    expect(txns.find((t) => t.description === "SALARY")?.autoKind).toBeTruthy();
    const snaps = await db.select().from(schema.balanceSnapshots).where(eq(schema.balanceSnapshots.accountId, acc.id));
    expect(snaps).toHaveLength(1);
    expect(Number(snaps[0].balanceMinor)).toBe(123400);

    const row = await conn.getConnectionRow(db, key);
    expect(row!.status).toBe("connected");
    expect(row!.lastSuccessAt).toBeTruthy();
    expect(conn.readCredentials(row)).toEqual({ token: "refreshed-secret-token" }); // refreshed creds persisted
    expect(row!.remoteAccounts).toEqual([remote]);

    const second = await syncConnection(db, key, { adapter });
    expect(second.inserted).toBe(0);
    expect(adapter.sinceSeen.at(-1)).toBe("2026-10-19"); // 14 days before newest synced
    expect(await db.select().from(schema.transactions).where(eq(schema.transactions.accountId, acc.id))).toHaveLength(4);
    expect(await db.select().from(schema.balanceSnapshots).where(eq(schema.balanceSnapshots.accountId, acc.id))).toHaveLength(1);
    const batches = await db.select().from(schema.importBatches).where(eq(schema.importBatches.accountId, acc.id));
    expect(batches).toHaveLength(1); // the no-op sync left no empty batch
    expect(batches[0].kind).toBe("api");
  });

  it("starts after the last CSV/PDF day so imported data isn't doubled", async () => {
    const acc = await newAccount("CSV then sync");
    const csv = "Date,Description,Amount (statement)\n2026-11-09,OLD ONE,-1.00\n2026-11-10,CSV ROW,-12.00\n";
    await commitImport(db, { accountId: acc.id, csvText: csv, filename: "s.pdf", mapping: detectPreset(readCsv(csv).headers)!.mapping, includePossibleDuplicates: false, recordClosingBalance: false });
    const key = "enablebanking:csv-bank";
    await conn.saveConnection(db, key, { credentials: {}, status: "connected" });
    await conn.linkAccount(db, acc.id, conn.externalIdFor(key, "r1"));
    const adapter = new FakeAdapter([remote], [txn("2026-11-10", -1200, "CSV ROW BUT WORDED DIFFERENTLY"), txn("2026-11-11", -500, "NEW")]);
    const res = await syncConnection(db, key, { adapter });
    expect(adapter.sinceSeen).toEqual(["2026-11-11"]);
    expect(res.inserted).toBe(1);
    const descs = (await db.select().from(schema.transactions).where(eq(schema.transactions.accountId, acc.id))).map((t) => t.description).sort();
    expect(descs).toEqual(["CSV ROW", "NEW", "OLD ONE"]);
  });

  it("marks the connection for reconnection when credentials are no longer valid", async () => {
    const key = "enablebanking:expired";
    await conn.saveConnection(db, key, { credentials: {}, status: "connected" });
    const res = await syncConnection(db, key, { adapter: new FakeAdapter([remote], [], null, new NeedsReauthError("Consent expired. Reconnect.")) });
    expect(res.status).toBe("failed");
    const row = await conn.getConnectionRow(db, key);
    expect(row!.status).toBe("needs_reauth");
    expect(row!.lastError).toBe("Consent expired. Reconnect.");
    const [run] = await db.select().from(schema.syncRuns).where(eq(schema.syncRuns.provider, key));
    expect(run.status).toBe("failed");
  });

  it("reports a per-account error without failing the others", async () => {
    const a1 = await newAccount("Partial A");
    const a2 = await newAccount("Partial B");
    const key = "trading212:isa";
    await conn.saveConnection(db, key, { credentials: {}, status: "connected" });
    await conn.linkAccount(db, a1.id, conn.externalIdFor(key, "r1"));
    await conn.linkAccount(db, a2.id, conn.externalIdFor(key, "gone"));
    const res = await syncConnection(db, key, { adapter: new FakeAdapter([remote], [txn("2026-11-20", 100, "X", "t1")]) });
    expect(res.status).toBe("partial");
    expect(res.accounts.find((a) => a.accountId === a2.id)?.error).toMatch(/no longer lists/);
    expect((await conn.getConnectionRow(db, key))!.lastError).toMatch(/Partial B/);
  });

  it("skips a connection that is already syncing", async () => {
    const key = "enablebanking:busy";
    await conn.saveConnection(db, key, { credentials: {}, status: "connected" });
    await db.insert(schema.syncRuns).values({ provider: key });
    const res = await syncConnection(db, key, { adapter: new FakeAdapter([remote], []) });
    expect(res).toMatchObject({ status: "skipped", message: "A sync is already running" });
  });

  it("disconnecting unlinks accounts but keeps their history", async () => {
    const key = "enablebanking:test-bank";
    const before = await conn.linkedAccounts(db, key);
    expect(before).toHaveLength(1);
    await conn.removeConnection(db, key);
    expect(await conn.getConnectionRow(db, key)).toBeNull();
    const [acc] = await db.select().from(schema.accounts).where(eq(schema.accounts.id, before[0].id));
    expect(acc.externalId).toBeNull();
    expect(acc.source).toBe("csv");
    expect(await db.select().from(schema.transactions).where(eq(schema.transactions.accountId, acc.id))).toHaveLength(4);
  });
});
