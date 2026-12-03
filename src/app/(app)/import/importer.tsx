"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { previewImportAction, commitImportAction } from "../actions";
import type { Preview } from "@/server/imports";
import type { Mapping } from "@/lib/csv/mapping";
import { DATE_FORMATS } from "@/lib/csv/mapping";
import { statementToCsv, type StatementResult } from "@/lib/pdf/statement";
import { PdfPasswordError } from "@/lib/pdf/extract";

type Account = { id: string; name: string; entityName: string; provider: string };

const fmt = (minor: number, ccy: string) =>
  `${minor < 0 ? "−" : ""}${new Intl.NumberFormat("en-GB", { style: "currency", currency: ccy }).format(Math.abs(minor) / 100)}`;

export function Importer({ accounts, initialAccountId }: { accounts: Account[]; initialAccountId?: string }) {
  const [accountId, setAccountId] = useState(initialAccountId && accounts.some((a) => a.id === initialAccountId) ? initialAccountId : accounts[0].id);
  const [file, setFile] = useState<{ name: string; text: string } | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [mapping, setMapping] = useState<Mapping | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [includeFuzzy, setIncludeFuzzy] = useState(false);
  const [recordBalance, setRecordBalance] = useState(true);
  const [pending, start] = useTransition();
  const [pdfInfo, setPdfInfo] = useState<Omit<StatementResult, "csv"> | null>(null);
  const [locked, setLocked] = useState<{ file: File; incorrect: boolean } | null>(null);
  const [password, setPassword] = useState("");
  const [reading, setReading] = useState(false);

  function runPreview(text: string, m?: Mapping) {
    setError(null);
    setDone(null);
    start(async () => {
      const res = await previewImportAction({ accountId, csvText: text, mapping: m });
      if (res.error) {
        setError(res.error);
        return;
      }
      setPreview(res.preview!);
      setMapping(res.preview!.mappingSource === "none" ? defaultMapping(res.preview!.headers) : res.preview!.mapping);
    });
  }

  async function onFile(f: File | undefined) {
    setPreview(null);
    setPdfInfo(null);
    setLocked(null);
    setError(null);
    setDone(null);
    if (!f) return;
    if (isPdf(f)) return readPdf(f);
    if (f.size > 8_000_000) {
      setError("File is larger than 8 MB.");
      return;
    }
    const text = await f.text();
    setFile({ name: f.name, text });
    runPreview(text);
  }

  /** The PDF is read here in the browser; only the extracted rows are sent to the server. */
  async function readPdf(f: File, pw?: string) {
    if (f.size > 30_000_000) {
      setError("PDF is larger than 30 MB.");
      return;
    }
    setReading(true);
    setError(null);
    try {
      const { extractPagesInBrowser } = await import("@/lib/pdf/extract");
      const pages = await extractPagesInBrowser(f, pw);
      const { csv, ...info } = statementToCsv(pages);
      setLocked(null);
      setPassword("");
      setPdfInfo(info);
      setFile({ name: f.name, text: csv });
      runPreview(csv);
    } catch (e) {
      if (e instanceof PdfPasswordError) {
        setLocked({ file: f, incorrect: e.incorrect });
        return;
      }
      setError((e as Error).message);
    } finally {
      setReading(false);
    }
  }

  function commit() {
    if (!file || !mapping) return;
    start(async () => {
      const res = await commitImportAction({
        accountId,
        csvText: file.text,
        filename: file.name,
        mapping,
        includePossibleDuplicates: includeFuzzy,
        recordClosingBalance: recordBalance,
      });
      if (res.error) {
        setError(res.error);
        return;
      }
      const r = res.result!;
      setDone(
        `Imported ${r.inserted} new transaction(s) covering ${r.periodFrom} → ${r.periodTo}. ${r.duplicates} already existed or were skipped, ${r.rejected} rejected. ${r.transferSuggestions} new transfer match(es) suggested.`,
      );
      setPreview(null);
      setFile(null);
      setPdfInfo(null);
    });
  }

  const headers = preview?.headers ?? [];
  const needsMapping = preview && preview.mappingSource === "none";
  const account = accounts.find((a) => a.id === accountId)!;

  return (
    <div className="card">
      <div className="inline">
        <div className="field">
          <label htmlFor="acc">Import into</label>
          <select
            id="acc"
            value={accountId}
            onChange={(e) => {
              setAccountId(e.target.value);
              setPreview(null);
              setFile(null);
              setPdfInfo(null);
              setLocked(null);
            }}
          >
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name} ({a.entityName})
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="file">Statement <span className="hint">CSV or PDF</span></label>
          <input id="file" type="file" accept=".csv,text/csv,.pdf,application/pdf" onChange={(e) => onFile(e.target.files?.[0])} key={accountId + (done ?? "")} />
        </div>
      </div>

      {(pending || reading) && <p role="status">{reading ? "Reading PDF…" : "Working…"}</p>}
      {locked && (
        <form
          className="inline"
          onSubmit={(e) => {
            e.preventDefault();
            readPdf(locked.file, password);
          }}
        >
          <div className="field">
            <label htmlFor="pdf-pw">{locked.incorrect ? "Wrong password — try again" : "This PDF is password-protected"}</label>
            <input id="pdf-pw" type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} />
          </div>
          <button type="submit" disabled={reading || !password}>Open PDF</button>
        </form>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      {done && (
        <p className="callout ok" role="status">
          {done} <Link href={`/transactions?accountId=${accountId}`}>View transactions</Link> · <Link href="/transactions?review=needs">Review</Link>
        </p>
      )}

      {preview && mapping && (
        <>
          {preview.previousFileImport && (
            <p className="callout warn">
              This exact file was already imported{preview.previousFileImport.filename ? ` (${preview.previousFileImport.filename})` : ""}. Nothing new will be added
              unless the mapping changed.
            </p>
          )}
          {pdfInfo && (
            <div className={`callout ${pdfInfo.warnings.length ? "warn" : "info"}`}>
              Read {pdfInfo.rowCount} transaction(s) from the PDF.
              {pdfInfo.balanceCheck && pdfInfo.balanceCheck.matched === pdfInfo.balanceCheck.checked && (
                <> The running balance agrees with every row.</>
              )}{" "}
              PDF layouts vary, so compare a few rows with the statement before importing.
              {pdfInfo.warnings.length > 0 && (
                <ul>
                  {pdfInfo.warnings.map((w) => <li key={w}>{w}</li>)}
                </ul>
              )}
            </div>
          )}
          <p className="muted">
            {preview.mappingSource === "saved" && <>Using your saved mapping for {account.name}.</>}
            {preview.mappingSource === "preset" && <>Recognised as <strong>{preview.presetLabel}</strong>. Check the preview below.</>}
            {needsMapping && <>This layout isn&apos;t recognised. Map the columns below; the mapping is saved for next time.</>}
          </p>

          <details open={!!needsMapping} style={{ marginBottom: "1rem" }}>
            <summary>Column mapping</summary>
            <MappingEditor headers={headers} mapping={mapping} onChange={setMapping} />
            <button type="button" className="secondary" onClick={() => file && runPreview(file.text, mapping)} disabled={pending}>
              Re-run preview with this mapping
            </button>
          </details>

          <div className="grid" style={{ marginBottom: "1rem" }}>
            <div className="stat"><div className="label">New</div><div className="value">{preview.counts.new}</div></div>
            <div className="stat"><div className="label">Already imported</div><div className="value">{preview.counts.duplicate}</div></div>
            <div className="stat"><div className="label">Possible duplicates</div><div className="value">{preview.counts.possibleDuplicate}</div></div>
            <div className="stat"><div className="label">Rejected rows</div><div className="value">{preview.counts.rejected}</div></div>
          </div>
          <p>Period covered: <strong>{preview.periodFrom ?? "—"} → {preview.periodTo ?? "—"}</strong></p>

          {preview.errors.length > 0 && (
            <div className="callout danger">
              <strong>Rows that can&apos;t be read (they won&apos;t be imported):</strong>
              <ul>
                {preview.errors.slice(0, 20).map((e) => (
                  <li key={e.line}>Line {e.line}: {e.message}</li>
                ))}
              </ul>
              {preview.errors.length > 20 && <p>…and {preview.errors.length - 20} more.</p>}
            </div>
          )}

          <div className="table-wrap" style={{ maxHeight: 420, overflowY: "auto", marginBottom: "1rem" }}>
            <table>
              <thead>
                <tr><th>Date</th><th>Description</th><th className="right">Amount</th><th className="right">Balance</th><th>Status</th></tr>
              </thead>
              <tbody>
                {preview.rows.slice(0, 300).map((r) => (
                  <tr key={r.line} className={r.status === "possible_duplicate" ? "flag" : ""}>
                    <td className="num">{r.postedOn}</td>
                    <td>{r.description}{r.originalCurrency && <span className="muted"> ({fmt(r.originalAmountMinor ?? 0, r.originalCurrency)})</span>}</td>
                    <td className={`right num ${r.amountMinor < 0 ? "neg" : ""}`}>{fmt(r.amountMinor, r.currency)}</td>
                    <td className="right num muted">{r.balanceMinor !== null ? fmt(r.balanceMinor, r.currency) : ""}</td>
                    <td>
                      {r.status === "new" && <span className="badge">new</span>}
                      {r.status === "duplicate" && <span className="badge outline">already imported</span>}
                      {r.status === "possible_duplicate" && <span className="badge warn" title={`Matches "${r.possibleDuplicateOf}"`}>possible duplicate</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {preview.rows.length > 300 && <p className="muted">Showing first 300 of {preview.rows.length} rows.</p>}
          </div>
          <p className="muted">Money out is shown negative. Card purchases should be negative and card repayments positive — if not, fix the sign in the mapping.</p>

          {preview.counts.possibleDuplicate > 0 && (
            <label className="check">
              <input type="checkbox" checked={includeFuzzy} onChange={(e) => setIncludeFuzzy(e.target.checked)} />
              <span>Also import the {preview.counts.possibleDuplicate} possible duplicate(s) <span className="hint">(same date and amount as an existing transaction with different wording — usually leave unticked)</span></span>
            </label>
          )}
          {mapping.balanceColumn && (
            <label className="check">
              <input type="checkbox" checked={recordBalance} onChange={(e) => setRecordBalance(e.target.checked)} />
              <span>Save the file&apos;s closing balance to balance history</span>
            </label>
          )}
          <div style={{ marginTop: "0.75rem" }}>
            <button type="button" onClick={commit} disabled={pending || preview.counts.new + (includeFuzzy ? preview.counts.possibleDuplicate : 0) === 0}>
              Import {preview.counts.new + (includeFuzzy ? preview.counts.possibleDuplicate : 0)} transaction(s)
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function isPdf(f: File) {
  return f.type === "application/pdf" || /\.pdf$/i.test(f.name);
}

function defaultMapping(headers: string[]): Mapping {
  const h = (re: RegExp) => headers.find((x) => re.test(x)) ?? headers[0];
  return {
    dateColumn: h(/date/i),
    dateFormat: "DD/MM/YYYY",
    descriptionColumns: [h(/desc|name|narrative|details|payee/i)],
    amount: { mode: "signed", column: h(/amount|value/i), invert: false },
  };
}

function MappingEditor({ headers, mapping, onChange }: { headers: string[]; mapping: Mapping; onChange: (m: Mapping) => void }) {
  const opt = (allowNone = false) => (
    <>
      {allowNone && <option value="">— none —</option>}
      {headers.map((h) => (
        <option key={h} value={h}>{h}</option>
      ))}
    </>
  );
  const set = (patch: Partial<Mapping>) => onChange({ ...mapping, ...patch });
  return (
    <div style={{ marginTop: "0.75rem" }}>
      <div className="inline">
        <div className="field">
          <label htmlFor="m-date">Date column</label>
          <select id="m-date" value={mapping.dateColumn} onChange={(e) => set({ dateColumn: e.target.value })}>{opt()}</select>
        </div>
        <div className="field">
          <label htmlFor="m-fmt">Date format</label>
          <select id="m-fmt" value={mapping.dateFormat} onChange={(e) => set({ dateFormat: e.target.value as Mapping["dateFormat"] })}>
            {DATE_FORMATS.map((f) => <option key={f}>{f}</option>)}
          </select>
        </div>
        <div className="field">
          <label htmlFor="m-desc">Description column</label>
          <select id="m-desc" value={mapping.descriptionColumns[0]} onChange={(e) => set({ descriptionColumns: [e.target.value] })}>{opt()}</select>
        </div>
      </div>
      <div className="inline">
        <div className="field">
          <label htmlFor="m-mode">Amounts are…</label>
          <select
            id="m-mode"
            value={mapping.amount.mode === "signed" ? (mapping.amount.invert ? "signed-inv" : "signed") : "split"}
            onChange={(e) => {
              const v = e.target.value;
              if (v === "split") set({ amount: { mode: "split", outColumn: headers[0], inColumn: headers[0] } });
              else set({ amount: { mode: "signed", column: mapping.amount.mode === "signed" ? mapping.amount.column : headers[0], invert: v === "signed-inv" } });
            }}
          >
            <option value="signed">One column, money out negative</option>
            <option value="signed-inv">One column, money out positive (e.g. card statements)</option>
            <option value="split">Separate money-in and money-out columns</option>
          </select>
        </div>
        {mapping.amount.mode === "signed" ? (
          <div className="field">
            <label htmlFor="m-amt">Amount column</label>
            <select id="m-amt" value={mapping.amount.column} onChange={(e) => set({ amount: { ...(mapping.amount as { mode: "signed"; column: string; invert: boolean }), column: e.target.value } })}>{opt()}</select>
          </div>
        ) : (
          <>
            <div className="field">
              <label htmlFor="m-out">Money out column</label>
              <select id="m-out" value={mapping.amount.outColumn} onChange={(e) => set({ amount: { ...(mapping.amount as { mode: "split"; outColumn: string; inColumn: string }), outColumn: e.target.value } })}>{opt()}</select>
            </div>
            <div className="field">
              <label htmlFor="m-in">Money in column</label>
              <select id="m-in" value={mapping.amount.inColumn} onChange={(e) => set({ amount: { ...(mapping.amount as { mode: "split"; outColumn: string; inColumn: string }), inColumn: e.target.value } })}>{opt()}</select>
            </div>
          </>
        )}
      </div>
      <div className="inline">
        <div className="field">
          <label htmlFor="m-bal">Running balance <span className="hint">optional</span></label>
          <select id="m-bal" value={mapping.balanceColumn ?? ""} onChange={(e) => set({ balanceColumn: e.target.value || undefined })}>{opt(true)}</select>
        </div>
        <div className="field">
          <label htmlFor="m-id">Transaction ID <span className="hint">optional, best for duplicates</span></label>
          <select id="m-id" value={mapping.idColumn ?? ""} onChange={(e) => set({ idColumn: e.target.value || undefined })}>{opt(true)}</select>
        </div>
        <div className="field">
          <label htmlFor="m-ccy">Currency column <span className="hint">optional</span></label>
          <select id="m-ccy" value={mapping.currencyColumn ?? ""} onChange={(e) => set({ currencyColumn: e.target.value || undefined })}>{opt(true)}</select>
        </div>
      </div>
    </div>
  );
}
