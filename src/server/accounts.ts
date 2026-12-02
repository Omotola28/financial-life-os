import { and, asc, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { DB } from "@/db";
import { schema } from "@/db";
import type { AccountWithBalance } from "@/lib/metrics/networth";

export const ACCOUNT_TYPES = [
  "current",
  "savings",
  "credit_card",
  "isa",
  "pension",
  "loan",
  "other_asset",
  "other_liability",
] as const;

export const PROVIDERS = [
  { id: "lloyds", label: "Lloyds" },
  { id: "monzo", label: "Monzo" },
  { id: "amex", label: "American Express" },
  { id: "trading212", label: "Trading 212" },
  { id: "aviva", label: "Aviva" },
  { id: "mettle", label: "Mettle" },
  { id: "capital_on_tap", label: "Capital on Tap" },
  { id: "other", label: "Other" },
] as const;

export const LIABILITY_TYPES = new Set(["credit_card", "loan", "other_liability"]);

export const newAccountSchema = z.object({
  entitySlug: z.enum(["personal", "oms-digital"]),
  provider: z.enum(PROVIDERS.map((p) => p.id) as [string, ...string[]]),
  name: z.string().trim().min(1).max(80),
  type: z.enum(ACCOUNT_TYPES),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).default("GBP"),
  source: z.enum(["api", "csv", "manual"]),
  accessible: z.boolean(),
  includeInNetWorth: z.boolean(),
});

export async function createAccount(db: DB, input: z.infer<typeof newAccountSchema>) {
  const data = newAccountSchema.parse(input);
  const [entity] = await db.select().from(schema.entities).where(eq(schema.entities.slug, data.entitySlug));
  if (!entity) throw new Error("Unknown entity");
  const [row] = await db
    .insert(schema.accounts)
    .values({
      entityId: entity.id,
      provider: data.provider,
      name: data.name,
      type: data.type,
      currency: data.currency,
      source: data.source,
      // Pensions, ISAs and debts are never "accessible cash".
      accessible: data.accessible && (data.type === "current" || data.type === "savings"),
      includeInNetWorth: data.includeInNetWorth,
    })
    .returning();
  await audit(db, "account.create", row.id, { name: row.name });
  return row;
}

export async function updateAccount(
  db: DB,
  id: string,
  expectedVersion: number,
  patch: Partial<{ name: string; accessible: boolean; includeInNetWorth: boolean; archived: boolean; notes: string | null; creditLimitMinor: number | null; aprBasisPoints: number | null }>,
) {
  const rows = await db
    .update(schema.accounts)
    .set({ ...patch, version: sql`${schema.accounts.version} + 1` })
    .where(and(eq(schema.accounts.id, id), eq(schema.accounts.version, expectedVersion)))
    .returning();
  if (!rows.length) throw new ConflictError("This account was changed elsewhere. Reload and try again.");
  return rows[0];
}

export class ConflictError extends Error {}

export const balanceSchema = z.object({
  accountId: z.string().uuid(),
  asOf: z.coerce.date(),
  /** As the user sees it: positive. For liabilities we store the negative. */
  amountMinor: z.number().int(),
  owedOrNegative: z.boolean().default(false),
  note: z.string().trim().max(200).optional(),
});

export async function addManualBalance(db: DB, input: z.infer<typeof balanceSchema>) {
  const data = balanceSchema.parse(input);
  const [acc] = await db.select().from(schema.accounts).where(eq(schema.accounts.id, data.accountId));
  if (!acc) throw new Error("Account not found");
  if (data.asOf.getTime() > Date.now() + 86400_000) throw new Error("Balance date can't be in the future");
  const isLiability = LIABILITY_TYPES.has(acc.type);
  // Liabilities: user enters "amount owed" as a positive number.
  const signed = isLiability ? -Math.abs(data.amountMinor) : data.owedOrNegative ? -Math.abs(data.amountMinor) : data.amountMinor;
  const [row] = await db
    .insert(schema.balanceSnapshots)
    .values({
      accountId: acc.id,
      asOf: data.asOf,
      balanceMinor: signed,
      currency: acc.currency,
      source: "manual",
      kind: acc.type === "isa" || acc.type === "pension" ? "valuation" : "bank",
      note: data.note,
    })
    .returning();
  await audit(db, "balance.manual", acc.id, { asOf: data.asOf.toISOString(), balanceMinor: signed });
  return row;
}

export async function listAccountsWithLatest(db: DB, opts: { includeArchived?: boolean } = {}) {
  const rows = await db.execute<{
    id: string;
    name: string;
    provider: string;
    type: AccountWithBalance["type"];
    currency: string;
    source: string;
    accessible: boolean;
    include_in_net_worth: boolean;
    archived: boolean;
    version: number;
    entity_kind: "personal" | "company";
    entity_name: string;
    entity_slug: string;
    balance_minor: string | null;
    as_of: string | null;
    snap_currency: string | null;
    snap_kind: string | null;
    snap_source: string | null;
    txn_from: string | null;
    txn_to: string | null;
    txn_count: string;
  }>(sql`
    SELECT a.id, a.name, a.provider, a.type, a.currency, a.source, a.accessible, a.include_in_net_worth,
           a.archived, a.version, e.kind AS entity_kind, e.name AS entity_name, e.slug AS entity_slug,
           s.balance_minor, s.as_of, s.currency AS snap_currency, s.kind AS snap_kind, s.source AS snap_source,
           tx.txn_from, tx.txn_to, COALESCE(tx.txn_count, 0) AS txn_count
    FROM accounts a
    JOIN entities e ON e.id = a.entity_id
    LEFT JOIN LATERAL (
      SELECT balance_minor, as_of, currency, kind, source FROM balance_snapshots
      WHERE account_id = a.id ORDER BY as_of DESC, created_at DESC LIMIT 1
    ) s ON true
    LEFT JOIN LATERAL (
      SELECT min(posted_on)::text AS txn_from, max(posted_on)::text AS txn_to, count(*) AS txn_count
      FROM transactions WHERE account_id = a.id
    ) tx ON true
    WHERE ${opts.includeArchived ? sql`true` : sql`a.archived = false`}
    ORDER BY e.kind DESC, a.type, a.name
  `);
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    provider: r.provider,
    type: r.type,
    currency: r.currency,
    source: r.source,
    accessible: r.accessible,
    includeInNetWorth: r.include_in_net_worth,
    archived: r.archived,
    version: r.version,
    entityKind: r.entity_kind,
    entityName: r.entity_name,
    entitySlug: r.entity_slug,
    txnFrom: r.txn_from,
    txnTo: r.txn_to,
    txnCount: Number(r.txn_count),
    latest:
      r.balance_minor === null
        ? null
        : {
            balanceMinor: Number(r.balance_minor),
            asOf: new Date(r.as_of!),
            currency: r.snap_currency!,
            kind: r.snap_kind!,
            source: r.snap_source!,
          },
  }));
}

export type AccountRow = Awaited<ReturnType<typeof listAccountsWithLatest>>[number];

export async function getAccount(db: DB, id: string) {
  const [row] = await db
    .select({ account: schema.accounts, entity: schema.entities })
    .from(schema.accounts)
    .innerJoin(schema.entities, eq(schema.entities.id, schema.accounts.entityId))
    .where(eq(schema.accounts.id, id));
  return row ?? null;
}

export async function balanceHistory(db: DB, accountId: string) {
  return db
    .select()
    .from(schema.balanceSnapshots)
    .where(eq(schema.balanceSnapshots.accountId, accountId))
    .orderBy(desc(schema.balanceSnapshots.asOf), desc(schema.balanceSnapshots.createdAt));
}

export async function importHistory(db: DB, accountId: string) {
  return db
    .select()
    .from(schema.importBatches)
    .where(eq(schema.importBatches.accountId, accountId))
    .orderBy(asc(schema.importBatches.periodFrom));
}

export async function audit(db: Pick<DB, "insert">, action: string, subject: string | null, detail?: unknown) {
  await db.insert(schema.auditLog).values({ action, subject, detail: detail ?? null });
}
