/**
 * Money helpers. All amounts are integer minor units (pence for GBP).
 * Floats never touch money: parsing works on strings.
 */

export type Minor = number;

export function assertMinor(n: number): Minor {
  if (!Number.isSafeInteger(n)) throw new Error(`Not a safe integer minor amount: ${n}`);
  return n;
}

/**
 * Parse a human/CSV amount string into minor units.
 * Accepts "1,234.56", "-12.3", "(45.00)", "£1,000", "12.50 CR", "  7 ".
 * Returns null when the string is empty; throws on garbage.
 */
export function parseMinor(input: string | null | undefined): Minor | null {
  if (input == null) return null;
  let s = String(input).trim();
  if (s === "") return null;

  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1).trim();
  }
  if (/\s*(CR)$/i.test(s)) s = s.replace(/\s*CR$/i, "");
  if (/\s*(DR)$/i.test(s)) {
    negative = !negative;
    s = s.replace(/\s*DR$/i, "");
  }
  s = s.replace(/[£$€\s,]/g, "");
  if (s.startsWith("+")) s = s.slice(1);
  if (s.startsWith("-")) {
    negative = !negative;
    s = s.slice(1);
  }
  if (!/^\d+(\.\d{1,2})?$|^\.\d{1,2}$/.test(s)) {
    throw new Error(`Unrecognised amount: "${input}"`);
  }
  const [whole, frac = ""] = s.split(".");
  const minor = Number(whole || "0") * 100 + Number((frac + "00").slice(0, 2));
  assertMinor(minor);
  return negative ? -minor : minor;
}

const formatters = new Map<string, Intl.NumberFormat>();

export function formatMinor(minor: Minor | null | undefined, currency = "GBP", opts?: { signed?: boolean }): string {
  if (minor == null) return "Unknown";
  let f = formatters.get(currency);
  if (!f) {
    f = new Intl.NumberFormat("en-GB", { style: "currency", currency });
    formatters.set(currency, f);
  }
  // Intl takes a number; divide only at the display edge.
  const s = f.format(Math.abs(minor) / 100);
  if (minor < 0) return `−${s}`;
  if (opts?.signed && minor > 0) return `+${s}`;
  return s;
}

/** Sum amounts that must all share one currency. Throws if mixed. */
export function sumSameCurrency(items: { amountMinor: Minor; currency: string }[]): { total: Minor; currency: string | null } {
  let total = 0;
  let currency: string | null = null;
  for (const it of items) {
    if (currency && it.currency !== currency) {
      throw new Error(`Refusing to sum mixed currencies (${currency} and ${it.currency})`);
    }
    currency = it.currency;
    total += it.amountMinor;
    assertMinor(total);
  }
  return { total, currency };
}
