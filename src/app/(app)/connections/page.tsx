import { asc, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { Ago } from "@/components/ui";
import { EnableBankingClient, type Aspsp, type EnableBankingApp } from "@/lib/providers/enablebanking";
import type { RemoteAccount } from "@/lib/providers/types";
import { TYPE_LABELS } from "@/components/ui";
import { ACCOUNT_TYPES } from "@/server/accounts";
import { externalIdFor, getConnectionRow, listConnections, readCredentials, recentSyncRuns, type ConnectionView } from "@/server/connections";
import { appOrigin, callbackPath } from "@/server/origin";
import {
  createLinkedAccountAction,
  disconnectAction,
  linkAccountAction,
  saveEnableBankingAppAction,
  saveOAuthAppAction,
  saveTrading212Action,
  startBankAction,
  startOAuthAction,
  syncNowAction,
} from "./actions";

export const dynamic = "force-dynamic";
export const maxDuration = 300; // "Sync now" runs inside this page's function

type LocalAccount = { id: string; name: string; type: string; externalId: string | null; entityName: string };

const STATUS: Record<string, { label: string; cls: string }> = {
  connected: { label: "Connected", cls: "" },
  configured: { label: "Not signed in yet", cls: "outline" },
  awaiting_approval: { label: "Approve in Monzo app", cls: "warn" },
  needs_reauth: { label: "Reconnect needed", cls: "danger" },
  error: { label: "Last sync failed", cls: "danger" },
  disconnected: { label: "Not connected", cls: "outline" },
};

const NOTICES: Record<string, string> = {
  saved: "Saved. Now sign in to connect.",
  connected: "Connected. Link each account below to start syncing it.",
  "monzo-approve":
    "Signed in to Monzo. Open the Monzo app and allow access (you'll get a notification), then press Sync now within 5 minutes to fetch your full history.",
  linked: "Linked. Press Sync now to fetch its balance and transactions.",
  unlinked: "Unlinked. That account keeps its history and stops syncing.",
  disconnected: "Disconnected. Linked accounts keep their history.",
};

export default async function ConnectionsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const [connections, runs, origin, accounts] = await Promise.all([
    listConnections(db),
    recentSyncRuns(db, 12),
    appOrigin(),
    db
      .select({ id: schema.accounts.id, name: schema.accounts.name, type: schema.accounts.type, externalId: schema.accounts.externalId, entityName: schema.entities.name })
      .from(schema.accounts)
      .innerJoin(schema.entities, eq(schema.entities.id, schema.accounts.entityId))
      .where(eq(schema.accounts.archived, false))
      .orderBy(asc(schema.entities.name), asc(schema.accounts.name)),
  ]);
  const byKey = (k: string) => connections.find((c) => c.key === k);
  const monzo = byKey("monzo");
  const freeagent = byKey("freeagent");
  const ebApp = byKey("enablebanking");
  const banks = connections.filter((c) => c.family === "enablebanking" && c.key !== "enablebanking");
  const t212 = connections.filter((c) => c.family === "trading212");

  let aspsps: Aspsp[] = [];
  let aspspError: string | null = null;
  if (ebApp?.hasCredentials) {
    try {
      const app = readCredentials<EnableBankingApp>(await getConnectionRow(db, "enablebanking"));
      aspsps = (await new EnableBankingClient(app!, fetch).listBanks()).sort((a, b) => a.name.localeCompare(b.name));
    } catch (e) {
      aspspError = e instanceof Error ? e.message : "Couldn't load the bank list";
    }
  }

  const notice = sp.notice === "synced" ? `Sync finished: ${sp.count ?? 0} new transaction(s).${sp.busy ? " One connection was already syncing and was skipped." : ""}` : sp.notice ? NOTICES[sp.notice] : null;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Connections</h1>
          <p className="muted">
            Accounts linked here sync automatically every morning (around 6am UK time), and whenever you press Sync now. All of these are free for personal use. CSV and PDF
            import still work alongside them.
          </p>
        </div>
        {connections.some((c) => c.key !== "enablebanking") && (
          <form action={syncNowAction}>
            <input type="hidden" name="key" value="all" />
            <button type="submit">Sync all now</button>
          </form>
        )}
      </div>

      {notice && <p className="callout ok" role="status">{notice}</p>}
      {sp.error && <p className="callout danger" role="alert">{sp.error}</p>}

      {/* ---------------- Open banking ---------------- */}
      <section className="card section">
        <h2>Lloyds, American Express, Mettle and other banks</h2>
        <p className="muted">
          Through <a href="https://enablebanking.com" target="_blank" rel="noreferrer">Enable Banking</a>&apos;s free personal-use mode. It can only read accounts you link yourself. UK
          rules make each bank ask you to reconnect about every 90 days; this page will tell you when.
        </p>
        {!ebApp?.hasCredentials ? (
          <>
            <details className="section" open>
              <summary>One-time setup (about 10 minutes)</summary>
              <ol>
                <li>Sign up at <a href="https://enablebanking.com/sign-in/" target="_blank" rel="noreferrer">enablebanking.com</a> and open the Control Panel.</li>
                <li>Register a new application in the <strong>Production</strong> environment. Let it generate the key pair and download the private key (<code>.pem</code>).</li>
                <li>Allowed redirect URL: <CopyField value={`${origin}${callbackPath("enablebanking")}`} /></li>
                <li>It asks for a privacy policy and terms URL and a GDPR email: for personal use, your own site or this app&apos;s address and your own email are fine.</li>
                <li>Choose <strong>Activate by linking accounts</strong> and link your own bank accounts there. That keeps the app free (restricted to your own accounts).</li>
                <li>Paste the application ID and the private key below.</li>
              </ol>
            </details>
            <form action={saveEnableBankingAppAction}>
              <div className="field">
                <label htmlFor="eb-id">Application ID</label>
                <input id="eb-id" name="applicationId" autoComplete="off" required />
              </div>
              <div className="field">
                <label htmlFor="eb-key">Private key (.pem contents) <span className="hint">stored encrypted, never shown again</span></label>
                <textarea id="eb-key" name="privateKeyPem" rows={5} required spellCheck={false} placeholder="-----BEGIN PRIVATE KEY-----" style={{ fontFamily: "monospace" }} />
              </div>
              <button type="submit">Save and check</button>
            </form>
          </>
        ) : (
          <>
            {aspspError && <p className="callout danger">Enable Banking: {aspspError}</p>}
            <form action={startBankAction} className="inline">
              <div className="field">
                <label htmlFor="bank">Connect a bank</label>
                {aspsps.length ? (
                  <select id="bank" name="aspspName" required defaultValue="">
                    <option value="" disabled>Choose…</option>
                    {aspsps.map((a) => <option key={a.name}>{a.name}</option>)}
                  </select>
                ) : (
                  <input id="bank" name="aspspName" placeholder="Bank name as Enable Banking lists it" required />
                )}
              </div>
              <div className="field">
                <label htmlFor="psu">Account type</label>
                <select id="psu" name="psuType" defaultValue="personal">
                  <option value="personal">Personal</option>
                  <option value="business">Business (e.g. Mettle)</option>
                </select>
              </div>
              <button type="submit">Continue to bank</button>
            </form>
            <p className="muted">Redirect URL registered with Enable Banking: <code>{origin}{callbackPath("enablebanking")}</code></p>
            {banks.map((c) => (
              <ConnectionBlock key={c.key} c={c} accounts={accounts} reconnect={<ReconnectBank c={c} />} />
            ))}
            <details>
              <summary className="muted">Replace the Enable Banking application</summary>
              <form action={disconnectAction} style={{ marginTop: "0.5rem" }}>
                <input type="hidden" name="key" value="enablebanking" />
                <button type="submit" className="small secondary">Remove application credentials</button>
              </form>
            </details>
          </>
        )}
      </section>

      {/* ---------------- Monzo ---------------- */}
      <OAuthSection
        family="monzo"
        title="Monzo"
        c={monzo}
        accounts={accounts}
        redirect={`${origin}${callbackPath("monzo")}`}
        intro="Monzo's own developer API: richer than open banking (merchants, categories, pots). Free, for your own account only."
        steps={[
          <>Go to <a href="https://developers.monzo.com" target="_blank" rel="noreferrer">developers.monzo.com</a> and sign in with your Monzo email.</>,
          <>Create a new OAuth client. Confidentiality: <strong>Confidential</strong> (so it can refresh access without asking you every few hours).</>,
          <>Redirect URL: <CopyField value={`${origin}${callbackPath("monzo")}`} /></>,
          <>Paste the client ID and client secret below, then press Connect and approve in the Monzo app.</>,
        ]}
      />

      {/* ---------------- FreeAgent ---------------- */}
      <OAuthSection
        family="freeagent"
        title="FreeAgent (OMS Digital)"
        c={freeagent}
        accounts={accounts}
        redirect={`${origin}${callbackPath("freeagent")}`}
        intro="Reads OMS Digital's bank accounts as FreeAgent sees them. If Mettle is already linked through open banking above, link only one of the two to the same app account."
        steps={[
          <>Sign in at <a href="https://dev.freeagent.com" target="_blank" rel="noreferrer">dev.freeagent.com</a> (same login as FreeAgent) and create an app.</>,
          <>OAuth redirect URI: <CopyField value={`${origin}${callbackPath("freeagent")}`} /></>,
          <>Paste the OAuth identifier and secret below, then press Connect.</>,
        ]}
      />

      {/* ---------------- Trading 212 ---------------- */}
      <section className="card section">
        <h2>Trading 212</h2>
        <p className="muted">
          Trading 212&apos;s free API (beta): portfolio value, cash, deposits, withdrawals, interest and dividends. One key per account, so add your Invest account and ISA separately.
        </p>
        {t212.map((c) => (
          <ConnectionBlock key={c.key} c={c} accounts={accounts} />
        ))}
        <details className="section" open={t212.length === 0}>
          <summary>Add a Trading 212 API key</summary>
          <ol>
            <li>In the Trading 212 app: switch to the account (Invest or Stocks ISA) → Settings → API (Beta) → Generate API key.</li>
            <li>Permissions: <strong>Account data</strong> and <strong>History</strong> only. Don&apos;t give it order permissions; this app never trades.</li>
            <li>Leave IP restriction off (Vercel&apos;s servers don&apos;t have fixed IPs).</li>
          </ol>
          <form action={saveTrading212Action} className="inline">
            <div className="field">
              <label htmlFor="t-kind">Account</label>
              <select id="t-kind" name="kind" defaultValue="isa">
                <option value="isa">Stocks &amp; Shares ISA</option>
                <option value="invest">Invest</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="t-key">API key</label>
              <input id="t-key" name="apiKey" autoComplete="off" required />
            </div>
            <div className="field">
              <label htmlFor="t-secret">API secret</label>
              <input id="t-secret" name="apiSecret" type="password" autoComplete="off" required />
            </div>
            <button type="submit">Save and check</button>
          </form>
        </details>
      </section>

      <section className="card section">
        <h2>Not available</h2>
        <p className="muted">Aviva pensions have no public API: keep adding the valuation by hand from the account page when your statement arrives.</p>
      </section>

      {/* ---------------- History ---------------- */}
      <section className="card section">
        <h2>Recent syncs</h2>
        {runs.length === 0 ? (
          <p className="muted">No syncs yet.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>When</th><th>Connection</th><th>Result</th><th>Details</th></tr></thead>
              <tbody>
                {runs.map((r) => {
                  const d = (r.detail ?? {}) as { accounts?: { name: string; inserted: number; error?: string }[]; error?: string };
                  return (
                    <tr key={r.id}>
                      <td><Ago date={r.startedAt} /></td>
                      <td>{connections.find((c) => c.key === r.provider)?.label ?? r.provider}</td>
                      <td><span className={`badge ${r.status === "success" ? "" : r.status === "running" ? "outline" : "danger"}`}>{r.status}</span></td>
                      <td className="muted">
                        {d.error ?? (d.accounts ?? []).map((a) => `${a.name}: ${a.error ? a.error : `${a.inserted} new`}`).join(" · ") ?? ""}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

function CopyField({ value }: { value: string }) {
  return <code style={{ userSelect: "all", wordBreak: "break-all" }}>{value}</code>;
}

function OAuthSection(props: {
  family: "monzo" | "freeagent";
  title: string;
  c: ConnectionView | undefined;
  accounts: LocalAccount[];
  redirect: string;
  intro: string;
  steps: React.ReactNode[];
}) {
  const { family, c } = props;
  const signIn = (label: string) => (
    <form action={startOAuthAction}>
      <input type="hidden" name="family" value={family} />
      <button type="submit" className={label === "Connect" ? "" : "small secondary"}>{label === "Connect" ? `Connect ${props.title.split(" ")[0]}` : label}</button>
    </form>
  );
  return (
    <section className="card section">
      <h2>{props.title}</h2>
      <p className="muted">{props.intro}</p>
      {c?.hasCredentials && c.status !== "configured" ? (
        <ConnectionBlock c={c} accounts={props.accounts} reconnect={signIn("Reconnect")} />
      ) : c?.hasCredentials ? (
        <div style={{ display: "flex", gap: "0.5rem", alignItems: "center", flexWrap: "wrap" }}>
          {signIn("Connect")}
          <span className="muted">Client details saved.</span>
          <form action={disconnectAction}>
            <input type="hidden" name="key" value={family} />
            <button type="submit" className="small secondary">Remove</button>
          </form>
        </div>
      ) : null}
      <details className="section" open={!c?.hasCredentials}>
        <summary>{c?.hasCredentials ? "Replace client details" : "One-time setup"}</summary>
        <ol>{props.steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
        <form action={saveOAuthAppAction} className="inline">
          <input type="hidden" name="family" value={family} />
          <div className="field">
            <label htmlFor={`${family}-id`}>Client ID</label>
            <input id={`${family}-id`} name="clientId" autoComplete="off" required />
          </div>
          <div className="field">
            <label htmlFor={`${family}-secret`}>Client secret</label>
            <input id={`${family}-secret`} name="clientSecret" type="password" autoComplete="off" required />
          </div>
          <button type="submit">Save</button>
        </form>
      </details>
    </section>
  );
}

function ReconnectBank({ c }: { c: ConnectionView }) {
  return (
    <form action={startBankAction}>
      <input type="hidden" name="aspspName" value={String(c.meta.aspspName ?? c.label ?? "")} />
      <input type="hidden" name="psuType" value={String(c.meta.psuType ?? "personal")} />
      <button type="submit" className="small secondary">Reconnect</button>
    </form>
  );
}

function daysUntil(iso: unknown) {
  if (typeof iso !== "string") return null;
  return Math.floor((Date.parse(iso) - Date.now()) / 86_400_000);
}

function ConnectionBlock({ c, accounts, reconnect }: { c: ConnectionView; accounts: LocalAccount[]; reconnect?: React.ReactNode }) {
  const st = STATUS[c.status] ?? STATUS.disconnected;
  const expiry = daysUntil(c.meta.validUntil);
  return (
    <div className="section" style={{ borderTop: "1px solid var(--line)", paddingTop: "0.9rem" }}>
      <div style={{ display: "flex", gap: "0.6rem", alignItems: "center", flexWrap: "wrap", marginBottom: "0.5rem" }}>
        <strong>{c.label ?? c.key}</strong>
        <span className={`badge ${st.cls}`}>{st.label}</span>
        {expiry !== null && (
          <span className={`badge ${expiry < 7 ? "danger" : expiry < 21 ? "warn" : "outline"}`}>
            {expiry < 0 ? "Consent expired" : `Consent ends in ${expiry} day${expiry === 1 ? "" : "s"}`}
          </span>
        )}
        <span className="muted">Last synced: <Ago date={c.lastSuccessAt} /></span>
        <span style={{ flex: 1 }} />
        <form action={syncNowAction}>
          <input type="hidden" name="key" value={c.key} />
          <button type="submit" className="small">Sync now</button>
        </form>
        {reconnect}
        <form action={disconnectAction}>
          <input type="hidden" name="key" value={c.key} />
          <button type="submit" className="small secondary">Disconnect</button>
        </form>
      </div>
      {c.lastError && <p className="callout warn">{c.lastError}</p>}
      {c.remoteAccounts.length === 0 ? (
        <p className="muted">No accounts listed yet. Press Sync now to load them.</p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Provider account</th><th>Syncs into</th><th>Or create a new account</th></tr></thead>
            <tbody>
              {c.remoteAccounts.map((r) => (
                <LinkRow key={r.remoteId} c={c} r={r} accounts={accounts} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function LinkRow({ c, r, accounts }: { c: ConnectionView; r: RemoteAccount; accounts: LocalAccount[] }) {
  const ext = externalIdFor(c.key, r.remoteId);
  const linked = accounts.find((a) => a.externalId === ext);
  const company = c.family === "freeagent" || c.key.endsWith("-business");
  return (
    <tr>
      <td>
        {r.name} <span className="muted">({r.currency}{r.balanceOnly ? ", balance only" : ""})</span>
      </td>
      <td>
        {/* key: remount so the uncontrolled select shows the new link after the action refreshes the page */}
        <form key={linked?.id ?? "none"} action={linkAccountAction} style={{ display: "flex", gap: "0.4rem" }}>
          <input type="hidden" name="key" value={c.key} />
          <input type="hidden" name="remoteId" value={r.remoteId} />
          <select name="accountId" defaultValue={linked?.id ?? ""} aria-label={`App account for ${r.name}`}>
            <option value="">— not synced —</option>
            {accounts
              .filter((a) => !a.externalId || a.externalId === ext)
              .map((a) => (
                <option key={a.id} value={a.id}>{a.name} ({a.entityName})</option>
              ))}
          </select>
          <button type="submit" className="small secondary">Save</button>
        </form>
      </td>
      <td>
        {linked ? (
          <span className="muted">Linked</span>
        ) : (
          <form action={createLinkedAccountAction} style={{ display: "flex", gap: "0.4rem", flexWrap: "wrap" }}>
            <input type="hidden" name="key" value={c.key} />
            <input type="hidden" name="remoteId" value={r.remoteId} />
            <input type="hidden" name="name" value={r.name} />
            <select name="entitySlug" defaultValue={company ? "oms-digital" : "personal"} aria-label="Belongs to">
              <option value="personal">Personal</option>
              <option value="oms-digital">OMS Digital</option>
            </select>
            <select name="type" defaultValue={r.suggestedType} aria-label="Account type">
              {ACCOUNT_TYPES.map((t) => <option key={t} value={t}>{TYPE_LABELS[t] ?? t}</option>)}
            </select>
            <button type="submit" className="small secondary">Create</button>
          </form>
        )}
      </td>
    </tr>
  );
}
