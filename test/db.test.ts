/**
 * Integration tests against a real PostgreSQL database (TEST_DATABASE_URL).
 * These are NOT provider integration tests: no bank or broker is contacted.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { sql, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";

const TEST_URL = process.env.TEST_DATABASE_URL ?? "postgres://postgres@localhost:5433/flos_test";
process.env.DATABASE_URL = TEST_URL;
process.env.ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");

const { getDb, closeDb, schema } = await import("@/db");
const { seedDefaults } = await import("@/lib/seed");
const { createAccount, addManualBalance, listAccountsWithLatest, ConflictError } = await import("@/server/accounts");
const { previewImport, commitImport } = await import("@/server/imports");
const { listTransactions, saveOverride, createRule, setLinkStatus, reclassifyAll, reviewCount } = await import("@/server/transactions");
const { monthlyCashFlow, overview } = await import("@/server/overview");
const { exportAll, exportTransactionsCsv } = await import("@/server/backup");
const { detectPreset } = await import("@/lib/csv/mapping");
const { claimTotpStep } = await import("@/lib/auth/replay");
const { readCsv } = await import("@/lib/csv/parse");
const { LLOYDS_CSV, AMEX_CSV, MONZO_CSV } = await import("./fixtures");

const db = getDb();
let lloyds: string, amex: string, monzo: string, mettle: string;

const mappingFor = (csv: string) => detectPreset(readCsv(csv).headers)!.mapping;
const importCsv = (accountId: string, csv: string, name = "file.csv") =>
  commitImport(db, { accountId, csvText: csv, filename: name, mapping: mappingFor(csv), includePossibleDuplicates: false, recordClosingBalance: true });

beforeAll(async () => {
  await db.execute(sql`DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS drizzle CASCADE; CREATE SCHEMA public;`);
  await migrate(db, { migrationsFolder: "./drizzle" });
  await seedDefaults(db);
  const base = { currency: "GBP", includeInNetWorth: true };
  lloyds = (await createAccount(db, { ...base, entitySlug: "personal", provider: "lloyds", name: "Lloyds Current", type: "current", source: "csv", accessible: true })).id;
  amex = (await createAccount(db, { ...base, entitySlug: "personal", provider: "amex", name: "Amex", type: "credit_card", source: "csv", accessible: false })).id;
  monzo = (await createAccount(db, { ...base, entitySlug: "personal", provider: "monzo", name: "Monzo", type: "current", source: "csv", accessible: true })).id;
  mettle = (await createAccount(db, { ...base, entitySlug: "oms-digital", provider: "mettle", name: "Mettle", type: "current", source: "manual", accessible: true })).id;
});

afterAll(async () => {
  await closeDb();
});

describe("CSV import (database)", () => {
  it("imports, records the closing balance, and is idempotent on re-import", async () => {
    const first = await importCsv(lloyds, LLOYDS_CSV, "lloyds-apr.csv");
    expect(first).toMatchObject({ inserted: 4, duplicates: 0, rejected: 0, periodFrom: "2026-04-06", periodTo: "2026-04-10" });

    const preview = await previewImport(db, lloyds, LLOYDS_CSV);
    expect(preview.counts).toMatchObject({ new: 0, duplicate: 4 });
    expect(preview.previousFileImport?.filename).toBe("lloyds-apr.csv");

    const again = await importCsv(lloyds, LLOYDS_CSV, "lloyds-apr-again.csv");
    expect(again.inserted).toBe(0);
    const [{ n }] = await db.execute<{ n: number }>(sql`select count(*)::int n from transactions where account_id = ${lloyds}`);
    expect(n).toBe(4);

    const acc = (await listAccountsWithLatest(db)).find((a) => a.id === lloyds)!;
    expect(acc.latest?.balanceMinor).toBe(213540); // newest row's running balance
    expect(acc.latest?.source).toBe("csv");
  });

  it("handles concurrent imports of the same file without duplicating", async () => {
    const results = await Promise.all([importCsv(amex, AMEX_CSV), importCsv(amex, AMEX_CSV)]);
    expect(results.map((r) => r.inserted).sort()).toEqual([0, 4]);
  });

  it("flags same-date-same-amount rows from a differently formatted file as possible duplicates", async () => {
    const reworded = "Date,Description,Amount\n09/04/2026,DISHOOM MCR LTD,45.00\n";
    const p = await previewImport(db, amex, reworded);
    expect(p.counts).toMatchObject({ new: 0, possibleDuplicate: 1 });
  });

  it("saves the mapping for the account so the next statement uses it", async () => {
    await importCsv(monzo, MONZO_CSV);
    const p = await previewImport(db, monzo, MONZO_CSV);
    expect(p.mappingSource).toBe("saved");
  });
});

describe("classification, overrides and transfers", () => {
  it("suggests the Lloyds → Amex repayment and confirming it keeps both sides out of spending", async () => {
    const { rows } = await listTransactions(db, { page: 1, q: "AMERICAN EXPRESS" });
    const lloydsSide = rows[0];
    expect(lloydsSide.kind).toBe("transfer");
    expect(lloydsSide.suggested_link_id).toBeTruthy();
    await setLinkStatus(db, lloydsSide.suggested_link_id!, "confirmed");
    await expect(setLinkStatus(db, lloydsSide.suggested_link_id!, "confirmed")).rejects.toBeInstanceOf(ConflictError);

    const cf = await monthlyCashFlow(db, "2026-04");
    const gbp = cf.byCurrency.find((c) => c.currency === "GBP")!;
    // Amex purchases (15.99 + 45.00) − refund 15.99 + Lloyds Tesco 42.10 + Pret 3.50 + Monzo Pret 4.20 + Paris 8.60
    expect(gbp.spending).toBe(1599 + 4500 - 1599 + 4210 + 350 + 420 + 860);
  });

  it("treats a confirmed company → personal link as company_personal, needing a classification", async () => {
    const [mt] = await db
      .insert(schema.transactions)
      .values({ accountId: mettle, externalKey: "test:salary", postedOn: "2026-04-08", amountMinor: -250000, currency: "GBP", description: "O SHOGUNLE SALARY", autoKind: "unknown", autoConfidence: "low" })
      .returning();
    const { refreshTransferSuggestions } = await import("@/server/transactions");
    await refreshTransferSuggestions(db);
    const { rows } = await listTransactions(db, { page: 1, q: "OMS DIGITAL" });
    const personal = rows[0];
    expect(personal.suggested_link_id).toBeTruthy();
    await setLinkStatus(db, personal.suggested_link_id!, "confirmed");

    const after = (await listTransactions(db, { page: 1, q: "OMS DIGITAL" })).rows[0];
    expect(after.kind).toBe("company_personal");
    const cfBefore = (await monthlyCashFlow(db, "2026-04")).byCurrency[0];
    expect(cfBefore.needsClassification).toBeGreaterThan(0);

    await saveOverride(db, { transactionId: after.id, expectedVersion: null, companyPersonalClass: "salary" });
    const cf = (await monthlyCashFlow(db, "2026-04")).byCurrency[0];
    expect(cf.income).toBe(250000);
    // Company account is never in personal figures.
    const all = await listTransactions(db, { page: 1, entity: "company" });
    expect(all.rows.map((r) => r.id)).toEqual([mt.id]);
  });

  it("rejects stale edits (no lost updates) and keeps overrides through reclassification", async () => {
    const tesco = (await listTransactions(db, { page: 1, q: "TESCO" })).rows[0];
    const cats = await db.select().from(schema.categories);
    const groceries = cats.find((c) => c.name === "Groceries")!.id;
    const shopping = cats.find((c) => c.name === "Shopping")!.id;

    const o = await saveOverride(db, { transactionId: tesco.id, expectedVersion: null, categoryId: groceries });
    await expect(saveOverride(db, { transactionId: tesco.id, expectedVersion: null, categoryId: shopping })).rejects.toBeInstanceOf(ConflictError);
    await saveOverride(db, { transactionId: tesco.id, expectedVersion: o.version, note: "weekly shop" });
    await expect(saveOverride(db, { transactionId: tesco.id, expectedVersion: o.version, note: "stale" })).rejects.toBeInstanceOf(ConflictError);

    // A rule that says otherwise changes the auto layer only.
    await createRule(db, { pattern: "tesco", accountId: null, kind: "spending", categoryId: shopping });
    await reclassifyAll(db);
    await importCsv(lloyds, LLOYDS_CSV); // re-sync
    const after = (await listTransactions(db, { page: 1, q: "TESCO" })).rows[0];
    expect(after.category_name).toBe("Groceries");
    expect(after.note).toBe("weekly shop");
  });

  it("counts items needing review", async () => {
    expect(await reviewCount(db)).toBeGreaterThan(0);
  });
});

describe("balances, overview and export", () => {
  it("stores liabilities as negative and reports unknowns, not zero", async () => {
    await addManualBalance(db, { accountId: amex, asOf: new Date("2026-11-30"), amountMinor: 45000, owedOrNegative: false });
    const ov = await overview(db, new Date("2026-12-01T12:00:00Z"));
    expect(ov.nw.debt.totals.GBP).toBe(-45000);
    expect(ov.nw.netWorth.unknownAccountIds).toContain(monzo);
    expect(ov.nw.netWorth.accountIds).not.toContain(mettle);
    await expect(addManualBalance(db, { accountId: amex, asOf: new Date(Date.now() + 5 * 86400_000), amountMinor: 1, owedOrNegative: false })).rejects.toThrow(/future/);
  });

  it("exports financial data without any credentials", async () => {
    await db.insert(schema.users).values({ email: "me@example.com", passwordHash: "scrypt$secret", totpSecretEnc: "v1:secret" });
    await db.insert(schema.connections).values({ provider: "monzo", credentialsEnc: "v1:topsecret" });
    const dump = JSON.stringify(await exportAll(db));
    expect(dump).not.toContain("scrypt$secret");
    expect(dump).not.toContain("topsecret");
    expect(dump).not.toContain("me@example.com");
    const csv = await exportTransactionsCsv(db);
    expect(csv.split("\n")[0]).toContain("posted_on");
    expect(csv).toContain("TESCO STORES 2041");
  });

  it("refuses duplicate entity creation and keeps the two entities fixed", async () => {
    const ents = await db.select().from(schema.entities);
    expect(ents.map((e) => e.slug).sort()).toEqual(["oms-digital", "personal"]);
    await seedDefaults(db);
    expect((await db.select().from(schema.entities)).length).toBe(2);
    expect((await db.select().from(schema.accounts).where(eq(schema.accounts.id, mettle)))[0].entityId).toBe(ents.find((e) => e.slug === "oms-digital")!.id);
  });
  it("lets each TOTP step log in once, even when two logins race", async () => {
    const [u] = await db.insert(schema.users).values({ email: "replay@example.com", passwordHash: "x", totpSecretEnc: "v1:x", totpLastStep: 100 }).returning();
    expect(await claimTotpStep(db, u.id, 100)).toBe(false); // the code used at setup can't log in
    expect(await claimTotpStep(db, u.id, 99)).toBe(false);
    expect(await claimTotpStep(db, u.id, 101)).toBe(true);
    expect(await claimTotpStep(db, u.id, 101)).toBe(false); // replay
    const race = await Promise.all([claimTotpStep(db, u.id, 102), claimTotpStep(db, u.id, 102)]);
    expect(race.filter(Boolean)).toHaveLength(1);
    await db.delete(schema.users).where(eq(schema.users.id, u.id));
  });
});
