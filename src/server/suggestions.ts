import { sql } from "drizzle-orm";
import { z } from "zod";
import { schema, type DB } from "@/db";
import { BATCH_SIZE, categoriesFor, checkKey, kindFor, merchantLabel, suggestCategories, type Direction } from "@/lib/ai/merchants";
import type { TxnKind } from "@/lib/classify/classify";
import type { FetchLike } from "@/lib/providers/types";
import { audit } from "./accounts";
import { AI_CONNECTION, getConnectionRow, readCredentials, saveConnection } from "./connections";
import { listCategories, NEEDS_REVIEW } from "./transactions";

export type MerchantGroup = {
  key: string;
  label: string;
  direction: Direction;
  entityKind: "personal" | "company";
  accountType: string;
  currency: string;
  count: number;
  totalMinor: number;
  transactionIds: string[];
};
export type Suggestion = Omit<MerchantGroup, "transactionIds"> & { categoryId: string | null };

const groupKey = (entityKind: string, direction: Direction, currency: string, label: string) => `${entityKind}|${direction}|${currency}|${label.toLowerCase()}`;

export async function saveAiKey(db: DB, apiKey: string, fetchImpl: FetchLike = fetch) {
  await checkKey(apiKey, fetchImpl);
  await saveConnection(db, AI_CONNECTION, { credentials: { apiKey }, status: "connected", label: "Groq", lastError: null });
  await audit(db, "connection.configure", null, { key: AI_CONNECTION });
}

/**
 * Review items whose merchant name is enough to categorise them, most frequent first.
 * Possible transfers, card repayments, investments and OMS Digital payments are left for the user.
 */
export async function merchantGroups(db: DB): Promise<MerchantGroup[]> {
  const rows = await db.execute<{ id: string; entity_kind: "personal" | "company"; account_type: string; amount_minor: string; currency: string; description: string; merchant: string | null }>(sql`
    SELECT v.id, v.entity_kind, v.account_type, v.amount_minor, v.currency, v.description, v.merchant
    FROM v_transactions v
    WHERE ${NEEDS_REVIEW}
      AND NOT v.has_override
      AND v.suggested_link_id IS NULL AND v.confirmed_link_id IS NULL
      AND v.auto_kind IN ('spending', 'income', 'refund', 'unknown')
      AND v.account_type IN ('current', 'credit_card')
      AND v.amount_minor <> 0
    ORDER BY v.posted_on DESC, v.id
  `);
  const groups = new Map<string, MerchantGroup>();
  for (const r of rows) {
    const label = merchantLabel(r.description, r.merchant);
    if (label.length < 3) continue;
    const amount = Number(r.amount_minor);
    const direction: Direction = amount < 0 ? "out" : "in";
    const key = groupKey(r.entity_kind, direction, r.currency, label);
    const g = groups.get(key);
    if (g) {
      g.count++;
      g.totalMinor += amount;
      g.transactionIds.push(r.id);
    } else {
      groups.set(key, { key, label, direction, entityKind: r.entity_kind, accountType: r.account_type, currency: r.currency, count: 1, totalMinor: amount, transactionIds: [r.id] });
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

/** Suggestions for the next merchants, leaving out the ones the user has already skipped. Saves nothing. */
export async function suggestNext(db: DB, skip: string[], fetchImpl: FetchLike = fetch): Promise<{ suggestions: Suggestion[]; remaining: number }> {
  const apiKey = readCredentials<{ apiKey: string }>(await getConnectionRow(db, AI_CONNECTION))?.apiKey;
  if (!apiKey) throw new Error("Add your Groq API key first.");
  const skipped = new Set(skip);
  const groups = (await merchantGroups(db)).filter((g) => !skipped.has(g.key));
  const batch = groups.slice(0, BATCH_SIZE);
  if (!batch.length) return { suggestions: [], remaining: 0 };
  const answers = await suggestCategories(apiKey, batch, await listCategories(db), fetchImpl);
  return {
    suggestions: batch.map(({ transactionIds: _, ...g }, i) => ({ ...g, categoryId: answers[i] })),
    remaining: groups.length - batch.length,
  };
}

/** `choice` is a category id, or "transfer" for a move between the user's own accounts. */
export const acceptSchema = z.array(z.object({ key: z.string().max(200), choice: z.union([z.literal("transfer"), z.string().uuid()]) })).min(1).max(BATCH_SIZE);

/**
 * Save the user's accepted choices as corrections, and as rules for future imports.
 * Anything edited since the suggestions were shown is no longer in a group, so it is never overwritten.
 */
export async function acceptSuggestions(db: DB, input: z.infer<typeof acceptSchema>) {
  const accepted = acceptSchema.parse(input);
  const groups = new Map((await merchantGroups(db)).map((g) => [g.key, g]));
  const categories = await listCategories(db);
  const all = await db.select({ description: schema.transactions.description, merchant: schema.transactions.merchant }).from(schema.transactions);
  const texts = all.map((t) => ({ text: `${t.description} ${t.merchant ?? ""}`.toLowerCase(), label: merchantLabel(t.description, t.merchant).toLowerCase() }));
  const patterns = new Set((await db.select({ p: schema.rules.pattern }).from(schema.rules)).map((r) => r.p.toLowerCase()));

  return db.transaction(async (tx) => {
    let updated = 0;
    let rules = 0;
    for (const a of accepted) {
      const g = groups.get(a.key);
      if (!g) continue;
      const category = a.choice === "transfer" ? null : categoriesFor(g.direction, categories).find((c) => c.id === a.choice);
      if (category === undefined) throw new Error(`Choose a different category for ${g.label}.`);
      const kind: TxnKind = category ? kindFor(g.direction, category) : "transfer";
      const categoryId = category?.id ?? null;
      const saved = await tx
        .insert(schema.transactionOverrides)
        .values(g.transactionIds.map((transactionId) => ({ transactionId, kind, categoryId, reviewed: true })))
        .onConflictDoNothing()
        .returning({ id: schema.transactionOverrides.transactionId });
      updated += saved.length;

      // A rule matches any text containing the pattern, so only make one when it can't catch a different merchant.
      const pattern = g.label.toLowerCase();
      if (pattern.length < 4 || patterns.has(pattern) || texts.some((t) => t.label !== pattern && t.text.includes(pattern))) continue;
      // Rules the user writes have priority 100 and win; among these, the more specific pattern wins.
      await tx.insert(schema.rules).values({ pattern: g.label, kind, categoryId, priority: 200 - pattern.length });
      patterns.add(pattern);
      rules++;
    }
    await audit(tx, "ai.accept", null, { merchants: accepted.length, updated, rules });
    return { updated, rules };
  });
}
