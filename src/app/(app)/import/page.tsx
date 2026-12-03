import { db } from "@/db";
import { listAccountsWithLatest } from "@/server/accounts";
import { PRESETS } from "@/lib/csv/mapping";
import { getSetting } from "@/server/overview";
import { Importer } from "./importer";

export const dynamic = "force-dynamic";

export default async function ImportPage({ searchParams }: { searchParams: Promise<{ accountId?: string }> }) {
  const { accountId } = await searchParams;
  const accounts = (await listAccountsWithLatest(db)).map((a) => ({ id: a.id, name: a.name, entityName: a.entityName, provider: a.provider }));
  const reviewStart = await getSetting<string>(db, "review_period_start", "2026-04-06");
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Import statements</h1>
          <p className="muted">
            Upload a CSV export or a PDF statement and preview everything before it&apos;s saved. Re-importing an overlapping statement is safe: rows already
            imported are skipped. PDFs are read in your browser; only the transaction rows are sent.
          </p>
        </div>
      </div>
      <details className="card section">
        <summary>Where to get each export</summary>
        <ul>
          <li><strong>Monzo:</strong> export a CSV statement from the Monzo app (search Help for &quot;export statement&quot; if the menu has moved), starting {reviewStart}. The API only returns ~90 days, so CSV fills the gap.</li>
          <li><strong>Lloyds:</strong> online banking → account → View statements → Export → CSV. If one export doesn't cover the whole period, import several; overlaps are handled.</li>
          <li><strong>American Express:</strong> online account → Statements &amp; activity → Download → CSV.</li>
        </ul>
        <p className="muted">
          <strong>PDF statements:</strong> download the statement PDF from online banking (not a scan or photo). Rows are read from the table of
          transactions; the running balance, when shown, is used to check them. CSV is still the most reliable when your bank offers it.
        </p>
        <p className="muted">Recognised layouts: {PRESETS.map((p) => p.label).join(", ")}. Anything else can be mapped by hand and is remembered.</p>
      </details>
      {accounts.length === 0 ? (
        <p className="callout info">Add an account first.</p>
      ) : (
        <Importer accounts={accounts} initialAccountId={accountId} />
      )}
    </>
  );
}
