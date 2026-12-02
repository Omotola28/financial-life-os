import { db } from "@/db";
import { listCategories, listRules } from "@/server/transactions";
import { KIND_LABELS } from "@/components/ui";
import { deleteRuleAction } from "../actions";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  const [rules, categories] = await Promise.all([listRules(db), listCategories(db)]);
  const groups = [...new Set(categories.map((c) => c.group))];
  return (
    <>
      <div className="page-head">
        <div><h1>Settings</h1></div>
      </div>

      <section className="card section">
        <h2>Export and backup</h2>
        <p>Exports contain your financial data only — never passwords, authenticator secrets or provider tokens.</p>
        <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
          <a className="button" href="/api/export?format=json">Full backup (JSON)</a>
          <a className="button secondary" href="/api/export?format=csv">Transactions (CSV)</a>
        </div>
      </section>

      <section className="card section">
        <h2>Classification rules</h2>
        <p className="muted">Created from the &quot;Apply to future transactions&quot; option when you correct a transaction. Rules only change automatic classifications, never your own corrections.</p>
        {rules.length === 0 ? (
          <p className="muted">No rules yet.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>When description contains</th><th>Type</th><th>Category</th><th>Account</th><th /></tr></thead>
              <tbody>
                {rules.map((r) => (
                  <tr key={r.id}>
                    <td><code>{r.pattern}</code></td>
                    <td>{r.kind ? KIND_LABELS[r.kind] : "—"}</td>
                    <td>{r.category_name ?? "—"}</td>
                    <td>{r.account_name ?? "Any"}</td>
                    <td>
                      <form action={deleteRuleAction}>
                        <input type="hidden" name="id" value={r.id} />
                        <button className="small secondary" type="submit">Delete</button>
                      </form>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card section">
        <h2>Categories</h2>
        <p className="muted">The group decides where spending lands: essentials, discretionary, and so on.</p>
        <div className="grid">
          {groups.map((g) => (
            <div key={g}>
              <h3 style={{ textTransform: "capitalize" }}>{g}</h3>
              <ul style={{ margin: 0, paddingLeft: "1.1rem" }}>
                {categories.filter((c) => c.group === g).map((c) => <li key={c.id}>{c.name}</li>)}
              </ul>
            </div>
          ))}
        </div>
      </section>

      <section className="card section">
        <h2>Connections</h2>
        <p>Monzo, Trading 212 and FreeAgent connections are built in a later stage. Nothing in this app can make payments, transfers or trades.</p>
      </section>
    </>
  );
}
