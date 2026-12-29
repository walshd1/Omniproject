import type { Request, Response, NextFunction } from "express";
import { getSession } from "../routes/auth";
import { isDemoAuth } from "./auth-runtime";

/**
 * Step-up (re-authentication) for the highest-risk actions (security item D).
 *
 * Holding a valid session is not enough to revoke a key, flip an egress/governance
 * setting, or run the raw escape hatch: the actor must have RE-AUTHENTICATED recently.
 * This shrinks the blast radius of a hijacked-but-idle session or shoulder-surfed tab —
 * a stolen session can read, but can't perform a sensitive action without passing a
 * fresh auth challenge whose freshness window is short.
 *
 * Freshness is stamped on the session as `stepUpAt` by POST/GET /api/auth/step-up
 * (a genuine IdP re-auth with prompt=login in OIDC mode; a confirm in demo mode), and
 * checked here. Stateless — the marker rides the sealed session cookie, nothing stored.
 */
const DEFAULT_WINDOW_MIN = 5;

/** How long a step-up stays fresh (STEP_UP_MINUTES, default 5). */
export function stepUpWindowMs(): number {
  const raw = Number(process.env["STEP_UP_MINUTES"]?.trim());
  const min = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_WINDOW_MIN;
  return min * 60_000;
}

/** Has this session re-authenticated within the freshness window? An impossible-travel
 *  flag (lib/impossible-travel.ts) raised AFTER the last step-up invalidates it — the
 *  holder must re-verify with a step-up minted after the flag before it counts as fresh
 *  again, regardless of how recently they last stepped up before the flag was raised. */
export function stepUpFresh(session: { stepUpAt?: number; impossibleTravelAt?: number } | null | undefined, now: number): boolean {
  if (!session?.stepUpAt || now - session.stepUpAt >= stepUpWindowMs()) return false;
  if (session.impossibleTravelAt && session.impossibleTravelAt > session.stepUpAt) return false;
  return true;
}

/** The session fields the enrolment re-auth gate reads. */
export interface ReauthSession {
  factorAt?: number | undefined;
  stepUpAt?: number | undefined;
  reauthAt?: number | undefined;
  authAt?: number | undefined;
  impossibleTravelAt?: number | undefined;
  local?: boolean | undefined;
}

/**
 * Has this session PROVEN ITS IDENTITY recently enough to enrol a new second factor (passkey / TOTP)?
 *
 * Enrolment is the one place a mere session holder could mint their own strong factor: without this gate a
 * hijacked cookie enrols an attacker-held key, then "steps up" with it (security audit H1). So enrolment
 * demands evidence the person at the keyboard holds the account's credential NOW — any one of:
 *   - a fresh step-up (`stepUpAt`: an IdP round-trip, a magic link, or an already-enrolled factor);
 *   - a fresh primary-credential re-check (`reauthAt`: a local user re-entering their password);
 *   - the login itself, when it happened inside the window (`authAt`) — so first-factor enrolment right
 *     after sign-in (the local-admin bootstrap path) needs no redundant prompt.
 * An impossible-travel flag voids the login anchor outright and any anchor stamped before the flag, exactly
 * as it voids a step-up (see stepUpFresh).
 */
export function reauthFresh(session: ReauthSession | null | undefined, now: number): boolean {
  if (!session) return false;
  const windowMs = stepUpWindowMs();
  const travelAt = session.impossibleTravelAt;
  const live = (at: number | undefined): boolean => !!at && now - at < windowMs && now >= at;
  for (const at of [session.stepUpAt, session.reauthAt]) {
    if (live(at) && !(travelAt && travelAt > at!)) return true;
  }
  return live(session.authAt) && !travelAt;
}

/** How a session that failed {@link reauthFresh} can satisfy it — tells the SPA which prompt to show. */
export function reauthMethodFor(session: ReauthSession): "password" | "step_up" {
  return session.local === true ? "password" : "step_up";
}

/**
 * The denial body for a stale enrolment attempt, or null when the caller may proceed. Demo mode has no real
 * identity to protect (and confirms step-up in place), so it is exempt. Shared by the passkey routes
 * (approvals.ts) and the TOTP routes (auth.ts) so both factors enforce the identical rule.
 */
export function enrolmentReauthDenial(
  session: ReauthSession,
  now: number,
  what = "adding a sign-in factor",
): { error: string; code: "reauth_required"; method: "password" | "step_up"; windowMs: number } | null {
  if (isDemoAuth() || reauthFresh(session, now)) return null;
  return {
    error: `Confirm it's you before ${what}: re-authenticate, then try again.`,
    code: "reauth_required",
    method: reauthMethodFor(session),
    windowMs: stepUpWindowMs(),
  };
}

/**
 * Has this session recently proved possession of a factor the account ALREADY holds (an enrolled passkey, an
 * authenticator code, or a recovery code)? Same window and impossible-travel rule as a step-up.
 */
export function factorFresh(session: ReauthSession | null | undefined, now: number): boolean {
  const at = session?.factorAt;
  if (!at || now < at || now - at >= stepUpWindowMs()) return false;
  return !(session.impossibleTravelAt && session.impossibleTravelAt > at);
}

/**
 * The denial body for adding a factor to an account that ALREADY HAS one without proving an existing factor,
 * or null when the caller may proceed.
 *
 * `enrolmentReauthDenial` stops a stolen COOKIE from enrolling a factor. It does not stop someone who knows
 * the PASSWORD: signing in counts as the fresh proof, so they enrolled their own passkey and stepped up with
 * it — the second factor protected nothing (security audit AUTHN-2). Once an account has a factor, adding
 * another therefore needs an existing one: a passkey or authenticator step-up, or a single-use recovery code
 * (the path for someone whose only factor is lost). An account with no factor yet is unaffected — its first
 * enrolment is, unavoidably, guarded by the primary credential alone.
 */
export function factorAdditionDenial(
  session: ReauthSession,
  accountHasFactor: boolean,
  now: number,
): { error: string; code: "factor_required"; windowMs: number } | null {
  if (isDemoAuth() || !accountHasFactor || factorFresh(session, now)) return null;
  return {
    error: "This account already has a sign-in factor. Confirm with your passkey, an authenticator code, or a recovery code before adding another.",
    code: "factor_required",
    windowMs: stepUpWindowMs(),
  };
}

/**
 * Middleware: require a fresh step-up. 401 when unauthenticated; 403 with
 * `code: "step_up_required"` when authenticated but stale, so the SPA can prompt a
 * re-auth and retry. Mount AFTER the role gate (requireRole) on a sensitive route.
 */
export function requireStepUp(req: Request, res: Response, next: NextFunction): void {
  const session = getSession(req);
  if (!session) { res.status(401).json({ error: "authentication required" }); return; }
  if (!stepUpFresh(session, Date.now())) {
    res.status(403).json({ error: "recent re-authentication required for this action", code: "step_up_required", windowMs: stepUpWindowMs() });
    return;
  }
  next();
}

// ── What the identity provider says about WHEN the user authenticated ───────────────────────────────
// A response arriving from an IdP for the right user only shows the IdP still vouches for them: one with
// a live SSO session answers without challenging anyone. The IdP's own signed statement of when the user
// last proved who they are — OIDC `auth_time`, SAML `AuthnInstant` — is the only thing that tells a real
// re-authentication from a silent session reuse (audit SAML-1).

/** Tolerated clock skew between an IdP and this gateway when judging its authentication time. */
export const IDP_CLOCK_SKEW_MS = 60_000;

/** `fresh`: the IdP says the user authenticated inside the step-up window. `stale`: it says they did
 *  not (or names an implausible future time). `absent`: it says nothing either way. */
export type ReauthEvidence = "fresh" | "stale" | "absent";

/** Classify an IdP-asserted authentication time (epoch ms) against the step-up window. */
export function idpReauthEvidence(idpAuthAt: number | null | undefined, now: number): ReauthEvidence {
  if (typeof idpAuthAt !== "number" || !Number.isFinite(idpAuthAt) || idpAuthAt <= 0) return "absent";
  return idpAuthAt <= now + IDP_CLOCK_SKEW_MS && now - idpAuthAt < stepUpWindowMs() ? "fresh" : "stale";
}

/**
 * Does a provider round-trip earn step-up freshness, given what the IdP said about when the user
 * authenticated? `fresh` always does and `stale` never does. `absent` — no statement either way — earns it
 * only when the caller does not `requireProof`:
 *  - OIDC and SAML REQUIRE proof: both protocols have a standard signed statement (`auth_time`,
 *    `AuthnInstant`), so an IdP that omits it after being asked to re-authenticate gets no step-up.
 *  - Plain OAuth 2.0 has no such statement, so by default the same-user round-trip is accepted; setting
 *    `OAUTH2_STEP_UP_STRICT` requires proof there too (users then step up with a passkey or TOTP).
 */
export function stepUpEarned(evidence: ReauthEvidence, opts: { requireProof: boolean }): boolean {
  return evidence === "fresh" || (evidence === "absent" && !opts.requireProof);
}

/**
 * The `authAt` to stamp on a session being established: the IdP's own authentication time when it gives
 * one (never later than now), else now. So a sign-in that the IdP satisfied from an hours-old SSO session
 * is recorded as hours old — and does NOT open the enrolment gate ({@link reauthFresh}) the way a
 * password just typed does. Without this, anyone at an unlocked browser could bounce through a silent
 * SSO login to mint a "fresh" session and enrol their own second factor.
 */
export function sessionAuthAt(now: number, idpAuthAt?: number | null): number {
  return typeof idpAuthAt === "number" && Number.isFinite(idpAuthAt) && idpAuthAt > 0 ? Math.min(now, idpAuthAt) : now;
}
