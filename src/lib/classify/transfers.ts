/**
 * Suggest links between a money-out on one of my accounts and a matching money-in on another.
 * Pure function: callers persist results as `suggested` links for review.
 */

export type TransferCandidate = {
  id: string;
  accountId: string;
  postedOn: string; // YYYY-MM-DD
  amountMinor: number;
  currency: string;
};

export type TransferSuggestion = { outId: string; inId: string; dayGap: number };

const dayNum = (iso: string) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86400_000;

export function suggestTransfers(
  txns: TransferCandidate[],
  opts: { maxDayGap?: number; alreadyLinked?: Set<string> } = {},
): TransferSuggestion[] {
  const maxGap = opts.maxDayGap ?? 4;
  const used = new Set(opts.alreadyLinked ?? []);
  const outs = txns.filter((t) => t.amountMinor < 0 && !used.has(t.id));
  const ins = txns.filter((t) => t.amountMinor > 0 && !used.has(t.id));

  // Build all candidate pairs, then take the closest-in-time pairs first so each txn is used once.
  const pairs: TransferSuggestion[] = [];
  const insByAmount = new Map<string, TransferCandidate[]>();
  for (const t of ins) {
    const k = `${t.currency}:${t.amountMinor}`;
    insByAmount.set(k, [...(insByAmount.get(k) ?? []), t]);
  }
  for (const o of outs) {
    for (const i of insByAmount.get(`${o.currency}:${-o.amountMinor}`) ?? []) {
      if (i.accountId === o.accountId) continue;
      const gap = dayNum(i.postedOn) - dayNum(o.postedOn);
      // Money usually lands same day or later; allow 1 day earlier for statement date quirks.
      if (gap < -1 || gap > maxGap) continue;
      pairs.push({ outId: o.id, inId: i.id, dayGap: Math.abs(gap) });
    }
  }
  pairs.sort((a, b) => a.dayGap - b.dayGap || a.outId.localeCompare(b.outId) || a.inId.localeCompare(b.inId));

  const result: TransferSuggestion[] = [];
  for (const p of pairs) {
    if (used.has(p.outId) || used.has(p.inId)) continue;
    used.add(p.outId);
    used.add(p.inId);
    result.push(p);
  }
  return result;
}
