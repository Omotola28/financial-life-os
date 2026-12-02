"use client";

import { useActionState, useState } from "react";
import { saveOverrideAction } from "../actions";

const KINDS: [string, string][] = [
  ["spending", "Spending"],
  ["income", "Income"],
  ["refund", "Refund"],
  ["fee", "Fee"],
  ["interest", "Interest"],
  ["dividend", "Dividend"],
  ["transfer", "Transfer (own accounts)"],
  ["investment_contribution", "Investment contribution"],
  ["company_personal", "OMS Digital ↔ me"],
  ["unknown", "Unknown"],
];

const CP: [string, string][] = [
  ["salary", "Salary"],
  ["dividend", "Dividend"],
  ["expense_reimbursement", "Expense reimbursement"],
  ["directors_loan_to_me", "Director's loan (company → me)"],
  ["directors_loan_repaid_by_me", "Director's loan (me → company)"],
  ["other", "Other"],
];

type Txn = {
  id: string;
  kind: string;
  categoryId: string | null;
  cp: string | null;
  note: string | null;
  version: number | null;
  reviewed: boolean;
  autoConfidence: string;
  hasOverride: boolean;
  suggestedPattern: string;
};

export function TxnEditor({ txn, categories }: { txn: Txn; categories: { id: string; name: string; group: string }[] }) {
  const [state, action, pending] = useActionState(saveOverrideAction, undefined);
  const [kind, setKind] = useState(txn.kind);
  const [rule, setRule] = useState(false);
  const showCategory = ["spending", "refund", "income", "fee", "interest", "dividend"].includes(kind);
  return (
    <form action={action}>
      <input type="hidden" name="id" value={txn.id} />
      <input type="hidden" name="version" value={txn.version ?? ""} />
      <div className="row-form">
        <label className="sr-only" htmlFor={`k-${txn.id}`} style={{ position: "absolute", left: -9999 }}>Type</label>
        <select id={`k-${txn.id}`} name="kind" value={kind} onChange={(e) => setKind(e.target.value)}>
          {KINDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        {showCategory && (
          <>
            <label htmlFor={`c-${txn.id}`} style={{ position: "absolute", left: -9999 }}>Category</label>
            <select id={`c-${txn.id}`} name="categoryId" defaultValue={txn.categoryId ?? ""}>
              <option value="">No category</option>
              {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </>
        )}
        {!showCategory && <input type="hidden" name="categoryId" value="" />}
        {kind === "company_personal" && (
          <>
            <label htmlFor={`cp-${txn.id}`} style={{ position: "absolute", left: -9999 }}>OMS Digital classification</label>
            <select id={`cp-${txn.id}`} name="cp" defaultValue={txn.cp ?? ""} required>
              <option value="" disabled>What was this?</option>
              {CP.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </>
        )}
        <button type="submit" className="small" disabled={pending}>{txn.hasOverride ? "Update" : "Confirm"}</button>
      </div>
      <details style={{ marginTop: 4 }}>
        <summary style={{ fontSize: "0.85rem" }}>Note / rule</summary>
        <input name="note" defaultValue={txn.note ?? ""} placeholder="Note" maxLength={500} style={{ marginTop: 4 }} />
        <label className="check" style={{ fontSize: "0.85rem", marginTop: 4 }}>
          <input type="checkbox" name="makeRule" checked={rule} onChange={(e) => setRule(e.target.checked)} />
          <span>Apply to future transactions containing</span>
        </label>
        {rule && <input name="rulePattern" defaultValue={txn.suggestedPattern} maxLength={80} />}
      </details>
      <div style={{ fontSize: "0.8rem", marginTop: 2 }}>
        {txn.reviewed ? <span className="badge">confirmed by you</span> : txn.autoConfidence === "low" ? <span className="badge warn">uncertain</span> : <span className="badge outline">automatic</span>}
      </div>
      {state?.error && <p className="error" role="alert" style={{ fontSize: "0.85rem" }}>{state.error}</p>}
    </form>
  );
}
