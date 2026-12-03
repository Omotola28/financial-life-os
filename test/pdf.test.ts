import { describe, it, expect } from "vitest";
import { PDFDocument, StandardFonts, type PDFFont, type PDFPage } from "pdf-lib";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { extractPages, PdfPasswordError } from "@/lib/pdf/extract";
import { statementToCsv, readDate, parseMoney } from "@/lib/pdf/statement";
import { applyMapping } from "@/lib/csv/parse";
import { detectPreset } from "@/lib/csv/mapping";
import { readCsv } from "@/lib/csv/parse";

// ------------------------------------------------------------------ helpers

type Cell = string | { text: string; align: "right" };
type Col = { x: number; right?: boolean };

class Doc {
  private pages: PDFPage[] = [];
  private page!: PDFPage;
  private y = 0;
  constructor(private pdf: PDFDocument, private font: PDFFont) {}
  static async create() {
    const pdf = await PDFDocument.create();
    return new Doc(pdf, await pdf.embedFont(StandardFonts.Helvetica));
  }
  newPage() {
    this.page = this.pdf.addPage([595, 842]);
    this.pages.push(this.page);
    this.y = 60;
    return this;
  }
  /** cells[i] drawn at cols[i]; right-aligned columns end at x. */
  row(cols: Col[], cells: (string | null)[], size = 9, step = 13) {
    cells.forEach((t, i) => {
      if (!t) return;
      const c = cols[i];
      const x = c.right ? c.x - this.font.widthOfTextAtSize(t, size) : c.x;
      this.page.drawText(t, { x, y: 842 - this.y, size, font: this.font });
    });
    this.y += step;
    return this;
  }
  text(t: string, x = 40, size = 9, step = 13) {
    this.page.drawText(t, { x, y: 842 - this.y, size, font: this.font });
    this.y += step;
    return this;
  }
  gap(n: number) {
    this.y += n;
    return this;
  }
  async bytes() {
    return new Uint8Array(await this.pdf.save());
  }
}

async function convert(bytes: Uint8Array) {
  const pages = await extractPages(pdfjs as never, bytes);
  return statementToCsv(pages);
}

function importRows(csv: string, accountType: "current" | "credit_card" = "current") {
  const { headers } = readCsv(csv);
  const preset = detectPreset(headers);
  expect(preset, `no preset for headers ${headers.join("|")}`).not.toBeNull();
  let mapping = preset!.mapping;
  if (preset!.id === "pdf-amount" && accountType === "credit_card" && mapping.amount.mode === "signed") {
    mapping = { ...mapping, amount: { ...mapping.amount, invert: true } };
  }
  const res = applyMapping(csv, mapping, "GBP");
  expect(res.errors).toEqual([]);
  return res.rows.map((r) => ({ date: r.postedOn, desc: r.description, amount: r.amountMinor, balance: r.balanceMinor }));
}

// ------------------------------------------------------------------ layouts

describe("PDF statements", () => {
  it("Lloyds online statement: ignores invisible screen-reader labels around every cell", async () => {
    const d = (await Doc.create()).newPage();
    const cols: Col[] = [{ x: 57 }, { x: 122 }, { x: 271 }, { x: 375, right: true }, { x: 453, right: true }, { x: 538, right: true }];
    const heads = ["Date", "Description", "Type", "Money In (£)", "Money Out (£)", "Balance (£)"];
    const tagged = (cells: (string | null)[], labels: string[]) => {
      d.row(cols, labels, 0.1, 9); // hidden label just above the cell
      d.row(cols, cells.map((c) => (c ? "." : "blank.")), 0.1, 0); // hidden full stop on the same baseline
      d.row(cols, cells, 9, 16);
    };
    tagged(heads, heads.map(() => "Column"));
    tagged(["01 Apr 26", "WATER CO", "DD", null, "30.00", "970.00"], heads);
    tagged(["02 Apr 26", "INTEREST (GROSS)", null, "2.00", null, "972.00"], heads);
    tagged(["03 Apr 26", "CORNER SHOP", "DEB", null, "12.50", "959.50"], heads);
    d.text("(Continued on next page)", 57);
    const res = await convert(await d.bytes());
    expect(res.layout).toBe("columns");
    expect(res.warnings).toEqual([]);
    expect(importRows(res.csv)).toEqual([
      { date: "2026-04-01", desc: "WATER CO", amount: -3000, balance: 97000 },
      { date: "2026-04-02", desc: "INTEREST (GROSS)", amount: 200, balance: 97200 },
      { date: "2026-04-03", desc: "CORNER SHOP", amount: -1250, balance: 95950 },
    ]);
  });

  it("reads a Lloyds-style statement: in/out/balance columns, wrapped descriptions, two pages", async () => {
    const d = await Doc.create();
    const cols: Col[] = [{ x: 40 }, { x: 95 }, { x: 290 }, { x: 390, right: true }, { x: 460, right: true }, { x: 545, right: true }];
    const header = ["Date", "Description", "Type", "Money In (£)", "Money Out (£)", "Balance (£)"];
    d.newPage().text("Your Account statement", 40, 14, 20).text("Sort code 30-00-00  Account number 12345678").text("01 April 2026 to 30 April 2026").gap(20);
    d.row(cols, header);
    d.row(cols, ["01 Apr 26", "BALANCE BROUGHT FORWARD", null, null, null, "1,000.00"]);
    d.row(cols, ["02 Apr 26", "TESCO STORES 2041", "DEB", null, "45.20", "954.80"]);
    d.row(cols, ["03 Apr 26", "OMS DIGITAL LTD", "FPI", "2,500.00", null, "3,454.80"]);
    d.row(cols, [null, "SALARY APRIL", null, null, null, null]);
    d.row(cols, ["05 Apr 26", "COUNCIL TAX", "DD", null, "150.00", "3,304.80"]);
    d.gap(300).text("Page 1 of 2", 270);
    d.newPage().text("Your Account statement (continued)").gap(10);
    d.row(cols, header);
    d.row(cols, ["28 Apr 26", "AMEX PAYMENT", "BP", null, "1,204.80", "2,100.00"]);
    d.row(cols, ["30 Apr 26", "INTEREST", null, "0.12", null, "2,100.12"]);
    d.row(cols, ["30 Apr 26", "BALANCE CARRIED FORWARD", null, null, null, "2,100.12"]);
    d.gap(20).text("Page 2 of 2", 270);

    const res = await convert(await d.bytes());
    expect(res.layout).toBe("columns");
    expect(res.balanceCheck).toEqual({ matched: 4, checked: 4 });
    expect(res.warnings).toEqual([]);
    expect(importRows(res.csv)).toEqual([
      { date: "2026-04-02", desc: "TESCO STORES 2041", amount: -4520, balance: 95480 },
      { date: "2026-04-03", desc: "OMS DIGITAL LTD SALARY APRIL", amount: 250000, balance: 345480 },
      { date: "2026-04-05", desc: "COUNCIL TAX", amount: -15000, balance: 330480 },
      { date: "2026-04-28", desc: "AMEX PAYMENT", amount: -120480, balance: 210000 },
      { date: "2026-04-30", desc: "INTEREST", amount: 12, balance: 210012 },
    ]);
    expect(res.csv.split("\n")[0]).toBe("Date,Description,Type,Paid out,Paid in,Balance");
  });

  it("reads a Monzo-style statement: one signed amount column, slashed dates", async () => {
    const d = await Doc.create();
    const cols: Col[] = [{ x: 40 }, { x: 110 }, { x: 470, right: true }, { x: 550, right: true }];
    d.newPage().text("Personal Account statement", 40, 14, 24);
    d.row(cols, ["Date", "Description", "(GBP) Amount", "(GBP) Balance"]);
    d.row(cols, ["01/04/2026", "Pret A Manger", "-4.95", "995.05"]);
    d.row(cols, ["02/04/2026", "Transfer from Savings", "200.00", "1,195.05"]);
    d.row(cols, ["02/04/2026", "Netflix.com", "-10.99", "1,184.06"]);
    const res = await convert(await d.bytes());
    expect(res.balanceCheck).toEqual({ matched: 2, checked: 2 });
    expect(importRows(res.csv)).toEqual([
      { date: "2026-04-01", desc: "Pret A Manger", amount: -495, balance: 99505 },
      { date: "2026-04-02", desc: "Transfer from Savings", amount: 20000, balance: 119505 },
      { date: "2026-04-02", desc: "Netflix.com", amount: -1099, balance: 118406 },
    ]);
  });

  it("reads an Amex-style card statement: no year on rows, CR credits, Dec→Jan rollover", async () => {
    const d = await Doc.create();
    const cols: Col[] = [{ x: 40 }, { x: 100 }, { x: 160 }, { x: 540, right: true }];
    d.newPage().text("Statement of account", 40, 14, 20).text("Statement period 15 December 2025 to 14 January 2026").gap(10);
    d.row(cols, ["Transaction Date", "Process Date", "Transaction Details", "Amount £"]);
    d.row(cols, ["Dec 18", "Dec 19", "AMAZON UK RETAIL", "23.99"]);
    d.row(cols, ["Dec 30", "Dec 30", "PAYMENT RECEIVED - THANK YOU", "500.00 CR"]);
    d.row(cols, ["Jan 02", "Jan 03", "TRAINLINE", "64.10"]);
    d.gap(30).text("Total new transactions 88.09", 300);

    const res = await convert(await d.bytes());
    expect(res.csv.split("\n")[0]).toBe("Date,Description,Amount (statement)");
    expect(importRows(res.csv, "credit_card")).toEqual([
      { date: "2025-12-18", desc: "AMAZON UK RETAIL", amount: -2399, balance: null },
      { date: "2025-12-30", desc: "PAYMENT RECEIVED - THANK YOU", amount: 50000, balance: null },
      { date: "2026-01-02", desc: "TRAINLINE", amount: -6410, balance: null },
    ]);
  });

  it("reads an HSBC-style statement: date printed once per day, amount on the last line of a wrapped entry", async () => {
    const d = await Doc.create();
    const cols: Col[] = [{ x: 40 }, { x: 100 }, { x: 400, right: true }, { x: 470, right: true }, { x: 545, right: true }];
    d.newPage().text("Your Statement", 40, 14, 24);
    d.row(cols, ["Date", "Payment type and details", "Paid out", "Paid in", "Balance"]);
    d.row(cols, ["7 Apr 26", "VIS SAINSBURYS", "12.40", null, null]);
    d.row(cols, [null, "CR ACME LTD", null, "300.00", "1,287.60"]);
    d.row(cols, ["8 Apr 26", "DD THAMES WATER", null, null, null]);
    d.row(cols, [null, "REF 123456789", "38.00", null, "1,249.60"]);
    const res = await convert(await d.bytes());
    expect(importRows(res.csv)).toEqual([
      { date: "2026-04-07", desc: "VIS SAINSBURYS", amount: -1240, balance: null },
      { date: "2026-04-07", desc: "CR ACME LTD", amount: 30000, balance: 128760 },
      { date: "2026-04-08", desc: "DD THAMES WATER REF 123456789", amount: -3800, balance: 124960 },
    ]);
  });

  it("falls back to balance-driven signs when there are no column headings", async () => {
    const d = await Doc.create();
    const cols: Col[] = [{ x: 40 }, { x: 110 }, { x: 470, right: true }, { x: 550, right: true }];
    d.newPage().text("Statement", 40, 14, 24);
    d.row(cols, ["10/04/2026", "GYM MEMBERSHIP", "30.00", "470.00"]);
    d.row(cols, ["11/04/2026", "REFUND", "5.00", "475.00"]);
    d.row(cols, ["12/04/2026", "COFFEE", "3.20", "471.80"]);
    const res = await convert(await d.bytes());
    expect(res.layout).toBe("fallback");
    const rows = importRows(res.csv);
    expect(rows.map((r) => r.amount)).toEqual([-3000, 500, -320]);
  });

  it("explains PDFs without text and password-protected PDFs", async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage();
    const empty = new Uint8Array(await pdf.save());
    await expect(convert(empty)).rejects.toThrow(/no selectable text/);
    await expect(extractPages(pdfjs as never, new TextEncoder().encode("not a pdf"))).rejects.toThrow(/couldn't be opened/);
    // Password handling maps pdf.js's PasswordException onto PdfPasswordError.
    const fake = { getDocument: () => ({ promise: Promise.reject(Object.assign(new Error("x"), { name: "PasswordException", code: 1 })), destroy: async () => {} }) };
    await expect(extractPages(fake as never, new Uint8Array())).rejects.toBeInstanceOf(PdfPasswordError);
  });

  it("parses statement dates and amounts", () => {
    expect(readDate("01 Apr 26", true)?.date).toEqual({ y: 2026, m: 4, d: 1 });
    expect(readDate("1st April 2026", true)?.date).toEqual({ y: 2026, m: 4, d: 1 });
    expect(readDate("Apr 3", true)?.date).toEqual({ y: null, m: 4, d: 3 });
    expect(readDate("03 Apr TESCO", false)).toEqual({ date: { y: null, m: 4, d: 3 }, rest: "TESCO" });
    expect(readDate("TESCO", false)).toBeNull();
    expect(readDate("31/13/2026", true)).toBeNull();
    expect(parseMoney("£1,234.56")).toEqual({ minor: 123456, suffix: null, explicitNegative: false });
    expect(parseMoney("−12.00")?.explicitNegative).toBe(true);
    expect(parseMoney("(12.00)")?.explicitNegative).toBe(true);
    expect(parseMoney("50.00 CR")?.suffix).toBe("CR");
    expect(parseMoney("12.50 OD")?.suffix).toBe("DR");
    expect(parseMoney("12.5")).toBeNull();
    expect(parseMoney("2026")).toBeNull();
  });
});
