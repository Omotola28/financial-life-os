"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "@/db";
import { decrypt, encrypt, safeEqual } from "@/lib/crypto";
import { hashPassword, verifyPassword, MIN_PASSWORD_LENGTH } from "@/lib/auth/password";
import { newTotpSecret, totpStep } from "@/lib/auth/totp";
import { claimTotpStep } from "@/lib/auth/replay";
import { clientIpHash, createSession, destroySession, isRateLimited } from "@/lib/auth/session";
import { audit } from "@/server/accounts";
import { readPendingSetup, SETUP_COOKIE } from "@/lib/auth/setup";

export type FormState = { error?: string; email?: string } | undefined;


async function userCount() {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.users);
  return r?.n ?? 0;
}

export async function loginAction(_: FormState, form: FormData): Promise<FormState> {
  const ip = await clientIpHash();
  if (await isRateLimited(ip)) return { error: "Too many failed attempts. Wait 15 minutes and try again.", email: String(form.get("email") ?? "") };

  const email = String(form.get("email") ?? "").trim().toLowerCase();
  const password = String(form.get("password") ?? "");
  const code = String(form.get("code") ?? "");

  const [user] = await db.select().from(schema.users).where(eq(schema.users.email, email));
  // Always run the password hash to keep timing similar whether or not the user exists.
  const passwordOk = await verifyPassword(password, user?.passwordHash ?? "scrypt$32768$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAA");
  const step = user && passwordOk ? totpStep(decrypt(user.totpSecretEnc), code) : null;
  // Each code logs in once: a step already used (by this or an earlier login) is refused.
  const codeOk = !!user && step !== null && (await claimTotpStep(db, user.id, step));

  await db.insert(schema.loginAttempts).values({ ipHash: ip, success: codeOk });
  if (!user || !codeOk) return { error: "Email, password or code is incorrect.", email };

  await createSession(user.id);
  await audit(db, "auth.login", user.id);
  redirect("/");
}

export async function logoutAction() {
  await destroySession();
  redirect("/login");
}

const setupSchema = z
  .object({
    token: z.string().min(1),
    email: z.string().trim().toLowerCase().email(),
    password: z.string().min(MIN_PASSWORD_LENGTH, `Use at least ${MIN_PASSWORD_LENGTH} characters.`),
    confirm: z.string(),
  })
  .refine((d) => d.password === d.confirm, { message: "Passwords don't match.", path: ["confirm"] });

export async function setupStartAction(_: FormState, form: FormData): Promise<FormState> {
  const expected = process.env.SETUP_TOKEN;
  if (!expected || expected.length < 16) return { error: "SETUP_TOKEN is not configured on the server (min 16 characters)." };
  if ((await userCount()) > 0) return { error: "Setup is already complete. Log in instead." };

  const email = String(form.get("email") ?? "");
  const parsed = setupSchema.safeParse(Object.fromEntries(form));
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Check the form.", email };
  if (!safeEqual(parsed.data.token, expected)) return { error: "Setup token is incorrect.", email };

  const pending = {
    email: parsed.data.email,
    passwordHash: await hashPassword(parsed.data.password),
    totpSecret: newTotpSecret(),
    exp: Date.now() + 15 * 60_000,
  };
  (await cookies()).set(SETUP_COOKIE, encrypt(JSON.stringify(pending)), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/setup",
    maxAge: 15 * 60,
  });
  redirect("/setup?step=2");
}

export async function setupFinishAction(_: FormState, form: FormData): Promise<FormState> {
  const pending = await readPendingSetup();
  if (!pending) return { error: "Setup session expired. Start again." };
  const step = totpStep(pending.totpSecret, String(form.get("code") ?? ""));
  if (step === null) {
    return { error: "That code didn't match. Check your authenticator app's clock and try the next code." };
  }
  const created = await db.transaction(async (tx) => {
    // Serialise so two tabs can't both create the owner account.
    await tx.execute(sql`LOCK TABLE users IN EXCLUSIVE MODE`);
    const [r] = await tx.select({ n: sql<number>`count(*)::int` }).from(schema.users);
    if ((r?.n ?? 0) > 0) return null;
    const [u] = await tx
      .insert(schema.users)
      .values({ email: pending.email, passwordHash: pending.passwordHash, totpSecretEnc: encrypt(pending.totpSecret), totpLastStep: step })
      .returning();
    return u;
  });
  if (!created) return { error: "Setup is already complete. Log in instead." };
  (await cookies()).delete({ name: SETUP_COOKIE, path: "/setup" });
  await audit(db, "auth.setup", created.id);
  await createSession(created.id);
  redirect("/");
}
