import { eq } from "drizzle-orm";
import { schema, type DB } from "@/db";
import { classify, type Rule } from "@/lib/classify/classify";

type Tx = Parameters<Parameters<DB["transaction"]>[0]>[0];

export type IngestRow = {
  externalKey: string;
  postedOn: string;
  amountMinor: number;
  currency: string;
  description: string;
  merchant: string | null;
  providerType: string | null;
  providerCategory: string | null;
  originalAmountMinor: number | null;
  originalCurrency: string | null;
  raw: unknown;
};

/**
 * Insert normalised rows for one account inside a transaction: raw record, automatic
 * classification, then the transaction. ON CONFLICT DO NOTHING keeps it idempotent.
 * The caller must already hold the account row lock (SELECT … FOR UPDATE).
 */
export async function insertTransactions(
  tx: Tx,
  opts: { accountId: string; accountType: string; entityKind: "personal" | "company"; batchId: string; rows: IngestRow[] },
): Promise<number> {
  if (opts.rows.length === 0) return 0;
  const ruleRows = await tx.select().from(schema.rules);
  const rules: Rule[] = ruleRows.map((r) => ({ ...r, kind: r.kind }));
  const cats = await tx.select().from(schema.categories);
  const catByName = new Map(cats.map((c) => [c.name, c.id]));

  let inserted = 0;
  for (let i = 0; i < opts.rows.length; i += 200) {
    const chunk = opts.rows.slice(i, i + 200);
    const raws = await tx
      .insert(schema.rawRecords)
      .values(chunk.map((r) => ({ batchId: opts.batchId, accountId: opts.accountId, externalKey: r.externalKey, payload: r.raw })))
      .returning({ id: schema.rawRecords.id, key: schema.rawRecords.externalKey });
    const rawByKey = new Map(raws.map((r) => [r.key, r.id]));

    const values = chunk.map((r) => {
      const c = classify(
        {
          accountId: opts.accountId,
          accountType: opts.accountType as never,
          entityKind: opts.entityKind,
          amountMinor: r.amountMinor,
          description: r.description,
          merchant: r.merchant,
          providerType: r.providerType,
          providerCategory: r.providerCategory,
        },
        rules,
      );
      return {
        accountId: opts.accountId,
        externalKey: r.externalKey,
        postedOn: r.postedOn,
        amountMinor: r.amountMinor,
        currency: r.currency,
        originalAmountMinor: r.originalAmountMinor,
        originalCurrency: r.originalCurrency,
        description: r.description,
        merchant: r.merchant,
        providerCategory: r.providerCategory,
        providerType: r.providerType,
        autoKind: c.kind,
        autoCategoryId: c.categoryId ?? (c.categoryName ? catByName.get(c.categoryName) ?? null : null),
        autoConfidence: c.confidence,
        rawRecordId: rawByKey.get(r.externalKey) ?? null,
        batchId: opts.batchId,
      };
    });
    const res = await tx
      .insert(schema.transactions)
      .values(values)
      .onConflictDoNothing({ target: [schema.transactions.accountId, schema.transactions.externalKey] })
      .returning({ id: schema.transactions.id });
    inserted += res.length;
  }
  return inserted;
}

/** Lock the account row and return it with its entity (serialises concurrent writers to one account). */
export async function lockAccount(tx: Tx, accountId: string) {
  const [acc] = await tx
    .select({ account: schema.accounts, entity: schema.entities })
    .from(schema.accounts)
    .innerJoin(schema.entities, eq(schema.entities.id, schema.accounts.entityId))
    .where(eq(schema.accounts.id, accountId))
    .for("update", { of: schema.accounts });
  if (!acc) throw new Error("Account not found");
  return acc;
}
