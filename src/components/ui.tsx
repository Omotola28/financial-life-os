import Link from "next/link";
import { formatMinor } from "@/lib/money";
import type { Bucket } from "@/lib/metrics/networth";

export function Money({ minor, currency = "GBP", signed, className }: { minor: number | null | undefined; currency?: string; signed?: boolean; className?: string }) {
  if (minor == null) return <span className={`num muted ${className ?? ""}`}>Unknown</span>;
  return <span className={`num ${minor < 0 ? "neg" : ""} ${className ?? ""}`}>{formatMinor(minor, currency, { signed })}</span>;
}

/** Shows a bucket's totals per currency, plus how many accounts are unknown or stale. */
export function BucketValue({ bucket }: { bucket: Bucket }) {
  const entries = Object.entries(bucket.totals);
  const allUnknown = bucket.accountIds.length > 0 && bucket.unknownAccountIds.length === bucket.accountIds.length;
  if (bucket.accountIds.length === 0) return <span className="muted">No accounts</span>;
  if (allUnknown) return <span className="muted">Unknown</span>;
  return (
    <>
      {entries.map(([ccy, v], i) => (
        <span key={ccy}>
          {i > 0 && <span className="muted"> + </span>}
          <Money minor={v} currency={ccy} />
        </span>
      ))}
    </>
  );
}

export function BucketNotes({ bucket }: { bucket: Bucket }) {
  const parts: React.ReactNode[] = [];
  if (bucket.unknownAccountIds.length)
    parts.push(
      <span key="u" className="badge warn">
        {bucket.unknownAccountIds.length} account{bucket.unknownAccountIds.length > 1 ? "s" : ""} with no balance — not counted
      </span>,
    );
  if (bucket.staleAccountIds.length)
    parts.push(
      <span key="s" className="badge warn">
        {bucket.staleAccountIds.length} stale balance{bucket.staleAccountIds.length > 1 ? "s" : ""}
      </span>,
    );
  if (Object.keys(bucket.totals).length > 1)
    parts.push(
      <span key="c" className="badge outline">
        Multiple currencies, not converted
      </span>,
    );
  return parts.length ? <div style={{ display: "flex", gap: "0.35rem", flexWrap: "wrap", marginTop: "0.4rem" }}>{parts}</div> : null;
}

export function SourceBadge({ source, kind }: { source: string; kind?: string | null }) {
  if (kind === "accounting") return <span className="badge outline">FreeAgent accounting balance</span>;
  const label = source === "api" ? "Live API" : source === "csv" ? "CSV" : "Manual";
  return <span className="badge outline">{label}</span>;
}

export function Ago({ date }: { date: Date | null }) {
  if (!date) return <span className="muted">never</span>;
  const days = Math.floor((Date.now() - date.getTime()) / 86400_000);
  const label = date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  return (
    <span title={date.toISOString()}>
      {label}
      {days > 35 && <span className="badge warn" style={{ marginLeft: 6 }}>stale · {days}d</span>}
    </span>
  );
}

export const KIND_LABELS: Record<string, string> = {
  spending: "Spending",
  income: "Income",
  refund: "Refund",
  fee: "Fee",
  interest: "Interest",
  dividend: "Dividend",
  transfer: "Transfer (own accounts)",
  investment_contribution: "Investment contribution",
  company_personal: "OMS Digital ↔ me",
  unknown: "Unknown",
};

export const CP_LABELS: Record<string, string> = {
  salary: "Salary",
  dividend: "Dividend",
  expense_reimbursement: "Expense reimbursement",
  directors_loan_to_me: "Director's loan (company → me)",
  directors_loan_repaid_by_me: "Director's loan (me → company)",
  other: "Other",
};

export const TYPE_LABELS: Record<string, string> = {
  current: "Current account",
  savings: "Savings",
  credit_card: "Credit card",
  isa: "Stocks & Shares ISA",
  pension: "Pension",
  loan: "Loan",
  other_asset: "Other asset",
  other_liability: "Other liability",
};

export function StatLink({ href, label, children, sub }: { href: string; label: string; children: React.ReactNode; sub?: React.ReactNode }) {
  return (
    <div className="card stat">
      <div className="label">{label}</div>
      <Link href={href} className="value">
        {children}
      </Link>
      {sub && <div className="sub">{sub}</div>}
    </div>
  );
}
