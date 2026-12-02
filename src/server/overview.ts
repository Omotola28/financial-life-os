import { sql } from "drizzle-orm";
import type { DB } from "@/db";
import { schema } from "@/db";
import { listAccountsWithLatest } from "./accounts";
import { reviewCount } from "./transactions";
import { summariseNetWorth } from "@/lib/metrics/networth";
import { cashFlow, type EffectiveTxn } from "@/lib/metrics/cashflow";

export function monthBounds(ym: string) {
  const [y, m] = ym.split("-").map(Number);
  const start = `${y}-${String(m).padStart(2, "0")}-01`;
  const endDate = new Date(Date.UTC(y, m, 0));
  const end = endDate.toISOString().slice(0, 10);
  return { start, end };
}

export function previousMonth(ym: string) {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return d.toISOString().slice(0, 7);
}

/** Personal cash flow for a month, grouped by currency. */
export async function monthlyCashFlow(db: DB, ym: string) {
  const { start, end } = monthBounds(ym);
  const rows = await db.execute<{
    id: string;
    posted_on: string;
    amount_minor: string;
    currency: string;
    kind: EffectiveTxn["kind"];
    category_group: string | null;
    company_personal_class: string | null;
  }>(sql`
    SELECT v.id, v.posted_on::text, v.amount_minor, v.currency, v.kind, v.category_group, v.company_personal_class
    FROM v_transactions v
    WHERE v.entity_kind = 'personal' AND v.posted_on BETWEEN ${start} AND ${end}
  `);
  const byCcy = new Map<string, EffectiveTxn[]>();
  for (const r of rows) {
    const t: EffectiveTxn = {
      id: r.id,
      postedOn: r.posted_on,
      amountMinor: Number(r.amount_minor),
      currency: r.currency,
      kind: r.kind,
      categoryGroup: r.category_group,
      companyPersonalClass: r.company_personal_class,
    };
    byCcy.set(t.currency, [...(byCcy.get(t.currency) ?? []), t]);
  }
  return {
    month: ym,
    start,
    end,
    txnCount: rows.length,
    byCurrency: [...byCcy.entries()].map(([ccy, txns]) => cashFlow(txns, ccy)),
  };
}

export async function spendingByCategory(db: DB, from: string, to: string) {
  const rows = await db.execute<{ category: string | null; grp: string | null; spent: string; n: number }>(sql`
    SELECT v.category_name AS category, v.category_group AS grp,
           -sum(v.amount_minor) AS spent, count(*)::int AS n
    FROM v_transactions v
    WHERE v.entity_kind = 'personal' AND v.currency = 'GBP'
      AND v.kind IN ('spending', 'refund', 'fee') AND v.posted_on BETWEEN ${from} AND ${to}
    GROUP BY 1, 2 ORDER BY 3 DESC
  `);
  return rows.map((r) => ({ category: r.category, group: r.grp, spentMinor: Number(r.spent), count: r.n }));
}

export async function getSetting<T>(db: DB, key: string, fallback: T): Promise<T> {
  const rows = await db.select().from(schema.settings).where(sql`${schema.settings.key} = ${key}`);
  return (rows[0]?.value as T) ?? fallback;
}

export async function overview(db: DB, now = new Date(), ym = now.toISOString().slice(0, 7)) {
  const accounts = await listAccountsWithLatest(db);
  const nw = summariseNetWorth(accounts, now);
  const [thisMonth, lastMonth, needsReview, reviewStart] = await Promise.all([
    monthlyCashFlow(db, ym),
    monthlyCashFlow(db, previousMonth(ym)),
    reviewCount(db),
    getSetting<string>(db, "review_period_start", "2026-04-06"),
  ]);

  // Coverage: for each account with transactions, does history reach back to the review start?
  const coverage = accounts
    .filter((a) => a.source !== "manual" || a.txnCount > 0)
    .map((a) => ({
      id: a.id,
      name: a.name,
      entityKind: a.entityKind,
      from: a.txnFrom,
      to: a.txnTo,
      count: a.txnCount,
      startsLate: !a.txnFrom || a.txnFrom > addDays(reviewStart, 7),
    }));

  return { accounts, nw, thisMonth, lastMonth, needsReview, reviewStart, coverage };
}

function addDays(iso: string, n: number) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
