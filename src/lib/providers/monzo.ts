import { NeedsReauthError, ProviderError, requestJson, ukDate, type Adapter, type FetchLike, type RemoteAccount, type RemoteBalance, type RemoteTxn } from "./types";

/**
 * Monzo Developer API (free; only the developer's own account).
 * Docs: https://docs.monzo.com — OAuth 2.0, then the user approves access in the Monzo app.
 * Full history is only available in the 5 minutes after approval; after that, 90 days.
 */
export const MONZO_AUTH_URL = "https://auth.monzo.com/";
const API = "https://api.monzo.com";

export type MonzoCredentials = {
  clientId: string;
  clientSecret: string;
  accessToken?: string;
  refreshToken?: string;
  /** epoch ms */
  expiresAt?: number;
};

type TokenResponse = { access_token: string; refresh_token?: string; expires_in: number };

export function monzoAuthorizeUrl(clientId: string, redirectUri: string, state: string) {
  const u = new URL(MONZO_AUTH_URL);
  u.searchParams.set("client_id", clientId);
  u.searchParams.set("redirect_uri", redirectUri);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("state", state);
  return u.toString();
}

export async function monzoExchangeCode(fetchImpl: FetchLike, creds: MonzoCredentials, code: string, redirectUri: string): Promise<MonzoCredentials> {
  const t = await requestJson<TokenResponse>(
    fetchImpl,
    `${API}/oauth2/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", client_id: creds.clientId, client_secret: creds.clientSecret, redirect_uri: redirectUri, code }),
    },
    "Monzo",
  );
  return { ...creds, accessToken: t.access_token, refreshToken: t.refresh_token, expiresAt: Date.now() + t.expires_in * 1000 };
}

type MonzoAccount = { id: string; description: string; type: string; currency: string; closed: boolean; owners?: { preferred_name?: string }[] };
type MonzoPot = { id: string; name: string; balance: number; currency: string; deleted: boolean };
type MonzoTxn = {
  id: string;
  created: string;
  amount: number;
  currency: string;
  local_amount: number;
  local_currency: string;
  description: string;
  merchant: { name?: string } | string | null;
  category: string;
  settled: string;
  decline_reason?: string;
  scheme?: string;
  counterparty?: { name?: string };
  notes?: string;
};

const SCHEME_TYPE: Record<string, string> = {
  uk_retail_pot: "Pot transfer",
  mastercard: "Card payment",
  payport_faster_payments: "Faster payment",
  bacs: "Direct Debit",
  p2p_payment: "Monzo-to-Monzo",
};

const ACCOUNT_TYPES: Record<string, string> = { uk_retail: "Current account", uk_retail_joint: "Joint account", uk_business: "Business account" };

export function mapMonzoTxn(t: MonzoTxn): RemoteTxn | null {
  if (t.decline_reason) return null; // declined: no money moved
  if (!t.settled) return null; // pending: amount can still change; picked up once settled
  const merchant = typeof t.merchant === "object" && t.merchant ? t.merchant.name ?? null : null;
  const description = merchant ?? t.counterparty?.name ?? t.description;
  const foreign = t.local_currency && t.local_currency !== t.currency;
  return {
    providerId: t.id,
    postedOn: ukDate(t.created),
    amountMinor: t.amount,
    currency: t.currency,
    description: description || "Monzo transaction",
    merchant,
    providerType: SCHEME_TYPE[t.scheme ?? ""] ?? t.scheme ?? null,
    providerCategory: t.category ? t.category.replace(/_/g, " ") : null,
    originalAmountMinor: foreign ? t.local_amount : null,
    originalCurrency: foreign ? t.local_currency : null,
    raw: { ...t },
  };
}

export class MonzoAdapter implements Adapter {
  readonly csvCompatibleIds = true; // same IDs as the CSV export's "Transaction ID"
  readonly historyDays = 89;
  constructor(
    private creds: MonzoCredentials,
    private readonly fetchImpl: FetchLike,
  ) {}

  credentials() {
    return this.creds;
  }

  private async token(): Promise<string> {
    if (!this.creds.accessToken) throw new NeedsReauthError("Monzo isn't connected yet.");
    if (this.creds.expiresAt && this.creds.expiresAt - 60_000 > Date.now()) return this.creds.accessToken;
    if (!this.creds.refreshToken) throw new NeedsReauthError("Monzo access expired. Reconnect Monzo.");
    try {
      const t = await requestJson<TokenResponse>(
        this.fetchImpl,
        `${API}/oauth2/token`,
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ grant_type: "refresh_token", client_id: this.creds.clientId, client_secret: this.creds.clientSecret, refresh_token: this.creds.refreshToken }),
        },
        "Monzo",
      );
      this.creds = { ...this.creds, accessToken: t.access_token, refreshToken: t.refresh_token ?? this.creds.refreshToken, expiresAt: Date.now() + t.expires_in * 1000 };
      return t.access_token;
    } catch (e) {
      if (e instanceof ProviderError && e.status >= 400 && e.status < 500) throw new NeedsReauthError("Monzo access expired. Reconnect Monzo.");
      throw e;
    }
  }

  private async get<T>(path: string): Promise<T> {
    try {
      return await requestJson<T>(this.fetchImpl, `${API}${path}`, { headers: { Authorization: `Bearer ${await this.token()}` } }, "Monzo");
    } catch (e) {
      if (e instanceof ProviderError && e.status === 401) throw new NeedsReauthError("Monzo access was revoked. Reconnect Monzo.");
      if (e instanceof ProviderError && e.status === 403)
        throw new NeedsReauthError("Monzo is waiting for you to allow access in the Monzo app (or access was removed). Approve it, then press Sync now.");
      throw e;
    }
  }

  async listAccounts(): Promise<RemoteAccount[]> {
    const { accounts } = await this.get<{ accounts: MonzoAccount[] }>("/accounts");
    const out: RemoteAccount[] = [];
    for (const a of accounts.filter((x) => !x.closed && ACCOUNT_TYPES[x.type])) {
      out.push({ remoteId: a.id, name: `Monzo ${ACCOUNT_TYPES[a.type]}`, currency: a.currency, suggestedType: "current", suggestedProvider: "monzo" });
      const { pots } = await this.get<{ pots: MonzoPot[] }>(`/pots?current_account_id=${encodeURIComponent(a.id)}`);
      for (const p of pots.filter((x) => !x.deleted)) {
        out.push({ remoteId: p.id, name: `Monzo pot: ${p.name}`, currency: p.currency, suggestedType: "savings", suggestedProvider: "monzo", balanceOnly: true });
      }
    }
    return out;
  }

  async balance(account: RemoteAccount): Promise<RemoteBalance | null> {
    if (account.remoteId.startsWith("pot_")) {
      // Pots have no balance endpoint of their own: find the pot under its parent account.
      const { accounts } = await this.get<{ accounts: MonzoAccount[] }>("/accounts");
      for (const a of accounts.filter((x) => !x.closed)) {
        const { pots } = await this.get<{ pots: MonzoPot[] }>(`/pots?current_account_id=${encodeURIComponent(a.id)}`);
        const p = pots.find((x) => x.id === account.remoteId);
        if (p) return { balanceMinor: p.balance, availableMinor: null, currency: p.currency, asOf: new Date(), kind: "bank" };
      }
      return null;
    }
    const b = await this.get<{ balance: number; currency: string }>(`/balance?account_id=${encodeURIComponent(account.remoteId)}`);
    return { balanceMinor: b.balance, availableMinor: b.balance, currency: b.currency, asOf: new Date(), kind: "bank" };
  }

  async transactions(account: RemoteAccount, since: string): Promise<RemoteTxn[]> {
    if (account.balanceOnly) return [];
    const out: RemoteTxn[] = [];
    let cursor = `${since}T00:00:00Z`;
    for (let page = 0; page < 200; page++) {
      const q = new URLSearchParams({ account_id: account.remoteId, since: cursor, limit: "100" });
      q.append("expand[]", "merchant");
      const { transactions } = await this.get<{ transactions: MonzoTxn[] }>(`/transactions?${q}`);
      for (const t of transactions) {
        const m = mapMonzoTxn(t);
        if (m) out.push(m);
      }
      if (transactions.length < 100) break;
      cursor = transactions.at(-1)!.id; // Monzo paginates with "since=<last transaction id>"
    }
    return out;
  }
}
