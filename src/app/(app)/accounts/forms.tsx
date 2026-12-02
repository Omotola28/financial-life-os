"use client";

import { useActionState, useState } from "react";
import { addBalanceAction, createAccountAction, updateAccountAction, type ActionResult } from "../actions";

const PROVIDER_DEFAULTS: Record<string, { entity: string; type: string; source: string; name: string }> = {
  lloyds: { entity: "personal", type: "current", source: "csv", name: "Lloyds current account" },
  monzo: { entity: "personal", type: "current", source: "csv", name: "Monzo current account" },
  amex: { entity: "personal", type: "credit_card", source: "csv", name: "American Express" },
  trading212: { entity: "personal", type: "isa", source: "manual", name: "Trading 212 Stocks & Shares ISA" },
  aviva: { entity: "personal", type: "pension", source: "manual", name: "Aviva pension" },
  mettle: { entity: "oms-digital", type: "current", source: "manual", name: "Mettle" },
  capital_on_tap: { entity: "oms-digital", type: "credit_card", source: "manual", name: "Capital on Tap" },
  other: { entity: "personal", type: "current", source: "manual", name: "" },
};

function Status({ state }: { state: ActionResult | undefined }) {
  if (state?.error) return <p className="error" role="alert">{state.error}</p>;
  if (state?.message) return <p role="status">{state.message}</p>;
  return null;
}

export function NewAccountForm() {
  const [state, action, pending] = useActionState(createAccountAction, undefined);
  const [p, setP] = useState("lloyds");
  const d = PROVIDER_DEFAULTS[p];
  return (
    <form action={action} key={p}>
      <div className="field">
        <label htmlFor="provider">Provider</label>
        <select id="provider" name="provider" value={p} onChange={(e) => setP(e.target.value)}>
          <option value="lloyds">Lloyds</option>
          <option value="monzo">Monzo</option>
          <option value="amex">American Express</option>
          <option value="trading212">Trading 212</option>
          <option value="aviva">Aviva</option>
          <option value="mettle">Mettle (OMS Digital)</option>
          <option value="capital_on_tap">Capital on Tap (OMS Digital)</option>
          <option value="other">Other</option>
        </select>
      </div>
      <div className="field">
        <label htmlFor="name">Name</label>
        <input id="name" name="name" defaultValue={d.name} required maxLength={80} />
      </div>
      <div className="inline">
        <div className="field">
          <label htmlFor="entitySlug">Belongs to</label>
          <select id="entitySlug" name="entitySlug" defaultValue={d.entity}>
            <option value="personal">Personal</option>
            <option value="oms-digital">OMS Digital Ltd</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="type">Type</label>
          <select id="type" name="type" defaultValue={d.type}>
            <option value="current">Current account</option>
            <option value="savings">Savings</option>
            <option value="credit_card">Credit card</option>
            <option value="isa">Stocks &amp; Shares ISA</option>
            <option value="pension">Pension</option>
            <option value="loan">Loan</option>
            <option value="other_asset">Other asset</option>
            <option value="other_liability">Other liability</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="source">Data source</label>
          <select id="source" name="source" defaultValue={d.source}>
            <option value="csv">CSV imports</option>
            <option value="manual">Manual balances</option>
            <option value="api">API (connect later)</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="currency">Currency</label>
          <input id="currency" name="currency" defaultValue="GBP" maxLength={3} />
        </div>
      </div>
      <div className="field">
        <label className="check">
          <input type="checkbox" name="accessible" defaultChecked={d.type === "current"} />
          <span>Accessible cash <span className="hint">— money you could spend this week (current accounts, instant-access savings). Ignored for cards, ISAs and pensions.</span></span>
        </label>
      </div>
      <div className="field">
        <label className="check">
          <input type="checkbox" name="includeInNetWorth" defaultChecked />
          <span>Include in net worth</span>
        </label>
      </div>
      <Status state={state} />
      <button type="submit" disabled={pending}>Create account</button>
    </form>
  );
}

export function AddBalanceForm({ accountId, isLiability, isValuation }: { accountId: string; isLiability: boolean; isValuation: boolean }) {
  const [state, action, pending] = useActionState(addBalanceAction, undefined);
  const today = new Date().toISOString().slice(0, 10);
  return (
    <form action={action}>
      <input type="hidden" name="accountId" value={accountId} />
      <div className="inline">
        <div className="field">
          <label htmlFor="amount">{isLiability ? "Amount owed (£)" : isValuation ? "Valuation (£)" : "Balance (£)"}</label>
          <input id="amount" name="amount" inputMode="decimal" placeholder="0.00" required />
        </div>
        <div className="field">
          <label htmlFor="asOf">As of</label>
          <input id="asOf" name="asOf" type="date" defaultValue={today} max={today} required />
        </div>
        <div className="field">
          <label htmlFor="note">Note <span className="hint">optional</span></label>
          <input id="note" name="note" maxLength={200} placeholder={isValuation ? "e.g. Annual statement" : ""} />
        </div>
      </div>
      {!isLiability && (
        <div className="field">
          <label className="check"><input type="checkbox" name="negative" /> <span>Overdrawn (negative balance)</span></label>
        </div>
      )}
      <Status state={state} />
      <button type="submit" disabled={pending}>Save balance</button>
    </form>
  );
}

export function EditAccountForm(props: {
  id: string;
  version: number;
  name: string;
  accessible: boolean;
  includeInNetWorth: boolean;
  archived: boolean;
  notes: string | null;
  isCard: boolean;
  creditLimit: string;
  apr: string;
}) {
  const [state, action, pending] = useActionState(updateAccountAction, undefined);
  return (
    <form action={action}>
      <input type="hidden" name="id" value={props.id} />
      <input type="hidden" name="version" value={props.version} />
      <div className="field">
        <label htmlFor="ename">Name</label>
        <input id="ename" name="name" defaultValue={props.name} required />
      </div>
      {props.isCard && (
        <div className="inline">
          <div className="field">
            <label htmlFor="creditLimit">Credit limit (£)</label>
            <input id="creditLimit" name="creditLimit" inputMode="decimal" defaultValue={props.creditLimit} />
          </div>
          <div className="field">
            <label htmlFor="apr">Interest rate (APR %)</label>
            <input id="apr" name="apr" inputMode="decimal" defaultValue={props.apr} />
          </div>
        </div>
      )}
      <div className="field">
        <label htmlFor="notes">Notes</label>
        <textarea id="notes" name="notes" rows={2} defaultValue={props.notes ?? ""} />
      </div>
      <label className="check"><input type="checkbox" name="accessible" defaultChecked={props.accessible} /> <span>Accessible cash</span></label>
      <label className="check"><input type="checkbox" name="includeInNetWorth" defaultChecked={props.includeInNetWorth} /> <span>Include in net worth</span></label>
      <label className="check" style={{ marginBottom: "0.75rem" }}><input type="checkbox" name="archived" defaultChecked={props.archived} /> <span>Archived (closed account; history kept)</span></label>
      <Status state={state} />
      <button type="submit" className="secondary" disabled={pending}>Save changes</button>
    </form>
  );
}
