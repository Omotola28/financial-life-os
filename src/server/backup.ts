import { sql } from "drizzle-orm";
import type { DB } from "@/db";

/**
 * Tables included in exports. Deliberately excluded: users, sessions, login_attempts,
 * connections (encrypted credentials), oauth_states. Exports never contain secrets.
 */
export const EXPORT_TABLES = [
  "entities",
  "accounts",
  "balance_snapshots",
  "categories",
  "import_profiles",
  "import_batches",
  "raw_records",
  "transactions",
  "transaction_overrides",
  "transaction_splits",
  "transfer_links",
  "rules",
  "settings",
  "audit_log",
] as const;

export async function exportAll(db: DB) {
  const out: Record<string, unknown[]> = {};
  for (const t of EXPORT_TABLES) {
    out[t] = await db.execute(sql.raw(`SELECT * FROM "${t}" ORDER BY 1`));
  }
  return {
    format: "financial-life-os/v1",
    exportedAt: new Date().toISOString(),
    note: "Financial data only. Contains no credentials, tokens or login details.",
    tables: out,
  };
}

/** Flat CSV of effective transactions (for spreadsheets / an accountant). */
export async function exportTransactionsCsv(db: DB) {
  const rows = await db.execute<Record<string, unknown>>(sql`
    SELECT v.posted_on, v.entity_name AS entity, v.account_name AS account, v.description, v.merchant,
           (v.amount_minor::numeric / 100)::text AS amount, v.currency, v.kind, v.category_name AS category,
           v.company_personal_class, v.note, v.reviewed
    FROM v_transactions v ORDER BY v.posted_on, v.account_name
  `);
  const cols = ["posted_on", "entity", "account", "description", "merchant", "amount", "currency", "kind", "category", "company_personal_class", "note", "reviewed"];
  const esc = (v: unknown) => {
    if (v === null || v === undefined) return "";
    let s = String(v);
    // Neutralise spreadsheet formula injection.
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d/.test(s)) s = `'${s}`;
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n");
}
