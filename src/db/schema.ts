import {
  pgTable,
  pgEnum,
  uuid,
  text,
  bigint,
  boolean,
  timestamp,
  date,
  integer,
  jsonb,
  uniqueIndex,
  index,
  primaryKey,
} from "drizzle-orm/pg-core";

/**
 * Layering (see README):
 *  1. Source data      -> import_batches, raw_records
 *  2. Normalised data  -> accounts, balance_snapshots, transactions
 *  3. User overrides   -> transaction_overrides, transfer_links (confirmed), rules
 *  4. Calculated       -> computed in src/lib/metrics (never stored as truth)
 *
 * Money is always integer minor units (pence) + ISO currency code.
 */

const money = (name: string) => bigint(name, { mode: "number" });
const ts = (name: string) => timestamp(name, { withTimezone: true });

// ---------- Auth ----------
export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull(),
  passwordHash: text("password_hash").notNull(),
  totpSecretEnc: text("totp_secret_enc").notNull(),
  /** Last 30-second TOTP step used to log in; a code from this step or earlier is refused. */
  totpLastStep: bigint("totp_last_step", { mode: "number" }),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tokenHash: text("token_hash").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: ts("expires_at").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    userAgent: text("user_agent"),
  },
  (t) => [uniqueIndex("sessions_token_hash_idx").on(t.tokenHash)],
);

export const loginAttempts = pgTable(
  "login_attempts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ipHash: text("ip_hash").notNull(),
    success: boolean("success").notNull(),
    at: ts("at").notNull().defaultNow(),
  },
  (t) => [index("login_attempts_ip_at_idx").on(t.ipHash, t.at)],
);

// ---------- Entities & accounts ----------
export const entityKind = pgEnum("entity_kind", ["personal", "company"]);

export const entities = pgTable("entities", {
  id: uuid("id").primaryKey().defaultRandom(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  kind: entityKind("kind").notNull(),
});

export const accountType = pgEnum("account_type", [
  "current",
  "savings",
  "credit_card",
  "isa",
  "pension",
  "loan",
  "other_asset",
  "other_liability",
]);

export const dataSource = pgEnum("data_source", ["api", "csv", "manual"]);

export const accounts = pgTable("accounts", {
  id: uuid("id").primaryKey().defaultRandom(),
  entityId: uuid("entity_id")
    .notNull()
    .references(() => entities.id),
  provider: text("provider").notNull(), // lloyds | monzo | amex | trading212 | aviva | mettle | capital_on_tap | other
  name: text("name").notNull(),
  type: accountType("type").notNull(),
  currency: text("currency").notNull().default("GBP"),
  /** How this account's data arrives. */
  source: dataSource("source").notNull().default("manual"),
  /** Accessible = counts towards "accessible cash" (current + instant-access savings). */
  accessible: boolean("accessible").notNull().default(false),
  includeInNetWorth: boolean("include_in_net_worth").notNull().default(true),
  /** "<connection key>|<provider account id>" once linked to an API connection. */
  externalId: text("external_id").unique(),
  /** Card / loan details entered by the user. */
  creditLimitMinor: money("credit_limit_minor"),
  aprBasisPoints: integer("apr_basis_points"),
  notes: text("notes"),
  archived: boolean("archived").notNull().default(false),
  version: integer("version").notNull().default(1),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const balanceKind = pgEnum("balance_kind", [
  "bank", // reported by the bank / statement
  "accounting", // derived by accounting software (FreeAgent)
  "valuation", // investment or pension valuation
]);

export const balanceSnapshots = pgTable(
  "balance_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    asOf: ts("as_of").notNull(),
    /**
     * Signed from the owner's perspective: assets positive, debt negative.
     * A £500 credit card balance owed is stored as -50000.
     */
    balanceMinor: money("balance_minor").notNull(),
    availableMinor: money("available_minor"),
    pendingMinor: money("pending_minor"),
    currency: text("currency").notNull(),
    source: dataSource("source").notNull(),
    kind: balanceKind("kind").notNull().default("bank"),
    note: text("note"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("balance_snapshots_account_asof_idx").on(t.accountId, t.asOf)],
);

// ---------- Source data ----------
export const importProfiles = pgTable(
  "import_profiles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    accountId: uuid("account_id").references(() => accounts.id, { onDelete: "cascade" }),
    headerSignature: text("header_signature").notNull(),
    mapping: jsonb("mapping").notNull(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("import_profiles_account_sig_idx").on(t.accountId, t.headerSignature)],
);

export const importBatches = pgTable("import_batches", {
  id: uuid("id").primaryKey().defaultRandom(),
  accountId: uuid("account_id")
    .notNull()
    .references(() => accounts.id, { onDelete: "cascade" }),
  kind: dataSource("kind").notNull(),
  filename: text("filename"),
  fileSha256: text("file_sha256"),
  periodFrom: date("period_from"),
  periodTo: date("period_to"),
  rowsTotal: integer("rows_total").notNull().default(0),
  rowsNew: integer("rows_new").notNull().default(0),
  rowsDuplicate: integer("rows_duplicate").notNull().default(0),
  rowsRejected: integer("rows_rejected").notNull().default(0),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const rawRecords = pgTable("raw_records", {
  id: uuid("id").primaryKey().defaultRandom(),
  batchId: uuid("batch_id")
    .notNull()
    .references(() => importBatches.id, { onDelete: "cascade" }),
  accountId: uuid("account_id")
    .notNull()
    .references(() => accounts.id, { onDelete: "cascade" }),
  externalKey: text("external_key").notNull(),
  payload: jsonb("payload").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

// ---------- Normalised transactions ----------
export const txnKind = pgEnum("txn_kind", [
  "spending",
  "income",
  "refund",
  "fee",
  "interest",
  "dividend",
  "transfer", // between my own accounts (incl. pots, card repayments)
  "investment_contribution",
  "company_personal", // movement between OMS Digital and me (see classification)
  "unknown",
]);

export const companyPersonalClass = pgEnum("company_personal_class", [
  "salary",
  "dividend",
  "expense_reimbursement",
  "directors_loan_to_me",
  "directors_loan_repaid_by_me",
  "other",
]);

export const categoryGroup = pgEnum("category_group", [
  "essential",
  "discretionary",
  "income",
  "savings",
  "debt",
  "business",
  "other",
]);

export const categories = pgTable("categories", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull().unique(),
  group: categoryGroup("group").notNull(),
});

export const transactions = pgTable(
  "transactions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    /** Stable key: provider transaction ID or deterministic hash (see src/lib/import/keys.ts). */
    externalKey: text("external_key").notNull(),
    postedOn: date("posted_on").notNull(),
    /** Signed from the owner's cash perspective: money out (incl. card purchases) negative. */
    amountMinor: money("amount_minor").notNull(),
    currency: text("currency").notNull(),
    /** Original currency when the provider reports a foreign amount. */
    originalAmountMinor: money("original_amount_minor"),
    originalCurrency: text("original_currency"),
    description: text("description").notNull(),
    merchant: text("merchant"),
    status: text("status").notNull().default("posted"), // posted | pending
    providerCategory: text("provider_category"),
    providerType: text("provider_type"),
    /** Automatic classification (rules / heuristics). Overridden by transaction_overrides. */
    autoKind: txnKind("auto_kind").notNull().default("unknown"),
    autoCategoryId: uuid("auto_category_id").references(() => categories.id, { onDelete: "set null" }),
    autoConfidence: text("auto_confidence").notNull().default("low"), // high | low
    rawRecordId: uuid("raw_record_id").references(() => rawRecords.id, { onDelete: "set null" }),
    batchId: uuid("batch_id").references(() => importBatches.id, { onDelete: "set null" }),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("transactions_account_key_idx").on(t.accountId, t.externalKey),
    index("transactions_posted_idx").on(t.postedOn),
  ],
);

/** The user's corrections. Sync/import never writes here. */
export const transactionOverrides = pgTable("transaction_overrides", {
  transactionId: uuid("transaction_id")
    .primaryKey()
    .references(() => transactions.id, { onDelete: "cascade" }),
  kind: txnKind("kind"),
  categoryId: uuid("category_id").references(() => categories.id, { onDelete: "set null" }),
  companyPersonalClass: companyPersonalClass("company_personal_class"),
  note: text("note"),
  reviewed: boolean("reviewed").notNull().default(false),
  version: integer("version").notNull().default(1),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const transactionSplits = pgTable("transaction_splits", {
  id: uuid("id").primaryKey().defaultRandom(),
  transactionId: uuid("transaction_id")
    .notNull()
    .references(() => transactions.id, { onDelete: "cascade" }),
  amountMinor: money("amount_minor").notNull(),
  categoryId: uuid("category_id").references(() => categories.id, { onDelete: "set null" }),
  note: text("note"),
});

export const linkStatus = pgEnum("link_status", ["suggested", "confirmed", "rejected"]);

export const transferLinks = pgTable(
  "transfer_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    outTransactionId: uuid("out_transaction_id")
      .notNull()
      .references(() => transactions.id, { onDelete: "cascade" }),
    inTransactionId: uuid("in_transaction_id")
      .notNull()
      .references(() => transactions.id, { onDelete: "cascade" }),
    status: linkStatus("status").notNull().default("suggested"),
    reason: text("reason"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("transfer_links_pair_idx").on(t.outTransactionId, t.inTransactionId)],
);

export const rules = pgTable("rules", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Case-insensitive substring matched against description + merchant. */
  pattern: text("pattern").notNull(),
  accountId: uuid("account_id").references(() => accounts.id, { onDelete: "cascade" }),
  kind: txnKind("kind"),
  categoryId: uuid("category_id").references(() => categories.id, { onDelete: "cascade" }),
  priority: integer("priority").notNull().default(100),
  createdAt: ts("created_at").notNull().defaultNow(),
});

// ---------- Integrations (Stage 4 uses these) ----------
export const connections = pgTable("connections", {
  id: uuid("id").primaryKey().defaultRandom(),
  /**
   * Connection key: "monzo", "freeagent", "enablebanking" (app credentials only),
   * "enablebanking:<bank>" (one consent per bank), "trading212:<label>" (one API key per T212 account).
   */
  provider: text("provider").notNull().unique(),
  label: text("label"),
  status: text("status").notNull().default("disconnected"), // disconnected | configured | awaiting_approval | connected | needs_reauth | error
  /** AES-256-GCM ciphertext of a JSON credential blob. Never sent to the browser. */
  credentialsEnc: text("credentials_enc"),
  /** Non-secret details: consent expiry, bank name, when authorised. */
  meta: jsonb("meta"),
  /** Accounts the provider reported on the last sync, for linking. */
  remoteAccounts: jsonb("remote_accounts"),
  scopesNote: text("scopes_note"),
  lastAttemptAt: ts("last_attempt_at"),
  lastSuccessAt: ts("last_success_at"),
  lastError: text("last_error"),
  version: integer("version").notNull().default(1),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const oauthStates = pgTable("oauth_states", {
  stateHash: text("state_hash").primaryKey(),
  provider: text("provider").notNull(),
  codeVerifierEnc: text("code_verifier_enc"),
  expiresAt: ts("expires_at").notNull(),
  usedAt: ts("used_at"),
});

export const syncRuns = pgTable("sync_runs", {
  id: uuid("id").primaryKey().defaultRandom(),
  provider: text("provider").notNull(),
  startedAt: ts("started_at").notNull().defaultNow(),
  finishedAt: ts("finished_at"),
  status: text("status").notNull().default("running"), // running | success | partial | failed
  detail: jsonb("detail"),
});

export const settings = pgTable(
  "settings",
  {
    key: text("key").notNull(),
    value: jsonb("value").notNull(),
  },
  (t) => [primaryKey({ columns: [t.key] })],
);

export const auditLog = pgTable("audit_log", {
  id: uuid("id").primaryKey().defaultRandom(),
  at: ts("at").notNull().defaultNow(),
  action: text("action").notNull(),
  subject: text("subject"),
  detail: jsonb("detail"),
});
