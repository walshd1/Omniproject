import { createHash } from "node:crypto";
import type { Response } from "express";
import { envInt } from "./env-config";
import { sharedKv } from "./shared-state";

/**
 * Per-ACCOUNT ceiling on failed credential checks (security audit AUTHN-4).
 *
 * The login limiter is keyed by client address, so guesses against ONE account spread over many
 * addresses were never slowed. This counts failures per account, whatever address they come from:
 * after `AUTH_ACCOUNT_FAIL_MAX` failures (default 10) the account's checks of that kind are refused
 * for 15 minutes from the last counted failure. Attempts made while refused are not counted, so the
 * refusal cannot be extended by continuing to guess; a success clears the count.
 *
 * The cost is the usual one: someone who knows a username can keep its password sign-in refused by
 * failing on purpose. Single sign-on, passkeys and other accounts are unaffected, and
 * `AUTH_ACCOUNT_FAIL_MAX=0` turns the ceiling off for a deployment that prefers the other risk.
 *
 * Counters live in the shared-state seam: per replica by default, fleet-wide with Redis.
 */
const WINDOW_MS = 15 * 60_000;
const max = (): number => envInt("AUTH_ACCOUNT_FAIL_MAX", 10, { min: 0 });

/** Which credential is being guessed. Factor codes share one counter so endpoints cannot be rotated. */
export type ThrottleKind = "password" | "factor";

const keyFor = (kind: ThrottleKind, account: string): string =>
  `authfail:${kind}:${createHash("sha256").update(account.trim().toLowerCase()).digest("hex").slice(0, 32)}`;

/** True when this account has reached the failure ceiling for `kind` and must wait. */
export async function accountThrottled(kind: ThrottleKind, account: string): Promise<boolean> {
  const limit = max();
  if (limit === 0 || !account) return false;
  return Number(await sharedKv.get(keyFor(kind, account))) >= limit;
}

/** Count one failed check against the account. */
export async function noteAuthFailure(kind: ThrottleKind, account: string): Promise<void> {
  if (max() === 0 || !account) return;
  await sharedKv.incr(keyFor(kind, account), 1, { ttlMs: WINDOW_MS });
}

/** Forget the account's failures after a successful check. */
export async function clearAuthFailures(kind: ThrottleKind, account: string): Promise<void> {
  if (!account) return;
  await sharedKv.del(keyFor(kind, account));
}

/** Send the refusal for a throttled account. The same body for every account, existing or not. */
export function sendAccountThrottled(res: Response): void {
  res.setHeader("Retry-After", String(WINDOW_MS / 1000));
  res.status(429).json({ error: "Too many failed attempts for this account. Wait a few minutes and try again.", code: "account_throttled" });
}
