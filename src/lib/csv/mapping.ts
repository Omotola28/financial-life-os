import { z } from "zod";

export const DATE_FORMATS = ["DD/MM/YYYY", "YYYY-MM-DD", "MM/DD/YYYY", "DD-MM-YYYY", "DD MMM YYYY"] as const;

export const mappingSchema = z.object({
  dateColumn: z.string().min(1),
  dateFormat: z.enum(DATE_FORMATS),
  /** One or more columns joined with " · " to form the description. */
  descriptionColumns: z.array(z.string().min(1)).min(1),
  amount: z.discriminatedUnion("mode", [
    z.object({
      mode: z.literal("signed"),
      column: z.string().min(1),
      /** true when the file shows money OUT as positive (e.g. Amex card exports). */
      invert: z.boolean(),
    }),
    z.object({
      mode: z.literal("split"),
      outColumn: z.string().min(1),
      inColumn: z.string().min(1),
    }),
  ]),
  /** Defaults to the account currency when absent. */
  currencyColumn: z.string().optional(),
  balanceColumn: z.string().optional(),
  /** Provider's own transaction ID, when the export includes one. */
  idColumn: z.string().optional(),
  merchantColumn: z.string().optional(),
  typeColumn: z.string().optional(),
  categoryColumn: z.string().optional(),
  localAmountColumn: z.string().optional(),
  localCurrencyColumn: z.string().optional(),
});

export type Mapping = z.infer<typeof mappingSchema>;

export type Preset = {
  id: string;
  label: string;
  /** Lower-cased headers that must all be present. */
  requiredHeaders: string[];
  mapping: Mapping;
  notes: string;
};

/**
 * Built-in presets for the UK exports this app expects.
 * They are starting points: the preview step shows exactly how rows will be read,
 * and any change is saved as an import profile for that account.
 */
export const PRESETS: Preset[] = [
  {
    id: "monzo",
    label: "Monzo (app CSV export)",
    requiredHeaders: ["transaction id", "date", "name", "amount", "currency"],
    mapping: {
      dateColumn: "Date",
      dateFormat: "DD/MM/YYYY",
      descriptionColumns: ["Name"],
      amount: { mode: "signed", column: "Amount", invert: false },
      currencyColumn: "Currency",
      idColumn: "Transaction ID",
      merchantColumn: "Name",
      typeColumn: "Type",
      categoryColumn: "Category",
      localAmountColumn: "Local amount",
      localCurrencyColumn: "Local currency",
    },
    notes: "Monzo exports include a Transaction ID, so re-importing overlapping periods is safe. Pot transfers appear with Type \"Pot transfer\".",
  },
  {
    id: "lloyds",
    label: "Lloyds (online banking CSV)",
    requiredHeaders: ["transaction date", "transaction description", "debit amount", "credit amount", "balance"],
    mapping: {
      dateColumn: "Transaction Date",
      dateFormat: "DD/MM/YYYY",
      descriptionColumns: ["Transaction Description"],
      amount: { mode: "split", outColumn: "Debit Amount", inColumn: "Credit Amount" },
      balanceColumn: "Balance",
      typeColumn: "Transaction Type",
    },
    notes: "Lloyds exports have no transaction ID. Duplicates are detected from date, amount, description and running balance.",
  },
  {
    id: "amex",
    label: "American Express UK (CSV)",
    requiredHeaders: ["date", "description", "amount"],
    mapping: {
      dateColumn: "Date",
      dateFormat: "DD/MM/YYYY",
      descriptionColumns: ["Description"],
      amount: { mode: "signed", column: "Amount", invert: true },
    },
    notes: "Amex shows purchases as positive and payments/refunds as negative; the importer flips this so purchases are money out. If your export has a Reference column it is used as the transaction ID.",
  },
  {
    id: "pdf-split",
    label: "PDF statement (money in / money out columns)",
    requiredHeaders: ["date", "description", "paid out", "paid in"],
    mapping: {
      dateColumn: "Date",
      dateFormat: "YYYY-MM-DD",
      descriptionColumns: ["Description"],
      amount: { mode: "split", outColumn: "Paid out", inColumn: "Paid in" },
      balanceColumn: "Balance",
      typeColumn: "Type",
    },
    notes: "Rows read from a PDF statement in this browser. Check the preview against the PDF before importing.",
  },
  {
    id: "pdf-amount",
    label: "PDF statement (single amount column)",
    requiredHeaders: ["date", "description", "amount (statement)"],
    mapping: {
      dateColumn: "Date",
      dateFormat: "YYYY-MM-DD",
      descriptionColumns: ["Description"],
      amount: { mode: "signed", column: "Amount (statement)", invert: false },
      balanceColumn: "Balance",
      typeColumn: "Type",
    },
    notes: "Rows read from a PDF statement. For credit cards, charges are shown positive on the statement and are flipped to money out.",
  },
];

export function normaliseHeader(h: string) {
  return h.replace(/^﻿/, "").trim().toLowerCase();
}

export function headerSignature(headers: string[]): string {
  return headers.map(normaliseHeader).join("|");
}

export function detectPreset(headers: string[]): Preset | null {
  const set = new Set(headers.map(normaliseHeader));
  // Most specific first: Monzo and Lloyds both contain more required headers than Amex.
  const ordered = [...PRESETS].sort((a, b) => b.requiredHeaders.length - a.requiredHeaders.length);
  const found = ordered.find((p) => p.requiredHeaders.every((h) => set.has(h)));
  if (!found) return null;
  // Use the real header spelling from the file.
  const actual = (name: string | undefined) =>
    name === undefined ? undefined : headers.find((h) => normaliseHeader(h) === normaliseHeader(name));
  const m = structuredClone(found.mapping);
  const fix = <T extends string | undefined>(v: T) => (actual(v) ?? v) as T;
  const reference = actual("Reference");
  const out: Mapping = {
    ...m,
    dateColumn: fix(m.dateColumn),
    descriptionColumns: m.descriptionColumns.map((c) => fix(c)),
    amount:
      m.amount.mode === "signed"
        ? { ...m.amount, column: fix(m.amount.column) }
        : { ...m.amount, outColumn: fix(m.amount.outColumn), inColumn: fix(m.amount.inColumn) },
    currencyColumn: actual(m.currencyColumn),
    balanceColumn: actual(m.balanceColumn),
    idColumn: actual(m.idColumn) ?? (found.id === "amex" ? reference : undefined),
    merchantColumn: actual(m.merchantColumn),
    typeColumn: actual(m.typeColumn),
    categoryColumn: actual(m.categoryColumn),
    localAmountColumn: actual(m.localAmountColumn),
    localCurrencyColumn: actual(m.localCurrencyColumn),
  };
  return { ...found, mapping: out };
}
