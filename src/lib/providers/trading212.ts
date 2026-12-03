import { NeedsReauthError, ProviderError, requestJson, toMinor, ukDate, type Adapter, type FetchLike, type RemoteAccount, type RemoteBalance, type RemoteTxn } from "./types";

/**
 * Trading 212 Public API (free, beta). Docs: https://docs.trading212.com/api
 * One API key + secret per Trading 212 account (Invest or Stocks ISA), HTTP Basic auth.
 * Rate limits are per account: summary 1 req / 5 s, history 20 req / min.
 */
const API = "https://live.trading212.com";

export type Trading212Credentials = { apiKey: string; apiSecret: string; kind: "invest" | "isa" };

type Summary = { id: number; currency: string; totalValue: number; cash?: { availableToTrade?: number } };
type T212Txn = { amount: number; currency: string; dateTime: string; reference: string; type: string };
type T212Dividend = { amount: number; currency: string; paidOn: string; reference: string; ticker: string; instrument?: { name?: string }; type?: string };
type Page<T> = { items: T[]; nextPagePath: string | null };

const TYPE_LABEL: Record<string, string> = {
  DEPOSIT: "Deposit",
  WITHDRAW: "Withdrawal",
  FEE: "Fee",
  TRANSFER: "Transfer",
  INTEREST_ON_FREE_CASH: "Interest on cash",
  LENDING_INTEREST: "Share lending interest",
};

export function mapT212Txn(t: T212Txn): RemoteTxn {
  const abs = Math.abs(toMinor(t.amount));
  const amountMinor = t.type === "WITHDRAW" || t.type === "FEE" ? -abs : t.type === "TRANSFER" ? toMinor(t.amount) : abs;
  return {
    providerId: `t212:tx:${t.reference}`,
    postedOn: ukDate(t.dateTime),
    amountMinor,
    currency: t.currency,
    description: `Trading 212 ${TYPE_LABEL[t.type] ?? t.type.toLowerCase()}`,
    merchant: null,
    providerType: t.type,
    providerCategory: null,
    originalAmountMinor: null,
    originalCurrency: null,
    raw: { ...t },
  };
}

export function mapT212Dividend(d: T212Dividend, accountCurrency: string): RemoteTxn {
  return {
    providerId: `t212:div:${d.reference}`,
    postedOn: ukDate(d.paidOn),
    amountMinor: Math.abs(toMinor(d.amount)),
    currency: accountCurrency, // "amount" is in the account's primary currency
    description: `Dividend: ${d.instrument?.name ?? d.ticker}`,
    merchant: null,
    providerType: "DIVIDEND",
    providerCategory: null,
    originalAmountMinor: null,
    originalCurrency: null,
    raw: { ...d },
  };
}

export class Trading212Adapter implements Adapter {
  readonly csvCompatibleIds = false;
  readonly historyDays = 3650;
  private summaryCache: Summary | null = null;
  constructor(
    private readonly creds: Trading212Credentials,
    private readonly fetchImpl: FetchLike,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  credentials() {
    return this.creds;
  }

  private async get<T>(path: string): Promise<T> {
    const auth = `Basic ${Buffer.from(`${this.creds.apiKey}:${this.creds.apiSecret}`).toString("base64")}`;
    for (let attempt = 0; ; attempt++) {
      try {
        return await requestJson<T>(this.fetchImpl, `${API}${path}`, { headers: { Authorization: auth } }, "Trading 212");
      } catch (e) {
        if (e instanceof ProviderError && e.status === 429 && attempt < 4) {
          await this.sleep(6000 * (attempt + 1));
          continue;
        }
        if (e instanceof ProviderError && (e.status === 401 || e.status === 403))
          throw new NeedsReauthError("Trading 212 rejected the API key. Check the key, secret and its permissions (account data + history).");
        throw e;
      }
    }
  }

  async summary() {
    this.summaryCache ??= await this.get<Summary>("/api/v0/equity/account/summary");
    return this.summaryCache;
  }

  async listAccounts(): Promise<RemoteAccount[]> {
    const s = await this.summary();
    const isa = this.creds.kind === "isa";
    return [
      {
        remoteId: String(s.id),
        name: isa ? "Trading 212 Stocks & Shares ISA" : "Trading 212 Invest",
        currency: s.currency,
        suggestedType: isa ? "isa" : "other_asset",
        suggestedProvider: "trading212",
      },
    ];
  }

  async balance(): Promise<RemoteBalance> {
    const s = await this.summary();
    return {
      balanceMinor: toMinor(s.totalValue),
      availableMinor: s.cash?.availableToTrade !== undefined ? toMinor(s.cash.availableToTrade) : null,
      currency: s.currency,
      asOf: new Date(),
      kind: "valuation",
    };
  }

  /** Newest-first pages; stop once a page reaches items older than `since`. */
  private async history<T>(path: string, dateOf: (t: T) => string, since: string): Promise<T[]> {
    const out: T[] = [];
    let next: string | null = `${path}?limit=50`;
    for (let page = 0; next && page < 400; page++) {
      const res: Page<T> = await this.get<Page<T>>(next);
      let older = false;
      for (const it of res.items) {
        if (ukDate(dateOf(it)) >= since) out.push(it);
        else older = true;
      }
      if (older) break;
      next = res.nextPagePath;
      if (next) await this.sleep(3100); // stay under 20 requests / minute
    }
    return out;
  }

  async transactions(account: RemoteAccount, since: string): Promise<RemoteTxn[]> {
    const s = await this.summary();
    const txns = await this.history<T212Txn>("/api/v0/equity/history/transactions", (t) => t.dateTime, since);
    const divs = await this.history<T212Dividend>("/api/v0/equity/history/dividends", (d) => d.paidOn, since);
    return [...txns.map(mapT212Txn), ...divs.map((d) => mapT212Dividend(d, s.currency))];
  }
}
