import { createHash } from "node:crypto";

/**
 * Stable, idempotent transaction keys.
 *
 * - When the provider supplies an ID (Monzo, Amex reference, APIs): "id:<providerId>".
 * - Otherwise a SHA-256 of date | amount | normalised description | running balance | occurrence.
 *   `occurrence` distinguishes genuinely identical rows in one file (two £3.00 coffees on the
 *   same day at the same shop). Re-importing an overlapping statement produces the same keys
 *   because the same rows appear in the same order within a day.
 */
export function transactionKey(input: {
  postedOn: string;
  amountMinor: number;
  description: string;
  balanceMinor: number | null;
  providerId: string | null;
  occurrence: number;
}): string {
  if (input.providerId) return `id:${input.providerId}`;
  const desc = input.description.toUpperCase().replace(/\s+/g, " ").trim();
  const material = [input.postedOn, input.amountMinor, desc, input.balanceMinor ?? "", input.occurrence].join("|");
  return `h:${createHash("sha256").update(material).digest("hex").slice(0, 32)}`;
}
