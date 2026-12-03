import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/db";
import { getSessionUser } from "@/lib/auth/session";
import { EnableBankingClient, mapEbAccounts, type EnableBankingApp, type EnableBankingSession } from "@/lib/providers/enablebanking";
import { freeagentExchangeCode, type FreeAgentCredentials } from "@/lib/providers/freeagent";
import { monzoExchangeCode, type MonzoCredentials } from "@/lib/providers/monzo";
import { audit } from "@/server/accounts";
import { consumeOAuthState, familyOf, getConnectionRow, readCredentials, saveConnection } from "@/server/connections";
import { appOrigin, callbackPath } from "@/server/origin";
import { syncConnection } from "@/server/sync";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Where providers send the browser back after the user approves access. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ family: string }> }) {
  const origin = await appOrigin();
  const back = (q: Record<string, string>) => NextResponse.redirect(`${origin}/connections?${new URLSearchParams(q)}`);

  if (!(await getSessionUser())) return NextResponse.redirect(`${origin}/login`);
  const { family } = await params;
  if (family !== "monzo" && family !== "freeagent" && family !== "enablebanking") return back({ error: "Unknown provider." });

  const sp = req.nextUrl.searchParams;
  const state = sp.get("state");
  const claimed = state ? await consumeOAuthState(db, state) : null;
  if (!claimed || familyOf(claimed.key) !== family) return back({ error: "That sign-in link expired or was already used. Start again." });
  const providerError = sp.get("error_description") ?? sp.get("error");
  if (providerError) return back({ error: `The provider didn't grant access: ${providerError.slice(0, 200)}` });
  const code = sp.get("code");
  if (!code) return back({ error: "No authorisation code was returned." });

  const redirectUri = `${origin}${callbackPath(family)}`;
  const now = new Date().toISOString();
  try {
    if (family === "monzo") {
      const creds = readCredentials<MonzoCredentials>(await getConnectionRow(db, "monzo"));
      if (!creds) return back({ error: "Add your Monzo client ID and secret first." });
      const next = await monzoExchangeCode(fetch, creds, code, redirectUri);
      await saveConnection(db, "monzo", { credentials: next, status: "awaiting_approval", meta: { authorizedAt: now }, lastError: null });
      await audit(db, "connection.connect", null, { key: "monzo" });
      return back({ notice: "monzo-approve" });
    }

    if (family === "freeagent") {
      const creds = readCredentials<FreeAgentCredentials>(await getConnectionRow(db, "freeagent"));
      if (!creds) return back({ error: "Add your FreeAgent OAuth identifier and secret first." });
      const next = await freeagentExchangeCode(fetch, creds, code, redirectUri);
      await saveConnection(db, "freeagent", { credentials: next, status: "connected", meta: { authorizedAt: now }, lastError: null });
      await audit(db, "connection.connect", null, { key: "freeagent" });
      await syncConnection(db, "freeagent"); // lists the bank accounts so they can be linked
      return back({ notice: "connected", key: "freeagent" });
    }

    // Enable Banking
    const app = readCredentials<EnableBankingApp>(await getConnectionRow(db, "enablebanking"));
    if (!app) return back({ error: "Add your Enable Banking application first." });
    const key = String(claimed.context.key);
    const aspspName = String(claimed.context.aspspName);
    const psuType = claimed.context.psuType === "business" ? "business" : "personal";
    const session = await new EnableBankingClient(app, fetch).createSession(code);
    const validUntil = session.access?.valid_until ?? new Date(Date.now() + 90 * 86400_000).toISOString();
    const creds: EnableBankingSession = { sessionId: session.session_id, validUntil, aspspName, psuType };
    await saveConnection(db, key, {
      credentials: creds,
      status: "connected",
      label: aspspName,
      meta: { authorizedAt: now, validUntil, aspspName, psuType },
      remoteAccounts: mapEbAccounts(session.accounts, aspspName),
      lastError: null,
    });
    await audit(db, "connection.connect", null, { key });
    await syncConnection(db, key); // picks up history while the fresh consent allows it
    return back({ notice: "connected", key });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Connecting failed";
    console.error("[connect]", family, msg);
    return back({ error: msg.slice(0, 300) });
  }
}
