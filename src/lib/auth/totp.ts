import { Secret, TOTP } from "otpauth";

export function newTotpSecret(): string {
  return new Secret({ size: 20 }).base32;
}

function totp(secretBase32: string, label: string) {
  return new TOTP({
    issuer: "Financial Life OS",
    label,
    algorithm: "SHA1",
    digits: 6,
    period: 30,
    secret: Secret.fromBase32(secretBase32),
  });
}

export function totpUri(secretBase32: string, label: string): string {
  return totp(secretBase32, label).toString();
}

const PERIOD_MS = 30_000;

/**
 * The 30-second step a code belongs to, or null if it is not valid now.
 * Accepts the current code and one step either side (clock drift).
 */
export function totpStep(secretBase32: string, code: string, at = Date.now()): number | null {
  const clean = code.replace(/\s/g, "");
  if (!/^\d{6}$/.test(clean)) return null;
  const delta = totp(secretBase32, "x").validate({ token: clean, timestamp: at, window: 1 });
  return delta === null ? null : Math.floor(at / PERIOD_MS) + delta;
}

/**
 * Checks a code's value only. It does not stop the same code being used twice:
 * logins must also claim the step with acceptsStep / claimTotpStep (RFC 6238 §5.2).
 */
export function verifyTotp(secretBase32: string, code: string, at = Date.now()): boolean {
  return totpStep(secretBase32, code, at) !== null;
}

/** A code is accepted only if its step is newer than the last one used to log in. */
export function acceptsStep(lastStep: number | null, step: number | null): boolean {
  return step !== null && (lastStep === null || step > lastStep);
}

export function currentTotp(secretBase32: string, at = Date.now()): string {
  return totp(secretBase32, "x").generate({ timestamp: at });
}
