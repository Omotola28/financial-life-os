import { createPrivateKey, sign } from "node:crypto";
import { NeedsReauthError, ProviderError, requestJson, toMinor, type Adapter, type FetchLike, type RemoteAccount, type RemoteBalance, type RemoteTxn, type SuggestedType } from "./types";

/**
 * Enable Banking (open banking aggregator). Free for individual, non-commercial use via a
 * "restricted" production application that can only read accounts you link yourself.
 * Docs: https://enablebanking.com/docs/api/reference/
 *
 * Auth: every request carries a JWT signed (RS256) with the application's private key,
 * kid = application ID. Each bank connection is a "session" with a consent that expires
 * (UK banks: typically 90 days), after which the user re-authorises.
 */
const API = "https://api.enablebanking.com";

export type EnableBankingApp = { applicationId: string; privateKeyPem: string };
export type EnableBankingSession = { sessionId: string; validUntil: string; aspspName: string; psuType: "personal" | "business" };

export type Aspsp = { name: string; country: string; psu_types?: string[]; maximum_consent_validity?: number };

type EbAccount = {
  uid: string;
  identification_hash?: string;
  name?: string;
  details?: string;
  product?: string;
  currency?: string;
  cash_account_type?: string;
  account_id?: { iban?: string; other?: { identification?: string } };
};
type EbAmount = { amount: string; currency: string };
type EbBalance = { balance_amount: EbAmount; balance_type: string; credit_debit_indicator?: string; reference_date?: string; last_change_date_time?: string };
export type EbTxn = {
  entry_reference?: string | null;
  transaction_id?: string | null;
  transaction_amount: EbAmount;
  credit_debit_indicator?: "CRDT" | "DBIT";
  status?: string;
  booking_date?: string | null;
  value_date?: string | null;
  transaction_date?: string | null;
  remittance_information?: string[] | null;
  creditor?: { name?: string } | null;
  debtor?: { name?: string } | null;
  bank_transaction_code?: { description?: string | null; code?: string | null } | null;
  merchant_category_code?: string | null;
  balance_after_transaction?: EbAmount | null;
};

function b64url(input: Buffer | string) {
  return Buffer.from(input).toString("base64url");
}

/** RS256 JWT for the Enable Banking API (max lifetime 24 h; we use 1 h). */
export function enableBankingJwt(app: EnableBankingApp, nowSeconds = Math.floor(Date.now() / 1000)) {
  const header = b64url(JSON.stringify({ typ: "JWT", alg: "RS256", kid: app.applicationId }));
  const payload = b64url(JSON.stringify({ iss: "enablebanking.com", aud: "api.enablebanking.com", iat: nowSeconds, exp: nowSeconds + 3600 }));
  const key = createPrivateKey(app.privateKeyPem);
  const signature = sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), key);
  return `${header}.${payload}.${b64url(signature)}`;
}

/** Check a pasted key before saving it. */
export function validatePrivateKey(pem: string) {
  try {
    const k = createPrivateKey(pem);
    if (k.asymmetricKeyType !== "rsa") return "The key must be an RSA private key.";
    return null;
  } catch {
    return "That doesn't look like a PEM private key (it should start with -----BEGIN PRIVATE KEY-----).";
  }
}

export class EnableBankingClient {
  constructor(
    private readonly app: EnableBankingApp,
    private readonly fetchImpl: FetchLike,
  ) {}

  async request<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<T> {
    return requestJson<T>(
      this.fetchImpl,
      `${API}${path}`,
      {
        method,
        headers: { Authorization: `Bearer ${enableBankingJwt(this.app)}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      },
      "Enable Banking",
    );
  }

  async listBanks(country = "GB"): Promise<Aspsp[]> {
    const { aspsps } = await this.request<{ aspsps: Aspsp[] }>("GET", `/aspsps?country=${country}`);
    return aspsps;
  }

  /** Start bank authorisation; returns the URL to send the user to. */
  async startAuth(opts: { aspsp: Aspsp; psuType: "personal" | "business"; redirectUrl: string; state: string }) {
    const maxSeconds = opts.aspsp.maximum_consent_validity ?? 90 * 86400;
    const validUntil = new Date(Date.now() + Math.min(maxSeconds, 180 * 86400) * 1000 - 60_000);
    const res = await this.request<{ url: string }>("POST", "/auth", {
      access: { valid_until: validUntil.toISOString() },
      aspsp: { name: opts.aspsp.name, country: opts.aspsp.country },
      state: opts.state,
      redirect_url: opts.redirectUrl,
      psu_type: opts.psuType,
    });
    return res.url;
  }

  async createSession(code: string) {
    return this.request<{ session_id: string; accounts: EbAccount[]; access?: { valid_until?: string }; aspsp?: { name: string } }>("POST", "/sessions", { code });
  }

  async deleteSession(sessionId: string) {
    await this.request("DELETE", `/sessions/${encodeURIComponent(sessionId)}`).catch(() => undefined);
  }
}

const BANK_PROVIDER: [RegExp, string][] = [
  [/lloyds/i, "lloyds"],
  [/american express|amex/i, "amex"],
  [/mettle/i, "mettle"],
  [/monzo/i, "monzo"],
  [/capital on tap/i, "capital_on_tap"],
];

export function suggestedProviderFor(aspspName: string) {
  return BANK_PROVIDER.find(([re]) => re.test(aspspName))?.[1] ?? "other";
}

/** Accounts from a new session → RemoteAccount, keyed by identification_hash so they survive reconnects. */
export function mapEbAccounts(accounts: EbAccount[], aspspName: string): RemoteAccount[] {
  return accounts.map((a) => {
    // The bank's own account type wins; guess from names only when it's missing.
    const t = a.cash_account_type;
    const isCard = t ? t === "CARD" : /card|amex|american express/i.test(`${a.product ?? ""} ${aspspName}`);
    const isSavings = t === "SVGS";
    const suggestedType: SuggestedType = isCard ? "credit_card" : isSavings ? "savings" : "current";
    const tail = a.account_id?.iban?.slice(-4) ?? a.account_id?.other?.identification?.slice(-4);
    return {
      remoteId: a.identification_hash ?? a.uid,
      apiId: a.uid,
      name: [aspspName, a.name ?? a.product ?? a.details ?? "account", tail ? `…${tail}` : null].filter(Boolean).join(" "),
      currency: a.currency ?? "GBP",
      suggestedType,
      suggestedProvider: suggestedProviderFor(aspspName),
    };
  });
}

const BOOKED = ["CLBD", "ITBD", "XPCD", "OPBD", "PRCD", "INFO", "OTHR"];
const AVAILABLE = ["ITAV", "CLAV", "FWAV"];

export function pickBalance(balances: EbBalance[], isLiability: boolean): RemoteBalance | null {
  const byType = (types: string[]) => types.map((t) => balances.find((b) => b.balance_type === t)).find(Boolean) ?? null;
  const booked = byType(BOOKED) ?? balances[0];
  if (!booked) return null;
  const signed = (b: EbBalance) => {
    let v = toMinor(b.balance_amount.amount);
    if (b.credit_debit_indicator === "DBIT") v = -Math.abs(v);
    else if (b.credit_debit_indicator === "CRDT") v = Math.abs(v);
    // Card balances are reported as the amount owed; store debt negative.
    else if (isLiability) v = -Math.abs(v);
    return v;
  };
  const avail = byType(AVAILABLE);
  const when = booked.last_change_date_time ?? booked.reference_date;
  return {
    balanceMinor: signed(booked),
    availableMinor: avail && !isLiability ? signed(avail) : null,
    currency: booked.balance_amount.currency,
    asOf: when ? new Date(when) : new Date(),
    kind: "bank",
  };
}

export function mapEbTxn(t: EbTxn): RemoteTxn | null {
  if (t.status && t.status !== "BOOK") return null; // pending: picked up once booked
  const postedOn = t.booking_date ?? t.value_date ?? t.transaction_date;
  if (!postedOn) return null;
  const raw = toMinor(t.transaction_amount.amount);
  const amountMinor = t.credit_debit_indicator === "DBIT" ? -Math.abs(raw) : t.credit_debit_indicator === "CRDT" ? Math.abs(raw) : raw;
  const counterparty = amountMinor < 0 ? t.creditor?.name : t.debtor?.name;
  const remittance = (t.remittance_information ?? []).join(" ").replace(/\s+/g, " ").trim();
  const description = remittance || counterparty || t.bank_transaction_code?.description || "Bank transaction";
  const id = t.entry_reference || t.transaction_id;
  return {
    providerId: id ? `eb:${id}` : null,
    postedOn: postedOn.slice(0, 10),
    amountMinor,
    currency: t.transaction_amount.currency,
    description,
    merchant: counterparty ?? null,
    providerType: t.bank_transaction_code?.description ?? t.bank_transaction_code?.code ?? null,
    providerCategory: null,
    originalAmountMinor: null,
    originalCurrency: null,
    raw: { ...t },
  };
}

export class EnableBankingAdapter implements Adapter {
  readonly csvCompatibleIds = false; // many UK banks send no transaction ID; keys are content hashes
  readonly historyDays = 89;
  private client: EnableBankingClient;
  constructor(
    app: EnableBankingApp,
    private readonly session: EnableBankingSession,
    private readonly accounts: RemoteAccount[],
    fetchImpl: FetchLike,
  ) {
    this.client = new EnableBankingClient(app, fetchImpl);
  }

  credentials() {
    return this.session;
  }

  private async get<T>(path: string): Promise<T> {
    if (new Date(this.session.validUntil).getTime() < Date.now())
      throw new NeedsReauthError(`Your ${this.session.aspspName} consent has expired. Reconnect to keep syncing.`);
    try {
      return await this.client.request<T>("GET", path);
    } catch (e) {
      if (e instanceof ProviderError && (e.status === 401 || e.status === 403 || e.status === 410 || e.status === 422 && /session|consent|expired/i.test(e.message)))
        throw new NeedsReauthError(`${this.session.aspspName} access has expired or was revoked. Reconnect it.`);
      throw e;
    }
  }

  async listAccounts() {
    return this.accounts;
  }

  async balance(account: RemoteAccount, isLiability: boolean) {
    const { balances } = await this.get<{ balances: EbBalance[] }>(`/accounts/${encodeURIComponent(account.apiId!)}/balances`);
    return pickBalance(balances, isLiability);
  }

  async transactions(account: RemoteAccount, since: string): Promise<RemoteTxn[]> {
    const out: RemoteTxn[] = [];
    let continuation: string | undefined;
    for (let page = 0; page < 200; page++) {
      const q = new URLSearchParams({ date_from: since });
      if (continuation) q.set("continuation_key", continuation);
      const res = await this.get<{ transactions: EbTxn[]; continuation_key?: string | null }>(`/accounts/${encodeURIComponent(account.apiId!)}/transactions?${q}`);
      for (const t of res.transactions) {
        const m = mapEbTxn(t);
        if (m) out.push(m);
      }
      if (!res.continuation_key) break;
      continuation = res.continuation_key;
    }
    // Some banks list newest first; key occurrence numbering needs a stable order.
    return out.sort((a, b) => a.postedOn.localeCompare(b.postedOn));
  }
}
