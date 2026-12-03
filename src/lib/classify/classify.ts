/**
 * Automatic classification of imported transactions.
 * Output is only ever the "auto" layer; the user's overrides always win.
 * Anything not matched with confidence is marked low and lands in the review queue.
 */

export type TxnKind =
  | "spending"
  | "income"
  | "refund"
  | "fee"
  | "interest"
  | "dividend"
  | "transfer"
  | "investment_contribution"
  | "company_personal"
  | "unknown";

export type AccountType =
  | "current"
  | "savings"
  | "credit_card"
  | "isa"
  | "pension"
  | "loan"
  | "other_asset"
  | "other_liability";

export type Rule = {
  id: string;
  pattern: string;
  accountId: string | null;
  kind: TxnKind | null;
  categoryId: string | null;
  priority: number;
};

export type ClassifyInput = {
  accountId: string;
  accountType: AccountType;
  entityKind: "personal" | "company";
  amountMinor: number;
  description: string;
  merchant: string | null;
  providerType: string | null;
  providerCategory: string | null;
};

export type ClassifyResult = {
  kind: TxnKind;
  categoryName: string | null;
  categoryId: string | null;
  confidence: "high" | "low";
  reason: string;
};

/** Monzo's category labels → this app's default categories. */
const PROVIDER_CATEGORY_MAP: Record<string, string> = {
  groceries: "Groceries",
  "eating out": "Eating out",
  eating_out: "Eating out",
  transport: "Transport",
  bills: "Bills & utilities",
  entertainment: "Entertainment",
  shopping: "Shopping",
  holidays: "Travel",
  "personal care": "Personal care",
  personal_care: "Personal care",
  general: "General",
  cash: "Cash",
  family: "Family",
  charity: "Charity",
  gifts: "Gifts",
  expenses: "Business expense",
};

const CARD_REPAYMENT_IN = /payment received|payment\s*-?\s*thank you|direct debit (payment|received)|payment - thank/i;
const CARD_PROVIDERS_OUT = /american express|\bamex\b|capital on tap/i;
const INVESTMENT_OUT = /trading\s*212|trading212|vanguard|hargreaves|aj bell/i;
const OWN_BANKS = /\bmonzo\b|\blloyds\b|\bmettle\b/i;
const COMPANY = /oms digital/i;

export function classify(input: ClassifyInput, rules: Rule[]): ClassifyResult {
  const text = `${input.description} ${input.merchant ?? ""}`;
  const lower = text.toLowerCase();

  // 1. User rules (most specific first: account-scoped, then priority).
  const matched = [...rules]
    .filter((r) => (r.accountId === null || r.accountId === input.accountId) && lower.includes(r.pattern.toLowerCase()))
    .sort((a, b) => Number(b.accountId !== null) - Number(a.accountId !== null) || a.priority - b.priority)[0];
  if (matched) {
    // Money going the opposite way to the rule (a refund, or paying someone back) needs a look.
    const opposite = matched.kind === "spending" && input.amountMinor > 0 ? "refund" : matched.kind === "income" && input.amountMinor < 0 ? "spending" : null;
    if (opposite) {
      const categoryId = opposite === "refund" ? matched.categoryId : null;
      return { kind: opposite, categoryName: null, categoryId, confidence: "low", reason: `Opposite direction to rule "${matched.pattern}"` };
    }
    return {
      kind: matched.kind ?? (input.amountMinor < 0 ? "spending" : "income"),
      categoryName: null,
      categoryId: matched.categoryId,
      confidence: "high",
      reason: `Rule "${matched.pattern}"`,
    };
  }

  const out = input.amountMinor < 0;
  const type = (input.providerType ?? "").toLowerCase();

  // 2. Structural signals.
  if (type.includes("pot transfer") || type === "pot_transfer") {
    return r("transfer", null, "high", "Monzo pot transfer");
  }
  if (input.accountType === "credit_card" && !out && CARD_REPAYMENT_IN.test(text)) {
    return r("transfer", null, "high", "Card repayment received");
  }
  if (input.accountType !== "credit_card" && out && CARD_PROVIDERS_OUT.test(text)) {
    return r("transfer", null, "high", "Payment to a credit card");
  }
  if (COMPANY.test(text) && input.entityKind === "personal") {
    return r("company_personal", null, "low", "Payment involving OMS Digital — classify it");
  }
  if (out && INVESTMENT_OUT.test(text)) {
    return r("investment_contribution", "Investments", "low", "Looks like an investment deposit");
  }
  if (OWN_BANKS.test(text)) {
    return r("transfer", null, "low", "Mentions one of your banks — possible own transfer");
  }
  if (/\binterest\b/i.test(text)) {
    return out
      ? r("interest", "Interest & charges", "high", "Interest charged")
      : r("interest", "Interest received", "high", "Interest received");
  }
  if (out && /\bfee\b|late payment|non-sterling|overdraft charge/i.test(text)) {
    return r("fee", "Interest & charges", "high", "Fee");
  }
  if (!out && /dividend/i.test(text)) {
    return r("dividend", "Other income", "low", "Dividend");
  }

  // 3. Provider category hint.
  const mapped = input.providerCategory ? PROVIDER_CATEGORY_MAP[input.providerCategory.toLowerCase()] : undefined;
  if (out) {
    return mapped
      ? r("spending", mapped, "high", `Provider category "${input.providerCategory}"`)
      : r("spending", null, "low", "Money out, no category");
  }
  if (input.accountType === "credit_card") {
    return r("refund", null, "low", "Credit on a card that isn't a repayment — probably a refund");
  }
  if (input.providerCategory?.toLowerCase() === "income") {
    return r("income", "Other income", "low", "Provider marked as income");
  }
  return r("income", null, "low", "Money in, source unknown");
}

function r(kind: TxnKind, categoryName: string | null, confidence: "high" | "low", reason: string): ClassifyResult {
  return { kind, categoryName, categoryId: null, confidence, reason };
}

export const DEFAULT_CATEGORIES: { name: string; group: "essential" | "discretionary" | "income" | "savings" | "debt" | "business" | "other" }[] = [
  { name: "Housing", group: "essential" },
  { name: "Bills & utilities", group: "essential" },
  { name: "Council tax", group: "essential" },
  { name: "Groceries", group: "essential" },
  { name: "Transport", group: "essential" },
  { name: "Insurance", group: "essential" },
  { name: "Phone & internet", group: "essential" },
  { name: "Health", group: "essential" },
  { name: "Family", group: "essential" },
  { name: "Eating out", group: "discretionary" },
  { name: "Entertainment", group: "discretionary" },
  { name: "Shopping", group: "discretionary" },
  { name: "Subscriptions", group: "discretionary" },
  { name: "Travel", group: "discretionary" },
  { name: "Personal care", group: "discretionary" },
  { name: "Gifts", group: "discretionary" },
  { name: "Charity", group: "discretionary" },
  { name: "General", group: "discretionary" },
  { name: "Cash", group: "other" },
  { name: "Salary", group: "income" },
  { name: "Consulting income", group: "income" },
  { name: "Rental income", group: "income" },
  { name: "Interest received", group: "income" },
  { name: "Other income", group: "income" },
  { name: "Interest & charges", group: "debt" },
  { name: "Savings", group: "savings" },
  { name: "Investments", group: "savings" },
  { name: "Business expense", group: "business" },
  { name: "Business income", group: "business" },
];
