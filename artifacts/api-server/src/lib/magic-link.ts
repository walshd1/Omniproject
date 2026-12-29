import { randomBytes } from "node:crypto";
import { isEmailShape } from "./email-shape";
import { seal, open } from "./session-crypto";
import { sharedKv } from "./shared-state";
import { isTruthy } from "./env-config";
import { isOidcConfigured, type GuestClaim } from "./oidc";
import { isSamlConfigured } from "./saml";
import { sendEmail } from "./email";
import { logger } from "./logger";

/**
 * Magic-link / email-OTP — passwordless sign-in for orgs with NO IdP (the charity/SME / homelab
 * who haven't wired OIDC or SAML and don't want a directory). The user enters an email, gets a
 * one-time link, and clicking it mints the SAME signed session cookie as every other auth path.
 *
 * Security model (no new storage):
 *  - The token is a SEALED (AES-256-GCM, tamper-evident) payload {email, exp, jti} via
 *    lib/session-crypto — it is self-verifying and carries no server-side secret; a tampered or
 *    wrong-key token decrypts to null.
 *  - Single-use is enforced by recording the `jti` in the shared-state seam with a TTL on first
 *    verify (fleet-wide when Redis is configured); a replay finds the marker and is rejected.
 *
 * OFF by default and only available when there's no real SSO: enable with `MAGIC_LINK_ENABLED=true`
 * AND neither OIDC nor SAML configured (real SSO always wins). The request endpoint is rate-limited
 * (the shared loginLimiter). Email delivery is via `SMTP_URL` (lib/email.ts) when set; unset, it
 * falls back to logging the link for the operator/dev to relay by hand.
 */

export function magicLinkEnabled(): boolean {
  return isTruthy(process.env["MAGIC_LINK_ENABLED"]) && !isOidcConfigured && !isSamlConfigured();
}

/** The parsed `MAGIC_LINK_ALLOWED` list: whole addresses and domains, lower-cased. Empty ⇒ no list set. */
function allowList(env: Record<string, string | undefined>): { emails: Set<string>; domains: Set<string> } {
  const emails = new Set<string>();
  const domains = new Set<string>();
  for (const raw of (env["MAGIC_LINK_ALLOWED"] ?? "").split(",")) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    const at = entry.lastIndexOf("@");
    if (at > 0) emails.add(entry);
    else domains.add(at === 0 ? entry.slice(1) : entry);
  }
  return { emails, domains };
}

/** Whether a `MAGIC_LINK_ALLOWED` list is configured at all. */
export function magicLinkRestricted(env: Record<string, string | undefined> = process.env): boolean {
  const { emails, domains } = allowList(env);
  return emails.size + domains.size > 0;
}

/**
 * May this mailbox sign in by magic link? `MAGIC_LINK_ALLOWED` is a comma-separated list of addresses
 * (`ada@example.org`) and domains (`example.org` or `@example.org`, exact — a subdomain is a different
 * domain). Unset, every mailbox is admitted at the default role, which is the original behaviour and is
 * reported by the security self-check (security audit AUTHN-7). Guest invites are not sign-in requests
 * and are not subject to this list: an invite is addressed by a manager to one mailbox.
 */
export function magicLinkAdmits(email: string, env: Record<string, string | undefined> = process.env): boolean {
  const { emails, domains } = allowList(env);
  if (emails.size + domains.size === 0) return true;
  const address = email.trim().toLowerCase();
  if (emails.has(address)) return true;
  const at = address.lastIndexOf("@");
  return at > 0 && domains.has(address.slice(at + 1));
}

/** A lightweight, dependency-free email shape check (not RFC-exhaustive) bounded to 254 chars. Uses the
 *  linear {@link isEmailShape} — the old inline regex was polynomial-backtracking (CWE-1333). */
export function isValidEmail(email: string): boolean {
  const t = email.trim();
  return t.length <= 254 && isEmailShape(t);
}

function ttlMs(): number {
  const m = Number(process.env["MAGIC_LINK_TTL_MINUTES"]);
  return (Number.isFinite(m) && m > 0 ? m : 15) * 60 * 1000;
}

export type MagicPurpose = "login" | "stepup" | "guest";
interface MagicPayload { email: string; exp: number; jti: string; purpose?: MagicPurpose; guest?: GuestClaim }

/**
 * Whether the client-facing GUEST portal is enabled. UNLIKE plain magic-link sign-in, this is
 * independent of whether an IdP is configured — a company using OIDC for staff still wants to invite
 * external clients as scoped guests. Off by default; a guest invite/verify path is inert until set.
 */
export function guestPortalEnabled(): boolean {
  return isTruthy(process.env["GUEST_PORTAL_ENABLED"]);
}

/** How long (ms) a guest invite link stays valid — longer than a sign-in link since a client may take
 *  a while to open it. Defaults to 7 days; bounded by GUEST_INVITE_TTL_HOURS. */
function guestTtlMs(): number {
  const h = Number(process.env["GUEST_INVITE_TTL_HOURS"]);
  return (Number.isFinite(h) && h > 0 ? h : 24 * 7) * 60 * 60 * 1000;
}

/** Mint a sealed, single-use, time-boxed magic token for an email. `purpose` distinguishes a normal
 *  sign-in from a step-up re-challenge (the latter stamps step-up freshness on verify, proving the
 *  holder still controls the mailbox — a genuine re-authentication for a passwordless method). */
export function mintMagicToken(email: string, now: number, purpose: MagicPurpose = "login"): string {
  const payload: MagicPayload = { email: email.trim().toLowerCase(), exp: now + ttlMs(), jti: randomBytes(16).toString("hex"), ...(purpose === "stepup" ? { purpose } : {}) };
  return seal(JSON.stringify(payload));
}

/** Mint a sealed, single-use, time-boxed GUEST invite for an email, confined to one project + tier. The
 *  scope claims ride INSIDE the sealed (tamper-evident) payload, so the guest can't widen them; the verify
 *  path re-validates their shape before minting the session. Longer TTL than a sign-in link (a client may
 *  take days to open it). */
export function mintGuestToken(email: string, guest: GuestClaim, now: number): string {
  const payload: MagicPayload = {
    email: email.trim().toLowerCase(),
    exp: now + guestTtlMs(),
    jti: randomBytes(16).toString("hex"),
    purpose: "guest",
    guest: { projectId: guest.projectId, tier: guest.tier },
  };
  return seal(JSON.stringify(payload));
}

export interface MagicVerdict { email: string; jti: string; exp: number; purpose: MagicPurpose; guest?: GuestClaim }

/** Validate a guest claim's shape (projectId non-empty, tier known). Defence-in-depth on top of the seal. */
function validGuestClaim(g: unknown): GuestClaim | null {
  if (!g || typeof g !== "object") return null;
  const { projectId, tier } = g as Record<string, unknown>;
  if (typeof projectId !== "string" || !projectId.trim()) return null;
  if (tier !== "read" && tier !== "comment") return null;
  return { projectId: projectId.trim(), tier };
}

/** Open + validate a magic token (tamper + expiry). Returns the email + jti (+ guest claim), or null.
 *  Does NOT consume single-use — call consumeMagicToken after, so verification stays pure/testable. */
export function verifyMagicToken(token: string, now: number): MagicVerdict | null {
  const raw = open(token);
  if (!raw) return null;
  let payload: MagicPayload;
  try {
    payload = JSON.parse(raw) as MagicPayload;
  } catch {
    return null;
  }
  if (typeof payload.email !== "string" || typeof payload.exp !== "number" || typeof payload.jti !== "string") return null;
  if (payload.exp <= now) return null;
  if (payload.purpose === "guest") {
    const guest = validGuestClaim(payload.guest);
    if (!guest) return null; // a guest token with a malformed claim is rejected outright
    return { email: payload.email, jti: payload.jti, exp: payload.exp, purpose: "guest", guest };
  }
  return { email: payload.email, jti: payload.jti, exp: payload.exp, purpose: payload.purpose === "stepup" ? "stepup" : "login" };
}

/** Enforce single-use: returns true the FIRST time a jti is seen, false on replay. Marks it
 *  consumed in the shared-state seam with a TTL covering the token's lifetime.
 *
 *  Atomic claim: a compare-and-set (set only if absent) collapses the check + mark into ONE
 *  race-free step, so two concurrent redemptions of the same link can't both win. A get-then-set
 *  had an await boundary between the read and the write — under Redis a full round-trip — during
 *  which both callers observed "unused" and both minted a session. `cas` is the same shared-seam
 *  primitive lib/audit-chain uses for its fleet-wide head; it is fleet-wide when Redis is
 *  configured and per-process otherwise (the single-replica default is inherently race-free here). */
export async function consumeMagicToken(jti: string, exp: number): Promise<boolean> {
  const key = `magic:jti:${jti}`;
  // The single-use marker MUST outlive the token, or once it expires the same still-valid token can be
  // redeemed again. Guest invites live guestTtlMs() (days) while a login link lives ttlMs() (minutes), and
  // consume only sees the jti — so key the marker off the token's own `exp`, not a fixed login TTL.
  const ttl = Math.max(exp - Date.now(), 0) + 60_000; // +1min skew margin
  return sharedKv.cas(key, null, "1", { ttlMs: ttl });
}

/** Sends via SMTP when `SMTP_URL` is set (lib/email.ts); otherwise falls back to logging the
 *  link for the operator/dev to relay by hand. Returns true if a real send succeeded. */
export async function sendMagicLink(email: string, link: string): Promise<boolean> {
  const minutes = Math.round(ttlMs() / 60_000);
  const sent = await sendEmail({
    to: email,
    subject: "Your OmniProject sign-in link",
    text: `Click to sign in (expires in ${minutes} minutes): ${link}\n\nIf you didn't request this, you can ignore this email.`,
  });
  if (sent) {
    logger.info({ email }, "magic-link: sent via SMTP");
  } else {
    // No SMTP relay: the operator must hand off the link. The link CONTAINS the single-use auth
    // token, so logging it verbatim is an account-takeover primitive for anyone who can read logs.
    // Default to NOT logging it; a no-SMTP operator who genuinely relies on log-relay opts in with
    // MAGIC_LINK_LOG_URL=1 (documented as sensitive). `link` is never added to the logger redact
    // list precisely because this opt-in path needs it verbatim.
    if (isTruthy(process.env["MAGIC_LINK_LOG_URL"])) {
      logger.warn({ email, link }, "magic-link: link (MAGIC_LINK_LOG_URL — token-bearing, sensitive)");
    } else {
      logger.info({ email }, "magic-link: issued (no relay configured; set MAGIC_LINK_LOG_URL=1 to log the link)");
    }
  }
  return sent;
}
