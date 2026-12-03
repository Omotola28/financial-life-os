"use client";

import { useActionState, useState, useTransition } from "react";
import { categoriesFor, type Category } from "@/lib/ai/merchants";
import { formatMinor } from "@/lib/money";
import type { Suggestion } from "@/server/suggestions";
import { acceptAction, saveAiKeyAction, suggestAction } from "./actions";

export function KeyForm() {
  const [state, action, pending] = useActionState(saveAiKeyAction, undefined);
  return (
    <section className="card section">
      <h2>Add a free Groq key</h2>
      <ol>
        <li>Sign up at <a href="https://console.groq.com/keys" target="_blank" rel="noreferrer">console.groq.com/keys</a>. Stay on the free plan: it doesn&apos;t need a card.</li>
        <li>Choose <strong>Create API Key</strong> and copy the key.</li>
        <li>Paste it here.</li>
      </ol>
      <form action={action}>
        <div className="field">
          <label htmlFor="apiKey">Groq API key <span className="hint">stored encrypted, never shown again</span></label>
          <input id="apiKey" name="apiKey" type="password" autoComplete="off" required />
        </div>
        <button type="submit" disabled={pending}>{pending ? "Checking…" : "Save and check"}</button>
        {state?.error && <p className="error" role="alert">{state.error}</p>}
      </form>
    </section>
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function Suggester({ merchants, transactions, categories }: { merchants: number; transactions: number; categories: Category[] }) {
  const [rows, setRows] = useState<Suggestion[]>([]);
  /** Chosen category per merchant: an id, "transfer", or "" to skip. */
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [skipped, setSkipped] = useState<string[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const chosen = rows.filter((r) => choices[r.key]);
  const left = merchants - skipped.length;

  const load = () =>
    start(async () => {
      setError(null);
      const res = await suggestAction(skipped);
      if ("error" in res) return setError(res.error);
      setMessage(null);
      setRows(res.suggestions);
      setChoices(Object.fromEntries(res.suggestions.map((s) => [s.key, s.categoryId ?? ""])));
    });

  const accept = () =>
    start(async () => {
      setError(null);
      if (chosen.length) {
        const res = await acceptAction(chosen.map((r) => ({ key: r.key, choice: choices[r.key] })));
        if ("error" in res) return setError(res.error);
        setMessage(`${plural(res.updated, "transaction")} sorted. ${plural(res.rules, "new rule")} for future imports.`);
      }
      setSkipped((s) => [...s, ...rows.filter((r) => !choices[r.key]).map((r) => r.key)]);
      setRows([]);
    });

  return (
    <>
      {message && <p className="callout ok" role="status">{message}</p>}
      {error && <p className="callout danger" role="alert">{error}</p>}

      {rows.length === 0 ? (
        left > 0 ? (
          <section className="card section">
            <p>{plural(merchants, "merchant")} to sort, covering {plural(transactions, "transaction")}.{skipped.length > 0 && ` You've skipped ${skipped.length}.`}</p>
            <button type="button" onClick={load} disabled={pending}>{pending ? "Getting suggestions…" : `Suggest ${left > 40 ? "the next 40" : "categories"}`}</button>
          </section>
        ) : (
          <p className="callout ok">{skipped.length ? "That's everything. The ones you skipped are still in Review." : "No merchants left to sort."}</p>
        )
      ) : (
        <>
          <div className="card table-wrap" style={{ padding: 0 }}>
            <table>
              <thead>
                <tr><th>Merchant</th><th className="right">Transactions</th><th className="right">Total</th><th>Category</th></tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.key}>
                    <td style={{ minWidth: 200 }}>
                      <div>{r.label}</div>
                      <div className="muted" style={{ fontSize: "0.85rem" }}>{r.entityKind === "company" ? "OMS Digital" : "Personal"} · money {r.direction}</div>
                    </td>
                    <td className="right num">{r.count}</td>
                    <td className="right num">{formatMinor(r.totalMinor, r.currency)}</td>
                    <td style={{ minWidth: 220 }}>
                      <select aria-label={`Category for ${r.label}`} value={choices[r.key]} disabled={pending} onChange={(e) => setChoices((c) => ({ ...c, [r.key]: e.target.value }))}>
                        <option value="">Skip for now</option>
                        <option value="transfer">Transfer (own accounts)</option>
                        {categoriesFor(r.direction, categories).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                      </select>
                      {!r.categoryId && <div style={{ marginTop: 4 }}><span className="badge warn">AI wasn&apos;t sure</span></div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="pager">
            <button type="button" onClick={accept} disabled={pending}>
              {pending ? "Saving…" : chosen.length ? `Accept ${plural(chosen.length, "merchant")}` : "Skip all"}
            </button>
          </div>
        </>
      )}
    </>
  );
}
