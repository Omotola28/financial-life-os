import Link from "next/link";
import { db } from "@/db";
import { listAccountsWithLatest } from "@/server/accounts";
import { linkedSides, listCategories, listFilterSchema, listTransactions, TXN_KINDS } from "@/server/transactions";
import { KIND_LABELS, Money } from "@/components/ui";
import { linkAction, refreshTransfersAction, resetOverrideAction } from "../actions";
import { TxnEditor } from "./editor";

export const dynamic = "force-dynamic";

export default async function TransactionsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const parsed = listFilterSchema.safeParse(Object.fromEntries(Object.entries(sp).filter(([, v]) => v !== undefined && v !== "")));
  const f = parsed.success ? parsed.data : listFilterSchema.parse({});
  const [{ rows, total, pageSize }, accounts, categories] = await Promise.all([
    listTransactions(db, f),
    listAccountsWithLatest(db),
    listCategories(db),
  ]);
  const linkInfo = await linkedSides(db, rows.map((r) => r.suggested_link_id ?? r.confirmed_link_id).filter((x): x is string => !!x));
  const reviewMode = f.review === "needs";
  const qs = (patch: Record<string, string | number | undefined>) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...sp, ...patch })) if (v !== undefined && v !== "") p.set(k, String(v));
    return `?${p}`;
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>{reviewMode ? "Review" : "Transactions"}</h1>
          <p className="muted">
            {reviewMode
              ? "Items the app isn't sure about. Your answer is saved as a correction that later imports never overwrite."
              : "Your corrections are kept separately from imported data and survive re-imports."}
          </p>
        </div>
        <div className="row-form">
          {reviewMode && <Link href="/transactions/suggest" className="button small">Suggest with AI</Link>}
          <form action={refreshTransfersAction}>
            <button type="submit" className="secondary small">Find transfer matches</button>
          </form>
        </div>
      </div>

      <form className="card section" method="get" role="search" aria-label="Filter transactions">
        {reviewMode && <input type="hidden" name="review" value="needs" />}
        <div className="inline">
          <div className="field">
            <label htmlFor="q">Search</label>
            <input id="q" name="q" type="search" defaultValue={f.q} placeholder="Description, merchant or note" />
          </div>
          <div className="field">
            <label htmlFor="entity">Entity</label>
            <select id="entity" name="entity" defaultValue={f.entity ?? ""}>
              <option value="">Both</option>
              <option value="personal">Personal</option>
              <option value="company">OMS Digital</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="accountId">Account</label>
            <select id="accountId" name="accountId" defaultValue={f.accountId ?? ""}>
              <option value="">All</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="kind">Type</label>
            <select id="kind" name="kind" defaultValue={f.kind ?? ""}>
              <option value="">All</option>
              {TXN_KINDS.map((k) => <option key={k} value={k}>{KIND_LABELS[k]}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="categoryId">Category</label>
            <select id="categoryId" name="categoryId" defaultValue={f.categoryId ?? ""}>
              <option value="">All</option>
              {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="from">From</label>
            <input id="from" name="from" type="date" defaultValue={f.from} />
          </div>
          <div className="field">
            <label htmlFor="to">To</label>
            <input id="to" name="to" type="date" defaultValue={f.to} />
          </div>
          <div className="field" style={{ flex: "0 0 auto" }}>
            <button type="submit">Filter</button>
          </div>
        </div>
      </form>

      <p className="muted">{total} transaction{total === 1 ? "" : "s"}{reviewMode ? " to review" : ""}</p>

      {rows.length === 0 ? (
        <p className="callout ok">{reviewMode ? "Nothing to review." : "No transactions match."}</p>
      ) : (
        <div className="card table-wrap" style={{ padding: 0 }}>
          <table>
            <thead>
              <tr><th>Date</th><th>Description</th><th className="right">Amount</th><th>Classification</th></tr>
            </thead>
            <tbody>
              {rows.map((t) => {
                const link = linkInfo.get(t.suggested_link_id ?? t.confirmed_link_id ?? "");
                const otherAccount = link ? (link.out_id === t.id ? link.in_account : link.out_account) : null;
                return (
                  <tr key={t.id}>
                    <td className="num">{t.posted_on}</td>
                    <td style={{ minWidth: 220 }}>
                      <div>{t.description}</div>
                      <div className="muted" style={{ fontSize: "0.85rem" }}>
                        {t.account_name} · {t.entity_name}
                        {t.original_currency && <> · originally <Money minor={t.original_amount_minor} currency={t.original_currency} /></>}
                      </div>
                      {t.confirmed_link_id && otherAccount && <div className="badge" style={{ marginTop: 4 }}>Linked with {otherAccount}</div>}
                      {t.suggested_link_id && otherAccount && (
                        <div className="callout warn" style={{ margin: "0.4rem 0 0", padding: "0.4rem 0.6rem" }}>
                          Looks like a transfer {link!.out_id === t.id ? "to" : "from"} <strong>{otherAccount}</strong>.
                          <div className="row-form" style={{ marginTop: 4 }}>
                            <form action={linkAction}>
                              <input type="hidden" name="linkId" value={t.suggested_link_id} />
                              <input type="hidden" name="status" value="confirmed" />
                              <button className="small" type="submit">Yes, link them</button>
                            </form>
                            <form action={linkAction}>
                              <input type="hidden" name="linkId" value={t.suggested_link_id} />
                              <input type="hidden" name="status" value="rejected" />
                              <button className="small secondary" type="submit">No</button>
                            </form>
                          </div>
                        </div>
                      )}
                    </td>
                    <td className="right"><Money minor={t.amount_minor} currency={t.currency} /></td>
                    <td style={{ minWidth: 280 }}>
                      <TxnEditor
                        txn={{
                          id: t.id,
                          kind: t.kind,
                          categoryId: t.category_id,
                          cp: t.company_personal_class,
                          note: t.note,
                          version: t.override_version,
                          reviewed: t.reviewed,
                          autoConfidence: t.auto_confidence,
                          hasOverride: t.has_override,
                          suggestedPattern: (t.merchant ?? t.description).replace(/\d{3,}.*$/, "").trim().slice(0, 40),
                        }}
                        categories={categories.map((c) => ({ id: c.id, name: c.name, group: c.group }))}
                      />
                      {t.has_override && (
                        <form action={resetOverrideAction} style={{ marginTop: 4 }}>
                          <input type="hidden" name="id" value={t.id} />
                          <button type="submit" className="small secondary" title="Remove your correction and use the automatic classification">Reset to automatic</button>
                        </form>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {total > pageSize && (
        <div className="pager">
          {f.page > 1 && <Link href={qs({ page: f.page - 1 })} className="button secondary small">Previous</Link>}
          <span className="muted">Page {f.page} of {Math.ceil(total / pageSize)}</span>
          {f.page * pageSize < total && <Link href={qs({ page: f.page + 1 })} className="button secondary small">Next</Link>}
        </div>
      )}
    </>
  );
}
