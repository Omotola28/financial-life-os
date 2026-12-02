import { and, eq, inArray, sql } from "drizzle-orm";
import type { DB } from "@/db";
import { schema } from "@/db";
import { sha256 } from "@/lib/crypto";
import { applyMapping, readCsv, type ParsedRow, type ParseResult } from "@/lib/csv/parse";
import { detectPreset, headerSignature, mappingSchema, type Mapping } from "@/lib/csv/mapping";
import { classify, type Rule } from "@/lib/classify/classify";
import { audit } from "./accounts";
import { refreshTransferSuggestions } from "./transactions";

export type PreviewRow = ParsedRow & {
  status: "new" | "duplicate" | "possible_duplicate";
  possibleDuplicateOf?: string;
};

export type Preview = Omit<ParseResult, "rows"> & {
  rows: PreviewRow[];
  counts: { new: number; duplicate: number; possibleDuplicate: number; rejected: number };
  fileSha256: string;
  mapping: Mapping;
  mappingSource: "saved" | "preset" | "provided" | "none";
  presetLabel: string | null;
  previousFileImport: { createdAt: Date; filename: string | null } | null;
};

/** Pick a mapping: explicit > saved profile for this account+headers > built-in preset. */
export async function resolveMapping(db: DB, accountId: string, csvText: string, provided?: Mapping) {
  const { headers } = readCsv(csvText);
  if (provided) return { mapping: mappingSchema.parse(provided), source: "provided" as const, headers, presetLabel: null };
  const sig = headerSignature(headers);
  const [saved] = await db
    .select()
    .from(schema.importProfiles)
    .where(and(eq(schema.importProfiles.accountId, accountId), eq(schema.importProfiles.headerSignature, sig)));
  if (saved) return { mapping: mappingSchema.parse(saved.mapping), source: "saved" as const, headers, presetLabel: saved.name };
  const preset = detectPreset(headers);
  if (preset) return { mapping: preset.mapping, source: "preset" as const, headers, presetLabel: preset.label };
  return { mapping: null, source: "none" as const, headers, presetLabel: null };
}

export async function previewImport(db: DB, accountId: string, csvText: string, provided?: Mapping): Promise<Preview> {
  const [account] = await db.select().from(schema.accounts).where(eq(schema.accounts.id, accountId));
  if (!account) throw new Error("Account not found");
  const resolved = await resolveMapping(db, accountId, csvText, provided);
  const fileSha256 = sha256(csvText);
  const [prev] = await db
    .select({ createdAt: schema.importBatches.createdAt, filename: schema.importBatches.filename })
    .from(schema.importBatches)
    .where(and(eq(schema.importBatches.accountId, accountId), eq(schema.importBatches.fileSha256, fileSha256)))
    .limit(1);

  if (!resolved.mapping) {
    return {
      headers: resolved.headers,
      rows: [],
      errors: [],
      periodFrom: null,
      periodTo: null,
      counts: { new: 0, duplicate: 0, possibleDuplicate: 0, rejected: 0 },
      fileSha256,
      mapping: null as unknown as Mapping,
      mappingSource: "none",
      presetLabel: null,
      previousFileImport: prev ?? null,
    };
  }

  const parsed = applyMapping(csvText, resolved.mapping, account.currency);
  const keys = parsed.rows.map((r) => r.externalKey);
  const existing = keys.length
    ? await db
        .select({ key: schema.transactions.externalKey })
        .from(schema.transactions)
        .where(and(eq(schema.transactions.accountId, accountId), inArray(schema.transactions.externalKey, keys)))
    : [];
  const existingKeys = new Set(existing.map((e) => e.key));

  // Same account, same date and amount but a different key: likely the same transaction
  // imported from a differently-formatted file. Flag, don't silently drop.
  const fuzzy =
    parsed.rows.length && parsed.periodFrom
      ? await db
          .select({
            postedOn: schema.transactions.postedOn,
            amountMinor: schema.transactions.amountMinor,
            description: schema.transactions.description,
            key: schema.transactions.externalKey,
          })
          .from(schema.transactions)
          .where(
            and(
              eq(schema.transactions.accountId, accountId),
              sql`${schema.transactions.postedOn} BETWEEN ${parsed.periodFrom} AND ${parsed.periodTo}`,
            ),
          )
      : [];
  const fuzzyIndex = new Map<string, string[]>();
  for (const f of fuzzy) {
    if (existingKeys.has(f.key)) continue;
    const k = `${f.postedOn}|${f.amountMinor}`;
    fuzzyIndex.set(k, [...(fuzzyIndex.get(k) ?? []), f.description]);
  }

  const rows: PreviewRow[] = parsed.rows.map((r) => {
    if (existingKeys.has(r.externalKey)) return { ...r, status: "duplicate" };
    const near = fuzzyIndex.get(`${r.postedOn}|${r.amountMinor}`);
    if (near?.length) return { ...r, status: "possible_duplicate", possibleDuplicateOf: near[0] };
    return { ...r, status: "new" };
  });

  return {
    ...parsed,
    rows,
    counts: {
      new: rows.filter((r) => r.status === "new").length,
      duplicate: rows.filter((r) => r.status === "duplicate").length,
      possibleDuplicate: rows.filter((r) => r.status === "possible_duplicate").length,
      rejected: parsed.errors.length,
    },
    fileSha256,
    mapping: resolved.mapping,
    mappingSource: resolved.source,
    presetLabel: resolved.presetLabel,
    previousFileImport: prev ?? null,
  };
}

export type CommitOptions = {
  accountId: string;
  csvText: string;
  filename: string | null;
  mapping: Mapping;
  /** Possible duplicates are skipped unless the user explicitly includes them. */
  includePossibleDuplicates: boolean;
  /** Record the file's last running balance as a balance snapshot (when the file has one). */
  recordClosingBalance: boolean;
};

export async function commitImport(db: DB, opts: CommitOptions) {
  const mapping = mappingSchema.parse(opts.mapping);
  const preview = await previewImport(db, opts.accountId, opts.csvText, mapping);
  const toInsert = preview.rows.filter(
    (r) => r.status === "new" || (opts.includePossibleDuplicates && r.status === "possible_duplicate"),
  );

  const result = await db.transaction(async (tx) => {
    const [acc] = await tx
      .select({ account: schema.accounts, entity: schema.entities })
      .from(schema.accounts)
      .innerJoin(schema.entities, eq(schema.entities.id, schema.accounts.entityId))
      .where(eq(schema.accounts.id, opts.accountId))
      .for("update", { of: schema.accounts }); // serialise concurrent imports into one account
    if (!acc) throw new Error("Account not found");

    const [batch] = await tx
      .insert(schema.importBatches)
      .values({
        accountId: opts.accountId,
        kind: "csv",
        filename: opts.filename,
        fileSha256: preview.fileSha256,
        periodFrom: preview.periodFrom,
        periodTo: preview.periodTo,
        rowsTotal: preview.rows.length + preview.errors.length,
        rowsRejected: preview.errors.length,
      })
      .returning();

    const ruleRows = await tx.select().from(schema.rules);
    const rules: Rule[] = ruleRows.map((r) => ({ ...r, kind: r.kind }));
    const cats = await tx.select().from(schema.categories);
    const catByName = new Map(cats.map((c) => [c.name, c.id]));

    let inserted = 0;
    for (const chunk of chunks(toInsert, 200)) {
      const raws = await tx
        .insert(schema.rawRecords)
        .values(chunk.map((r) => ({ batchId: batch.id, accountId: opts.accountId, externalKey: r.externalKey, payload: r.raw })))
        .returning({ id: schema.rawRecords.id, key: schema.rawRecords.externalKey });
      const rawByKey = new Map(raws.map((r) => [r.key, r.id]));

      const values = chunk.map((r) => {
        const c = classify(
          {
            accountId: opts.accountId,
            accountType: acc.account.type,
            entityKind: acc.entity.kind,
            amountMinor: r.amountMinor,
            description: r.description,
            merchant: r.merchant,
            providerType: r.providerType,
            providerCategory: r.providerCategory,
          },
          rules,
        );
        return {
          accountId: opts.accountId,
          externalKey: r.externalKey,
          postedOn: r.postedOn,
          amountMinor: r.amountMinor,
          currency: r.currency,
          originalAmountMinor: r.originalAmountMinor,
          originalCurrency: r.originalCurrency,
          description: r.description,
          merchant: r.merchant,
          providerCategory: r.providerCategory,
          providerType: r.providerType,
          autoKind: c.kind,
          autoCategoryId: c.categoryId ?? (c.categoryName ? catByName.get(c.categoryName) ?? null : null),
          autoConfidence: c.confidence,
          rawRecordId: rawByKey.get(r.externalKey) ?? null,
          batchId: batch.id,
        };
      });
      // ON CONFLICT DO NOTHING makes the import idempotent even if two imports race.
      const res = await tx
        .insert(schema.transactions)
        .values(values)
        .onConflictDoNothing({ target: [schema.transactions.accountId, schema.transactions.externalKey] })
        .returning({ id: schema.transactions.id });
      inserted += res.length;
    }

    const duplicates = preview.rows.length - inserted;
    await tx
      .update(schema.importBatches)
      .set({ rowsNew: inserted, rowsDuplicate: duplicates })
      .where(eq(schema.importBatches.id, batch.id));

    // Remember the mapping for this account + header layout.
    const sig = headerSignature(preview.headers);
    await tx
      .insert(schema.importProfiles)
      .values({ name: preview.presetLabel ?? "Custom mapping", accountId: opts.accountId, headerSignature: sig, mapping })
      .onConflictDoUpdate({
        target: [schema.importProfiles.accountId, schema.importProfiles.headerSignature],
        set: { mapping, updatedAt: new Date() },
      });

    if (opts.recordClosingBalance && preview.rows.some((r) => r.balanceMinor !== null)) {
      // Latest-dated row with a running balance. Files list newest-first or oldest-first,
      // so take the max date and, within it, the first row in file order (newest-first exports).
      const withBal = preview.rows.filter((r) => r.balanceMinor !== null);
      const maxDate = withBal.map((r) => r.postedOn).sort().at(-1)!;
      const sameDay = withBal.filter((r) => r.postedOn === maxDate);
      const newestFirst = preview.rows.length > 1 && preview.rows[0].postedOn >= preview.rows.at(-1)!.postedOn;
      const closing = newestFirst ? sameDay[0] : sameDay.at(-1)!;
      await tx.insert(schema.balanceSnapshots).values({
        accountId: opts.accountId,
        asOf: new Date(`${maxDate}T23:59:59Z`),
        balanceMinor: closing.balanceMinor!,
        currency: acc.account.currency,
        source: "csv",
        kind: "bank",
        note: `Closing balance from ${opts.filename ?? "CSV import"}`,
      });
    }

    await audit(tx, "import.csv", opts.accountId, {
      batchId: batch.id,
      filename: opts.filename,
      inserted,
      duplicates,
      rejected: preview.errors.length,
    });
    return { batchId: batch.id, inserted, duplicates, rejected: preview.errors.length, periodFrom: preview.periodFrom, periodTo: preview.periodTo };
  });

  const suggestions = await refreshTransferSuggestions(db);
  return { ...result, transferSuggestions: suggestions };
}

function* chunks<T>(arr: T[], n: number) {
  for (let i = 0; i < arr.length; i += n) yield arr.slice(i, i + n);
}
