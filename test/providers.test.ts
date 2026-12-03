import { describe, it, expect } from "vitest";
import { generateKeyPairSync, createPublicKey, verify } from "node:crypto";
import { MonzoAdapter, mapMonzoTxn } from "@/lib/providers/monzo";
import { FreeAgentAdapter } from "@/lib/providers/freeagent";
import { Trading212Adapter, mapT212Txn } from "@/lib/providers/trading212";
import { EnableBankingAdapter, enableBankingJwt, mapEbAccounts, mapEbTxn, pickBalance, validatePrivateKey } from "@/lib/providers/enablebanking";
import { NeedsReauthError, toMinor, ukDate, type FetchLike } from "@/lib/providers/types";
import { keyRows, syncStart } from "@/server/sync";

type Call = { url: string; init?: RequestInit };

/** Fake fetch: routes by "METHOD path-prefix"; records every call. */
function fakeFetch(routes: Record<string, (url: URL, init?: RequestInit) => { status?: number; body: unknown }>) {
  const calls: Call[] = [];
  const f: FetchLike = async (input, init) => {
    calls.push({ url: input, init });
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const match = Object.keys(routes)
      .filter((k) => {
        const [m, p] = k.split(" ");
        return m === method && `${url.origin}${url.pathname}`.startsWith(p);
      })
      .sort((a, b) => b.length - a.length)[0];
    if (!match) return new Response(JSON.stringify({ message: `no route ${method} ${input}` }), { status: 404 });
    const { status = 200, body } = routes[match](url, init);
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  };
  return { f, calls };
}

const header = (c: Call, name: string) => new Headers(c.init?.headers).get(name);

describe("helpers", () => {
  it("converts provider amounts to pence exactly", () => {
    expect(toMinor("12.34")).toBe(1234);
    expect(toMinor("-0.29")).toBe(-29);
    expect(toMinor("1000")).toBe(100000);
    expect(toMinor("1.005")).toBe(101);
    expect(toMinor(0.29)).toBe(29);
    expect(toMinor(-1234.5)).toBe(-123450);
    expect(() => toMinor("12,34")).toThrow();
  });
  it("uses UK dates", () => {
    expect(ukDate("2026-06-30T23:30:00Z")).toBe("2026-07-01"); // BST
    expect(ukDate("2026-12-31T23:30:00Z")).toBe("2026-12-31"); // GMT
  });
  it("picks a sync start date", () => {
    const base = { csvCompatibleIds: false, reviewStart: "2026-04-06", historyDays: 89, freshConsent: false, today: "2026-12-02" };
    expect(syncStart({ ...base, lastApi: "2026-11-30", lastFile: "2026-11-01" })).toBe("2026-11-16");
    expect(syncStart({ ...base, lastApi: null, lastFile: "2026-11-20" })).toBe("2026-11-21"); // never overlap a CSV
    expect(syncStart({ ...base, csvCompatibleIds: true, lastApi: null, lastFile: "2026-11-20" })).toBe("2026-11-06"); // Monzo IDs match CSV
    expect(syncStart({ ...base, lastApi: null, lastFile: null })).toBe("2026-09-04"); // clamped to 89 days
    expect(syncStart({ ...base, freshConsent: true, lastApi: null, lastFile: null })).toBe("2026-04-06");
  });
  it("keys rows: provider IDs win, identical rows without IDs get numbered", () => {
    const row = { postedOn: "2026-11-01", amountMinor: -300, currency: "GBP", description: "COFFEE", merchant: null, providerType: null, providerCategory: null, originalAmountMinor: null, originalCurrency: null, raw: {} };
    const keyed = keyRows([{ ...row, providerId: null }, { ...row, providerId: null }, { ...row, providerId: "tx_1" }]);
    expect(keyed[2].externalKey).toBe("id:tx_1");
    expect(keyed[0].externalKey).not.toBe(keyed[1].externalKey);
    expect(keyRows([{ ...row, providerId: null }])[0].externalKey).toBe(keyed[0].externalKey);
  });
});

describe("Monzo", () => {
  const txn = (over: object) => ({
    id: "tx_1", created: "2026-11-01T10:00:00Z", amount: -495, currency: "GBP", local_amount: -495, local_currency: "GBP",
    description: "PRET A MANGER", merchant: { name: "Pret A Manger" }, category: "eating_out", settled: "2026-11-02T00:00:00Z", scheme: "mastercard", ...over,
  });
  it("maps settled transactions and skips pending and declined ones", () => {
    expect(mapMonzoTxn(txn({}))).toMatchObject({ providerId: "tx_1", postedOn: "2026-11-01", amountMinor: -495, description: "Pret A Manger", providerType: "Card payment", providerCategory: "eating out" });
    expect(mapMonzoTxn(txn({ settled: "" }))).toBeNull();
    expect(mapMonzoTxn(txn({ decline_reason: "INSUFFICIENT_FUNDS" }))).toBeNull();
    expect(mapMonzoTxn(txn({ amount: -1000, local_amount: -1150, local_currency: "EUR" }))).toMatchObject({ originalAmountMinor: -1150, originalCurrency: "EUR" });
    expect(mapMonzoTxn(txn({ scheme: "uk_retail_pot", merchant: null, description: "pot_123" }))?.providerType).toBe("Pot transfer");
  });

  it("refreshes an expired token, lists accounts and pots, pages transactions", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => txn({ id: `tx_${i}`, created: `2026-11-01T10:${String(i % 60).padStart(2, "0")}:00Z` }));
    const { f, calls } = fakeFetch({
      "POST https://api.monzo.com/oauth2/token": () => ({ body: { access_token: "new", refresh_token: "r2", expires_in: 21600 } }),
      "GET https://api.monzo.com/accounts": () => ({ body: { accounts: [{ id: "acc_1", description: "x", type: "uk_retail", currency: "GBP", closed: false }, { id: "acc_old", type: "uk_retail", currency: "GBP", closed: true }] } }),
      "GET https://api.monzo.com/pots": () => ({ body: { pots: [{ id: "pot_1", name: "Holiday", balance: 50000, currency: "GBP", deleted: false }] } }),
      "GET https://api.monzo.com/balance": () => ({ body: { balance: 123456, currency: "GBP" } }),
      "GET https://api.monzo.com/transactions": (u) => ({ body: { transactions: u.searchParams.get("since")!.startsWith("tx_") ? [txn({ id: "tx_last" })] : page1 } }),
    });
    const a = new MonzoAdapter({ clientId: "c", clientSecret: "s", accessToken: "old", refreshToken: "r1", expiresAt: Date.now() - 1000 }, f);
    const accounts = await a.listAccounts();
    expect(accounts.map((x) => x.remoteId)).toEqual(["acc_1", "pot_1"]);
    expect(accounts[1].balanceOnly).toBe(true);
    expect(await a.balance(accounts[0])).toMatchObject({ balanceMinor: 123456 });
    expect(await a.balance(accounts[1])).toMatchObject({ balanceMinor: 50000 });
    const txns = await a.transactions(accounts[0], "2026-10-01");
    expect(txns).toHaveLength(101);
    expect(await a.transactions(accounts[1], "2026-10-01")).toEqual([]);
    expect(a.credentials()).toMatchObject({ accessToken: "new", refreshToken: "r2" });
    expect(calls.filter((c) => c.url.includes("oauth2/token"))).toHaveLength(1);
    expect(calls.every((c) => c.url.includes("oauth2") || header(c, "Authorization") === "Bearer new")).toBe(true);
    const second = calls.filter((c) => c.url.includes("/transactions")).at(-1)!;
    expect(new URL(second.url).searchParams.get("since")).toBe("tx_99");
  });

  it("asks for approval in the app on 403 and reconnection when refresh fails", async () => {
    const { f } = fakeFetch({ "GET https://api.monzo.com/accounts": () => ({ status: 403, body: { code: "forbidden.insufficient_permissions" } }) });
    await expect(new MonzoAdapter({ clientId: "c", clientSecret: "s", accessToken: "t", expiresAt: Date.now() + 3600_000 }, f).listAccounts()).rejects.toThrow(/allow access in the Monzo app/);
    const { f: f2 } = fakeFetch({ "POST https://api.monzo.com/oauth2/token": () => ({ status: 401, body: { error: "invalid_grant" } }) });
    await expect(new MonzoAdapter({ clientId: "c", clientSecret: "s", accessToken: "t", refreshToken: "r", expiresAt: 0 }, f2).listAccounts()).rejects.toBeInstanceOf(NeedsReauthError);
  });
});

describe("FreeAgent", () => {
  it("lists bank accounts and pages bank transactions", async () => {
    const tx = (i: number) => ({ url: `https://api.freeagent.com/v2/bank_transactions/${i}`, amount: i % 2 ? "-12.50" : "300.0", dated_on: "2026-11-03", description: `TX ${i}` });
    const { f, calls } = fakeFetch({
      "GET https://api.freeagent.com/v2/bank_accounts": () => ({ body: { bank_accounts: [{ url: "https://api.freeagent.com/v2/bank_accounts/9", type: "StandardBankAccount", name: "Mettle", currency: "GBP", current_balance: "4521.10" }] } }),
      "GET https://api.freeagent.com/v2/bank_transactions": (u) => ({ body: { bank_transactions: u.searchParams.get("page") === "1" ? Array.from({ length: 100 }, (_, i) => tx(i)) : [tx(100)] } }),
    });
    const a = new FreeAgentAdapter({ clientId: "c", clientSecret: "s", accessToken: "t", expiresAt: Date.now() + 3600_000 }, f);
    const [acc] = await a.listAccounts();
    expect(acc).toMatchObject({ remoteId: "9", suggestedProvider: "mettle", suggestedType: "current" });
    expect(await a.balance(acc)).toMatchObject({ balanceMinor: 452110, kind: "accounting" });
    const txns = await a.transactions(acc, "2026-10-01");
    expect(txns).toHaveLength(101);
    expect(txns[0]).toMatchObject({ providerId: "freeagent:0", amountMinor: 30000 });
    expect(txns[1].amountMinor).toBe(-1250);
    const q = new URL(calls.find((c) => c.url.includes("bank_transactions"))!.url).searchParams;
    expect(q.get("bank_account")).toBe("https://api.freeagent.com/v2/bank_accounts/9");
    expect(q.get("from_date")).toBe("2026-10-01");
  });
  it("refreshes with HTTP Basic client credentials", async () => {
    const { f, calls } = fakeFetch({
      "POST https://api.freeagent.com/v2/token_endpoint": () => ({ body: { access_token: "a2", expires_in: 3600 } }),
      "GET https://api.freeagent.com/v2/bank_accounts": () => ({ body: { bank_accounts: [] } }),
    });
    const a = new FreeAgentAdapter({ clientId: "id", clientSecret: "sec", accessToken: "a1", refreshToken: "r", expiresAt: 0 }, f);
    await a.listAccounts();
    expect(header(calls[0], "Authorization")).toBe(`Basic ${Buffer.from("id:sec").toString("base64")}`);
    expect(a.credentials()).toMatchObject({ accessToken: "a2", refreshToken: "r" });
  });
});

describe("Trading 212", () => {
  it("maps transaction signs", () => {
    const t = (type: string, amount: number) => mapT212Txn({ type, amount, currency: "GBP", dateTime: "2026-11-05T09:00:00Z", reference: "r1" });
    expect(t("DEPOSIT", 500).amountMinor).toBe(50000);
    expect(t("WITHDRAW", 200).amountMinor).toBe(-20000);
    expect(t("WITHDRAW", -200).amountMinor).toBe(-20000);
    expect(t("FEE", 1.5).amountMinor).toBe(-150);
    expect(t("INTEREST_ON_FREE_CASH", 0.42).amountMinor).toBe(42);
  });
  it("uses Basic auth, reads value, stops paging at the start date, retries on 429", async () => {
    let summaryCalls = 0;
    const { f, calls } = fakeFetch({
      "GET https://live.trading212.com/api/v0/equity/account/summary": () =>
        ++summaryCalls === 1 ? { status: 429, body: {} } : { body: { id: 42, currency: "GBP", totalValue: 15234.56, cash: { availableToTrade: 120.5 } } },
      "GET https://live.trading212.com/api/v0/equity/history/transactions": (u) =>
        u.searchParams.get("cursor")
          ? { body: { items: [{ type: "DEPOSIT", amount: 100, currency: "GBP", dateTime: "2026-09-01T09:00:00Z", reference: "old" }], nextPagePath: "/api/v0/equity/history/transactions?cursor=2" } }
          : { body: { items: [{ type: "DEPOSIT", amount: 500, currency: "GBP", dateTime: "2026-11-20T09:00:00Z", reference: "d1" }], nextPagePath: "/api/v0/equity/history/transactions?cursor=1&limit=50" } },
      "GET https://live.trading212.com/api/v0/equity/history/dividends": () => ({
        body: { items: [{ amount: 3.21, currency: "USD", paidOn: "2026-11-15T00:00:00Z", reference: "v1", ticker: "AAPL_US_EQ", instrument: { name: "Apple" } }], nextPagePath: null },
      }),
    });
    const a = new Trading212Adapter({ apiKey: "k", apiSecret: "s", kind: "isa" }, f, async () => {});
    const [acc] = await a.listAccounts();
    expect(acc).toMatchObject({ remoteId: "42", suggestedType: "isa" });
    expect(await a.balance()).toMatchObject({ balanceMinor: 1523456, availableMinor: 12050, kind: "valuation" });
    const txns = await a.transactions(acc, "2026-10-01");
    expect(txns.map((t) => [t.providerId, t.amountMinor, t.currency])).toEqual([
      ["t212:tx:d1", 50000, "GBP"],
      ["t212:div:v1", 321, "GBP"],
    ]);
    expect(header(calls[0], "Authorization")).toBe(`Basic ${Buffer.from("k:s").toString("base64")}`);
    expect(calls.filter((c) => c.url.includes("cursor=2"))).toHaveLength(0); // stopped once older items appeared
  });
  it("reports a rejected key clearly", async () => {
    const { f } = fakeFetch({ "GET https://live.trading212.com/api/v0/equity/account/summary": () => ({ status: 401, body: {} }) });
    await expect(new Trading212Adapter({ apiKey: "k", apiSecret: "s", kind: "invest" }, f).listAccounts()).rejects.toThrow(/rejected the API key/);
  });
});

describe("Enable Banking", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const app = { applicationId: "11111111-2222-3333-4444-555555555555", privateKeyPem: pem };

  it("signs a valid RS256 JWT", () => {
    const jwt = enableBankingJwt(app, 1_800_000_000);
    const [h, p, s] = jwt.split(".");
    expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({ typ: "JWT", alg: "RS256", kid: app.applicationId });
    expect(JSON.parse(Buffer.from(p, "base64url").toString())).toEqual({ iss: "enablebanking.com", aud: "api.enablebanking.com", iat: 1_800_000_000, exp: 1_800_003_600 });
    expect(verify("RSA-SHA256", Buffer.from(`${h}.${p}`), createPublicKey(privateKey), Buffer.from(s, "base64url"))).toBe(true);
    expect(validatePrivateKey(pem)).toBeNull();
    expect(validatePrivateKey("nope")).toMatch(/PEM/);
  });

  it("maps accounts, balances and transactions", () => {
    const accs = mapEbAccounts(
      [
        { uid: "u1", identification_hash: "h1", name: "Classic", currency: "GBP", cash_account_type: "CACC", account_id: { other: { identification: "30000012345678" } } },
        { uid: "u2", name: "Platinum Cashback", currency: "GBP", cash_account_type: "CARD" },
      ],
      "American Express",
    );
    expect(accs[0]).toMatchObject({ remoteId: "h1", apiId: "u1", suggestedType: "current", suggestedProvider: "amex", name: "American Express Classic …5678" });
    expect(accs[1]).toMatchObject({ remoteId: "u2", suggestedType: "credit_card" });

    expect(pickBalance([{ balance_type: "ITAV", balance_amount: { amount: "900.00", currency: "GBP" } }, { balance_type: "CLBD", balance_amount: { amount: "1000.00", currency: "GBP" } }], false)).toMatchObject({ balanceMinor: 100000, availableMinor: 90000 });
    expect(pickBalance([{ balance_type: "CLBD", balance_amount: { amount: "450.00", currency: "GBP" } }], true)?.balanceMinor).toBe(-45000);
    expect(pickBalance([{ balance_type: "CLBD", balance_amount: { amount: "450.00", currency: "GBP" }, credit_debit_indicator: "DBIT" }], false)?.balanceMinor).toBe(-45000);

    const base = { transaction_amount: { amount: "45.20", currency: "GBP" }, booking_date: "2026-11-02", status: "BOOK" };
    expect(mapEbTxn({ ...base, credit_debit_indicator: "DBIT", remittance_information: ["TESCO STORES 2041"], creditor: { name: "TESCO" }, entry_reference: "e1" })).toMatchObject({
      providerId: "eb:e1", amountMinor: -4520, description: "TESCO STORES 2041", merchant: "TESCO", postedOn: "2026-11-02",
    });
    expect(mapEbTxn({ ...base, credit_debit_indicator: "CRDT", debtor: { name: "OMS DIGITAL LTD" } })).toMatchObject({ providerId: null, amountMinor: 4520, description: "OMS DIGITAL LTD" });
    expect(mapEbTxn({ ...base, status: "PDNG" })).toBeNull();
  });

  it("follows continuation keys and asks to reconnect when the consent is gone", async () => {
    const { f, calls } = fakeFetch({
      "GET https://api.enablebanking.com/accounts/u1/balances": () => ({ body: { balances: [{ balance_type: "CLBD", balance_amount: { amount: "10.00", currency: "GBP" } }] } }),
      "GET https://api.enablebanking.com/accounts/u1/transactions": (u) => ({
        body: u.searchParams.get("continuation_key")
          ? { transactions: [{ transaction_amount: { amount: "1.00", currency: "GBP" }, credit_debit_indicator: "DBIT", booking_date: "2026-11-01", status: "BOOK", remittance_information: ["A"] }] }
          : { transactions: [{ transaction_amount: { amount: "2.00", currency: "GBP" }, credit_debit_indicator: "DBIT", booking_date: "2026-11-05", status: "BOOK", remittance_information: ["B"] }], continuation_key: "next" },
      }),
      "GET https://api.enablebanking.com/accounts/u9": () => ({ status: 401, body: { message: "Session expired" } }),
    });
    const session = { sessionId: "s1", validUntil: new Date(Date.now() + 86400_000).toISOString(), aspspName: "Lloyds", psuType: "personal" as const };
    const acc = { remoteId: "h1", apiId: "u1", name: "Lloyds", currency: "GBP", suggestedType: "current" as const, suggestedProvider: "lloyds" };
    const a = new EnableBankingAdapter(app, session, [acc], f);
    expect((await a.balance(acc, false))?.balanceMinor).toBe(1000);
    const txns = await a.transactions(acc, "2026-10-01");
    expect(txns.map((t) => t.description)).toEqual(["A", "B"]); // sorted oldest first
    expect(header(calls[0], "Authorization")).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    await expect(a.balance({ ...acc, apiId: "u9" }, false)).rejects.toBeInstanceOf(NeedsReauthError);
    const expired = new EnableBankingAdapter(app, { ...session, validUntil: "2020-01-01T00:00:00Z" }, [acc], f);
    await expect(expired.balance(acc, false)).rejects.toThrow(/consent has expired/);
  });
});
