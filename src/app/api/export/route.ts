import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/db";
import { getSessionUser } from "@/lib/auth/session";
import { audit } from "@/server/accounts";
import { exportAll, exportTransactionsCsv } from "@/server/backup";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Unauthorised" }, { status: 401 });
  const format = req.nextUrl.searchParams.get("format") === "csv" ? "csv" : "json";
  const stamp = new Date().toISOString().slice(0, 10);
  await audit(db, "export", null, { format });
  if (format === "csv") {
    return new NextResponse(await exportTransactionsCsv(db), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="transactions-${stamp}.csv"`,
        "Cache-Control": "no-store",
      },
    });
  }
  return new NextResponse(JSON.stringify(await exportAll(db), null, 2), {
    headers: {
      "Content-Type": "application/json",
      "Content-Disposition": `attachment; filename="financial-life-os-backup-${stamp}.json"`,
      "Cache-Control": "no-store",
    },
  });
}
