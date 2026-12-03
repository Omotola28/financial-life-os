/**
 * Turn the positioned text of a bank/card statement PDF into CSV text that the
 * normal import pipeline (mapping → preview → commit) understands.
 *
 * Pure and dependency-free so it can run in the browser (the PDF never leaves the
 * device) and be unit-tested. The PDF text extraction itself lives in ./extract.ts.
 *
 * Approach:
 *  1. Group text items into lines by their vertical position, and items into
 *     "cells" by horizontal gaps.
 *  2. Find the transaction table's header row (Date / Description / Paid out /
 *     Paid in / Amount / Balance…) and remember where each column sits.
 *  3. Read each following line: a leading date starts a transaction, amounts are
 *     assigned to the nearest money column, other text is the description, and
 *     text-only lines directly underneath continue the previous description.
 *  4. When no header is found, fall back to "date … amount [balance]" lines and
 *     work out money in/out from the running balance.
 */

export type PdfItem = {
  str: string;
  /** Left edge, PDF points. */
  x: number;
  /** Baseline measured from the TOP of the page, PDF points. */
  y: number;
  w: number;
  /** Font height in points. */
  h: number;
};
export type PdfPage = PdfItem[];

export type StatementResult = {
  csv: string;
  rowCount: number;
  layout: "columns" | "fallback";
  /** How many consecutive rows agree with the running balance (when the statement shows one). */
  balanceCheck: { matched: number; checked: number } | null;
  warnings: string[];
};

export const PDF_HEADERS = {
  date: "Date",
  description: "Description",
  type: "Type",
  out: "Paid out",
  in: "Paid in",
  amount: "Amount (statement)",
  balance: "Balance",
} as const;

type Cell = { text: string; x0: number; x1: number };
type Line = { y: number; h: number; cells: Cell[] };
type ColKind = "date" | "description" | "type" | "out" | "in" | "amount" | "balance";
type Column = { kind: ColKind; x0: number; x1: number };
type Money = { minor: number; suffix: "CR" | "DR" | null; explicitNegative: boolean };
type DatePart = { y: number | null; m: number; d: number };
type Row = {
  date: DatePart;
  description: string[];
  type: string[];
  out: Money | null;
  in: Money | null;
  amount: Money | null;
  balance: Money | null;
  lastY: number;
  page: number;
};

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11,
  dec: 12, december: 12,
};

const MONEY_RE = /^([-−+])?\s?£?\s?(\()?\s?£?(\d{1,3}(?:,\d{3})+|\d+)\.(\d{2})\s?(\))?\s?(CR|DR|OD|-)?$/i;
/** Summary lines inside or after the table (tested against the line's description text). */
const SKIP_RE = /^(balance )?(brought|carried) forward\b|^(opening|closing|start|end|previous|new|statement) balance\b|^balance (b\/f|c\/f|on)\b|^(sub-?)?totals?\b/i;
const PAGE_NOISE_RE = /^\(?(page\s+\d+(\s+of\s+\d+)?|continued( on (the )?next page)?|\d+\s*\/\s*\d+)\)?$/i;
/** Lloyds prints invisible 0.1pt screen-reader labels ("Column", "Date", "blank.") around every cell. */
const MIN_VISIBLE_HEIGHT = 2;

// ---------------------------------------------------------------- layout

function toLines(page: PdfPage): Line[] {
  const items = page.filter((i) => i.str.trim() !== "" && i.h >= MIN_VISIBLE_HEIGHT).sort((a, b) => a.y - b.y || a.x - b.x);
  const groups: { y: number; h: number; items: PdfItem[] }[] = [];
  for (const it of items) {
    const g = groups.at(-1);
    if (g && Math.abs(it.y - g.y) <= Math.max(2, Math.min(it.h, g.h) * 0.45)) g.items.push(it);
    else groups.push({ y: it.y, h: it.h || 8, items: [it] });
  }
  return groups.map((g) => {
    const sorted = g.items.sort((a, b) => a.x - b.x);
    const cells: Cell[] = [];
    for (const it of sorted) {
      const c = cells.at(-1);
      const gap = c ? it.x - c.x1 : Infinity;
      const join = Math.max(3.5, (it.h || g.h) * 0.6);
      if (c && gap < join) {
        c.text += (gap > 0.8 || /\s$/.test(c.text) || /^\s/.test(it.str) ? " " : "") + it.str.trim();
        c.text = c.text.replace(/\s+/g, " ");
        c.x1 = Math.max(c.x1, it.x + it.w);
      } else {
        cells.push({ text: it.str.trim().replace(/\s+/g, " "), x0: it.x, x1: it.x + it.w });
      }
    }
    return { y: g.y, h: g.h, cells: splitMoneyRuns(cells) };
  });
}

/** "TESCO 12.50" or "12.50 1,034.20" squeezed into one cell → separate cells (rough x split). */
function splitMoneyRuns(cells: Cell[]): Cell[] {
  const out: Cell[] = [];
  for (const c of cells) {
    if (parseMoney(c.text)) {
      out.push(c);
      continue;
    }
    const parts = c.text.split(" ");
    const tail: string[] = [];
    while (parts.length > 0 && parseMoney(parts.at(-1)!)) tail.unshift(parts.pop()!);
    if (tail.length === 0) {
      out.push(c);
      continue;
    }
    const perChar = (c.x1 - c.x0) / Math.max(1, c.text.length);
    let x = c.x0;
    for (const t of [parts.join(" "), ...tail].filter(Boolean)) {
      out.push({ text: t, x0: x, x1: x + t.length * perChar });
      x += (t.length + 1) * perChar;
    }
  }
  return out;
}

// ---------------------------------------------------------------- values

export function parseMoney(text: string): Money | null {
  const t = text.replace(/ /g, " ").trim();
  const m = t.match(MONEY_RE);
  if (!m) return null;
  const [, sign, open, whole, frac, close, suffixRaw] = m;
  if (!!open !== !!close) return null;
  const minor = Number(whole.replace(/,/g, "")) * 100 + Number(frac);
  if (!Number.isSafeInteger(minor)) return null;
  const suffix = suffixRaw?.toUpperCase();
  return {
    minor,
    suffix: suffix === "CR" ? "CR" : suffix === "DR" || suffix === "OD" ? "DR" : null,
    explicitNegative: sign === "-" || sign === "−" || !!open || suffixRaw === "-",
  };
}

function monthOf(word: string): number | undefined {
  return MONTHS[word.toLowerCase().replace(/\.$/, "")];
}

function fixYear(y: string | undefined): number | null {
  if (!y) return null;
  const n = Number(y);
  return y.length === 2 ? 2000 + n : n;
}

/**
 * Read a date at the start of `text`. `whole` = the date must be the entire text
 * (used for date-column cells, where 2-digit years are safe to accept).
 */
export function readDate(text: string, whole: boolean): { date: DatePart; rest: string } | null {
  const t = text.trim();
  const end = whole ? "$" : "(?=\\s|$)";
  const pats: [RegExp, (m: RegExpMatchArray) => DatePart | null][] = [
    [new RegExp(`^(\\d{4})-(\\d{2})-(\\d{2})${end}`), (m) => ({ y: +m[1], m: +m[2], d: +m[3] })],
    [new RegExp(`^(\\d{1,2})[/.-](\\d{1,2})[/.-](\\d{4}|\\d{2})${end}`), (m) => ({ y: fixYear(m[3]), m: +m[2], d: +m[1] })],
    [
      new RegExp(`^(\\d{1,2})(?:st|nd|rd|th)?[\\s-]?([A-Za-z]{3,9}\\.?)[\\s-]?,?\\s?(\\d{4}${whole ? "|\\d{2}" : ""})?${end}`),
      (m) => (monthOf(m[2]) ? { y: fixYear(m[3]), m: monthOf(m[2])!, d: +m[1] } : null),
    ],
    [
      new RegExp(`^([A-Za-z]{3,9}\\.?)\\s(\\d{1,2})(?:st|nd|rd|th)?,?(?:\\s(\\d{4}))?${end}`),
      (m) => (monthOf(m[1]) ? { y: fixYear(m[3]), m: monthOf(m[1])!, d: +m[2] } : null),
    ],
  ];
  for (const [re, f] of pats) {
    const m = t.match(re);
    if (!m) continue;
    const date = f(m);
    if (!date || date.m < 1 || date.m > 12 || date.d < 1 || date.d > 31) continue;
    return { date, rest: t.slice(m[0].length).trim() };
  }
  return null;
}

// ---------------------------------------------------------------- header

function classifyHeader(text: string): ColKind | null {
  const t = text.toLowerCase().replace(/[()£$€]/g, " ").replace(/\s+/g, " ").trim();
  if (!t || t.length > 40) return null;
  if (/\bbalance\b/.test(t)) return "balance";
  if (/\bdate\b/.test(t)) return "date";
  if (/\bamount\b/.test(t)) return "amount";
  if (/\b(description|details|transactions?|payee|narrative|particulars|merchant|reference)\b/.test(t)) return "description";
  if (/\b(money out|paid out|out|debits?|withdrawn|withdrawals?|payments? out|spent|outgoings?|charges)\b/.test(t)) return "out";
  if (/\b(money in|paid in|in|credits?|deposits?|received|receipts?|incomings?)\b/.test(t)) return "in";
  if (/\b(type|code)\b/.test(t) && t.split(" ").length <= 3) return "type";
  return null;
}

function headerColumns(cells: Cell[]): Column[] | null {
  const cols: Column[] = [];
  for (const c of cells) {
    const kind = classifyHeader(c.text);
    if (!kind) continue;
    // Keep the first column of each kind (Amex has transaction date + process date).
    if (cols.some((x) => x.kind === kind)) continue;
    cols.push({ kind, x0: c.x0, x1: c.x1 });
  }
  const has = (k: ColKind) => cols.some((c) => c.kind === k);
  const ok = has("date") && ((has("out") && has("in")) || has("amount")) && (has("description") || cols.length >= 3);
  if (!ok) return null;
  // A single-column amount layout only uses "amount"; drop stray in/out matches.
  if (has("amount") && !(has("out") && has("in"))) return cols.filter((c) => c.kind !== "out" && c.kind !== "in");
  return cols.filter((c) => c.kind !== "amount" || !(has("out") && has("in")));
}

/** Header labels sometimes wrap onto two lines ("Money" / "out"). */
function mergeLines(a: Line, b: Line): Cell[] {
  const cells = a.cells.map((c) => ({ ...c }));
  for (const c of b.cells) {
    const over = cells.find((x) => Math.min(x.x1, c.x1) - Math.max(x.x0, c.x0) > -2);
    if (over) {
      over.text = `${over.text} ${c.text}`;
      over.x0 = Math.min(over.x0, c.x0);
      over.x1 = Math.max(over.x1, c.x1);
    } else cells.push({ ...c });
  }
  return cells.sort((x, y) => x.x0 - y.x0);
}

function findHeader(lines: Line[]): { index: number; cols: Column[] } | null {
  for (let i = 0; i < lines.length; i++) {
    const one = headerColumns(lines[i].cells);
    if (one) return { index: i, cols: one };
    const next = lines[i + 1];
    if (next && next.y - lines[i].y < lines[i].h * 2.2 && lines[i].cells.some((c) => classifyHeader(c.text))) {
      const two = headerColumns(mergeLines(lines[i], next));
      if (two) return { index: i + 1, cols: two };
    }
  }
  return null;
}

// ---------------------------------------------------------------- rows

function nearestMoneyColumn(cell: Cell, cols: Column[]): ColKind | null {
  const money = cols.filter((c) => c.kind === "out" || c.kind === "in" || c.kind === "amount" || c.kind === "balance");
  let best: Column | null = null;
  let bestD = Infinity;
  for (const c of money) {
    // Amounts are usually right-aligned under their header; compare right edges and centres.
    const d = Math.min(Math.abs(cell.x1 - c.x1), Math.abs((cell.x0 + cell.x1) / 2 - (c.x0 + c.x1) / 2));
    if (d < bestD) {
      bestD = d;
      best = c;
    }
  }
  return best?.kind ?? null;
}

function readTable(pages: Line[][]): { rows: Row[]; found: boolean } {
  let cols: Column[] | null = null;
  const rows: Row[] = [];
  let found = false;

  pages.forEach((lines, pageNo) => {
    const header = findHeader(lines);
    let start = 0;
    if (header) {
      cols = header.cols;
      start = header.index + 1;
      found = true;
    }
    if (!cols) return;
    const columns: Column[] = cols;
    const firstMoneyX = Math.min(...columns.filter((c) => ["out", "in", "amount", "balance"].includes(c.kind)).map((c) => c.x0));
    const dateCol = columns.find((c) => c.kind === "date")!;
    const textCols = columns.filter((c) => c.kind === "date" || c.kind === "type" || c.kind === "description").sort((x, y) => x.x0 - y.x0);
    /** Text is left-aligned: it belongs to the right-most text column starting at or before it. */
    const textColumnOf = (cell: Cell) => [...textCols].reverse().find((c) => c.x0 <= cell.x0 + 6)?.kind ?? textCols[0]?.kind ?? "description";
    let prev: Row | null = null; // only rows on this page can be continued

    for (let i = start; i < lines.length; i++) {
      const line = lines[i];
      const text = line.cells.map((c) => c.text).join(" ");
      if (PAGE_NOISE_RE.test(text)) continue;
      if (headerColumns(line.cells)) continue; // repeated header

      let date: DatePart | null = null;
      const desc: string[] = [];
      const type: string[] = [];
      const money: { kind: ColKind; m: Money }[] = [];

      for (const cell of line.cells) {
        const centre = (cell.x0 + cell.x1) / 2;
        const m = parseMoney(cell.text);
        if (m && centre > firstMoneyX - 25) {
          const kind = nearestMoneyColumn(cell, columns);
          if (kind) money.push({ kind, m });
          continue;
        }
        const inDateColumn = cell.x0 <= dateCol.x1 + 8 && textColumnOf(cell) === "date";
        if (inDateColumn && !date) {
          const found = readDate(cell.text, true) ?? readDate(cell.text, false);
          if (found) {
            date = found.date;
            if (found.rest) desc.push(found.rest);
            continue;
          }
        }
        if (date && desc.length === 0 && readDate(cell.text, true)) continue; // second date column (e.g. Amex process date)
        if (textColumnOf(cell) === "type") type.push(cell.text);
        else desc.push(cell.text);
      }

      if (SKIP_RE.test(desc.join(" ").trim())) {
        prev = null;
        continue;
      }

      const near = prev && prev.page === pageNo && line.y - prev.lastY <= line.h * 2.6;

      if (date) {
        const row: Row = { date, description: desc, type, out: null, in: null, amount: null, balance: null, lastY: line.y, page: pageNo };
        for (const { kind, m } of money) setMoney(row, kind, m);
        rows.push(row);
        prev = row;
        continue;
      }
      if (!near || !prev) {
        prev = null;
        continue;
      }
      if (money.length === 0) {
        // Text-only line just under a transaction: description continues.
        if (desc.length) prev.description.push(...desc);
        if (type.length) prev.type.push(...type);
        prev.lastY = line.y;
        continue;
      }
      const hasAmount = (r: Row) => r.out || r.in || r.amount;
      const onlyBalance = money.every((x) => x.kind === "balance");
      if (!hasAmount(prev) || (onlyBalance && !prev.balance)) {
        // Amount printed on the line after the description (HSBC-style).
        prev.description.push(...desc);
        for (const { kind, m } of money) setMoney(prev, kind, m);
        prev.lastY = line.y;
        continue;
      }
      if (onlyBalance) continue;
      // Another transaction on the same date (date only printed once per day).
      const row: Row = { date: prev.date, description: desc, type, out: null, in: null, amount: null, balance: null, lastY: line.y, page: pageNo };
      for (const { kind, m } of money) setMoney(row, kind, m);
      rows.push(row);
      prev = row;
    }
  });

  return { rows: rows.filter((r) => r.out || r.in || r.amount), found };
}

function setMoney(row: Row, kind: ColKind, m: Money) {
  if (kind === "out" && !row.out) row.out = m;
  else if (kind === "in" && !row.in) row.in = m;
  else if (kind === "amount" && !row.amount) row.amount = m;
  else if (kind === "balance" && !row.balance) row.balance = m;
}

/** No recognisable header: take lines shaped like "date … amount [balance]". */
function readFallback(pages: Line[][]): Row[] {
  const rows: Row[] = [];
  pages.forEach((lines, pageNo) => {
    let prev: Row | null = null;
    for (const line of lines) {
      const cells = line.cells;
      const text = cells.map((c) => c.text).join(" ");
      if (SKIP_RE.test(text) || PAGE_NOISE_RE.test(text)) {
        prev = null;
        continue;
      }
      const lead = readDate(cells[0]?.text ?? "", true) ?? readDate(cells[0]?.text ?? "", false);
      const trailing: Money[] = [];
      for (let i = cells.length - 1; i >= 1 && trailing.length < 3; i--) {
        const m = parseMoney(cells[i].text);
        if (!m) break;
        trailing.unshift(m);
      }
      if (lead && trailing.length) {
        const descCells = cells.slice(1, cells.length - trailing.length).map((c) => c.text);
        if (lead.rest) descCells.unshift(lead.rest);
        const row: Row = { date: lead.date, description: descCells, type: [], out: null, in: null, amount: trailing[0], balance: null, lastY: line.y, page: pageNo };
        if (trailing.length >= 2) row.balance = trailing.at(-1)!;
        rows.push(row);
        prev = row;
      } else if (prev && !lead && !trailing.length && line.y - prev.lastY <= line.h * 2.6 && prev.page === pageNo) {
        prev.description.push(text);
        prev.lastY = line.y;
      } else prev = null;
    }
  });
  return rows;
}

// ---------------------------------------------------------------- dates

function documentYears(pages: Line[][]): number[] {
  const years: number[] = [];
  for (const lines of pages)
    for (const l of lines)
      for (const c of l.cells) {
        for (const m of c.text.matchAll(/\b(20\d{2})\b/g)) years.push(Number(m[1]));
      }
  return years;
}

function resolveYears(rows: Row[], pages: Line[][]): string[] {
  const out: string[] = [];
  const fullYears = rows.filter((r) => r.date.y !== null).map((r) => r.date.y!);
  const docYears = fullYears.length ? fullYears : documentYears(pages);
  const counts = new Map<number, number>();
  for (const y of docYears) counts.set(y, (counts.get(y) ?? 0) + 1);
  const commonYear = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0] ?? new Date().getUTCFullYear();
  const yearsSeen = [...counts.keys()];

  let year = commonYear;
  // A statement spanning Dec→Jan mentions two years; start with the earlier one if the first row is late in the year.
  if (yearsSeen.length > 1 && rows[0] && rows[0].date.y === null && rows[0].date.m >= 10) year = Math.min(...yearsSeen);
  let prevMonth: number | null = null;
  for (const r of rows) {
    let y = r.date.y;
    if (y === null) {
      if (prevMonth !== null && Math.abs(r.date.m - prevMonth) > 6) year += r.date.m < prevMonth ? 1 : -1;
      y = year;
    } else year = y;
    prevMonth = r.date.m;
    out.push(`${y}-${String(r.date.m).padStart(2, "0")}-${String(r.date.d).padStart(2, "0")}`);
  }
  return out;
}

// ---------------------------------------------------------------- output

const dec = (minor: number) => `${minor < 0 ? "-" : ""}${Math.floor(Math.abs(minor) / 100)}.${String(Math.abs(minor) % 100).padStart(2, "0")}`;

function csvCell(v: string) {
  return /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

function balanceValue(m: Money | null): number | null {
  if (!m) return null;
  return m.explicitNegative || m.suffix === "DR" ? -m.minor : m.minor;
}

/** Signed amount for a single "amount" column. */
function amountValue(m: Money, bankStyleSuffixes: boolean): number {
  if (m.explicitNegative) return -m.minor;
  if (m.suffix === "DR") return -m.minor;
  // On card statements "CR" marks a payment/refund against positive charges.
  if (m.suffix === "CR") return bankStyleSuffixes ? m.minor : -m.minor;
  return m.minor;
}

/** Fraction of consecutive rows where previous balance + amount = balance (either file order). */
function checkBalances(signed: (number | null)[], balances: (number | null)[]) {
  let fwd = 0;
  let back = 0;
  let checked = 0;
  for (let i = 1; i < signed.length; i++) {
    const a = balances[i - 1];
    const b = balances[i];
    if (a === null || b === null) continue;
    checked++;
    if (signed[i] !== null && a + signed[i]! === b) fwd++;
    if (signed[i - 1] !== null && b + signed[i - 1]! === a) back++;
  }
  return checked ? { matched: Math.max(fwd, back), checked } : null;
}

export function statementToCsv(pagesIn: PdfPage[]): StatementResult {
  const pages = pagesIn.map(toLines);
  const warnings: string[] = [];
  const table = readTable(pages);
  let rows = table.rows;
  let layout: StatementResult["layout"] = "columns";
  if (!table.found || rows.length === 0) {
    rows = readFallback(pages);
    layout = "fallback";
  }
  if (rows.length === 0) {
    const anyText = pagesIn.some((p) => p.some((i) => i.str.trim()));
    throw new Error(
      anyText
        ? "Couldn't find a transaction table in this PDF. Try the CSV export from your bank, or check that this is a statement with dated transactions."
        : "This PDF has no selectable text (it is probably a scanned image). Download the statement from online banking, or use the CSV export.",
    );
  }

  const dates = resolveYears(rows, pages);
  const descriptions = rows.map((r) => r.description.join(" ").replace(/\s+/g, " ").trim() || "(no description)");
  const hasBalance = rows.some((r) => r.balance);
  const hasType = rows.some((r) => r.type.length);
  const split = layout === "columns" && rows.some((r) => r.out || r.in) && !rows.some((r) => r.amount);

  const headers: string[] = [PDF_HEADERS.date, PDF_HEADERS.description];
  if (hasType) headers.push(PDF_HEADERS.type);
  if (split) headers.push(PDF_HEADERS.out, PDF_HEADERS.in);
  else headers.push(PDF_HEADERS.amount);
  if (hasBalance) headers.push(PDF_HEADERS.balance);

  const balances = rows.map((r) => balanceValue(r.balance));
  let signed: (number | null)[];
  if (split) {
    signed = rows.map((r) => (r.in ? r.in.minor : 0) - (r.out ? r.out.minor : 0));
  } else if (layout === "columns") {
    const bankStyle = rows.some((r) => r.amount?.suffix === "DR");
    signed = rows.map((r) => amountValue(r.amount!, bankStyle));
  } else {
    // Fallback: amounts have no column, so the sign comes from the running balance where possible.
    signed = rows.map((r) => (r.amount!.explicitNegative || r.amount!.suffix === "DR" ? -r.amount!.minor : r.amount!.suffix === "CR" ? r.amount!.minor : null));
    if (hasBalance) {
      const fwd = rows.map((r, i) => (i > 0 && balances[i] !== null && balances[i - 1] !== null ? balances[i]! - balances[i - 1]! : null));
      const back = rows.map((r, i) => (i < rows.length - 1 && balances[i] !== null && balances[i + 1] !== null ? balances[i]! - balances[i + 1]! : null));
      const score = (d: (number | null)[]) => d.filter((x, i) => x !== null && Math.abs(x) === rows[i].amount!.minor).length;
      const deltas = score(fwd) >= score(back) ? fwd : back;
      signed = signed.map((s, i) => (s !== null ? s : deltas[i] !== null && Math.abs(deltas[i]!) === rows[i].amount!.minor ? deltas[i] : null));
    }
    const unknown = signed.filter((s) => s === null).length;
    if (unknown) warnings.push(`${unknown} row(s) had no clear money-in/out marker and were read as money out. Check them in the preview.`);
    signed = signed.map((s, i) => (s === null ? -rows[i].amount!.minor : s));
  }

  const lines = [headers.map(csvCell).join(",")];
  rows.forEach((r, i) => {
    const cells: string[] = [dates[i], descriptions[i]];
    if (hasType) cells.push(r.type.join(" "));
    if (split) cells.push(r.out ? dec(r.out.minor) : "", r.in ? dec(r.in.minor) : "");
    else cells.push(dec(signed[i]!));
    if (hasBalance) cells.push(balances[i] === null ? "" : dec(balances[i]!));
    lines.push(cells.map(csvCell).join(","));
  });

  const balanceCheck = hasBalance ? checkBalances(signed, balances) : null;
  if (balanceCheck && balanceCheck.matched < balanceCheck.checked) {
    warnings.push(
      `Running balance agrees with ${balanceCheck.matched} of ${balanceCheck.checked} rows. Rows may have been misread; compare the preview with the PDF before importing.`,
    );
  }
  if (layout === "fallback") warnings.push("No column headings were recognised, so rows were read by position. Check the preview carefully.");

  return { csv: lines.join("\n") + "\n", rowCount: rows.length, layout, balanceCheck, warnings };
}
