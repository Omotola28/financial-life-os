import Papa from "papaparse";
import { parseMinor, type Minor } from "@/lib/money";
import type { Mapping } from "./mapping";
import { transactionKey } from "@/lib/import/keys";

export type ParsedRow = {
  line: number; // 1-based line in the file incl. header
  externalKey: string;
  postedOn: string; // YYYY-MM-DD
  amountMinor: Minor;
  currency: string;
  description: string;
  merchant: string | null;
  balanceMinor: Minor | null;
  providerId: string | null;
  providerType: string | null;
  providerCategory: string | null;
  originalAmountMinor: Minor | null;
  originalCurrency: string | null;
  raw: Record<string, string>;
};

export type RowError = { line: number; message: string; raw: Record<string, string> };

export type ParseResult = {
  headers: string[];
  rows: ParsedRow[];
  errors: RowError[];
  periodFrom: string | null;
  periodTo: string | null;
};

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

export function parseDate(value: string, format: Mapping["dateFormat"]): string {
  const v = value.trim();
  let d: number, m: number, y: number;
  let match: RegExpMatchArray | null;
  switch (format) {
    case "DD/MM/YYYY":
      match = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
      if (!match) throw new Error(`Date "${value}" is not DD/MM/YYYY`);
      [d, m, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
      break;
    case "MM/DD/YYYY":
      match = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
      if (!match) throw new Error(`Date "${value}" is not MM/DD/YYYY`);
      [m, d, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
      break;
    case "DD-MM-YYYY":
      match = v.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
      if (!match) throw new Error(`Date "${value}" is not DD-MM-YYYY`);
      [d, m, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
      break;
    case "YYYY-MM-DD":
      match = v.match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (!match) throw new Error(`Date "${value}" is not YYYY-MM-DD`);
      [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
      break;
    case "DD MMM YYYY": {
      match = v.match(/^(\d{1,2})\s+([A-Za-z]{3,4})\s+(\d{4})$/);
      const mon = match ? MONTHS[match[2].toLowerCase()] : undefined;
      if (!match || !mon) throw new Error(`Date "${value}" is not DD MMM YYYY`);
      [d, m, y] = [Number(match[1]), mon, Number(match[3])];
      break;
    }
  }
  if (y < 100) y += 2000;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new Error(`Date "${value}" does not exist`);
  }
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

export function readCsv(text: string): { headers: string[]; records: Record<string, string>[] } {
  const res = Papa.parse<Record<string, string>>(text.replace(/^﻿/, ""), {
    header: true,
    skipEmptyLines: "greedy",
    transformHeader: (h) => h.trim(),
  });
  const headers = (res.meta.fields ?? []).filter((h) => h !== "");
  return { headers, records: res.data };
}

export function applyMapping(text: string, mapping: Mapping, accountCurrency: string): ParseResult {
  const { headers, records } = readCsv(text);
  const missing = [
    mapping.dateColumn,
    ...mapping.descriptionColumns,
    ...(mapping.amount.mode === "signed" ? [mapping.amount.column] : [mapping.amount.outColumn, mapping.amount.inColumn]),
  ].filter((c) => !headers.includes(c));
  if (missing.length) {
    return {
      headers,
      rows: [],
      errors: [{ line: 1, message: `Missing column(s): ${missing.join(", ")}`, raw: {} }],
      periodFrom: null,
      periodTo: null,
    };
  }

  const rows: ParsedRow[] = [];
  const errors: RowError[] = [];
  const occurrences = new Map<string, number>();

  records.forEach((raw, i) => {
    const line = i + 2;
    try {
      const get = (c?: string) => (c ? (raw[c] ?? "").trim() : "");
      const postedOn = parseDate(get(mapping.dateColumn), mapping.dateFormat);

      let amountMinor: number;
      if (mapping.amount.mode === "signed") {
        const v = parseMinor(get(mapping.amount.column));
        if (v === null) throw new Error("Amount is empty");
        amountMinor = mapping.amount.invert ? -v : v;
      } else {
        const out = parseMinor(get(mapping.amount.outColumn));
        const inn = parseMinor(get(mapping.amount.inColumn));
        if (out === null && inn === null) throw new Error("Both money-in and money-out are empty");
        amountMinor = (inn ?? 0) - Math.abs(out ?? 0);
      }

      const description = mapping.descriptionColumns.map(get).filter(Boolean).join(" · ");
      if (!description) throw new Error("Description is empty");

      const currency = (get(mapping.currencyColumn) || accountCurrency).toUpperCase();
      if (!/^[A-Z]{3}$/.test(currency)) throw new Error(`Unrecognised currency "${currency}"`);

      const balanceMinor = mapping.balanceColumn ? parseMinor(get(mapping.balanceColumn)) : null;
      const providerId = get(mapping.idColumn) || null;

      let originalAmountMinor: number | null = null;
      let originalCurrency: string | null = null;
      const localCcy = get(mapping.localCurrencyColumn).toUpperCase();
      if (localCcy && localCcy !== currency) {
        originalAmountMinor = parseMinor(get(mapping.localAmountColumn));
        originalCurrency = localCcy;
      }

      const base = transactionKey({ postedOn, amountMinor, description, balanceMinor, providerId, occurrence: 0 });
      const n = occurrences.get(base) ?? 0;
      occurrences.set(base, n + 1);
      const externalKey = providerId
        ? base
        : transactionKey({ postedOn, amountMinor, description, balanceMinor, providerId, occurrence: n });

      rows.push({
        line,
        externalKey,
        postedOn,
        amountMinor,
        currency,
        description,
        merchant: get(mapping.merchantColumn) || null,
        balanceMinor,
        providerId,
        providerType: get(mapping.typeColumn) || null,
        providerCategory: get(mapping.categoryColumn) || null,
        originalAmountMinor,
        originalCurrency,
        raw,
      });
    } catch (e) {
      errors.push({ line, message: (e as Error).message, raw });
    }
  });

  const dates = rows.map((r) => r.postedOn).sort();
  return { headers, rows, errors, periodFrom: dates[0] ?? null, periodTo: dates.at(-1) ?? null };
}
