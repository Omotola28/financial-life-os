import { describe, it, expect, beforeAll } from "vitest";
import { parseMinor, formatMinor, sumSameCurrency } from "@/lib/money";
import { encrypt, decrypt } from "@/lib/crypto";
import { hashPassword, verifyPassword } from "@/lib/auth/password";
import { newTotpSecret, verifyTotp, currentTotp, totpStep, acceptsStep } from "@/lib/auth/totp";
import { applyMapping, parseDate } from "@/lib/csv/parse";
import { detectPreset } from "@/lib/csv/mapping";
import { classify } from "@/lib/classify/classify";
import { suggestTransfers } from "@/lib/classify/transfers";
import { summariseNetWorth, type AccountWithBalance } from "@/lib/metrics/networth";
import { cashFlow, type EffectiveTxn } from "@/lib/metrics/cashflow";
import { LLOYDS_CSV, AMEX_CSV, MONZO_CSV } from "./fixtures";

beforeAll(() => {
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
});

describe("money", () => {
  it("parses common formats exactly, without floats", () => {
    expect(parseMinor("1,234.56")).toBe(123456);
    expect(parseMinor("-12.3")).toBe(-1230);
    expect(parseMinor("(45.00)")).toBe(-4500);
    expect(parseMinor("£1,000")).toBe(100000);
    expect(parseMinor("0.1")).toBe(10);
    expect(parseMinor("0.29")).toBe(29); // 0.29*100 = 28.999… in floats
    expect(parseMinor("12.50 DR")).toBe(-1250);
    expect(parseMinor("")).toBeNull();
    expect(() => parseMinor("12.345")).toThrow();
    expect(() => parseMinor("abc")).toThrow();
  });
  it("formats and refuses mixed currencies", () => {
    expect(formatMinor(-123456)).toBe("−£1,234.56");
    expect(formatMinor(null)).toBe("Unknown");
    expect(() =>
      sumSameCurrency([
        { amountMinor: 1, currency: "GBP" },
        { amountMinor: 1, currency: "USD" },
      ]),
    ).toThrow(/mixed currencies/);
  });
});

describe("security primitives", () => {
  it("encrypts with authentication", () => {
    const c = encrypt('{"refresh_token":"abc"}');
    expect(c).not.toContain("abc");
    expect(decrypt(c)).toBe('{"refresh_token":"abc"}');
    const parts = c.split(":");
    parts[3] = Buffer.from("tampered").toString("base64");
    expect(() => decrypt(parts.join(":"))).toThrow();
  });
  it("hashes and verifies passwords", async () => {
    const h = await hashPassword("correct horse battery staple");
    expect(await verifyPassword("correct horse battery staple", h)).toBe(true);
    expect(await verifyPassword("wrong password!!", h)).toBe(false);
    await expect(hashPassword("short")).rejects.toThrow();
  });
  it("verifies TOTP within one step only", () => {
    const s = newTotpSecret();
    const now = Date.now();
    expect(verifyTotp(s, currentTotp(s, now), now)).toBe(true);
    expect(verifyTotp(s, currentTotp(s, now - 30_000), now)).toBe(true);
    expect(verifyTotp(s, currentTotp(s, now - 120_000), now)).toBe(false);
    expect(verifyTotp(s, "12345", now)).toBe(false);
  });
  it("never accepts the same TOTP code twice (RFC 6238 §5.2)", () => {
    const s = newTotpSecret();
    const t0 = 1_800_000_000_000;
    // The same code stays valid for up to 90 seconds, so value checks alone allow a replay.
    const code = currentTotp(s, t0);
    expect(verifyTotp(s, code, t0) && verifyTotp(s, code, t0 + 29_000)).toBe(true);
    expect(totpStep(s, code, t0)).toBe(totpStep(s, code, t0 + 29_000));

    // Model of the login gate: replay a stream of logins with codes from nearby steps, in any order.
    let seed = 42;
    const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) % n);
    for (let run = 0; run < 2000; run++) {
      let last: number | null = null;
      const used = new Set<number>();
      let at = t0 + rand(1000) * 1000;
      for (let i = 0; i < 12; i++) {
        at += rand(3) * 10_000;
        const c = currentTotp(s, at + (rand(5) - 2) * 30_000);
        const step = totpStep(s, c, at);
        if (acceptsStep(last, step)) {
          expect(used.has(step!)).toBe(false); // safety: each step logs in at most once
          used.add(step!);
          last = step;
        } else if (step !== null && (last === null || step > last)) {
          throw new Error("a fresh, valid code was refused"); // liveness: newer valid codes still work
        }
      }
    }
  });
});

describe("CSV import", () => {
  it("rejects impossible dates", () => {
    expect(() => parseDate("31/02/2026", "DD/MM/YYYY")).toThrow(/does not exist/);
    expect(parseDate("06/04/2026", "DD/MM/YYYY")).toBe("2026-04-06");
  });
  it("detects presets from headers", () => {
    expect(detectPreset(["Transaction Date", "Transaction Type", "Sort Code", "Account Number", "Transaction Description", "Debit Amount", "Credit Amount", "Balance"])?.id).toBe("lloyds");
    expect(detectPreset(["Date", "Description", "Amount"])?.id).toBe("amex");
    expect(detectPreset(["Transaction ID", "Date", "Time", "Type", "Name", "Emoji", "Category", "Amount", "Currency"])?.id).toBe("monzo");
    expect(detectPreset(["foo", "bar"])).toBeNull();
  });
  it("reads Lloyds split debit/credit columns", () => {
    const p = detectPreset(["Transaction Date", "Transaction Type", "Sort Code", "Account Number", "Transaction Description", "Debit Amount", "Credit Amount", "Balance"])!;
    const r = applyMapping(LLOYDS_CSV, p.mapping, "GBP");
    expect(r.errors).toEqual([]);
    expect(r.rows.map((x) => x.amountMinor)).toEqual([-4210, 250000, -32000, -350]);
    expect(r.periodFrom).toBe("2026-04-06");
    expect(r.periodTo).toBe("2026-04-10");
    expect(new Set(r.rows.map((x) => x.externalKey)).size).toBe(4);
  });
  it("flips Amex signs so purchases are money out", () => {
    const p = detectPreset(["Date", "Description", "Amount"])!;
    const r = applyMapping(AMEX_CSV, p.mapping, "GBP");
    expect(r.rows.map((x) => x.amountMinor)).toEqual([-1599, 32000, -4500, 1599]);
  });
  it("uses Monzo transaction IDs as keys and keeps foreign amounts", () => {
    const p = detectPreset(["Transaction ID", "Date", "Time", "Type", "Name", "Emoji", "Category", "Amount", "Currency", "Local amount", "Local currency"])!;
    const r = applyMapping(MONZO_CSV, p.mapping, "GBP");
    expect(r.errors).toEqual([]);
    expect(r.rows[0].externalKey).toBe("id:tx_0001");
    const fx = r.rows.find((x) => x.originalCurrency === "EUR")!;
    expect(fx.amountMinor).toBe(-860);
    expect(fx.originalAmountMinor).toBe(-1000);
  });
  it("keeps genuinely identical rows distinct and stable across re-reads", () => {
    const csv = "Date,Description,Amount\n01/05/2026,COFFEE,3.00\n01/05/2026,COFFEE,3.00\n";
    const p = detectPreset(["Date", "Description", "Amount"])!;
    const a = applyMapping(csv, p.mapping, "GBP");
    const b = applyMapping(csv, p.mapping, "GBP");
    expect(a.rows[0].externalKey).not.toBe(a.rows[1].externalKey);
    expect(a.rows.map((x) => x.externalKey)).toEqual(b.rows.map((x) => x.externalKey));
  });
  it("reports bad rows instead of guessing", () => {
    const csv = "Date,Description,Amount\n32/05/2026,X,3.00\n01/05/2026,,3.00\n01/05/2026,Y,abc\n";
    const p = detectPreset(["Date", "Description", "Amount"])!;
    const r = applyMapping(csv, p.mapping, "GBP");
    expect(r.rows).toHaveLength(0);
    expect(r.errors.map((e) => e.line)).toEqual([2, 3, 4]);
  });
});

describe("classification", () => {
  const base = { accountId: "a1", entityKind: "personal" as const, merchant: null, providerType: null, providerCategory: null };
  it("treats card repayments as transfers on both sides", () => {
    expect(classify({ ...base, accountType: "credit_card", amountMinor: 32000, description: "PAYMENT RECEIVED - THANK YOU" }, []).kind).toBe("transfer");
    expect(classify({ ...base, accountType: "current", amountMinor: -32000, description: "AMERICAN EXPRESS DD" }, []).kind).toBe("transfer");
  });
  it("treats a non-repayment card credit as a refund", () => {
    expect(classify({ ...base, accountType: "credit_card", amountMinor: 1599, description: "NETFLIX REFUND" }, []).kind).toBe("refund");
  });
  it("flags OMS Digital payments for classification", () => {
    const r = classify({ ...base, accountType: "current", amountMinor: 250000, description: "OMS DIGITAL LTD SALARY" }, []);
    expect(r.kind).toBe("company_personal");
    expect(r.confidence).toBe("low");
  });
  it("lets user rules win", () => {
    const r = classify({ ...base, accountType: "current", amountMinor: -1000, description: "TESCO STORES" }, [
      { id: "r", pattern: "tesco", accountId: null, kind: "spending", categoryId: "cat-groceries", priority: 1 },
    ]);
    expect(r).toMatchObject({ kind: "spending", categoryId: "cat-groceries", confidence: "high" });
  });
  it("recognises Monzo pot transfers", () => {
    expect(classify({ ...base, accountType: "current", amountMinor: -5000, description: "Savings", providerType: "Pot transfer" }, []).kind).toBe("transfer");
  });
});

describe("transfer detection", () => {
  it("pairs opposite amounts across accounts within the window, each once", () => {
    const s = suggestTransfers([
      { id: "o1", accountId: "lloyds", postedOn: "2026-05-01", amountMinor: -32000, currency: "GBP" },
      { id: "i1", accountId: "amex", postedOn: "2026-05-02", amountMinor: 32000, currency: "GBP" },
      { id: "i2", accountId: "monzo", postedOn: "2026-05-20", amountMinor: 32000, currency: "GBP" }, // too late
      { id: "o2", accountId: "lloyds", postedOn: "2026-05-01", amountMinor: -500, currency: "GBP" },
      { id: "i3", accountId: "lloyds", postedOn: "2026-05-01", amountMinor: 500, currency: "GBP" }, // same account
      { id: "o3", accountId: "monzo", postedOn: "2026-05-01", amountMinor: -1000, currency: "EUR" },
      { id: "i4", accountId: "lloyds", postedOn: "2026-05-01", amountMinor: 1000, currency: "GBP" }, // other currency
    ]);
    expect(s).toEqual([{ outId: "o1", inId: "i1", dayGap: 1 }]);
  });
});

describe("net worth", () => {
  const now = new Date("2026-12-01T12:00:00Z");
  const acc = (p: Partial<AccountWithBalance> & { id: string }, bal: number | null, asOf = "2026-11-30"): AccountWithBalance => ({
    name: p.id,
    provider: "x",
    type: "current",
    entityKind: "personal",
    currency: "GBP",
    accessible: true,
    includeInNetWorth: true,
    latest: bal === null ? null : { balanceMinor: bal, asOf: new Date(asOf), currency: "GBP", kind: "bank", source: "manual" },
    ...p,
  });
  it("separates personal, pension, debt and company; unknowns are not zero", () => {
    const s = summariseNetWorth(
      [
        acc({ id: "lloyds" }, 100000),
        acc({ id: "monzo" }, null),
        acc({ id: "amex", type: "credit_card", accessible: false }, -40000),
        acc({ id: "isa", type: "isa", accessible: false }, 500000),
        acc({ id: "pension", type: "pension", accessible: false }, 900000, "2026-06-01"),
        acc({ id: "mettle", entityKind: "company" }, 2000000),
        acc({ id: "cot", entityKind: "company", type: "credit_card" }, -150000),
      ],
      now,
    );
    expect(s.netWorth.totals.GBP).toBe(100000 - 40000 + 500000 + 900000);
    expect(s.netWorth.unknownAccountIds).toEqual(["monzo"]);
    expect(s.accessibleCash.totals.GBP).toBe(100000);
    expect(s.pension.staleAccountIds).toEqual(["pension"]);
    expect(s.debt.totals.GBP).toBe(-40000);
    expect(s.company.cash.totals.GBP).toBe(2000000);
    expect(s.company.liabilities.totals.GBP).toBe(-150000);
    expect(s.netWorth.accountIds).not.toContain("mettle");
  });
  it("keeps currencies apart", () => {
    const s = summariseNetWorth(
      [
        acc({ id: "a" }, 100),
        { ...acc({ id: "b", currency: "USD" }, 100), latest: { balanceMinor: 100, asOf: now, currency: "USD", kind: "bank", source: "manual" } },
      ],
      now,
    );
    expect(s.netWorth.totals).toEqual({ GBP: 100, USD: 100 });
  });
});

describe("cash flow", () => {
  const t = (amountMinor: number, kind: EffectiveTxn["kind"], categoryGroup: string | null = null, cls: string | null = null): EffectiveTxn => ({
    id: Math.random().toString(),
    postedOn: "2026-05-01",
    amountMinor,
    currency: "GBP",
    kind,
    categoryGroup,
    companyPersonalClass: cls,
  });
  it("counts card purchases once and ignores the repayment", () => {
    const cf = cashFlow(
      [
        t(-4500, "spending", "discretionary"), // Amex purchase
        t(-4500, "transfer"), // Lloyds → Amex repayment
        t(4500, "transfer"), // Amex payment received
        t(-20000, "spending", "essential"),
        t(1599, "refund", "discretionary"),
        t(300000, "company_personal", null, "salary"),
        t(50000, "company_personal", null, "expense_reimbursement"),
        t(100000, "company_personal", null, "directors_loan_to_me"),
        t(10000, "company_personal"), // unclassified
        t(-50000, "investment_contribution"),
        t(-1200, "interest"),
      ],
      "GBP",
    );
    expect(cf.spending).toBe(4500 + 20000 - 1599 + 1200);
    expect(cf.discretionary).toBe(4500 - 1599);
    expect(cf.essentials).toBe(20000 + 1200);
    expect(cf.income).toBe(300000);
    expect(cf.reimbursed).toBe(50000);
    expect(cf.directorsLoanNet).toBe(100000);
    expect(cf.invested).toBe(50000);
    expect(cf.needsClassification).toBe(1);
    expect(cf.excludedTransfers).toBe(2);
    expect(cf.net).toBe(300000 - (4500 + 20000 - 1599 + 1200));
  });
});
