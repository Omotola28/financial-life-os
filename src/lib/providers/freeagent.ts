import { NeedsReauthError, ProviderError, requestJson, toMinor, type Adapter, type FetchLike, type RemoteAccount, type RemoteBalance, type RemoteTxn } from "./types";

/**
 * FreeAgent API v2 (free with a FreeAgent account; Mettle business customers get FreeAgent free).
 * Docs: https://dev.freeagent.com/docs — OAuth 2.0 with refresh tokens.
 * Bank feeds (e.g. Mettle) land in FreeAgent bank accounts; we read those.
 */
const API = "https://api.freeagent.com/v2";

export type FreeAgentCredentials = {
  clientId: string;
  clientSecret: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
};

type TokenResponse = { access_token: string; refresh_token?: string; expires_in: number };

export function freeagentAuthorizeUrl(clientId: string, redirectUri: string, state: string) {
  const u = new URL(`${API}/approve_app`);
  u.searchParams.set("client_id", clientId);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("redirect_uri", redirectUri);
  u.searchParams.set("state", state);
  return u.toString();
}

function basic(c: FreeAgentCredentials) {
  return `Basic ${Buffer.from(`${c.clientId}:${c.clientSecret}`).toString("base64")}`;
}

export async function freeagentExchangeCode(fetchImpl: FetchLike, creds: FreeAgentCredentials, code: string, redirectUri: string): Promise<FreeAgentCredentials> {
  const t = await requestJson<TokenResponse>(
    fetchImpl,
    `${API}/token_endpoint`,
    {
      method: "POST",
      headers: { Authorization: basic(creds), "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri }),
    },
    "FreeAgent",
  );
  return { ...creds, accessToken: t.access_token, refreshToken: t.refresh_token, expiresAt: Date.now() + t.expires_in * 1000 };
}

type FaBankAccount = { url: string; type: string; name: string; currency: string; current_balance: string; status?: string };
type FaBankTxn = { url: string; amount: string; dated_on: string; description: string; full_description?: string; unexplained_amount?: string };

export function mapFreeAgentTxn(t: FaBankTxn, currency: string): RemoteTxn {
  return {
    providerId: `freeagent:${t.url.split("/").pop()}`,
    postedOn: t.dated_on,
    amountMinor: toMinor(t.amount),
    currency,
    description: (t.description || t.full_description || "FreeAgent bank transaction").trim(),
    merchant: null,
    providerType: null,
    providerCategory: null,
    originalAmountMinor: null,
    originalCurrency: null,
    raw: { ...t },
  };
}

export class FreeAgentAdapter implements Adapter {
  readonly csvCompatibleIds = false;
  readonly historyDays = 3650;
  private accountsCache: FaBankAccount[] | null = null;
  constructor(
    private creds: FreeAgentCredentials,
    private readonly fetchImpl: FetchLike,
  ) {}

  credentials() {
    return this.creds;
  }

  private async token(): Promise<string> {
    if (!this.creds.accessToken) throw new NeedsReauthError("FreeAgent isn't connected yet.");
    if (this.creds.expiresAt && this.creds.expiresAt - 60_000 > Date.now()) return this.creds.accessToken;
    if (!this.creds.refreshToken) throw new NeedsReauthError("FreeAgent access expired. Reconnect FreeAgent.");
    try {
      const t = await requestJson<TokenResponse>(
        this.fetchImpl,
        `${API}/token_endpoint`,
        {
          method: "POST",
          headers: { Authorization: basic(this.creds), "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: this.creds.refreshToken }),
        },
        "FreeAgent",
      );
      this.creds = { ...this.creds, accessToken: t.access_token, refreshToken: t.refresh_token ?? this.creds.refreshToken, expiresAt: Date.now() + t.expires_in * 1000 };
      return t.access_token;
    } catch (e) {
      if (e instanceof ProviderError && e.status >= 400 && e.status < 500) throw new NeedsReauthError("FreeAgent access expired. Reconnect FreeAgent.");
      throw e;
    }
  }

  private async get<T>(pathAndQuery: string): Promise<T> {
    try {
      return await requestJson<T>(this.fetchImpl, `${API}${pathAndQuery}`, { headers: { Authorization: `Bearer ${await this.token()}` } }, "FreeAgent");
    } catch (e) {
      if (e instanceof ProviderError && e.status === 401) throw new NeedsReauthError("FreeAgent access was revoked. Reconnect FreeAgent.");
      throw e;
    }
  }

  private async bankAccounts() {
    this.accountsCache ??= (await this.get<{ bank_accounts: FaBankAccount[] }>("/bank_accounts?view=all")).bank_accounts;
    return this.accountsCache;
  }

  async listAccounts(): Promise<RemoteAccount[]> {
    return (await this.bankAccounts())
      .filter((a) => a.status !== "hidden")
      .map((a) => ({
        remoteId: a.url.split("/").pop()!,
        apiId: a.url,
        name: `FreeAgent: ${a.name}`,
        currency: a.currency,
        suggestedType: a.type === "CreditCardAccount" ? "credit_card" : "current",
        suggestedProvider: /mettle/i.test(a.name) ? "mettle" : "other",
      }));
  }

  async balance(account: RemoteAccount): Promise<RemoteBalance | null> {
    const a = (await this.bankAccounts()).find((x) => x.url === account.apiId);
    if (!a) return null;
    return { balanceMinor: toMinor(a.current_balance), availableMinor: null, currency: a.currency, asOf: new Date(), kind: "accounting" };
  }

  async transactions(account: RemoteAccount, since: string): Promise<RemoteTxn[]> {
    const out: RemoteTxn[] = [];
    for (let page = 1; page <= 200; page++) {
      const q = new URLSearchParams({ bank_account: account.apiId!, from_date: since, per_page: "100", page: String(page) });
      const { bank_transactions } = await this.get<{ bank_transactions: FaBankTxn[] }>(`/bank_transactions?${q}`);
      out.push(...bank_transactions.map((t) => mapFreeAgentTxn(t, account.currency)));
      if (bank_transactions.length < 100) break;
    }
    return out;
  }
}
