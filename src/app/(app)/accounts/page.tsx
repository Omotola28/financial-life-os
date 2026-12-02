import Link from "next/link";
import { db } from "@/db";
import { listAccountsWithLatest } from "@/server/accounts";
import { Ago, Money, SourceBadge, TYPE_LABELS } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function AccountsPage() {
  const accounts = await listAccountsWithLatest(db);
  const groups = [
    { title: "Personal", rows: accounts.filter((a) => a.entityKind === "personal"), cls: "personal" },
    { title: "OMS Digital Ltd", rows: accounts.filter((a) => a.entityKind === "company"), cls: "company" },
  ];
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Accounts</h1>
          <p className="muted">Each balance shows its source and date. Balances are kept as history, never overwritten.</p>
        </div>
        <Link href="/accounts/new" className="button">Add account</Link>
      </div>
      {groups.map((g) => (
        <section key={g.title} className={`card section ${g.cls}`}>
          <h2>{g.title}</h2>
          {g.rows.length === 0 ? (
            <p className="muted">No accounts yet.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Account</th>
                    <th>Type</th>
                    <th className="right">Balance</th>
                    <th>As of</th>
                    <th>Source</th>
                    <th>Transactions</th>
                  </tr>
                </thead>
                <tbody>
                  {g.rows.map((a) => (
                    <tr key={a.id}>
                      <td><Link href={`/accounts/${a.id}`}>{a.name}</Link></td>
                      <td>{TYPE_LABELS[a.type]}{a.accessible && <span className="badge" style={{ marginLeft: 6 }}>accessible</span>}</td>
                      <td className="right"><Money minor={a.latest?.balanceMinor} currency={a.latest?.currency ?? a.currency} /></td>
                      <td>{a.latest ? <Ago date={a.latest.asOf} /> : <span className="badge warn">no balance</span>}</td>
                      <td>{a.latest ? <SourceBadge source={a.latest.source} kind={a.latest.kind} /> : <SourceBadge source={a.source} />}</td>
                      <td className="muted">{a.txnCount ? `${a.txnCount} · ${a.txnFrom} → ${a.txnTo}` : "none"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ))}
      <p className="explain">
        Credit card and loan balances are shown as negative (money owed). Company balances never count towards your personal net worth.
      </p>
    </>
  );
}
