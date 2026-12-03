/**
 * Shared shapes for provider adapters. Adapters only talk HTTP and translate
 * provider JSON into these types; storing data is src/server/sync.ts's job.
 */

export type SuggestedType = "current" | "savings" | "credit_card" | "isa" | "other_asset";

export type RemoteAccount = {
  /** Stable across reconnects; used in accounts.external_id. */
  remoteId: string;
  /** ID to call the provider API with, when it differs from remoteId (Enable Banking session account uid). */
  apiId?: string;
  name: string;
  currency: string;
  suggestedType: SuggestedType;
  /** Provider id for the app's account list (lloyds, monzo, …). */
  suggestedProvider: string;
  /** Balance-only accounts (e.g. Monzo pots) have no transaction feed. */
  balanceOnly?: boolean;
};

export type RemoteBalance = {
  /** Owner's perspective: assets positive, debt negative. */
  balanceMinor: number;
  availableMinor: number | null;
  currency: string;
  asOf: Date;
  kind: "bank" | "accounting" | "valuation";
};

export type RemoteTxn = {
  /** Provider transaction ID when it has one (becomes the idempotency key). */
  providerId: string | null;
  postedOn: string; // YYYY-MM-DD
  amountMinor: number; // money out negative
  currency: string;
  description: string;
  merchant: string | null;
  providerType: string | null;
  providerCategory: string | null;
  originalAmountMinor: number | null;
  originalCurrency: string | null;
  raw: Record<string, unknown>;
};

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface Adapter {
  /** True when transaction IDs match the provider's CSV export, so overlapping a CSV import is safe. */
  readonly csvCompatibleIds: boolean;
  /** Oldest history the provider gives after the first few minutes of a consent, in days. */
  readonly historyDays: number;
  listAccounts(): Promise<RemoteAccount[]>;
  balance(account: RemoteAccount, isLiability: boolean): Promise<RemoteBalance | null>;
  transactions(account: RemoteAccount, since: string): Promise<RemoteTxn[]>;
  /** Credentials after the sync (tokens may have been refreshed). */
  credentials(): unknown;
}

/** Credentials are no longer valid: the user must reconnect. */
export class NeedsReauthError extends Error {}

export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

/** Decimal string or number → integer minor units, without float drift. */
export function toMinor(v: string | number): number {
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error(`Bad amount ${v}`);
    return Math.round(v * 100);
  }
  const s = v.trim();
  const m = s.match(/^([+-])?(\d+)(?:\.(\d{1,}))?$/);
  if (!m) throw new Error(`Bad amount "${v}"`);
  const frac = (m[3] ?? "").padEnd(3, "0");
  // Round half away from zero on the third decimal (providers occasionally send 3+ dp).
  let minor = Number(m[2]) * 100 + Number(frac.slice(0, 2)) + (Number(frac[2]) >= 5 ? 1 : 0);
  if (m[1] === "-") minor = -minor;
  return minor;
}

/** Calendar date of an instant in UK time (statements and CSVs use UK dates). */
export function ukDate(iso: string | Date): string {
  const d = typeof iso === "string" ? new Date(iso) : iso;
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

/** JSON request with a readable error that never includes credentials. */
export async function requestJson<T>(fetchImpl: FetchLike, url: string, init: RequestInit, provider: string): Promise<T> {
  let res: Response;
  try {
    res = await fetchImpl(url, { ...init, headers: { Accept: "application/json", "User-Agent": "financial-life-os", ...(init.headers ?? {}) } });
  } catch {
    throw new ProviderError(`${provider}: network error`, 0);
  }
  if (!res.ok) {
    let detail = "";
    try {
      const body = (await res.json()) as Record<string, unknown>;
      const msg = body.message ?? body.error_description ?? body.error ?? body.detail ?? body.code;
      if (typeof msg === "string") detail = `: ${msg.slice(0, 200)}`;
    } catch {
      /* not JSON */
    }
    throw new ProviderError(`${provider} returned ${res.status}${detail}`, res.status);
  }
  return (await res.json()) as T;
}
