"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "@/db";
import { requireUser } from "@/lib/auth/session";
import { parseMinor } from "@/lib/money";
import { mappingSchema, type Mapping } from "@/lib/csv/mapping";
import { addManualBalance, createAccount, updateAccount, ConflictError, newAccountSchema } from "@/server/accounts";
import { commitImport, previewImport, type Preview } from "@/server/imports";
import { clearOverride, createRule, deleteRule, refreshTransferSuggestions, saveOverride, setLinkStatus, TXN_KINDS, COMPANY_PERSONAL_CLASSES } from "@/server/transactions";

export type ActionResult = { ok?: boolean; error?: string; message?: string };

function fail(e: unknown): ActionResult {
  if (e instanceof ConflictError) return { error: e.message };
  const msg = e instanceof Error ? e.message : "Something went wrong";
  // Zod messages are user-safe; anything else is logged without values.
  console.error("[action]", msg);
  return { error: msg.length < 300 ? msg : "Something went wrong" };
}

// ---------- Accounts ----------
export async function createAccountAction(_: ActionResult | undefined, form: FormData): Promise<ActionResult> {
  await requireUser();
  let id: string;
  try {
    const input = newAccountSchema.parse({
      entitySlug: form.get("entitySlug"),
      provider: form.get("provider"),
      name: form.get("name"),
      type: form.get("type"),
      currency: form.get("currency") || "GBP",
      source: form.get("source"),
      accessible: form.get("accessible") === "on",
      includeInNetWorth: form.get("includeInNetWorth") === "on",
    });
    id = (await createAccount(db, input)).id;
  } catch (e) {
    return fail(e);
  }
  revalidatePath("/accounts");
  redirect(`/accounts/${id}`);
}

export async function addBalanceAction(_: ActionResult | undefined, form: FormData): Promise<ActionResult> {
  await requireUser();
  try {
    const amount = parseMinor(String(form.get("amount") ?? ""));
    if (amount === null) return { error: "Enter an amount." };
    await addManualBalance(db, {
      accountId: String(form.get("accountId")),
      asOf: new Date(`${form.get("asOf")}T12:00:00Z`),
      amountMinor: amount,
      owedOrNegative: form.get("negative") === "on",
      note: String(form.get("note") ?? "") || undefined,
    });
  } catch (e) {
    return fail(e);
  }
  revalidatePath(`/accounts/${form.get("accountId")}`);
  revalidatePath("/");
  return { ok: true, message: "Balance saved." };
}

export async function updateAccountAction(_: ActionResult | undefined, form: FormData): Promise<ActionResult> {
  await requireUser();
  const id = String(form.get("id"));
  try {
    const limit = parseMinor(String(form.get("creditLimit") ?? ""));
    const aprRaw = String(form.get("apr") ?? "").trim();
    await updateAccount(db, id, Number(form.get("version")), {
      name: String(form.get("name")).trim(),
      accessible: form.get("accessible") === "on",
      includeInNetWorth: form.get("includeInNetWorth") === "on",
      archived: form.get("archived") === "on",
      notes: String(form.get("notes") ?? "").trim() || null,
      creditLimitMinor: limit,
      aprBasisPoints: aprRaw ? parseMinor(aprRaw) : null, // "24.9" (%) → 2490 basis points
    });
  } catch (e) {
    return fail(e);
  }
  revalidatePath(`/accounts/${id}`);
  return { ok: true, message: "Saved." };
}

// ---------- Imports ----------
export async function previewImportAction(input: { accountId: string; csvText: string; mapping?: Mapping }): Promise<{ preview?: Preview; error?: string }> {
  await requireUser();
  try {
    if (input.csvText.length > 8_000_000) return { error: "File is too large (8 MB max)." };
    const mapping = input.mapping ? mappingSchema.parse(input.mapping) : undefined;
    return { preview: await previewImport(db, input.accountId, input.csvText, mapping) };
  } catch (e) {
    return { error: fail(e).error };
  }
}

export async function commitImportAction(input: {
  accountId: string;
  csvText: string;
  filename: string;
  mapping: Mapping;
  includePossibleDuplicates: boolean;
  recordClosingBalance: boolean;
}): Promise<ActionResult & { result?: Awaited<ReturnType<typeof commitImport>> }> {
  await requireUser();
  try {
    const result = await commitImport(db, { ...input, mapping: mappingSchema.parse(input.mapping) });
    revalidatePath("/", "layout");
    return { ok: true, result };
  } catch (e) {
    return fail(e);
  }
}

// ---------- Transactions ----------
export async function saveOverrideAction(_: ActionResult | undefined, form: FormData): Promise<ActionResult> {
  await requireUser();
  try {
    const kind = String(form.get("kind") ?? "");
    const cp = String(form.get("cp") ?? "");
    const cat = String(form.get("categoryId") ?? "");
    const versionRaw = String(form.get("version") ?? "");
    await saveOverride(db, {
      transactionId: String(form.get("id")),
      expectedVersion: versionRaw ? Number(versionRaw) : null,
      kind: (TXN_KINDS as readonly string[]).includes(kind) ? (kind as (typeof TXN_KINDS)[number]) : undefined,
      categoryId: cat === "" ? null : cat,
      companyPersonalClass: (COMPANY_PERSONAL_CLASSES as readonly string[]).includes(cp) ? (cp as (typeof COMPANY_PERSONAL_CLASSES)[number]) : kind === "company_personal" ? undefined : null,
      note: form.has("note") ? String(form.get("note")).trim() || null : undefined,
      reviewed: true,
    });
    if (form.get("makeRule") === "on") {
      const pattern = String(form.get("rulePattern") ?? "").trim();
      if (pattern) {
        await createRule(db, {
          pattern,
          accountId: null,
          kind: (TXN_KINDS as readonly string[]).includes(kind) ? (kind as (typeof TXN_KINDS)[number]) : null,
          categoryId: cat || null,
        });
      }
    }
  } catch (e) {
    return fail(e);
  }
  revalidatePath("/transactions");
  revalidatePath("/", "layout");
  return { ok: true };
}

export async function resetOverrideAction(form: FormData) {
  await requireUser();
  await clearOverride(db, String(form.get("id")));
  revalidatePath("/transactions");
}

export async function linkAction(form: FormData) {
  await requireUser();
  const status = form.get("status") === "confirmed" ? "confirmed" : "rejected";
  try {
    await setLinkStatus(db, String(form.get("linkId")), status);
  } catch (e) {
    if (!(e instanceof ConflictError)) throw e;
  }
  revalidatePath("/transactions");
  revalidatePath("/", "layout");
}

export async function refreshTransfersAction() {
  await requireUser();
  await refreshTransferSuggestions(db);
  revalidatePath("/transactions");
}

export async function deleteRuleAction(form: FormData) {
  await requireUser();
  await deleteRule(db, String(form.get("id")));
  revalidatePath("/settings");
}
