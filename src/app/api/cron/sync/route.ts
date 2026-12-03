import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/db";
import { safeEqual } from "@/lib/crypto";
import { syncAll } from "@/server/sync";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Daily sync, triggered by the Vercel schedule in vercel.json.
 * Public URL, so it only runs with `Authorization: Bearer $CRON_SECRET` (Vercel sends this).
 */
async function handle(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  const auth = req.headers.get("authorization") ?? "";
  if (!secret || secret.length < 16 || !safeEqual(auth, `Bearer ${secret}`)) {
    return NextResponse.json({ error: "Unauthorised" }, { status: 401 });
  }
  const results = await syncAll(db);
  // Summary only: names and counts, no account details or credentials.
  return NextResponse.json({
    ran: results.length,
    results: results.map((r) => ({ key: r.key, status: r.status, inserted: r.inserted, message: r.message })),
  });
}

export const GET = handle;
export const POST = handle;
