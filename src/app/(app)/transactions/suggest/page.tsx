import Link from "next/link";
import { db } from "@/db";
import { AI_CONNECTION, getConnectionRow } from "@/server/connections";
import { merchantGroups } from "@/server/suggestions";
import { listCategories } from "@/server/transactions";
import { removeAiKeyAction } from "./actions";
import { KeyForm, Suggester } from "./suggester";

export const dynamic = "force-dynamic";

export default async function SuggestPage() {
  const [row, groups, categories] = await Promise.all([getConnectionRow(db, AI_CONNECTION), merchantGroups(db), listCategories(db)]);
  const transactions = groups.reduce((n, g) => n + g.count, 0);
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Suggest with AI</h1>
          <p className="muted">
            Sorts each merchant once and applies your answer to all of its transactions. Nothing is saved until you accept it. Possible transfers and OMS Digital payments stay in{" "}
            <Link href="/transactions?review=needs">Review</Link>.
          </p>
        </div>
      </div>

      <details className="section" open={!row?.credentialsEnc} style={{ marginBottom: "1rem" }}>
        <summary>What gets sent</summary>
        <p>
          Merchant names, whether money went in or out, and the type of account go to <a href="https://groq.com" target="_blank" rel="noreferrer">Groq</a>, a US company. Names can include people
          you&apos;ve paid. Amounts, dates, balances and account names are not sent.
        </p>
        <p>
          Groq&apos;s terms don&apos;t let it train on this. It may keep logs for up to 30 days to investigate errors or abuse. You can turn that off in Groq under{" "}
          <a href="https://console.groq.com/settings/data-controls" target="_blank" rel="noreferrer">Data Controls</a>.
        </p>
        {row?.credentialsEnc && (
          <form action={removeAiKeyAction}>
            <button type="submit" className="small secondary">Remove Groq key</button>
          </form>
        )}
      </details>

      {!row?.credentialsEnc ? <KeyForm /> : <Suggester merchants={groups.length} transactions={transactions} categories={categories.map((c) => ({ id: c.id, name: c.name, group: c.group }))} />}
    </>
  );
}
