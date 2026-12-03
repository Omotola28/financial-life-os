/** AI suggestions against a real PostgreSQL database (TEST_DATABASE_URL), with a fake Groq. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { merchantLabel } from "@/lib/ai/merchants";
import { classify } from "@/lib/classify/classify";

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgres://postgres@localhost:5433/flos_test";
process.env.ENCRYPTION_KEY = Buffer.alloc(32, 11).toString("base64");

const { getDb, closeDb, schema } = await import("@/db");
const { seedDefaults } = await import("@/lib/seed");
const { createAccount } = await import("@/server/accounts");
const { commitImport } = await import("@/server/imports");
const { detectPreset } = await import("@/lib/csv/mapping");
const { readCsv } = await import("@/lib/csv/parse");
const { listConnections, getConnectionRow } = await import("@/server/connections");
const { syncAll } = await import("@/server/sync");
const { acceptSuggestions, merchantGroups, saveAiKey, suggestNext } = await import("@/server/suggestions");

const db = getDb();
const KEY = "gsk_test_key_0123456789";
const sent: string[] = [];
let answers: Record<string, string> = {};
let status = 200;

const groq = async (url: string, init?: RequestInit) => {
  if (status !== 200) return new Response("{}", { status });
  if (url.endsWith("/models")) return Response.json({ data: [] });
  sent.push(String(init!.body));
  const items = JSON.parse(JSON.parse(String(init!.body)).messages[1].content) as { id: number; name: string }[];
  const results = items.map((i) => ({ id: i.id, category: answers[i.name] ?? "Unsure" })).reverse();
  return Response.json({ choices: [{ message: { content: JSON.stringify({ results }) } }] });
};

const CSV = `Date,Description,Amount (statement)
2026-11-01,TESCO STORES 3344 LONDON,-45.17
2026-11-02,TESCO STORES 9981 LEEDS,-12.34
2026-11-03,TESCO STORES 3344 LONDON,5.00
2026-11-04,AMAZON,-20.00
2026-11-05,AMAZON PRIME,-8.99
2026-11-06,JANE EXAMPLE,-30.00
2026-11-07,AMERICAN EXPRESS DD,-320.00
2026-11-08,OMS DIGITAL LTD,1000.00
`;

async function catId(name: string) {
  return (await db.select().from(schema.categories).where(eq(schema.categories.name, name)))[0].id;
}

beforeAll(async () => {
  await db.execute(sql`DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS drizzle CASCADE; CREATE SCHEMA public;`);
  await migrate(db, { migrationsFolder: "./drizzle" });
  await seedDefaults(db);
  const acc = await createAccount(db, { entitySlug: "personal", provider: "lloyds", name: "My secret account", type: "current", currency: "GBP", source: "csv", accessible: true, includeInNetWorth: true });
  await commitImport(db, { accountId: acc.id, csvText: CSV, filename: "s.pdf", mapping: detectPreset(readCsv(CSV).headers)!.mapping, includePossibleDuplicates: true, recordClosingBalance: false });
});
afterAll(async () => closeDb());

describe("merchant labels", () => {
  it("drops references and card numbers", () => {
    expect(merchantLabel("TESCO STORES 3344 LONDON", null)).toBe("TESCO STORES");
    expect(merchantLabel("x", "Pret A Manger")).toBe("Pret A Manger");
    expect(merchantLabel("12345678 ref", null)).toBe("");
  });
});

describe("rules and direction", () => {
  it("sends money going the opposite way to a rule back to review", () => {
    const base = { accountId: "a", accountType: "current" as const, entityKind: "personal" as const, merchant: null, providerType: null, providerCategory: null, description: "TESCO" };
    const rules = [{ id: "r", pattern: "tesco", accountId: null, kind: "spending" as const, categoryId: "c", priority: 100 }];
    expect(classify({ ...base, amountMinor: -100 }, rules)).toMatchObject({ kind: "spending", confidence: "high" });
    expect(classify({ ...base, amountMinor: 100 }, rules)).toMatchObject({ kind: "refund", categoryId: "c", confidence: "low" });
  });
});

describe("AI suggestions", () => {
  it("rejects a bad key, and stores a good one encrypted without treating it as a feed", async () => {
    status = 401;
    await expect(saveAiKey(db, KEY, groq)).rejects.toThrow(/didn't accept/);
    expect(await getConnectionRow(db, "groq")).toBeNull();
    await expect(suggestNext(db, [], groq)).rejects.toThrow(/Add your Groq/);
    status = 200;
    await saveAiKey(db, KEY, groq);
    expect((await getConnectionRow(db, "groq"))!.credentialsEnc).not.toContain(KEY);
    expect(JSON.stringify(await listConnections(db))).not.toContain(KEY);
    expect(await syncAll(db)).toEqual([]);
  });

  it("groups by merchant and leaves card repayments and company payments alone", async () => {
    const groups = await merchantGroups(db);
    expect(groups.map((g) => [g.label, g.direction, g.count])).toEqual([
      ["TESCO STORES", "out", 2],
      ["TESCO STORES", "in", 1],
      ["AMAZON", "out", 1],
      ["AMAZON PRIME", "out", 1],
      ["JANE EXAMPLE", "out", 1],
    ]);
  });

  it("sends only merchant text, direction and account type, and saves nothing", async () => {
    answers = { "TESCO STORES": "Groceries", AMAZON: "Salary", "AMAZON PRIME": "Subscriptions" };
    const { suggestions, remaining } = await suggestNext(db, [], groq);
    expect(remaining).toBe(0);
    const by = (l: string) => suggestions.find((s) => s.label === l)!.categoryId;
    expect(by("TESCO STORES")).toBe(await catId("Groceries"));
    expect(by("AMAZON")).toBeNull(); // income category for money out is refused
    expect(by("JANE EXAMPLE")).toBeNull();
    const items = JSON.parse(JSON.parse(sent[0]).messages[1].content);
    expect(Object.keys(items[0])).toEqual(["id", "name", "direction", "account"]);
    for (const secret of ["45.17", "4517", "3344", "2026-11", "My secret account"]) expect(sent[0]).not.toContain(secret);
    expect(await db.select().from(schema.transactionOverrides)).toHaveLength(0);
  });

  it("leaves out skipped merchants", async () => {
    const all = await merchantGroups(db);
    const { suggestions } = await suggestNext(db, all.slice(1).map((g) => g.key), groq);
    expect(suggestions.map((s) => s.key)).toEqual([all[0].key]);
  });

  it("explains the free limit", async () => {
    status = 429;
    await expect(suggestNext(db, [], groq)).rejects.toThrow(/free limit/);
    status = 200;
  });

  it("applies accepted choices to every transaction, and only makes safe rules", async () => {
    const groups = await merchantGroups(db);
    const key = (label: string, d = "out") => groups.find((g) => g.label === label && g.direction === d)!.key;
    const groceries = await catId("Groceries");
    const res = await acceptSuggestions(db, [
      { key: key("TESCO STORES"), choice: groceries },
      { key: key("TESCO STORES", "in"), choice: groceries },
      { key: key("AMAZON"), choice: await catId("Shopping") },
      { key: key("JANE EXAMPLE"), choice: "transfer" },
      { key: "personal|out|GBP|gone", choice: groceries },
    ]);
    expect(res).toEqual({ updated: 5, rules: 2 });
    // "AMAZON" would also catch AMAZON PRIME, so it gets no rule.
    expect((await db.select().from(schema.rules)).map((r) => [r.pattern, r.kind]).sort()).toEqual([["JANE EXAMPLE", "transfer"], ["TESCO STORES", "spending"]]);
    const kinds = await db.execute<{ description: string; kind: string }>(sql`SELECT description, kind FROM v_transactions WHERE reviewed ORDER BY posted_on`);
    expect(kinds.map((k) => k.kind)).toEqual(["spending", "spending", "refund", "spending", "transfer"]);
    expect((await merchantGroups(db)).map((g) => g.label)).toEqual(["AMAZON PRIME"]);
  });

  it("refuses a category that doesn't fit the direction", async () => {
    const [g] = await merchantGroups(db);
    await expect(acceptSuggestions(db, [{ key: g.key, choice: await catId("Salary") }])).rejects.toThrow(/different category/);
  });
});
