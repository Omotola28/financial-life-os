"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/db";
import { requireUser } from "@/lib/auth/session";
import { AI_CONNECTION, removeConnection } from "@/server/connections";
import { acceptSchema, acceptSuggestions, saveAiKey, suggestNext } from "@/server/suggestions";

const PATH = "/transactions/suggest";

function errorText(e: unknown) {
  const msg = e instanceof Error && !(e instanceof z.ZodError) ? e.message : "Something went wrong. Reload the page and try again.";
  return msg.length < 300 ? msg : "Something went wrong. Reload the page and try again.";
}

export async function saveAiKeyAction(_: { error?: string } | undefined, form: FormData): Promise<{ error?: string }> {
  await requireUser();
  const apiKey = String(form.get("apiKey") ?? "").trim();
  if (!/^[\w-]{20,200}$/.test(apiKey)) return { error: "That doesn't look like a Groq API key. It starts with gsk_." };
  try {
    await saveAiKey(db, apiKey);
  } catch (e) {
    return { error: errorText(e) };
  }
  revalidatePath(PATH);
  return {};
}

export async function removeAiKeyAction() {
  await requireUser();
  await removeConnection(db, AI_CONNECTION);
  revalidatePath(PATH);
}

export async function suggestAction(skip: string[]) {
  await requireUser();
  try {
    return await suggestNext(db, z.array(z.string().max(200)).max(5000).parse(skip));
  } catch (e) {
    return { error: errorText(e) };
  }
}

export async function acceptAction(input: z.infer<typeof acceptSchema>) {
  await requireUser();
  try {
    const result = await acceptSuggestions(db, input);
    revalidatePath("/", "layout");
    return result;
  } catch (e) {
    return { error: errorText(e) };
  }
}
