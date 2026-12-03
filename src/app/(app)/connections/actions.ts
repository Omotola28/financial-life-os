"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "@/db";
import { requireUser } from "@/lib/auth/session";
import { EnableBankingClient, validatePrivateKey, type EnableBankingApp, type EnableBankingSession } from "@/lib/providers/enablebanking";
import { freeagentAuthorizeUrl, type FreeAgentCredentials } from "@/lib/providers/freeagent";
import { monzoAuthorizeUrl, type MonzoCredentials } from "@/lib/providers/monzo";
import { Trading212Adapter } from "@/lib/providers/trading212";
import { NeedsReauthError, type RemoteAccount } from "@/lib/providers/types";
import { ACCOUNT_TYPES, audit, createAccount, PROVIDERS } from "@/server/accounts";
import {
  createOAuthState,
  externalIdFor,
  familyOf,
  getConnectionRow,
  linkAccount,
  readCredentials,
  removeConnection,
  saveConnection,
  slug,
} from "@/server/connections";
import { appOrigin, callbackPath } from "@/server/origin";
import { syncAll, syncConnection, type SyncResult } from "@/server/sync";
import { refreshTransferSuggestions } from "@/server/transactions";

const str = (form: FormData, k: string) => String(form.get(k) ?? "").trim();

function done(q: Record<string, string>): never {
  revalidatePath("/connections");
  redirect(`/connections?${new URLSearchParams(q)}`);
}

function errorText(e: unknown) {
  return (e instanceof Error ? e.message : "Something went wrong").slice(0, 300);
}

// ---------- Monzo / FreeAgent app credentials and sign-in ----------

export async function saveOAuthAppAction(form: FormData) {
  await requireUser();
  const family = str(form, "family");
  if (family !== "monzo" && family !== "freeagent") done({ error: "Unknown provider." });
  const clientId = str(form, "clientId");
  const clientSecret = str(form, "clientSecret");
  if (clientId.length < 4 || clientSecret.length < 4) done({ error: "Enter both the client ID and the client secret." });
  const creds: MonzoCredentials | FreeAgentCredentials = { clientId, clientSecret };
  await saveConnection(db, family, { credentials: creds, status: "configured", lastError: null });
  await audit(db, "connection.configure", null, { key: family });
  done({ notice: "saved" });
}

export async function startOAuthAction(form: FormData) {
  await requireUser();
  const family = str(form, "family");
  if (family !== "monzo" && family !== "freeagent") done({ error: "Unknown provider." });
  const creds = readCredentials<MonzoCredentials>(await getConnectionRow(db, family));
  if (!creds) done({ error: "Save the client ID and secret first." });
  const redirectUri = `${await appOrigin()}${callbackPath(family)}`;
  const state = await createOAuthState(db, family);
  redirect(family === "monzo" ? monzoAuthorizeUrl(creds.clientId, redirectUri, state) : freeagentAuthorizeUrl(creds.clientId, redirectUri, state));
}

// ---------- Enable Banking (Lloyds, Amex, Mettle …) ----------

export async function saveEnableBankingAppAction(form: FormData) {
  await requireUser();
  const applicationId = str(form, "applicationId");
  const privateKeyPem = String(form.get("privateKeyPem") ?? "").trim();
  if (!/^[0-9a-f-]{20,}$/i.test(applicationId)) done({ error: "The application ID looks wrong (it's a long ID like 1a2b3c4d-…)." });
  const keyProblem = validatePrivateKey(privateKeyPem);
  if (keyProblem) done({ error: keyProblem });
  const app: EnableBankingApp = { applicationId, privateKeyPem };
  try {
    await new EnableBankingClient(app, fetch).listBanks(); // proves the key and ID work
  } catch (e) {
    done({ error: `Enable Banking didn't accept these details: ${errorText(e)}` });
  }
  await saveConnection(db, "enablebanking", { credentials: app, status: "configured", label: "Enable Banking app", lastError: null });
  await audit(db, "connection.configure", null, { key: "enablebanking" });
  done({ notice: "saved" });
}

export async function startBankAction(form: FormData) {
  await requireUser();
  const aspspName = str(form, "aspspName");
  const psuType = str(form, "psuType") === "business" ? "business" : "personal";
  const app = readCredentials<EnableBankingApp>(await getConnectionRow(db, "enablebanking"));
  if (!app) done({ error: "Add your Enable Banking application first." });
  const client = new EnableBankingClient(app, fetch);
  let url: string;
  try {
    const banks = await client.listBanks();
    const aspsp = banks.find((b) => b.name === aspspName);
    if (!aspsp) done({ error: `"${aspspName}" isn't in Enable Banking's UK bank list.` });
    if (aspsp.psu_types && !aspsp.psu_types.includes(psuType)) done({ error: `${aspspName} doesn't offer ${psuType} access through Enable Banking.` });
    const key = `enablebanking:${slug(aspspName)}${psuType === "business" ? "-business" : ""}`;
    const state = await createOAuthState(db, key, { key, aspspName, psuType });
    url = await client.startAuth({ aspsp, psuType, redirectUrl: `${await appOrigin()}${callbackPath("enablebanking")}`, state });
  } catch (e) {
    if (e && typeof e === "object" && "digest" in e) throw e; // let redirect() through
    done({ error: `Couldn't start the bank sign-in: ${errorText(e)}` });
  }
  redirect(url);
}

// ---------- Trading 212 ----------

export async function saveTrading212Action(form: FormData) {
  await requireUser();
  const kind = str(form, "kind") === "isa" ? "isa" : "invest";
  const apiKey = str(form, "apiKey");
  const apiSecret = str(form, "apiSecret");
  if (!apiKey || !apiSecret) done({ error: "Enter the API key and the API secret." });
  const creds = { apiKey, apiSecret, kind } as const;
  let remote: RemoteAccount[];
  try {
    remote = await new Trading212Adapter(creds, fetch).listAccounts();
  } catch (e) {
    done({ error: e instanceof NeedsReauthError ? e.message : `Trading 212: ${errorText(e)}` });
  }
  const key = `trading212:${kind}`;
  await saveConnection(db, key, {
    credentials: creds,
    status: "connected",
    label: kind === "isa" ? "Trading 212 ISA" : "Trading 212 Invest",
    meta: { authorizedAt: new Date().toISOString() },
    remoteAccounts: remote,
    lastError: null,
  });
  await audit(db, "connection.connect", null, { key });
  done({ notice: "connected", key });
}

// ---------- Linking, syncing, disconnecting ----------

export async function linkAccountAction(form: FormData) {
  await requireUser();
  const key = str(form, "key");
  const remoteId = str(form, "remoteId");
  const accountId = str(form, "accountId");
  const row = await getConnectionRow(db, key);
  const remote = ((row?.remoteAccounts as RemoteAccount[]) ?? []).find((r) => r.remoteId === remoteId);
  if (!row || !remote) done({ error: "That provider account wasn't found. Sync the connection and try again." });
  const externalId = externalIdFor(key, remoteId);
  if (accountId === "") {
    // Unlink whichever account is linked to it.
    const [linked] = await db.select({ id: schema.accounts.id }).from(schema.accounts).where(eq(schema.accounts.externalId, externalId));
    if (linked) await linkAccount(db, linked.id, null);
    done({ notice: "unlinked" });
  }
  await linkAccount(db, accountId, externalId);
  done({ notice: "linked", key });
}

const createLinkedSchema = z.object({
  entitySlug: z.enum(["personal", "oms-digital"]),
  type: z.enum(ACCOUNT_TYPES),
  name: z.string().trim().min(1).max(80),
});

export async function createLinkedAccountAction(form: FormData) {
  await requireUser();
  const key = str(form, "key");
  const remoteId = str(form, "remoteId");
  const row = await getConnectionRow(db, key);
  const remote = ((row?.remoteAccounts as RemoteAccount[]) ?? []).find((r) => r.remoteId === remoteId);
  if (!row || !remote) done({ error: "That provider account wasn't found. Sync the connection and try again." });
  const parsed = createLinkedSchema.safeParse({ entitySlug: str(form, "entitySlug"), type: str(form, "type"), name: str(form, "name") || remote.name });
  if (!parsed.success) done({ error: "Choose who the account belongs to and its type." });
  const provider = PROVIDERS.some((p) => p.id === remote.suggestedProvider) ? remote.suggestedProvider : "other";
  const acc = await createAccount(db, {
    entitySlug: parsed.data.entitySlug,
    provider,
    name: parsed.data.name,
    type: parsed.data.type,
    currency: remote.currency,
    source: "api",
    accessible: parsed.data.type === "current" && parsed.data.entitySlug === "personal",
    includeInNetWorth: true,
  });
  await linkAccount(db, acc.id, externalIdFor(key, remoteId));
  done({ notice: "linked", key });
}

function summarise(results: SyncResult[]) {
  const inserted = results.reduce((s, r) => s + r.inserted, 0);
  const problems = results.filter((r) => r.status === "failed" || r.status === "partial");
  return { inserted, problems };
}

export async function syncNowAction(form: FormData) {
  await requireUser();
  const key = str(form, "key");
  const results = key === "all" ? await syncAll(db) : [await syncConnection(db, key)];
  if (key !== "all" && results[0].inserted > 0) await refreshTransferSuggestions(db);
  revalidatePath("/", "layout");
  const { inserted, problems } = summarise(results);
  const skipped = results.filter((r) => r.status === "skipped" && r.message === "A sync is already running");
  if (problems.length) done({ error: `Synced with problems: ${problems.map((p) => `${p.key} — ${p.message ?? p.accounts.find((a) => a.error)?.error ?? "failed"}`).join("; ")}`.slice(0, 400) });
  done({ notice: "synced", count: String(inserted), ...(skipped.length ? { busy: "1" } : {}) });
}

export async function disconnectAction(form: FormData) {
  await requireUser();
  const key = str(form, "key");
  const row = await getConnectionRow(db, key);
  if (!row) done({ error: "Already disconnected." });
  if (familyOf(key) === "enablebanking" && key !== "enablebanking") {
    const app = readCredentials<EnableBankingApp>(await getConnectionRow(db, "enablebanking"));
    const session = readCredentials<EnableBankingSession>(row);
    if (app && session) await new EnableBankingClient(app, fetch).deleteSession(session.sessionId); // revoke consent at the bank
  }
  await removeConnection(db, key);
  done({ notice: "disconnected" });
}
