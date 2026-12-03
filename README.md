# Financial Life OS

Private app for understanding my personal finances and OMS Digital Ltd's, kept strictly separate.

**Status: Stages 1–2 complete, Stage 4 (provider sync) built.** Sync adapters for Enable Banking (Lloyds, Amex, Mettle…), Monzo, Trading 212 and FreeAgent are implemented and tested against mocked APIs. **None has been verified against a live account yet** — that happens when you connect each one.

## What works

- Single-owner login: password (scrypt) + authenticator-app code (TOTP). Sessions are server-side, hashed, and revoked on logout. 10 failed attempts / 15 min / IP lockout.
- One-time `/setup` guarded by `SETUP_TOKEN`; closes permanently after the first user exists.
- Two fixed entities: **Personal** and **OMS Digital Ltd**. Every account belongs to exactly one.
- Accounts with dated balance history (never overwritten). Liabilities are stored negative. Missing balances show as **Unknown**, never £0. Balances older than 35 days are flagged stale.
- CSV import with presets for **Monzo**, **Lloyds** and **American Express**, manual column mapping for anything else, preview, validation, idempotent re-import, possible-duplicate flagging, and mappings remembered per account.
- PDF statement import: the PDF is read in the browser (pdf.js), the transaction table is turned into rows (date, description, money in/out or amount, running balance) and goes through the same preview and duplicate checks as CSV. The running balance, when shown, is used to check every row. Password-protected PDFs are supported; scanned/image-only PDFs are not.
- Automatic sync (free options only), set up under **Connections**:
  - **Enable Banking** (open banking, free "restricted" mode for your own accounts): Lloyds, American Express, Mettle and other UK banks. Consent lasts ~90 days, then reconnect.
  - **Monzo** developer API (own account only): transactions with merchants/categories, balance, pots.
  - **Trading 212** API key (beta): portfolio value, cash, deposits/withdrawals/fees/interest, dividends. One key per account (Invest, ISA).
  - **FreeAgent** API: OMS Digital's bank accounts as FreeAgent sees them.
  - Runs daily at ~06:00 UK time (Vercel schedule → `/api/cron/sync`, protected by `CRON_SECRET`) and on **Sync now**. Each linked account gets a balance snapshot and new settled transactions. Sync starts after the last CSV/PDF day (Monzo's IDs match its CSV, so it can overlap), re-reads 14 days on later runs, and is idempotent.
  - Credentials are AES-256-GCM encrypted in `connections`; never sent to the browser or included in exports.
  - Aviva has no public API: pension valuations stay manual.
- Transactions: search/filter, types and categories, notes, OMS Digital ↔ me classification (salary, dividend, expense reimbursement, director's loan in/out), rules, review queue.
- **Suggest with AI** (from Review): groups uncertain transactions by merchant and asks Groq's free tier for a category. Only merchant text, direction and account type are sent. Accepted answers are saved as corrections, plus a rule when its pattern can't catch another merchant. The key is added in the app and stored encrypted.
- Transfer detection between my own accounts (incl. card repayments); confirm/reject. A confirmed personal↔company link becomes "OMS Digital ↔ me", not a transfer.
- Overview: net worth, accessible cash, debt, ISA, pension, company cash/liabilities, monthly cash flow with month picker, spending by category, data-completeness warnings.
- Export: full JSON backup and transactions CSV. Exports exclude users, sessions and provider credentials.

## Architecture

```
src/
  db/schema.ts           Drizzle schema (source of truth for migrations)
  lib/money.ts           Integer pence parsing/formatting; refuses mixed-currency sums
  lib/crypto.ts          AES-256-GCM envelope encryption, hashing
  lib/auth/              password, TOTP, sessions, setup
  lib/csv/               presets, mapping schema, parsing
  lib/pdf/               PDF statement text extraction and table reading
  lib/providers/         Provider adapters (Enable Banking, Monzo, Trading 212, FreeAgent): HTTP + mapping only
  server/sync.ts         Sync engine: linked accounts → balances + transactions, start dates, run log
  server/connections.ts  Encrypted credentials, OAuth state, account linking
  lib/ai/merchants.ts    Merchant grouping and the Groq request
  server/suggestions.ts  AI suggestions for Review: grouping, accepting, rules
  lib/import/keys.ts     Stable transaction keys (provider ID or deterministic hash)
  lib/classify/          automatic classification + transfer matching (pure functions)
  lib/metrics/           net worth + cash flow (pure functions)
  server/                database services used by pages/actions
  app/                   Next.js App Router pages and server actions
drizzle/                 SQL migrations (0001 creates the v_transactions view)
```

Data is layered so imports never destroy corrections:

1. **Source** — `import_batches`, `raw_records` (exactly what the file said)
2. **Normalised** — `accounts`, `balance_snapshots`, `transactions` (`auto_*` columns)
3. **User overrides** — `transaction_overrides`, confirmed `transfer_links`, `rules`
4. **Calculated** — `v_transactions` view (override > confirmed link > automatic) and `src/lib/metrics`

Money is integer minor units (`bigint`) plus an ISO currency code everywhere.

### Key definitions (implemented and tested)

- **Net worth** = personal assets − personal liabilities, latest balance per account. Company excluded. Pension included as its own line.
- **Accessible cash** = personal current accounts + instant-access savings marked "accessible". Never ISA, pension or company.
- **Spending** = card and debit purchases + fees + interest charged, net of refunds. Card repayments and own-account moves are transfers.
- **Income** excludes expense reimbursements and director's loan movements (shown separately).
- Unclassified OMS Digital payments are excluded from totals and counted as "needs classification".

### Concurrency and idempotency

- `transactions (account_id, external_key)` is unique; imports use `ON CONFLICT DO NOTHING`, and each import locks its account row.
- Overrides and account edits use optimistic version checks; a stale edit is rejected with a message, not silently applied.
- CSV keys: provider ID when present (Monzo), else SHA-256 of date | amount | description | running balance | occurrence-within-file.

## Local development

```bash
npm install
cp .env.example .env.local     # fill in values
npm run db:migrate              # applies migrations + seeds entities/categories (idempotent)
npm run dev
```

Open http://localhost:3000/setup, enter `SETUP_TOKEN`, then scan the QR code.

## Tests

```bash
TEST_DATABASE_URL=postgres://... npm test   # unit + Postgres integration (drops and recreates the schema!)
```

- `test/providers.test.ts` — each provider adapter against a fake HTTP server: auth headers, token refresh, paging, signs, pending/declined filtering, reconnect errors, Enable Banking JWT signature.
- `test/sync.test.ts` — real Postgres: sync idempotency, CSV-overlap guard, partial failures, reconnect status, concurrent-run guard, disconnect keeps history, credentials encrypted.
- `test/pdf.test.ts` — PDF statements in several bank/card layouts, generated and read back through pdf.js.
- `test/unit.test.ts` — money, encryption, password/TOTP, CSV presets, classification, transfer matching, net worth, cash flow.
- `test/db.test.ts` — real Postgres: idempotent and concurrent imports, possible duplicates, saved mappings, transfer confirm, company↔personal, lost-update protection, overrides surviving rules and re-import, export has no secrets.
- `test/e2e/run.py` — Playwright browser run against a started app (setup, login, imports, review, concurrent edits, logout invalidation, mobile screenshots).

**None of these tests contact a real provider.** No integration is claimed to work until a live authenticated request succeeds.

## Deploying (Vercel + Neon, personal account)

1. Create a Neon project (region: London / `eu-west-2` if offered). Copy the **pooled** connection string.
2. Import this repo into **your personal** Vercel account (not the Kaleidoscope team).
3. In Vercel → Project → Settings → Environment Variables (Production), set `DATABASE_URL`, `ENCRYPTION_KEY`, `SETUP_TOKEN`, `CRON_SECRET` (random, 16+ chars) and `APP_URL` (e.g. `https://financial-life-os-one.vercel.app`, used for provider redirect URLs).
4. Run migrations once from your machine: `DATABASE_URL=<neon url> npm run db:migrate`.
5. Deploy, open `https://<your-domain>/setup`, complete setup on your phone with your authenticator app.
6. Recommended: Vercel → Settings → Deployment Protection → enable for Preview deployments.
7. Optional: delete `SETUP_TOKEN` after setup (setup is already closed once a user exists).

Back up `ENCRYPTION_KEY` in your password manager. Without it the stored authenticator secret can't be decrypted and you'd have to reset the `users` row.

## Migrating from the old prototype

Not built yet: needs a sample export from the old app to map. Until then, re-import bank CSVs (safe to repeat).

## Roadmap

| Stage | Scope | Status |
|---|---|---|
| 1 | Foundation: schema, auth, entities, accounts, balances | ✅ |
| 2 | CSV imports, transactions, rules, transfer detection | ✅ |
| 3 | Baseline review (6 Apr 2026 → today) page + report | next |
| 4 | Enable Banking, Monzo, Trading 212, FreeAgent sync + daily schedule | built; connect each to verify live |
| 5 | Commitments, reserves, available-after-commitments, goals, weekly review | |
| 6 | Prototype migration, restore-from-backup | |
