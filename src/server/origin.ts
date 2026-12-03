import { headers } from "next/headers";

/**
 * Public origin used to build OAuth redirect URLs. These must match what is registered
 * with each provider exactly, so APP_URL (e.g. https://financial-life-os-one.vercel.app)
 * wins when set; otherwise the request's own host is used.
 */
export async function appOrigin() {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/$/, "");
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "localhost:3000";
  const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https");
  return `${proto}://${host}`;
}

export const callbackPath = (family: "monzo" | "freeagent" | "enablebanking") => `/api/connections/callback/${family}`;
