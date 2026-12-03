import Link from "next/link";
import { db } from "@/db";
import { overview, previousMonth, spendingByCategory } from "@/server/overview";
import { BucketNotes, BucketValue, Money, StatLink } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function OverviewPage({ searchParams }: { searchParams: Promise<{ month?: string }> }) {
  const now = new Date();
  const { month } = await searchParams;
  const ym = month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month) ? month : now.toISOString().slice(0, 7);
  const o = await overview(db, now, ym);
  const monthName = new Date(`${ym}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
  const prevYm = previousMonth(ym);
  const nextYm = nextMonth(ym);
  const isCurrent = ym === now.toISOString().slice(0, 7);
  const cf = o.thisMonth.byCurrency.find((c) => c.currency === "GBP");
  const lastCf = o.lastMonth.byCurrency.find((c) => c.currency === "GBP");
  const byCat = await spendingByCategory(db, o.thisMonth.start, o.thisMonth.end);
  const lateCoverage = o.coverage.filter((c) => c.startsLate);
  const hasAccounts = o.accounts.length > 0;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Overview</h1>
          <p className="muted">
            Personal and OMS Digital kept separate. Review period starts {fmtDate(o.reviewStart)}.
          </p>
        </div>
      </div>

      {!hasAccounts && (
        <div className="callout info">
          <strong>Start here:</strong> <Link href="/accounts/new">add your accounts</Link>, then{" "}
          <Link href="/import">import statements (CSV or PDF)</Link> from {fmtDate(o.reviewStart)} onwards.
        </div>
      )}

      <section className="card section" aria-labelledby="attn">
        <h2 id="attn">Needs your attention</h2>
        <ul style={{ margin: 0, paddingLeft: "1.2rem" }}>
          {o.needsReview > 0 ? (
            <li>
              <Link href="/transactions?review=needs">{o.needsReview} transaction{o.needsReview > 1 ? "s" : ""} to review</Link> — uncertain
              classifications, suggested transfers or OMS Digital payments without a type.
            </li>
          ) : (
            <li>No transactions waiting for review.</li>
          )}
          {o.nw.netWorth.unknownAccountIds.length + o.nw.company.net.unknownAccountIds.length > 0 && (
            <li>
              <Link href="/accounts">
                {o.nw.netWorth.unknownAccountIds.length + o.nw.company.net.unknownAccountIds.length} account(s) have no balance yet
              </Link>{" "}
              — they are left out of totals, not counted as £0.
            </li>
          )}
          {o.nw.netWorth.staleAccountIds.length > 0 && (
            <li>
              <Link href="/accounts">{o.nw.netWorth.staleAccountIds.length} balance(s) are more than 35 days old.</Link>
            </li>
          )}
          {lateCoverage.map((c) => (
            <li key={c.id}>
              <Link href={`/accounts/${c.id}`}>{c.name}</Link>:{" "}
              {c.from ? `transactions only start ${fmtDate(c.from)}` : "no transactions imported"} — figures before then are incomplete.
            </li>
          ))}
        </ul>
      </section>

      <h2>Personal</h2>
      <div className="grid" style={{ marginBottom: "1.25rem" }}>
        <StatLink href="/accounts" label="Net worth" sub={<BucketNotes bucket={o.nw.netWorth} />}>
          <BucketValue bucket={o.nw.netWorth} />
        </StatLink>
        <StatLink href="/accounts" label="Accessible cash" sub={<><span>Current accounts and instant-access savings</span><BucketNotes bucket={o.nw.accessibleCash} /></>}>
          <BucketValue bucket={o.nw.accessibleCash} />
        </StatLink>
        <StatLink href="/accounts" label="Debt" sub={<BucketNotes bucket={o.nw.debt} />}>
          <BucketValue bucket={o.nw.debt} />
        </StatLink>
        <StatLink href="/accounts" label="Investments (ISA)" sub={<BucketNotes bucket={o.nw.investments} />}>
          <BucketValue bucket={o.nw.investments} />
        </StatLink>
        <StatLink href="/accounts" label="Pension" sub={<><span>Counted in net worth, never as spending money</span><BucketNotes bucket={o.nw.pension} /></>}>
          <BucketValue bucket={o.nw.pension} />
        </StatLink>
      </div>
      <p className="explain">
        <strong>Net worth</strong> is what you own minus what you owe, using each account&apos;s latest recorded balance. Company money is excluded.
        Accounts with no balance are listed as unknown rather than treated as £0.
      </p>

      <section className="card section personal" style={{ marginTop: "1.25rem" }} aria-labelledby="cf">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: "0.5rem", flexWrap: "wrap" }}>
          <h2 id="cf">
            {monthName}: in and out <span className="muted" style={{ fontWeight: 400 }}>(personal, GBP)</span>
          </h2>
          <nav aria-label="Choose month" style={{ display: "flex", gap: "0.4rem" }}>
            <Link className="button secondary small" href={`/?month=${prevYm}`}>← {shortMonth(prevYm)}</Link>
            {!isCurrent && <Link className="button secondary small" href={`/?month=${nextYm}`}>{shortMonth(nextYm)} →</Link>}
          </nav>
        </div>
        {!cf ? (
          <p className="muted">No personal transactions imported for this month yet.</p>
        ) : (
          <>
            <div className="grid">
              <Figure label="Income" value={cf.income} prev={lastCf?.income} />
              <Figure label="Spending" value={cf.spending} prev={lastCf?.spending} />
              <Figure label="Net cash flow" value={cf.net} prev={lastCf?.net} />
              <Figure label="Saved / invested" value={cf.invested} prev={lastCf?.invested} />
            </div>
            <table style={{ marginTop: "1rem" }}>
              <tbody>
                <tr><td>Essentials (incl. interest &amp; fees)</td><td className="right"><Money minor={cf.essentials} /></td></tr>
                <tr><td>Discretionary</td><td className="right"><Money minor={cf.discretionary} /></td></tr>
                <tr><td>Spending without a category</td><td className="right"><Money minor={cf.uncategorisedSpending} /></td></tr>
                {cf.reimbursed !== 0 && <tr><td>Expenses reimbursed by OMS Digital (not income)</td><td className="right"><Money minor={cf.reimbursed} /></td></tr>}
                {cf.directorsLoanNet !== 0 && <tr><td>Director&apos;s loan movement (not income)</td><td className="right"><Money minor={cf.directorsLoanNet} signed /></td></tr>}
              </tbody>
            </table>
            {cf.needsClassification > 0 && (
              <p className="callout warn" style={{ marginTop: "0.75rem" }}>
                {cf.needsClassification} transaction(s) are left out of these figures until you classify them.{" "}
                <Link href="/transactions?review=needs">Review now</Link>
              </p>
            )}
            <p className="explain">
              Card purchases count as spending when you make them. Card repayments and moves between your own accounts are transfers, so the same
              money is never counted twice. {isCurrent ? "Month to date; the previous month's full figure is shown for comparison." : "The previous month is shown for comparison."}
            </p>
          </>
        )}
      </section>

      {byCat.length > 0 && (
        <section className="card section" aria-labelledby="cats">
          <h2 id="cats">Spending by category, {monthName}</h2>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Category</th><th>Type</th><th className="right">Spent</th><th className="right">Items</th></tr></thead>
              <tbody>
                {byCat.map((c) => (
                  <tr key={c.category ?? "none"}>
                    <td>{c.category ?? <span className="muted">Uncategorised</span>}</td>
                    <td className="muted">{c.group ?? "—"}</td>
                    <td className="right"><Money minor={c.spentMinor} /></td>
                    <td className="right">{c.count}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <h2 style={{ marginTop: "1.5rem" }}>OMS Digital Ltd</h2>
      <div className="grid">
        <StatLink href="/accounts" label="Company cash" sub={<><span>Not your money to spend. Not the same as profit or available dividends.</span><BucketNotes bucket={o.nw.company.cash} /></>}>
          <BucketValue bucket={o.nw.company.cash} />
        </StatLink>
        <StatLink href="/accounts" label="Company liabilities" sub={<BucketNotes bucket={o.nw.company.liabilities} />}>
          <BucketValue bucket={o.nw.company.liabilities} />
        </StatLink>
      </div>
    </>
  );
}

function Figure({ label, value, prev }: { label: string; value: number; prev?: number }) {
  return (
    <div className="stat">
      <div className="label">{label}</div>
      <div className="value"><Money minor={value} /></div>
      <div className="sub">Previous month: {prev === undefined ? <span className="muted">no data</span> : <Money minor={prev} />}</div>
    </div>
  );
}

function nextMonth(ym: string) {
  const [y, m] = ym.split("-").map(Number);
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
}

function shortMonth(ym: string) {
  return new Date(`${ym}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "short", year: "numeric", timeZone: "UTC" });
}

function fmtDate(iso: string) {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}
