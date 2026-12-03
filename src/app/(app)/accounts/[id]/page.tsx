import Link from "next/link";
import { notFound } from "next/navigation";
import { db } from "@/db";
import { balanceHistory, getAccount, importHistory, LIABILITY_TYPES } from "@/server/accounts";
import { Money, SourceBadge, TYPE_LABELS } from "@/components/ui";
import { AddBalanceForm, EditAccountForm } from "../forms";

export const dynamic = "force-dynamic";

export default async function AccountPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const row = await getAccount(db, id);
  if (!row) notFound();
  const { account: a, entity } = row;
  const [history, imports] = await Promise.all([balanceHistory(db, id), importHistory(db, id)]);
  const isLiability = LIABILITY_TYPES.has(a.type);
  const isValuation = a.type === "isa" || a.type === "pension";

  return (
    <>
      <div className="page-head">
        <div>
          <p className="muted" style={{ margin: 0 }}><Link href="/accounts">Accounts</Link> / {entity.name}</p>
          <h1>{a.name}</h1>
          <p className="muted">{TYPE_LABELS[a.type]} · {a.currency} · data via {a.source === "csv" ? "CSV imports" : a.source === "api" ? "API" : "manual entry"}</p>
        </div>
        <div style={{ display: "flex", gap: "0.5rem" }}>
          <Link href={`/transactions?accountId=${a.id}`} className="button secondary">Transactions</Link>
          <Link href={`/import?accountId=${a.id}`} className="button">Import statement</Link>
        </div>
      </div>

      {a.provider === "aviva" && (
        <p className="callout info">Aviva has no supported personal pension connection here. Add dated valuations from your statements or the Aviva app.</p>
      )}
      {a.provider === "trading212" && (
        <p className="callout info">Trading 212 API connection comes in a later stage. Until then, add dated valuations manually.</p>
      )}

      <div className="grid">
        <section className="card">
          <h2>{isValuation ? "Add a valuation" : "Add a balance"}</h2>
          <AddBalanceForm accountId={a.id} isLiability={isLiability} isValuation={isValuation} />
        </section>
        <section className="card">
          <h2>Account settings</h2>
          <EditAccountForm
            id={a.id}
            version={a.version}
            name={a.name}
            accessible={a.accessible}
            includeInNetWorth={a.includeInNetWorth}
            archived={a.archived}
            notes={a.notes}
            isCard={a.type === "credit_card"}
            creditLimit={a.creditLimitMinor != null ? (a.creditLimitMinor / 100).toFixed(2) : ""}
            apr={a.aprBasisPoints != null ? (a.aprBasisPoints / 100).toFixed(2) : ""}
          />
        </section>
      </div>

      <section className="card section" style={{ marginTop: "1.25rem" }}>
        <h2>Balance history</h2>
        {history.length === 0 ? (
          <p className="muted">No balances yet. This account counts as unknown, not £0.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>As of</th><th className="right">Balance</th><th>Source</th><th>Note</th></tr></thead>
              <tbody>
                {history.map((h) => (
                  <tr key={h.id}>
                    <td>{h.asOf.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}</td>
                    <td className="right"><Money minor={h.balanceMinor} currency={h.currency} /></td>
                    <td><SourceBadge source={h.source} kind={h.kind} /></td>
                    <td className="muted">{h.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card section">
        <h2>Imports</h2>
        {imports.length === 0 ? (
          <p className="muted">No statements imported.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>File</th><th>Period</th><th className="right">New</th><th className="right">Duplicates</th><th className="right">Rejected</th><th>Imported</th></tr></thead>
              <tbody>
                {imports.map((b) => (
                  <tr key={b.id}>
                    <td>{b.filename ?? "—"}</td>
                    <td>{b.periodFrom} → {b.periodTo}</td>
                    <td className="right">{b.rowsNew}</td>
                    <td className="right">{b.rowsDuplicate}</td>
                    <td className="right">{b.rowsRejected}</td>
                    <td className="muted">{b.createdAt.toLocaleString("en-GB")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
