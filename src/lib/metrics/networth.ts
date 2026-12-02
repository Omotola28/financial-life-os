import type { AccountType } from "@/lib/classify/classify";

export type AccountWithBalance = {
  id: string;
  name: string;
  provider: string;
  type: AccountType;
  entityKind: "personal" | "company";
  currency: string;
  accessible: boolean;
  includeInNetWorth: boolean;
  /** Latest snapshot; null when no balance has ever been recorded. */
  latest: { balanceMinor: number; asOf: Date; currency: string; kind: string; source: string } | null;
};

export type Bucket = {
  /** Totals per currency. Never summed across currencies. */
  totals: Record<string, number>;
  accountIds: string[];
  unknownAccountIds: string[];
  staleAccountIds: string[];
};

export type NetWorthSummary = {
  asOf: Date;
  netWorth: Bucket;
  assets: Bucket;
  liabilities: Bucket;
  accessibleCash: Bucket;
  investments: Bucket;
  pension: Bucket;
  debt: Bucket;
  company: { cash: Bucket; liabilities: Bucket; net: Bucket };
};

/** Balances older than this are flagged stale (but still counted, with the date shown). */
export const STALE_DAYS = 35;

const empty = (): Bucket => ({ totals: {}, accountIds: [], unknownAccountIds: [], staleAccountIds: [] });

function add(b: Bucket, a: AccountWithBalance, amount: number | null, stale: boolean) {
  b.accountIds.push(a.id);
  if (amount === null) {
    b.unknownAccountIds.push(a.id);
    return;
  }
  const ccy = a.latest!.currency;
  b.totals[ccy] = (b.totals[ccy] ?? 0) + amount;
  if (!Number.isSafeInteger(b.totals[ccy])) throw new Error("Overflow in money total");
  if (stale) b.staleAccountIds.push(a.id);
}

/**
 * Balances are signed from the owner's perspective (debts negative).
 * - Net worth: personal accounts with includeInNetWorth.
 * - Pension counts towards net worth but is its own bucket, never "accessible".
 * - Company accounts never enter personal figures.
 * - Goals/earmarks are allocations of these balances and are NOT added here.
 */
export function summariseNetWorth(accounts: AccountWithBalance[], now = new Date()): NetWorthSummary {
  const s: NetWorthSummary = {
    asOf: now,
    netWorth: empty(),
    assets: empty(),
    liabilities: empty(),
    accessibleCash: empty(),
    investments: empty(),
    pension: empty(),
    debt: empty(),
    company: { cash: empty(), liabilities: empty(), net: empty() },
  };

  for (const a of accounts) {
    const amount = a.latest?.balanceMinor ?? null;
    const stale = !!a.latest && now.getTime() - a.latest.asOf.getTime() > STALE_DAYS * 86400_000;
    const isLiabilityType = a.type === "credit_card" || a.type === "loan" || a.type === "other_liability";

    if (a.entityKind === "company") {
      add(s.company.net, a, amount, stale);
      if (isLiabilityType || (amount !== null && amount < 0)) add(s.company.liabilities, a, amount, stale);
      else add(s.company.cash, a, amount, stale);
      continue;
    }
    if (!a.includeInNetWorth) continue;

    add(s.netWorth, a, amount, stale);
    if (isLiabilityType || (amount !== null && amount < 0)) {
      add(s.liabilities, a, amount, stale);
      add(s.debt, a, amount, stale);
    } else {
      add(s.assets, a, amount, stale);
    }
    if (a.type === "pension") add(s.pension, a, amount, stale);
    else if (a.type === "isa") add(s.investments, a, amount, stale);
    else if (a.accessible && !isLiabilityType) add(s.accessibleCash, a, amount, stale);
  }
  return s;
}
