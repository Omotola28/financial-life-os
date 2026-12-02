import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { DB } from "@/db";
import { schema } from "@/db";
import { classify, type Rule, type TxnKind } from "@/lib/classify/classify";
import { suggestTransfers } from "@/lib/classify/transfers";
import { audit, ConflictError } from "./accounts";

export const TXN_KINDS = [
  "spending",
  "income",
  "refund",
  "fee",
  "interest",
  "dividend",
  "transfer",
  "investment_contribution",
  "company_personal",
  "unknown",
] as const satisfies readonly TxnKind[];

export const COMPANY_PERSONAL_CLASSES = [
  "salary",
  "dividend",
  "expense_reimbursement",
  "directors_loan_to_me",
  "directors_loan_repaid_by_me",
  "other",
] as const;

export type VTxn = {
  id: string;
  account_id: string;
  entity_kind: "personal" | "company";
  entity_name: string;
  account_name: string;
  account_type: string;
  posted_on: string;
  amount_minor: number;
  currency: string;
  original_amount_minor: number | null;
  original_currency: string | null;
  description: string;
  merchant: string | null;
  provider_category: string | null;
  auto_kind: TxnKind;
  auto_confidence: "high" | "low";
  kind: TxnKind;
  category_id: string | null;
  category_name: string | null;
  category_group: string | null;
  company_personal_class: string | null;
  note: string | null;
  reviewed: boolean;
  has_override: boolean;
  confirmed_link_id: string | null;
  suggested_link_id: string | null;
  override_version: number | null;
};

/** SQL predicate for "needs my attention" — shared by the list filter and the counter. */
export const NEEDS_REVIEW = sql`(
  NOT v.reviewed AND (
    v.suggested_link_id IS NOT NULL
    OR (v.kind = 'company_personal' AND v.company_personal_class IS NULL)
    OR v.kind = 'unknown'
    OR (NOT v.has_override AND v.auto_confidence = 'low' AND v.confirmed_link_id IS NULL)
  )
)`;

export const listFilterSchema = z.object({
  q: z.string().trim().max(100).optional(),
  entity: z.enum(["personal", "company"]).optional(),
  accountId: z.string().uuid().optional(),
  kind: z.enum(TXN_KINDS).optional(),
  categoryId: z.string().uuid().optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  review: z.enum(["needs", "all"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
});
export type ListFilter = z.infer<typeof listFilterSchema>;

const PAGE_SIZE = 100;

export async function listTransactions(db: DB, f: ListFilter) {
  const where: SQL[] = [sql`true`];
  if (f.q) where.push(sql`(v.description ILIKE ${"%" + f.q + "%"} OR v.merchant ILIKE ${"%" + f.q + "%"} OR v.note ILIKE ${"%" + f.q + "%"})`);
  if (f.entity) where.push(sql`v.entity_kind = ${f.entity}`);
  if (f.accountId) where.push(sql`v.account_id = ${f.accountId}`);
  if (f.kind) where.push(sql`v.kind = ${f.kind}`);
  if (f.categoryId) where.push(sql`v.category_id = ${f.categoryId}`);
  if (f.from) where.push(sql`v.posted_on >= ${f.from}`);
  if (f.to) where.push(sql`v.posted_on <= ${f.to}`);
  if (f.review === "needs") where.push(NEEDS_REVIEW);
  const cond = sql.join(where, sql` AND `);

  const rows = await db.execute<VTxn & { total: string }>(sql`
    SELECT v.*, o.version AS override_version, count(*) OVER() AS total
    FROM v_transactions v
    LEFT JOIN transaction_overrides o ON o.transaction_id = v.id
    WHERE ${cond}
    ORDER BY v.posted_on DESC, v.id
    LIMIT ${PAGE_SIZE} OFFSET ${(f.page - 1) * PAGE_SIZE}
  `);
  const total = rows.length ? Number(rows[0].total) : 0;
  return {
    rows: rows.map((r) => ({ ...r, amount_minor: Number(r.amount_minor), original_amount_minor: r.original_amount_minor === null ? null : Number(r.original_amount_minor) })),
    total,
    pageSize: PAGE_SIZE,
  };
}

export async function reviewCount(db: DB) {
  const [r] = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM v_transactions v WHERE ${NEEDS_REVIEW}`);
  return r?.n ?? 0;
}

export const overrideSchema = z.object({
  transactionId: z.string().uuid(),
  /** Version of the override row the user saw (null if none existed). Prevents lost updates. */
  expectedVersion: z.number().int().nullable(),
  kind: z.enum(TXN_KINDS).nullable().optional(),
  categoryId: z.string().uuid().nullable().optional(),
  companyPersonalClass: z.enum(COMPANY_PERSONAL_CLASSES).nullable().optional(),
  note: z.string().trim().max(500).nullable().optional(),
  reviewed: z.boolean().optional(),
});

export async function saveOverride(db: DB, input: z.infer<typeof overrideSchema>) {
  const d = overrideSchema.parse(input);
  const patch: Partial<typeof schema.transactionOverrides.$inferInsert> = {};
  if (d.kind !== undefined) patch.kind = d.kind;
  if (d.categoryId !== undefined) patch.categoryId = d.categoryId;
  if (d.companyPersonalClass !== undefined) patch.companyPersonalClass = d.companyPersonalClass;
  if (d.note !== undefined) patch.note = d.note;
  // Any explicit edit counts as reviewed unless told otherwise.
  patch.reviewed = d.reviewed ?? true;

  return db.transaction(async (tx) => {
    if (d.expectedVersion === null) {
      const res = await tx
        .insert(schema.transactionOverrides)
        .values({ transactionId: d.transactionId, ...patch })
        .onConflictDoNothing()
        .returning();
      if (!res.length) throw new ConflictError("This transaction was edited elsewhere. Reload to see the latest.");
      await audit(tx, "txn.override", d.transactionId, patch);
      return res[0];
    }
    const res = await tx
      .update(schema.transactionOverrides)
      .set({ ...patch, version: sql`${schema.transactionOverrides.version} + 1`, updatedAt: new Date() })
      .where(and(eq(schema.transactionOverrides.transactionId, d.transactionId), eq(schema.transactionOverrides.version, d.expectedVersion)))
      .returning();
    if (!res.length) throw new ConflictError("This transaction was edited elsewhere. Reload to see the latest.");
    await audit(tx, "txn.override", d.transactionId, patch);
    return res[0];
  });
}

/** Reset to automatic classification (deletes the override). */
export async function clearOverride(db: DB, transactionId: string) {
  await db.delete(schema.transactionOverrides).where(eq(schema.transactionOverrides.transactionId, transactionId));
  await audit(db, "txn.override.clear", transactionId);
}

// ---------- Rules ----------
export const ruleSchema = z.object({
  pattern: z.string().trim().min(2).max(80),
  accountId: z.string().uuid().nullable(),
  kind: z.enum(TXN_KINDS).nullable(),
  categoryId: z.string().uuid().nullable(),
});

export async function createRule(db: DB, input: z.infer<typeof ruleSchema>) {
  const d = ruleSchema.parse(input);
  if (!d.kind && !d.categoryId) throw new Error("A rule needs a type or a category");
  const [row] = await db.insert(schema.rules).values(d).returning();
  await audit(db, "rule.create", row.id, d);
  const changed = await reclassifyAll(db);
  return { rule: row, reclassified: changed };
}

export async function deleteRule(db: DB, id: string) {
  await db.delete(schema.rules).where(eq(schema.rules.id, id));
  await audit(db, "rule.delete", id);
  return reclassifyAll(db);
}

/**
 * Re-run automatic classification. Only the auto_* columns change;
 * transaction_overrides (my corrections) are never touched.
 */
export async function reclassifyAll(db: DB) {
  const ruleRows = await db.select().from(schema.rules);
  const rules: Rule[] = ruleRows.map((r) => ({ ...r }));
  const cats = await db.select().from(schema.categories);
  const catByName = new Map(cats.map((c) => [c.name, c.id]));
  const rows = await db
    .select({ t: schema.transactions, a: schema.accounts, e: schema.entities })
    .from(schema.transactions)
    .innerJoin(schema.accounts, eq(schema.accounts.id, schema.transactions.accountId))
    .innerJoin(schema.entities, eq(schema.entities.id, schema.accounts.entityId));
  let changed = 0;
  for (const { t, a, e } of rows) {
    const c = classify(
      {
        accountId: a.id,
        accountType: a.type,
        entityKind: e.kind,
        amountMinor: t.amountMinor,
        description: t.description,
        merchant: t.merchant,
        providerType: t.providerType,
        providerCategory: t.providerCategory,
      },
      rules,
    );
    const categoryId = c.categoryId ?? (c.categoryName ? catByName.get(c.categoryName) ?? null : null);
    if (c.kind !== t.autoKind || categoryId !== t.autoCategoryId || c.confidence !== t.autoConfidence) {
      await db
        .update(schema.transactions)
        .set({ autoKind: c.kind, autoCategoryId: categoryId, autoConfidence: c.confidence, updatedAt: new Date() })
        .where(eq(schema.transactions.id, t.id));
      changed++;
    }
  }
  return changed;
}

// ---------- Transfers ----------
export async function refreshTransferSuggestions(db: DB) {
  const linked = await db
    .select({ o: schema.transferLinks.outTransactionId, i: schema.transferLinks.inTransactionId })
    .from(schema.transferLinks)
    .where(inArray(schema.transferLinks.status, ["confirmed", "suggested"]));
  const alreadyLinked = new Set(linked.flatMap((l) => [l.o, l.i]));

  // Candidates: anything that might be a movement between my accounts.
  const candidates = await db.execute<{ id: string; account_id: string; posted_on: string; amount_minor: string; currency: string }>(sql`
    SELECT v.id, v.account_id, v.posted_on::text, v.amount_minor, v.currency
    FROM v_transactions v
    WHERE v.kind IN ('transfer', 'company_personal', 'unknown', 'investment_contribution')
       OR (NOT v.has_override AND v.auto_confidence = 'low')
  `);
  const suggestions = suggestTransfers(
    candidates.map((c) => ({ id: c.id, accountId: c.account_id, postedOn: c.posted_on, amountMinor: Number(c.amount_minor), currency: c.currency })),
    { alreadyLinked },
  );
  if (!suggestions.length) return 0;
  const res = await db
    .insert(schema.transferLinks)
    .values(suggestions.map((s) => ({ outTransactionId: s.outId, inTransactionId: s.inId, status: "suggested" as const, reason: `Same amount, ${s.dayGap} day(s) apart` })))
    .onConflictDoNothing() // a previously rejected pair stays rejected
    .returning({ id: schema.transferLinks.id });
  return res.length;
}

export async function setLinkStatus(db: DB, linkId: string, status: "confirmed" | "rejected") {
  const [row] = await db
    .update(schema.transferLinks)
    .set({ status })
    .where(and(eq(schema.transferLinks.id, linkId), eq(schema.transferLinks.status, "suggested")))
    .returning();
  if (!row) throw new ConflictError("That suggestion has already been handled.");
  await audit(db, `transfer.${status}`, linkId);
  return row;
}

export async function getLinkPair(db: DB, linkId: string) {
  const [link] = await db.select().from(schema.transferLinks).where(eq(schema.transferLinks.id, linkId));
  if (!link) return null;
  const rows = await db.execute<VTxn>(sql`SELECT * FROM v_transactions v WHERE v.id IN (${link.outTransactionId}, ${link.inTransactionId})`);
  return { link, out: rows.find((r) => r.id === link.outTransactionId)!, in: rows.find((r) => r.id === link.inTransactionId)! };
}

export async function listCategories(db: DB) {
  return db.select().from(schema.categories).orderBy(schema.categories.group, schema.categories.name);
}

export async function listRules(db: DB) {
  return db.execute<{ id: string; pattern: string; kind: string | null; category_name: string | null; account_name: string | null }>(sql`
    SELECT r.id, r.pattern, r.kind, c.name AS category_name, a.name AS account_name
    FROM rules r LEFT JOIN categories c ON c.id = r.category_id LEFT JOIN accounts a ON a.id = r.account_id
    ORDER BY r.created_at DESC
  `);
}

type LinkSide = { link_id: string; out_id: string; in_id: string; out_account: string; in_account: string; out_date: string; in_date: string };

export async function linkedSides(db: DB, linkIds: string[]): Promise<Map<string, LinkSide>> {
  if (!linkIds.length) return new Map();
  const rows = await db.execute<LinkSide>(sql`
    SELECT l.id AS link_id, l.out_transaction_id AS out_id, l.in_transaction_id AS in_id,
           oa.name AS out_account, ia.name AS in_account, ot.posted_on::text AS out_date, it.posted_on::text AS in_date
    FROM transfer_links l
    JOIN transactions ot ON ot.id = l.out_transaction_id JOIN accounts oa ON oa.id = ot.account_id
    JOIN transactions it ON it.id = l.in_transaction_id JOIN accounts ia ON ia.id = it.account_id
    WHERE l.id = ANY(${sql.param(linkIds)}::uuid[])
  `);
  return new Map(rows.map((r) => [r.link_id, r]));
}

