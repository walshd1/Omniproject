import { createHash, timingSafeEqual } from "node:crypto";
import { sharedKv } from "./shared-state";
import { safeParseJson } from "./safe-json";
import { generateRecoveryCodes, normalizeRecoveryCode } from "./totp";
import { credentialsFor } from "./passkey";
import { consumeRecovery as consumeTotpRecovery, hasTotp, totpStatus } from "./totp-store";

/**
 * ACCOUNT RECOVERY CODES — the way back in for someone who has lost their only sign-in factor.
 *
 * Once an account holds a second factor (a passkey or an authenticator app), adding another one needs proof
 * of a factor the account ALREADY has: the password alone is not enough (security audit AUTHN-2 — a password
 * holder used to enrol their own passkey and step up with it). That rule would lock out a user whose only
 * passkey is gone, so the first factor's enrolment hands back a set of single-use recovery codes, shown on
 * screen once. Presenting one counts as proving a factor, for the purpose of enrolling a replacement.
 *
 * Authenticator-app enrolment has always issued its own codes (lib/totp-store, scrypt-hashed in the sealed
 * 2FA file). This module adds the same for PASSKEY accounts, kept beside the passkeys themselves (same store,
 * same durability), and gives the routes one place to ask "does this account have a factor?" and "is this a
 * valid recovery code?" across both.
 *
 * Only a hash of each code is stored. The codes carry 80 bits of CSPRNG entropy, so a plain salted SHA-256 is
 * sufficient — there is nothing for a slow hash to protect against.
 */
const PREFIX = "pk:recovery:";
const key = (sub: string): string => `${PREFIX}${sub}`;
const hashOf = (sub: string, code: string): string =>
  createHash("sha256").update(`omniproject/recovery-code\n${sub}\n${normalizeRecoveryCode(code)}`).digest("hex");

async function stored(sub: string): Promise<{ raw: string | null; hashes: string[] }> {
  const raw = await sharedKv.get(key(sub));
  if (!raw) return { raw, hashes: [] };
  let arr: unknown;
  try { arr = safeParseJson<unknown>(raw); } catch { return { raw, hashes: [] }; }
  return { raw, hashes: Array.isArray(arr) ? arr.filter((h): h is string => typeof h === "string" && /^[a-f0-9]{64}$/.test(h)) : [] };
}

/** Does this account already hold a confirmed second factor (a passkey or an authenticator app)? */
export async function accountHasFactor(sub: string): Promise<boolean> {
  return hasTotp(sub) || (await credentialsFor(sub)).length > 0;
}

/** Mint a fresh set of recovery codes for `sub`, REPLACING any earlier set. Returns the plaintext codes —
 *  the only time they exist outside the user's hands; the caller shows them once. */
export async function issueRecoveryCodes(sub: string): Promise<string[]> {
  const codes = generateRecoveryCodes();
  await sharedKv.set(key(sub), JSON.stringify(codes.map((c) => hashOf(sub, c))));
  return codes;
}

/** How many unused recovery codes the account has, across the passkey set and the authenticator-app set. */
export async function recoveryCodesRemaining(sub: string): Promise<number> {
  return (await stored(sub)).hashes.length + totpStatus(sub).recoveryRemaining;
}

/**
 * Consume one recovery code. True iff it matched an unused code, which is now spent. Checks the passkey
 * set first (atomic compare-and-set, so two concurrent presentations of one code cannot both win), then the
 * authenticator-app set.
 */
export async function consumeRecoveryCode(sub: string, code: string): Promise<boolean> {
  if (!sub || normalizeRecoveryCode(code).length < 8) return false;
  const want = Buffer.from(hashOf(sub, code), "hex");
  for (let attempt = 0; attempt < 3; attempt++) {
    const { raw, hashes } = await stored(sub);
    const at = hashes.findIndex((h) => timingSafeEqual(Buffer.from(h, "hex"), want));
    if (at < 0 || raw === null) break;
    const next = hashes.filter((_, i) => i !== at);
    if (await sharedKv.cas(key(sub), raw, JSON.stringify(next))) return true;
  }
  return hasTotp(sub) ? consumeTotpRecovery(sub, code) : false;
}

/** Drop the account's passkey recovery codes (offboarding / "revoke this person's passkeys"). */
export async function clearRecoveryCodes(sub: string): Promise<void> {
  await sharedKv.del(key(sub));
}
