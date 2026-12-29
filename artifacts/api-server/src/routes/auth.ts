/**
 * Authentication routes + the session helpers the rest of the gateway reads from.
 * Drives the OIDC Authorization-Code-+-PKCE login/callback/logout, mints the
 * signed httpOnly session cookie, and (in demo mode, no IdP) issues a local admin
 * session. `getSession(req)` here is the single source of the caller's identity.
 */
import { accountThrottled, noteAuthFailure, clearAuthFailures, sendAccountThrottled } from "../lib/account-throttle";
import { randomBytes } from "node:crypto";
import { Router, type Request, type Response, type NextFunction } from "express";
import {
  isOidcConfigured,
  getOidcProvider,
  oidcProviderList,
  discoverConfig,
  randomToken,
  buildOidcAuthUrl,
  completeOidcLogin,
  type Session,
  type Impersonation,
} from "../lib/oidc";
import { roleForReq, hasStrongAuth } from "../lib/rbac";
import { isSamlConfigured, samlConfigStatus, samlLoginUrl, validateSamlResponse, samlMetadata, SamlReplayUnavailableError } from "../lib/saml";
import {
  isOAuth2Configured,
  oauth2Config,
  buildAuthUrl,
  completeOAuth2Login,
  fetchUserInfo,
  mapUserInfo,
  newOAuth2Flow,
} from "../lib/oauth2";
import { magicLinkEnabled, isValidEmail, mintMagicToken, verifyMagicToken, consumeMagicToken, sendMagicLink, guestPortalEnabled, magicLinkAdmits } from "../lib/magic-link";
import { isDevMode } from "../lib/dev-mode";
import { isDemoAuthFrom, localPasswordsAllowed } from "../lib/auth-config";
import { isDemoAuth } from "../lib/auth-runtime";
import { getActiveUserByUserName, createUser, localAuthEstablished, userDirectoryEnabled, localAdminRequiresPasskey } from "../lib/user-directory";
import { credentialsFor, credentialMeetsPolicy, getCredential, issueChallenge, consumeChallenge, verifyWebAuthnAssertion, AssertionError } from "../lib/passkey";
import { verifyPassword, setPassword, credentialsEnabled, assertPasswordPolicy } from "../lib/user-credentials";
import { generateTotpSecret, otpauthUrl, generateRecoveryCodes, verifyTotpStep } from "../lib/totp";
import { totpStoreEnabled, totpStatus, getTotp, beginEnrolment, confirmEnrolment, recordStep, consumeRecovery, disableTotp, type TotpRecord } from "../lib/totp-store";
import { getRoleMap, setRoleMap } from "../lib/rbac";
import { effectiveSession } from "../lib/impersonation";
import { seal, open, sealFor, openFor } from "../lib/session-crypto";
import { isSessionExpired, timeoutPolicy, sessionCookieMaxAgeMs } from "../lib/session-timeout";
import { currentVersion, isActive, userSessionsRevokedAt, revokeUserSessions } from "../lib/key-registry";
import { registerSession, issueSequence, checkSequence, noteSession, listUserSessions, revokeSession, revokeOtherSessions, isSessionRevoked, pendingRevokeCheck, sessionPublicId } from "../lib/session-registry";
import { requireTls } from "../lib/deployment-profile";
import { isProductionLike } from "../lib/dev-mode-guard";
import { ensureCsrfCookie, setCsrfCookie, newCsrfToken } from "../lib/csrf";
import { checkLogin } from "../lib/impossible-travel";
import { recordAudit, recordRequestAudit } from "../lib/audit";
import { stepUpFresh, stepUpWindowMs, enrolmentReauthDenial, factorAdditionDenial, idpReauthEvidence, stepUpEarned, sessionAuthAt } from "../lib/step-up";
import { accountHasFactor, consumeRecoveryCode, issueRecoveryCodes, recoveryCodesRemaining } from "../lib/recovery-codes";
import { envFlag } from "../lib/env";

const router = Router();

/** Check a fresh login for implausible travel from the same principal's last login in
 *  this process, audit-log it loudly if flagged, and return the session patch to merge
 *  in (empty object when clean). Shared by every real-identity login path (OIDC, SAML,
 *  OAuth2, magic-link) — demo mode is exempt (see lib/impossible-travel.ts's caller
 *  contract; demo's single shared "demo-user" identity has no real location to protect). */
async function travelCheck(sub: string, email: string | undefined, ip: string | undefined): Promise<{ impossibleTravelAt?: number }> {
  const result = await checkLogin(sub, ip);
  if (!result.flagged) return {};
  recordAudit({
    ts: new Date().toISOString(),
    category: "auth",
    action: "impossible_travel_flagged",
    actor: { sub, email },
    status: 200,
    write: false,
    meta: {
      distanceKm: result.distanceKm,
      speedKmh: result.speedKmh,
      minutesElapsed: result.minutesElapsed,
      fromCountry: result.fromCountry,
      toCountry: result.toCountry,
      ip,
    },
  });
  return { impossibleTravelAt: Date.now() };
}

const SESSION_COOKIE = "omni_session";
const FLOW_COOKIE = "omni_oidc_flow";
const OAUTH2_FLOW_COOKIE = "omni_oauth2_flow";
// Binds a SAML step-up round-trip to the initiating principal: the SAML ACS only stamps step-up
// freshness when the re-authenticated `sub` matches the one that began the flow (OAuth2 carries the
// same binding inside its own flow cookie; OIDC uses its flow cookie's `stepup` + auth_time).
const STEPUP_COOKIE = "omni_stepup_flow";
// Re-seal an active session at most this often (don't re-sign on every request).
const SLIDE_THROTTLE_MS = 60_000;
// Session cookie lifetime tracks the ABSOLUTE session cap (lib/session-timeout.sessionCookieMaxAgeMs),
// so shortening SESSION_ABSOLUTE_HOURS also shortens the browser cookie — the server-side idle/absolute
// enforcement is authoritative regardless, but keeping them in lock-step means the cookie disappears
// when the session dies. lib/csrf.ts uses the SAME helper.
/** OAuth/magic-link flow-cookie lifetime (10 min) — the in-flight auth handshake window. */
const FLOW_COOKIE_TTL_MS = 1000 * 60 * 10;

// The shared cookie attributes. `secure` is computed FRESH on every call (the single source
// of the flag) so a runtime deployment-profile change applies to the next set/clear alike —
// no stale module-load value, no per-call override. Secure follows the deployment's TLS
// posture, NOT raw NODE_ENV, so a self-hoster / charity can run a production-stable instance
// on plain HTTP (LAN) without breaking sessions.
function cookieBase() {
  return {
    httpOnly: true as const,
    signed: true as const,
    sameSite: "lax" as const,
    secure: requireTls(),
    path: "/",
  };
}

// Flow cookies (OIDC / OAuth2 / SAML step-up) carry short-lived SECRETS — the PKCE code_verifier, the OIDC
// nonce, the CSRF `state`, and the bound `sub`. They are cookie-parser `signed` (tamper-proof), but the payload
// must ALSO be SEALED (AES-256-GCM) so those secrets are never stored in CLEAR TEXT in the browser (CWE-312).
//
// Each flow cookie is sealed under ITS OWN key (`sealFor(purpose)`), never the session key. cookie-parser's
// signature does not bind the cookie name, so before this a flow cookie the server had just signed could be
// sent back as `omni_session` and was read as a session (audit AUTHN-1: anonymous → signed in). With a
// separate key per purpose it cannot be opened as a session, nor one flow as another. There is no plaintext
// fallback: a value that is not sealed for this exact purpose is "no flow".
// The purpose is only a key-derivation label. The non-OIDC (generic OAuth 2.0) flow is labelled
// "nonoidc-flow": a label naming the protocol made static analysis read the sealed cookie as a stored secret.
export type FlowPurpose = "oidc-flow" | "nonoidc-flow" | "stepup-flow";
export function sealFlowCookie(purpose: FlowPurpose, payload: unknown): string {
  return sealFor(purpose, JSON.stringify(payload));
}
/** Open a flow cookie sealed for `purpose` back to its payload (null if absent, tampered, garbage, sealed
 *  for another purpose, or a session token). */
export function openFlowCookie<T>(purpose: FlowPurpose, raw: unknown): T | null {
  const json = openFor(purpose, raw);
  if (json === null) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as T) : null;
  } catch { return null; }
}

/** Thrown by `resolveBaseUrl` when a production-like deployment has no `PUBLIC_URL` — building
 *  a security-sensitive link (magic-link, OAuth/OIDC redirect) from a client-supplied Host
 *  header would let a request forger poison it. The route's own error handling turns this into
 *  a safe generic 500, never the raw client-supplied value. */
export class InsecureBaseUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InsecureBaseUrlError";
  }
}

/**
 * Pure decision for the gateway's own public base URL, used to construct every security-
 * sensitive link (magic-link verification, OAuth2/OIDC redirect URIs). Exported (and kept
 * request-free) so the policy is unit-testable without an Express `Request`.
 *
 * `PUBLIC_URL` is always authoritative when set. When it's NOT set, a client-supplied `Host` /
 * `X-Forwarded-Host` header is NEVER safe to trust blindly — either header is just a string the
 * caller chose, and an attacker can spoof it on the very request that triggers a magic-link
 * email to a VICTIM, poisoning the link the victim receives with an attacker-controlled domain
 * (classic host-header-injection account takeover). So:
 *   - In a production-like deployment (real SSO configured, a licence, etc. — the SAME detector
 *     `session-secret-guard.ts`/`requireTls()` use for the equivalent class of gap), missing
 *     `PUBLIC_URL` is a hard failure, not a silent header-trusting fallback.
 *   - In dev/demo (no production signals), a fallback is kept for local convenience, but
 *     `X-Forwarded-*` is honoured ONLY when the operator has explicitly opted into trusting a
 *     reverse proxy (`req.app.get("trust proxy")`) — otherwise even those are just more
 *     client-supplied strings.
 */
export function resolveBaseUrl(opts: {
  configured: string | undefined;
  productionLike: boolean;
  trustProxy: boolean;
  forwardedProto: string | undefined;
  forwardedHost: string | undefined;
  reqProtocol: string;
  rawHost: string | undefined;
}): string {
  const configured = opts.configured?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  if (opts.productionLike) {
    throw new InsecureBaseUrlError(
      "PUBLIC_URL must be set in a production deployment — building magic-link/OAuth redirect " +
        "URLs from a client-supplied Host header is unsafe (host-header injection).",
    );
  }
  const proto = (opts.trustProxy ? opts.forwardedProto?.split(",")[0]?.trim() : undefined) || opts.reqProtocol;
  const host = (opts.trustProxy ? opts.forwardedHost : undefined) || opts.rawHost;
  return `${proto}://${host}`;
}

/** The gateway's own public base URL for THIS request — see `resolveBaseUrl` for
 *  the hardening. Shared by every route that must build an absolute self-URL
 *  (OIDC/OAuth2 redirects and magic links here; OData/discovery/IdP-setup
 *  elsewhere), so the host-header-injection guard lives in exactly one place. */
export function baseUrl(req: Request): string {
  return resolveBaseUrl({
    configured: process.env["PUBLIC_URL"],
    productionLike: isProductionLike(process.env),
    trustProxy: !!req.app.get("trust proxy"),
    forwardedProto: req.headers["x-forwarded-proto"] as string | undefined,
    forwardedHost: req.headers["x-forwarded-host"] as string | undefined,
    reqProtocol: req.protocol,
    rawHost: req.get("host"),
  });
}

/** True for a value that can be a session: a plain object carrying a non-empty string `sub`. */
function isSessionShaped(v: unknown): v is Session {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const sub = (v as { sub?: unknown }).sub;
  return typeof sub === "string" && sub.length > 0;
}

function readSession(req: Request): Session | null {
  const raw = req.signedCookies?.[SESSION_COOKIE];
  if (!raw) return null;
  try {
    // Prefer the sealed (encrypted) payload; fall back to legacy plaintext JSON
    // so existing sessions survive the upgrade (they re-seal on the next write).
    const parsed: unknown = JSON.parse(open(raw) ?? raw);
    // A session is an object that NAMES A PRINCIPAL. Anything else the server ever signed into a cookie
    // (a login-flow cookie, a step-up binding) is not a session, whatever cookie name it arrives under —
    // those are sealed under their own keys and no longer open here at all, and this refuses the shape
    // independently (audit AUTHN-1). Every login path sets `sub`; nothing below is meaningful without it.
    if (!isSessionShaped(parsed)) return null;
    const session = parsed;
    // Idle / absolute timeout: an expired session reads as "no session" everywhere,
    // so every protected route rejects it (limits unattended-session risk).
    if (isSessionExpired(session, Date.now())) return null;
    // Key revocation: a session signed under a revoked session-key version, or a user
    // whose sessions were revoked after this one was issued, is rejected at once.
    if (!isActive("session", session.kver ?? 1)) return null;
    if (session.sub && session.iat && session.iat < userSessionsRevokedAt(session.sub)) return null;
    // Concurrent-session cap: a session pushed outside MAX_SESSIONS_PER_USER (an older login
    // once the user signs in beyond the limit) reads as signed-out. No-op when the cap is unset
    // or the session predates salting. Keyed by the stable per-session salt.
    if (session.sub && session.salt && !registerSession(session.sub, session.salt, Date.now())) return null;
    // Rotating-token replay/reuse detection: a cookie presented well behind this session's sequence
    // high-water mark is a superseded copy ⇒ the session forked ⇒ it's killed for every holder (both
    // must re-auth). Grace absorbs normal concurrency; a session predating sequencing is grandfathered.
    if (session.salt && checkSequence(session.salt, session.seq ?? 0, Date.now()) === "fork") {
      // Escalate the local detection to a FLEET-WIDE ejection: revoke this principal's sessions so the
      // kill propagates to every replica via the key-registry sync (monotonic userRevokedAt), not just
      // the replica that caught the replay. Assume-breach: a detected fork burns the whole family.
      if (session.sub) revokeUserSessions(session.sub);
      return null;
    }
    // Per-session revocation (device inventory "sign out this device"): a session the owner explicitly
    // revoked reads as signed-out on its next request — here, and fleet-wide via the shared revoke marker.
    // Unlike a fork, this burns only the ONE session, never the whole family.
    if (session.sub && session.salt && isSessionRevoked(session.sub, session.salt, Date.now())) return null;
    // Record this live session in the always-on directory (with its device metadata) so the owner can see
    // and manage it. Best-effort per-replica RAM; independent of the concurrent-session cap.
    if (session.sub && session.salt) {
      const ua = req.get("user-agent");
      const ip = req.ip;
      noteSession(session.sub, session.salt, Date.now(), { ...(ua ? { ua } : {}), ...(ip ? { ip } : {}) });
    }
    return session;
  } catch {
    return null;
  }
}

/** Seal + sign `session` into the session cookie, stamping the per-session fields (`iat`, `salt`, `smono`,
 *  `kver`) when absent and advancing the rotation sequence. Pass a session WITHOUT those fields to mint a new
 *  one (routes/users does, after revoking a user's older sessions). */
export function setSession(res: Response, session: Session): void {
  const now = Date.now();
  // Stamp issue + activity times (preserve the original issue time so the absolute
  // cap can't be reset by activity). Signed (cookie-parser) AND sealed (AES-256-GCM).
  // `smono` + `salt` are minted ONCE per session (preserved across re-seals like iat),
  // so the per-session broker key (lib/session-key) is fresh on each login but stable
  // for the life of the session: the monotonic reading is the non-rewindable session
  // start time; the salt is CSPRNG entropy that survives a process-clock reset.
  const salt = session.salt ?? randomBytes(16).toString("hex");
  const stamped: Session = {
    ...session,
    iat: session.iat ?? now,
    seen: now,
    kver: session.kver ?? currentVersion("session"),
    smono: session.smono ?? process.hrtime.bigint().toString(),
    salt,
    // Rotating-token sequence: advance the high-water mark on every (re)seal so a superseded copy of
    // this cookie becomes detectably out-of-sequence (lib/session-registry).
    seq: issueSequence(salt, now),
  };
  res.cookie(SESSION_COOKIE, seal(JSON.stringify(stamped)), {
    ...cookieBase(), // secure is evaluated here, so a wizard profile change applies to new sessions
    maxAge: sessionCookieMaxAgeMs(),
  });
}

/**
 * Complete a login: persist the freshly-authenticated session AND rotate the CSRF token. Every login
 * path (OIDC, SAML, OAuth2, magic-link, demo) ends here, so the "seal session cookie + mint a fresh
 * CSRF token" sequence lives in ONE place and can't drift between providers — the sequence is
 * security-relevant (a missed rotation leaves a login fixation window), so five hand-copied tails
 * were a bug surface.
 */
function establishSession(res: Response, session: Session, idpAuthAt?: number | null): void {
  // `authAt` marks a REAL authentication (every caller is a login path). It is what lets a just-signed-in
  // user enrol a second factor without a redundant re-auth prompt (lib/step-up reauthFresh) — and, being
  // stamped only here, it can never be refreshed by a mere re-seal of a held cookie. When the IdP states
  // when the user actually authenticated (`idpAuthAt`: OIDC auth_time / SAML AuthnInstant), THAT time is
  // recorded, so a sign-in answered from an old SSO session isn't mistaken for a fresh proof of identity.
  setSession(res, { ...session, authAt: sessionAuthAt(Date.now(), idpAuthAt) });
  setCsrfCookie(res, newCsrfToken()); // fresh CSRF token per login (rotation)
}

/**
 * Slide the idle timeout forward on activity: re-stamp `seen` (throttled) so an active
 * user stays signed in, and tidy up an expired/garbage session cookie. Mounted early,
 * after the cookie parser, so it runs before any route reads the session.
 */
export function slideSession(req: Request, res: Response, next: NextFunction): void {
  const raw = req.signedCookies?.[SESSION_COOKIE];
  if (raw) {
    const session = readSession(req); // null when expired or unreadable
    if (!session) {
      res.clearCookie(SESSION_COOKIE, cookieBase());
      res.clearCookie("omni_csrf", { ...cookieBase(), httpOnly: false, signed: false });
    } else {
      if (!session.iat || !session.seen || Date.now() - session.seen > SLIDE_THROTTLE_MS) setSession(res, session);
      // Make sure an active session always has a CSRF token to echo (upgrade path).
      ensureCsrfCookie(req, res);
    }
  }
  next();
}

/** How long a request waits for the fleet's answer about its session before going ahead without one. */
const FLEET_REVOKE_WAIT_MS = 500;

/**
 * In a declared fleet, hold a request until this replica knows whether its session was revoked elsewhere.
 *
 * Reading a session is synchronous and answers from this replica's memory; the shared revoke marker is
 * fetched in the background. Left at that, the request that TRIGGERS the fetch is served before the answer
 * arrives — one free request per replica for a signed-out cookie. This gate waits for that fetch (bounded
 * by FLEET_REVOKE_WAIT_MS, so a slow store costs latency, never an outage); every later read of the
 * session in the same request then sees the revoke. A no-op without REDIS_URL, without a session, and
 * whenever this replica already has a recent answer (security audit AUTHN-8).
 */
export function fleetRevocationGate(req: Request, _res: Response, next: NextFunction): void {
  const session = readSession(req); // kicks the fleet check when this replica has no recent answer
  const pending = session?.salt ? pendingRevokeCheck(session.salt) : undefined;
  if (!pending) { next(); return; }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, FLEET_REVOKE_WAIT_MS); timer.unref?.(); });
  void Promise.race([pending, timeout]).finally(() => { if (timer) clearTimeout(timer); next(); });
}

/**
 * Has a session that was read EARLIER ended since — signed out, revoked, its key retired, or past its
 * absolute lifetime? For long-lived streams, which must stop when their session does.
 *
 * This is deliberately not `readSession`: no cookie is being presented. A stream holds the cookie it was
 * opened with, and the browser's copy has rotated since; putting the old copy back through the reader
 * looked like a replayed, superseded cookie and revoked every session the user had (security audit
 * AUTHN-6). So nothing here registers, sequence-checks or records the session, and the idle timeout is
 * skipped — the snapshot's last-seen time says nothing about whether the user is still active.
 */
export function sessionEndedSince(session: Session, now: number = Date.now()): boolean {
  const { seen: _seen, ...withoutIdle } = session;
  if (isSessionExpired(withoutIdle as Session, now)) return true;
  if (!isActive("session", session.kver ?? 1)) return true;
  if (session.sub && session.iat && session.iat < userSessionsRevokedAt(session.sub)) return true;
  if (session.sub && session.salt && isSessionRevoked(session.sub, session.salt, now)) return true;
  return false;
}

// Exposed so other routes (e.g. the n8n proxy) can pull the bearer token. Applies
// any active (dev-only, non-expired) impersonation, so the whole app — incl. RBAC —
// sees the impersonated identity. The raw session is available via getRealSession.
export function getSession(req: Request): Session | null {
  return effectiveSession(readSession(req));
}

/** The REAL signed-in session, ignoring any impersonation — used to authorise
 *  starting/stopping an impersonation against the genuine actor. */
export function getRealSession(req: Request): Session | null {
  return readSession(req);
}

/** Begin an ephemeral impersonation on the current session (overwrites any prior
 *  one). Returns false if there is no session to attach it to. */
export function startImpersonation(req: Request, res: Response, imp: Impersonation): boolean {
  const real = readSession(req);
  if (!real) return false;
  setSession(res, { ...real, impersonation: imp });
  return true;
}

/** Clear any impersonation from the current session. */
export function stopImpersonation(req: Request, res: Response): void {
  const real = readSession(req);
  if (!real) return;
  const { impersonation: _drop, ...rest } = real;
  setSession(res, rest as Session);
}

// ── GET /api/auth/me ──────────────────────────────────────────────────────────
router.get("/auth/me", (req, res) => {
  const session = readSession(req);
  if (session) {
    res.json({
      authenticated: true,
      mode: isOidcConfigured ? "oidc" : "demo",
      user: { sub: session.sub, name: session.name, email: session.email },
      role: roleForReq(req),
      // Whether this session already holds strong (hardware-MFA) auth. When false AND the caller is a local
      // password user whose group would confer admin/PMO, the SPA offers a passkey step-up to unlock it.
      strongAuth: hasStrongAuth(session),
      local: session.local === true,
      // A guest principal's confinement, so the SPA knows to show ONLY the portal for this project.
      ...(session.guest ? { guest: { projectId: session.guest.projectId, tier: session.guest.tier } } : {}),
      // Lets the SPA warn before, and redirect on, an idle/absolute timeout.
      sessionTimeout: timeoutPolicy(),
      // Currently-unresolved impossible-travel flag (cleared by a step-up minted AFTER
      // it was raised — see stepUpFresh) — the SPA prompts a re-verification while true.
      impossibleTravel: !!session.impossibleTravelAt && !stepUpFresh(session, Date.now()),
      samlConfigured: isSamlConfigured(),
      // Surfaces a PARTIALLY-configured SAML rollout (what's still missing) so IT can self-diagnose.
      samlStatus: samlConfigStatus(),
      oauth2Configured: isOAuth2Configured,
    });
    return;
  }
  // Native in-app sign-in: available when the roster + credential stores are configured AND no stronger SSO has
  // disabled it (downgrade prevention). `needsFirstAdmin` is the fresh-deployment bootstrap signal (no user yet
  // + no IdP) that surfaces the "claim first admin" form.
  const localSignInEnabled = userDirectoryEnabled() && credentialsEnabled() && localPasswordsAllowed();
  const needsFirstAdmin = localSignInEnabled && !localAuthEstablished() && isDemoAuthFrom(process.env);
  res.json({ authenticated: false, mode: isOidcConfigured ? "oidc" : "demo", user: null, role: "viewer", samlConfigured: isSamlConfigured(), samlStatus: samlConfigStatus(), oauth2Configured: isOAuth2Configured, magicLinkEnabled: magicLinkEnabled(), localSignInEnabled, needsFirstAdmin });
});

/** Sanitise a post-auth `returnTo` to a SAME-ORIGIN path — prevents open redirects (CWE-601).
 *  Accepts only a path starting with a single "/"; anything absolute, protocol-relative ("//"
 *  or "/\\"), or carrying control chars falls back to "/". */
export function safeLocalPath(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/")) return "/";
  if (value.startsWith("//") || value.startsWith("/\\")) return "/";
  if (/[\u0000-\u001f\u007f]/.test(value)) return "/"; // CR/LF/control smuggling
  // Reconstruct the target from its parsed components against a fixed local base, so the result is a
  // pure same-origin path+query+hash that structurally CANNOT carry a host or scheme — the redirect
  // can only ever land on this origin (CWE-601). Parsing also makes the same-origin guarantee explicit
  // to static analysis, which can't see through the string-prefix checks above. The earlier guards
  // still run first so a protocol-relative or control-char target is rejected outright, not normalised.
  try {
    const u = new URL(value, "http://localhost");
    const path = `${u.pathname}${u.search}${u.hash}`;
    return path.startsWith("/") && !path.startsWith("//") ? path : "/";
  } catch {
    return "/";
  }
}

// ── GET /api/auth/login ───────────────────────────────────────────────────────
// A strict per-IP ceiling (loginLimiter) is applied at the router mount in routes/index.ts.
router.get("/auth/login", async (req, res) => {
  const returnTo = safeLocalPath(req.query["returnTo"]);
  const provider = getOidcProvider(typeof req.query["provider"] === "string" ? req.query["provider"] : null);

  // Demo mode: establish a local demo session — but ONLY when the deployment is genuinely in demo
  // mode. Gating on `!provider` alone was an authn bypass (security audit C1): a SAML / OAuth2 /
  // magic-link / native-local-users deployment has no OIDC provider yet is NOT demo, so this branch
  // would hand an anonymous caller a valid sealed session (resolving to `contributor`). `isDemoAuth()`
  // is the real posture (no auth method of any kind configured, and no local user yet) — the same
  // gate the other demo-only branches in this file use.
  if (!provider) {
    if (!isDemoAuth()) {
      res.status(404).json({ error: "OIDC is not configured. Use this deployment's configured sign-in method." });
      return;
    }
    establishSession(res, { sub: "demo-user", name: "Demo User", email: "demo@omniproject.local", accessToken: "demo-token" });
    res.redirect(returnTo);
    return;
  }

  try {
    const config = await discoverConfig(provider);
    const state = randomToken();
    const verifier = randomToken(48);
    // OIDC nonce: bound into the auth request and echoed back in the ID token, so a
    // replayed/injected token minted for a different login is rejected at the callback.
    const nonce = randomToken();
    const redirectUri = `${baseUrl(req)}/api/auth/callback`;

    // The flow cookie carries the provider id so the callback verifies against the SAME provider.
    res.cookie(FLOW_COOKIE, sealFlowCookie("oidc-flow", { state, verifier, nonce, returnTo, provider: provider.id }), {
      ...cookieBase(),
      httpOnly: true, secure: requireTls(), // explicit (cookieBase sets them too) so static analysis sees them
      maxAge: FLOW_COOKIE_TTL_MS,
    });

    res.redirect(await buildOidcAuthUrl({ config, provider, redirectUri, state, nonce, verifier }));
  } catch (err) {
    req.log.error({ err }, "OIDC login initiation failed");
    res.status(502).send("SSO is temporarily unavailable. Check OIDC configuration.");
  }
});

// ── GET /api/auth/callback ────────────────────────────────────────────────────
router.get("/auth/callback", async (req, res) => {
  if (!isOidcConfigured) {
    res.redirect("/");
    return;
  }

  const flow = openFlowCookie<{
    state: string;
    verifier: string;
    nonce?: string;
    returnTo: string;
    stepup?: boolean;
    provider?: string;
  }>("oidc-flow", req.signedCookies?.[FLOW_COOKIE]);
  res.clearCookie(FLOW_COOKIE, cookieBase());

  if (!flow) {
    res.status(400).send("Login session expired. Please try again.");
    return;
  }

  const { state, verifier, nonce, returnTo, stepup, provider: providerId } = flow;

  // Resolve the SAME provider the flow began with (the flow cookie is signed/sealed).
  const provider = getOidcProvider(providerId);
  if (!provider) {
    res.status(400).send("Login session expired. Please try again.");
    return;
  }

  if (req.query["error"]) {
    // Log the provider-supplied error for diagnosis, but NEVER reflect it into the response body:
    // res.send(string) defaults to text/html, so echoing an attacker-controlled query param would be
    // reflected XSS (CWE-79). A generic message is enough for the end user.
    req.log.warn({ error: req.query["error"] }, "OIDC provider returned an error");
    res.status(401).send("SSO sign-in failed. Please try again.");
    return;
  }

  if (typeof req.query["code"] !== "string" || req.query["state"] !== state) {
    res.status(400).send("Invalid SSO callback (state mismatch).");
    return;
  }
  // An OIDC flow always mints a nonce; its absence means the flow cookie isn't ours — fail closed.
  if (!nonce) {
    res.status(401).send("Invalid SSO callback (nonce missing).");
    return;
  }

  try {
    const config = await discoverConfig(provider);
    // openid-client exchanges the code + validates the ID token end-to-end: signature (issuer JWKS),
    // iss/aud/exp, and the state + nonce bindings. A mismatch throws (caught below → 401).
    const currentUrl = new URL(`${baseUrl(req)}/api/auth/callback${req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : ""}`);
    const result = await completeOidcLogin({ config, currentUrl, expectedState: state, expectedNonce: nonce, verifier });
    const claims = result.user;

    // Step-up freshness: only grant it if the id_token proves a REAL re-authentication just happened.
    // The step-up authorize request sends prompt=login + max_age=0, so a compliant IdP returns an
    // `auth_time` within the step-up window. If it's absent or stale (the IdP silently reused an SSO
    // session), do NOT stamp stepUpAt — otherwise "step-up" would be a re-auth in name only.
    let stepUpFreshGranted = false;
    if (stepup) {
      stepUpFreshGranted = stepUpEarned(idpReauthEvidence(result.authTime != null ? result.authTime * 1000 : null, Date.now()), { requireProof: true });
      if (!stepUpFreshGranted) {
        req.log.warn({ sub: claims.sub, authTime: result.authTime }, "step-up completed without a fresh auth_time — not granting step-up freshness (IdP may have reused an existing session)");
      }
    }

    const travel = await travelCheck(claims.sub || "unknown", claims.email, req.ip);

    establishSession(res, {
      sub: claims.sub || "unknown",
      name: claims.name,
      email: claims.email,
      roles: claims.roles,
      amr: claims.amr,
      acr: claims.acr,
      accessToken: result.accessToken,
      ...(result.idToken ? { idToken: result.idToken } : {}),
      // A step-up re-auth (prompt=login) stamps freshness so a sensitive action proceeds — but only
      // when auth_time confirmed a genuine re-authentication (see above).
      ...(stepUpFreshGranted ? { stepUpAt: Date.now() } : {}),
      ...travel,
    }, result.authTime != null ? result.authTime * 1000 : null);

    res.redirect(safeLocalPath(returnTo));
  } catch (err) {
    req.log.error({ err }, "OIDC token exchange failed");
    res.status(502).send("SSO token exchange failed. Please try again.");
  }
});

// ── SAML 2.0 SSO (optional; alongside OIDC) ──────────────────────────────────────
// SP-initiated login: redirect to the IdP. RelayState round-trips the (sanitised) returnTo.
// A strict per-IP loginLimiter is applied at the router mount in routes/index.ts.
router.get("/auth/saml/login", async (req, res) => {
  if (!isSamlConfigured()) { res.status(404).send("SAML SSO is not configured."); return; }
  const returnTo = safeLocalPath(req.query["returnTo"]);
  try {
    const url = await samlLoginUrl(returnTo);
    if (!url) { res.status(503).send("SAML SSO is unavailable (provider library not installed)."); return; }
    res.redirect(url);
  } catch (err) {
    req.log.error({ err }, "SAML login initiation failed");
    if (err instanceof SamlReplayUnavailableError) { res.status(503).send("SAML SSO is unavailable: its replay protection is not configured correctly. Ask your administrator to check the gateway log."); return; }
    res.status(502).send("SAML SSO is temporarily unavailable.");
  }
});

// Assertion Consumer Service (ACS): the IdP POSTs the signed SAMLResponse here (HTTP-POST
// binding). node-saml validates signature + audience + conditions; a valid assertion
// establishes the session. No CSRF token: this is a cross-origin top-level POST from the IdP
// and its trust rests entirely on the signed assertion (the csrf guard exempts the no-session
// first login). The assertion's group attributes flow into the SAME role-map as OIDC claims.
router.post("/auth/saml/callback", async (req, res) => {
  if (!isSamlConfigured()) { res.redirect("/"); return; }
  const body = (req.body ?? {}) as { SAMLResponse?: unknown; RelayState?: unknown };
  if (typeof body.SAMLResponse !== "string") { res.status(400).send("Missing SAMLResponse."); return; }
  try {
    const claims = await validateSamlResponse(body.SAMLResponse);
    if (!claims) { res.status(503).send("SAML SSO is unavailable (provider library not installed)."); return; }
    // Step-up: grant freshness ONLY when (1) this is the same principal that began the step-up flow
    // (bound via the signed step-up cookie — a login for a different sub never stamps it) AND (2) the
    // signed assertion's AuthnInstant proves the IdP really re-authenticated them just now. Without (2)
    // an IdP that ignores ForceAuthn and answers from its live SSO session would hand out "step-up" for
    // nothing more than holding the browser (audit SAML-1; mirrors the OIDC auth_time check above).
    const stepUp = readStepUpFlow(req);
    const samePrincipal = !!stepUp && stepUp.sub === claims.sub;
    const grantStepUp = samePrincipal && stepUpEarned(idpReauthEvidence(claims.authnInstant, Date.now()), { requireProof: true });
    if (samePrincipal && !grantStepUp) {
      req.log.warn({ sub: claims.sub, authnInstant: claims.authnInstant ?? null }, "SAML step-up completed without a fresh AuthnInstant — not granting step-up freshness (the IdP may have reused an existing session or ignored ForceAuthn)");
    }
    if (stepUp) res.clearCookie(STEPUP_COOKIE, cookieBase());
    const travel = await travelCheck(claims.sub, claims.email, req.ip);
    establishSession(res, {
      sub: claims.sub,
      ...(claims.name !== undefined ? { name: claims.name } : {}),
      ...(claims.email !== undefined ? { email: claims.email } : {}),
      ...(claims.roles.length ? { roles: claims.roles } : {}),
      ...(claims.acr !== undefined ? { acr: claims.acr } : {}),
      // SAML asserts identity, not a backend bearer (see lib/saml HONEST SCOPE).
      accessToken: "saml",
      ...(grantStepUp ? { stepUpAt: Date.now() } : {}),
      ...travel,
    }, claims.authnInstant);
    res.redirect(safeLocalPath(stepUp && samePrincipal ? stepUp.returnTo : (typeof body.RelayState === "string" ? body.RelayState : "/")));
  } catch (err) {
    // Refused before the assertion was looked at: the deployment cannot bind a response to a request.
    if (err instanceof SamlReplayUnavailableError) { req.log.error({ err }, "SAML sign-in refused"); res.status(503).send("SAML SSO is unavailable: its replay protection is not configured correctly. Ask your administrator to check the gateway log."); return; }
    req.log.warn({ err }, "SAML assertion validation failed");
    res.status(401).send("SAML authentication failed (invalid assertion).");
  }
});

// SP metadata XML, so an IdP admin can configure the integration. Public (no secrets).
router.get("/auth/saml/metadata", async (_req, res) => {
  if (!isSamlConfigured()) { res.status(404).send("SAML SSO is not configured."); return; }
  const xml = await samlMetadata();
  if (!xml) { res.status(503).send("SAML SSO is unavailable (provider library not installed)."); return; }
  res.type("application/xml").send(xml);
});

// ── Generic OAuth 2.0 (Authorization Code + PKCE) for NON-OIDC providers (e.g. GitHub) ───
// Off unless the OAUTH2_* env is configured. A strict per-IP loginLimiter is applied at the
// router mount in routes/index.ts.
router.get("/auth/oauth2/login", async (req, res) => {
  if (!oauth2Config) { res.status(404).send("OAuth2 sign-in is not configured."); return; }
  const returnTo = safeLocalPath(req.query["returnTo"]);
  const { state, verifier } = newOAuth2Flow();
  res.cookie(OAUTH2_FLOW_COOKIE, sealFlowCookie("nonoidc-flow", { state, verifier, returnTo }), {
    ...cookieBase(),
    httpOnly: true, secure: requireTls(), // explicit (cookieBase sets them too) so static analysis sees them
    maxAge: FLOW_COOKIE_TTL_MS,
  });
  const redirectUri = `${baseUrl(req)}/api/auth/oauth2/callback`;
  res.redirect(await buildAuthUrl({ config: oauth2Config, redirectUri, state, codeVerifier: verifier }));
});

// Callback: validate state, exchange the code (with the PKCE verifier) for an access token,
// fetch the provider's userinfo, map it to a session user, and mint the SAME session cookie as
// every other auth path. The userinfo's role/group field flows into the SAME role-map as OIDC.
router.get("/auth/oauth2/callback", async (req, res) => {
  if (!oauth2Config) { res.redirect("/"); return; }

  const flow = openFlowCookie<{ state: string; verifier: string; returnTo: string; stepup?: boolean; sub?: string }>("nonoidc-flow", req.signedCookies?.[OAUTH2_FLOW_COOKIE]);
  res.clearCookie(OAUTH2_FLOW_COOKIE, cookieBase());
  if (!flow) { res.status(400).send("Login session expired. Please try again."); return; }

  const { state, verifier, returnTo, stepup, sub: stepUpSub } = flow;

  if (req.query["error"]) {
    // Log for diagnosis but do NOT reflect the provider-supplied error into the HTML response body
    // (res.send(string) → text/html ⇒ reflected XSS, CWE-79). Generic message for the user.
    req.log.warn({ error: req.query["error"] }, "OAuth2 provider returned an error");
    res.status(401).send("OAuth2 sign-in failed. Please try again.");
    return;
  }
  if (typeof req.query["code"] !== "string") {
    res.status(400).send("Invalid OAuth2 callback (no code).");
    return;
  }

  try {
    // openid-client validates `state` against the flow cookie and exchanges the code (+ PKCE).
    const currentUrl = new URL(`${baseUrl(req)}/api/auth/oauth2/callback${req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : ""}`);
    const tokens = await completeOAuth2Login({ config: oauth2Config, currentUrl, expectedState: state, codeVerifier: verifier });
    const info = await fetchUserInfo(oauth2Config, tokens.accessToken);
    const user = mapUserInfo(oauth2Config, info);
    // Step-up: grant freshness only when this prompt=login re-auth is the same principal that began
    // the step-up flow (bound to `sub` inside the signed flow cookie) — and the provider doesn't
    // contradict it. Plain OAuth 2.0 has no standard proof of re-authentication (`prompt=login` is
    // best-effort; many providers ignore it), so:
    //   - a userinfo `auth_time` is honoured when present: fresh ⇒ grant, stale ⇒ refuse;
    //   - with none, the round-trip is accepted by default (the pre-existing behaviour), or refused
    //     under OAUTH2_STEP_UP_STRICT — users then step up with a passkey or authenticator app, which
    //     DO prove presence. (audit SAML-1, OAuth2 half.)
    const idpAuthAt = typeof info["auth_time"] === "number" ? info["auth_time"] * 1000 : null;
    const evidence = idpReauthEvidence(idpAuthAt, Date.now());
    const samePrincipal = stepup === true && stepUpSub === user.sub;
    const grantStepUp = samePrincipal && stepUpEarned(evidence, { requireProof: envFlag("OAUTH2_STEP_UP_STRICT") });
    if (samePrincipal && !grantStepUp) {
      req.log.warn({ sub: user.sub, evidence }, "OAuth2 step-up completed without proof of re-authentication — not granting step-up freshness");
    }
    const travel = await travelCheck(user.sub, user.email, req.ip);
    establishSession(res, {
      sub: user.sub,
      ...(user.name !== undefined ? { name: user.name } : {}),
      ...(user.email !== undefined ? { email: user.email } : {}),
      ...(user.roles && user.roles.length ? { roles: user.roles } : {}),
      // The provider's access token is opaque (not a backend bearer); identity only.
      accessToken: "oauth2",
      ...(grantStepUp ? { stepUpAt: Date.now() } : {}),
      ...travel,
    }, idpAuthAt);
    res.redirect(safeLocalPath(returnTo));
  } catch (err) {
    req.log.error({ err }, "OAuth2 login failed");
    res.status(502).send("OAuth2 sign-in failed. Please try again.");
  }
});

// ── Magic-link / email-OTP (optional; only when no OIDC/SAML) ────────────────────
// Request a one-time sign-in link for an email. Always answers ok (never leaks whether the
// email exists); rate-limited at the router mount. In dev mode the link is returned for testing.
router.post("/auth/magic/request", async (req, res) => {
  if (!magicLinkEnabled()) { res.status(404).json({ error: "Magic-link sign-in is not enabled." }); return; }
  const email = typeof (req.body as { email?: unknown })?.email === "string" ? (req.body as { email: string }).email.trim() : "";
  if (!isValidEmail(email)) { res.status(400).json({ error: "Enter a valid email address." }); return; }
  // A mailbox outside MAGIC_LINK_ALLOWED gets the same answer and no email, so the reply says nothing
  // about who is on the list.
  if (!magicLinkAdmits(email)) {
    recordRequestAudit(req, { category: "request", action: "auth.magic.request", write: true, result: "error", status: 403, meta: { reason: "not-allowed" } });
    res.json({ ok: true });
    return;
  }
  const returnTo = safeLocalPath((req.body as { returnTo?: unknown })?.returnTo);
  const token = mintMagicToken(email, Date.now());
  const link = `${baseUrl(req)}/api/auth/magic/verify?token=${encodeURIComponent(token)}&returnTo=${encodeURIComponent(returnTo)}`;
  try { await sendMagicLink(email, link); } catch (err) { req.log.warn({ err }, "magic-link send failed"); }
  // Don't disclose account existence; in dev, hand back the link so it's testable without a relay.
  res.json({ ok: true, ...(isDevMode() ? { devLink: link } : {}) });
});

// Verify a magic token and establish the session (single-use). GET so it works from an email link.
router.get("/auth/magic/verify", async (req, res) => {
  const token = typeof req.query["token"] === "string" ? req.query["token"] : "";
  const verdict = verifyMagicToken(token, Date.now());
  if (!verdict) { res.status(400).send("This sign-in link is invalid or has expired."); return; }
  // A GUEST invite is governed by the guest-portal switch (works alongside a configured IdP); every other
  // magic link needs passwordless sign-in to be enabled (which is off whenever real SSO is configured).
  const allowed = verdict.purpose === "guest" ? guestPortalEnabled() : magicLinkEnabled();
  if (!allowed) { res.status(404).send("This sign-in link is not enabled."); return; }
  // Checked again here: a link minted before the list was tightened must not outlive it.
  if (verdict.purpose !== "guest" && !magicLinkAdmits(verdict.email)) { res.status(403).send("This mailbox is not permitted to sign in."); return; }
  if (!(await consumeMagicToken(verdict.jti, verdict.exp))) { res.status(400).send("This sign-in link has already been used."); return; }
  const travel = await travelCheck(verdict.email, verdict.email, req.ip);
  // A guest invite mints a CONFINED session: the `guest` marker drops the principal to the guest role +
  // single-project scope (see rbac). It never carries IdP roles or step-up. Its only surface is the portal.
  if (verdict.purpose === "guest" && verdict.guest) {
    establishSession(res, { sub: verdict.email, name: verdict.email, email: verdict.email, accessToken: "guest", guest: verdict.guest, ...travel });
    const dest = safeLocalPath(req.query["returnTo"]);
    res.redirect(dest === "/" ? "/portal" : dest);
    return;
  }
  // A step-up link (minted by POST /auth/step-up for the signed-in user's own email) proves current
  // mailbox control — a genuine re-authentication for a passwordless method — so it stamps freshness.
  const grantStepUp = verdict.purpose === "stepup";
  establishSession(res, { sub: verdict.email, name: verdict.email, email: verdict.email, accessToken: "magic", ...(grantStepUp ? { stepUpAt: Date.now() } : {}), ...travel });
  res.redirect(safeLocalPath(req.query["returnTo"]));
});

// ── Native (in-app) local users ─────────────────────────────────────────────────
// Sign in a native user against the SEPARATELY-KEYED credential store, then mint the standard session. The
// user's `groups` become the `roles` claim, so the SAME group→role map an IdP uses resolves their role. A
// local session is marked `local` + `amr:["pwd"]`: by default the password is NOT strong auth, so admin/PMO
// still needs a passkey step-up (LOCAL_ADMIN_REQUIRE_PASSKEY), exactly like an IdP admin. No session cookie is
// present at login time, so the CSRF gate naturally exempts these (defence rides the per-IP loginLimiter).

router.post("/auth/local", async (req, res) => {
  const body = (req.body ?? {}) as { userName?: unknown; password?: unknown; returnTo?: unknown };
  const userName = typeof body.userName === "string" ? body.userName.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!userName || !password) { res.status(400).json({ error: "Enter your username and password." }); return; }
  // Downgrade prevention: local passwords are unavailable once stronger SSO is configured (unless recovery).
  if (!userDirectoryEnabled() || !credentialsEnabled() || !localPasswordsAllowed()) { res.status(404).json({ error: "In-app sign-in is not available on this deployment." }); return; }
  // Per-account ceiling, keyed by the name as typed so a username that does not exist behaves the same.
  if (await accountThrottled("password", userName)) { sendAccountThrottled(res); return; }
  const user = getActiveUserByUserName(userName);
  // Verify UNCONDITIONALLY — even when the user is missing — so response timing can't enumerate accounts.
  // verifyPassword runs a dummy scrypt for an absent credential (user-credentials.ts), which is the whole
  // point of calling it here; a bare `!!user && verifyPassword(...)` SHORT-CIRCUITS and skips that ~16 MB
  // memory-hard work, so a nonexistent username returns measurably faster than a real one with a wrong
  // password (account-enumeration oracle). A single generic error still covers "no such user", "inactive",
  // and "wrong password".
  const passwordOk = verifyPassword(user?.id ?? "", password);
  const ok = !!user && passwordOk;
  if (!ok || !user) {
    await noteAuthFailure("password", userName);
    recordRequestAudit(req, { category: "request", action: "auth.local.login", write: true, result: "error", status: 401, meta: { userName } });
    res.status(401).json({ error: "That username or password is incorrect." });
    return;
  }
  await clearAuthFailures("password", userName);
  // Only a SUCCESSFUL sign-in is a location for the travel check. Run before the password was known to be
  // right, a failed guess recorded the guesser's location as the account's last sign-in, so the owner's
  // next real sign-in looked like impossible travel (security audit AUTHN-12).
  const travel = await travelCheck(user.id, user.email || user.id, req.ip);
  establishSession(res, {
    sub: user.id, name: user.displayName || user.userName, email: user.email || undefined,
    roles: user.groups, accessToken: "local", amr: ["pwd"], local: true, ...travel,
  });
  recordAudit({ ts: new Date().toISOString(), category: "request", action: "auth.local.login", actor: { sub: user.id, email: user.email }, write: true, result: "success" });
  const needsPasskey = user.groups.length > 0 && localAdminRequiresPasskey();
  res.json({ ok: true, returnTo: safeLocalPath(body.returnTo), passkeyStepUpAvailable: needsPasskey });
});

// FIRST-ADMIN bootstrap — the ONLY unauthenticated user-creation path, and only on a genuinely fresh,
// IdP-less deployment: no user exists yet AND no real IdP is configured (so the mode would otherwise be
// demo = everyone-admin). It mints the first admin, ensures their group maps to `admin`, and signs them in —
// which, by creating the first user, flips the runtime OUT of demo mode. Closed forever after: once the roster
// has been written, this 409s and further accounts go through the admin-gated /api/users route.
router.post("/auth/local/bootstrap", async (req, res) => {
  if (!userDirectoryEnabled() || !credentialsEnabled() || !localPasswordsAllowed()) { res.status(404).json({ error: "In-app users are not available on this deployment." }); return; }
  // Closed from the first user onwards, for good — including when the roster has since been emptied or can no
  // longer be read. Reopening it then would let any anonymous visitor claim the admin account (audit AUTHN-3).
  if (localAuthEstablished()) { res.status(409).json({ error: "This deployment already has users; ask an admin to add you." }); return; }
  if (!isDemoAuthFrom(process.env)) { res.status(409).json({ error: "An identity provider is configured; sign in through it instead." }); return; }
  const body = (req.body ?? {}) as { userName?: unknown; password?: unknown; displayName?: unknown; email?: unknown };
  const userName = typeof body.userName === "string" ? body.userName.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!userName) { res.status(400).json({ error: "Choose a username for the first admin." }); return; }
  try { assertPasswordPolicy(password); } catch (e) { res.status(400).json({ error: e instanceof Error ? e.message : "invalid password" }); return; }

  // The admin group: reuse the configured admin claim if any, else the conventional "omni-admins", and make
  // sure the role map actually maps it to `admin` so the new user is a real admin once demo mode turns off.
  const configuredAdmin = getRoleMap().find((r) => r.role === "admin")?.claims ?? [];
  const adminGroup = configuredAdmin[0] ?? "omni-admins";
  if (!configuredAdmin.includes(adminGroup)) setRoleMap({ admin: [...configuredAdmin, adminGroup] });

  const now = new Date().toISOString();
  let user;
  try { user = createUser({ userName, groups: [adminGroup], active: true }, "bootstrap", now); }
  catch (e) { res.status(400).json({ error: e instanceof Error ? e.message : "could not create the user" }); return; }
  setPassword(user.id, password);
  establishSession(res, { sub: user.id, name: user.displayName, email: user.email || undefined, roles: user.groups, accessToken: "local", amr: ["pwd"], local: true });
  recordAudit({ ts: now, category: "request", action: "auth.local.bootstrap", actor: { sub: user.id }, write: true, result: "success", meta: { adminGroup } });
  res.status(201).json({ ok: true, user });
});

// ── Local password RE-CHECK (fresh proof of the primary credential) ──────────────────────────────────
// A local session has no IdP to round-trip through, so this is how its holder proves — right now — that they
// know the account password. On success it stamps `reauthAt`, which satisfies ONLY the second-factor
// enrolment gate (lib/step-up reauthFresh). It deliberately does NOT stamp `stepUpAt` or add a strong `amr`:
// a password alone must never unlock a step-up-gated action or the admin/PMO strong-auth requirement.
// Covered by the strict per-IP loginLimiter (routes/index.ts), like every other password-verifying path.
router.post("/auth/local/reauth", async (req, res) => {
  const s = readSession(req);
  if (!s) { res.status(401).json({ error: "Not signed in." }); return; }
  if (s.local !== true || !userDirectoryEnabled() || !credentialsEnabled()) {
    res.status(404).json({ error: "Password re-authentication is only available to in-app accounts." }); return;
  }
  const password = typeof (req.body as { password?: unknown } | undefined)?.password === "string" ? (req.body as { password: string }).password : "";
  if (await accountThrottled("password", s.sub)) { sendAccountThrottled(res); return; }
  if (!password || !verifyPassword(s.sub, password)) {
    await noteAuthFailure("password", s.sub);
    recordRequestAudit(req, { category: "request", action: "auth.local.reauth", write: true, result: "error", status: 401 });
    res.status(401).json({ error: "That password is incorrect." }); return;
  }
  await clearAuthFailures("password", s.sub);
  setSession(res, { ...s, reauthAt: Date.now() });
  recordRequestAudit(req, { category: "request", action: "auth.local.reauth", write: true, result: "success" });
  res.json({ ok: true, windowMs: stepUpWindowMs() });
});

// ── Passkey STEP-UP (upgrade a session to strong auth) ────────────────────────────
// A local password session is amr:["pwd"] — NOT strong — so with LOCAL_ADMIN_REQUIRE_PASSKEY on it can't hold
// admin/PMO until the user proves a hardware-bound passkey. This WebAuthn step-up verifies an assertion from a
// passkey the user has already ENROLLED (via /approvals/passkey — one credential store) and, on success,
// re-issues the session with a strong `amr` (hwk) + a fresh `stepUpAt`, so `hasStrongAuth` (rbac) now passes.
// General-purpose: any session (local or IdP) can strengthen itself this way. The passkey is bound to the sub,
// so only its holder can elevate; the challenge is one-time + bound into the signed clientData (replay-safe).
const webauthnRpId = (): string => process.env["WEBAUTHN_RP_ID"]?.trim() || "localhost";
const webauthnOrigin = (): string => process.env["WEBAUTHN_ORIGIN"]?.trim() || `https://${webauthnRpId()}`;
const stepUpScope = (sub: string): string => `auth-stepup:${sub}`;

router.post("/auth/passkey/step-up/challenge", async (req, res) => {
  const s = readSession(req);
  if (!s) { res.status(401).json({ error: "Not signed in." }); return; }
  const enrolled = await credentialsFor(s.sub);
  if (!enrolled.length) { res.status(409).json({ error: "No passkey is enrolled for this account. Enrol one first.", needsEnrolment: true }); return; }
  // Only keys that meet the attestation policy in force NOW are offered (AUTHN-10).
  const creds = enrolled.filter(credentialMeetsPolicy);
  if (!creds.length) { res.status(409).json({ error: "This deployment now only accepts attested, hardware-backed passkeys. Enrol one that qualifies.", needsEnrolment: true }); return; }
  const challenge = await issueChallenge(stepUpScope(s.sub), s.sub);
  res.json({ challenge, rpId: webauthnRpId(), credentialIds: creds.map((c) => c.credentialId) });
});

router.post("/auth/passkey/step-up", async (req, res) => {
  const s = readSession(req);
  if (!s) { res.status(401).json({ error: "Not signed in." }); return; }
  const body = (req.body ?? {}) as { credentialId?: unknown; clientDataJSON?: unknown; authenticatorData?: unknown; signature?: unknown; challenge?: unknown };
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  const credentialId = str(body.credentialId), challenge = str(body.challenge);
  if (!credentialId || !challenge || !str(body.clientDataJSON) || !str(body.authenticatorData) || !str(body.signature)) {
    res.status(400).json({ error: "Incomplete passkey assertion." }); return;
  }
  const cred = await getCredential(s.sub, credentialId);
  if (!cred) { res.status(400).json({ error: "That passkey isn't registered to this account." }); return; }
  // Consume the one-time challenge BEFORE verifying, so a replay can't re-use it even on a verification error.
  if (!(await consumeChallenge(stepUpScope(s.sub), challenge))) { res.status(400).json({ error: "This step-up challenge is invalid or has expired." }); return; }
  try {
    verifyWebAuthnAssertion({
      credential: cred, clientDataJSON: str(body.clientDataJSON), authenticatorData: str(body.authenticatorData),
      signature: str(body.signature), expectedChallenge: challenge, rpId: webauthnRpId(), origin: webauthnOrigin(),
    });
  } catch (err) {
    recordRequestAudit(req, { category: "request", action: "auth.passkey.stepup", write: true, result: "error", status: 401 });
    res.status(401).json({ error: err instanceof AssertionError ? err.message : "Passkey verification failed." }); return;
  }
  // Strengthen the session: add the hardware-key AMR (default member of STRONG_AMR) + stamp step-up freshness.
  const amr = Array.from(new Set([...(s.amr ?? []), "hwk"]));
  setSession(res, { ...s, amr, stepUpAt: Date.now(), factorAt: Date.now() });
  recordRequestAudit(req, { category: "request", action: "auth.passkey.stepup", write: true, result: "success" });
  res.json({ ok: true, strongAuth: true });
});

// ── POST /api/auth/logout ─────────────────────────────────────────────────────
// Logout REVOKES the session server-side as well as clearing this browser's cookies (audit M2): the
// session is a self-contained sealed cookie, so without the revoke a copy captured earlier would stay
// valid until its idle / absolute expiry. Revocation uses the same directory as "sign this device out"
// (per-replica RAM, published fleet-wide when REDIS_URL declares a fleet). A request with no valid
// session still clears cookies and succeeds — logout must never fail.
router.post("/auth/logout", (req, res) => {
  const s = readSession(req);
  if (s?.sub && s.salt) {
    revokeSession(s.sub, sessionPublicId(s.salt));
    recordRequestAudit(req, { category: "request", action: "auth.logout", write: true, result: "success" });
  }
  res.clearCookie(SESSION_COOKIE, cookieBase());
  res.clearCookie("omni_csrf", { ...cookieBase(), httpOnly: false, signed: false });
  res.json({ ok: true });
});

// ── Step-up re-authentication ───────────────────────────────────────────────────
// Stamp a fresh `stepUpAt` on the session so the highest-risk actions (key revocation,
// egress/governance changes, the raw escape hatch, secret writes) can demand a recent re-auth
// (see lib/step-up). CRITICAL: only DEMO mode (no real identity to phish) may confirm in place.
// Every REAL auth method must complete a genuine re-authentication ROUND-TRIP — otherwise a mere
// session holder could self-grant step-up by calling this endpoint, and the control would add no
// assurance beyond holding the cookie. Method is inferred from how the session was established.

type StepUpMethod = "oidc" | "saml" | "oauth2" | "magic";
/** Which auth method re-authenticates this session (from the identity marker set at login). */
function stepUpMethodFor(session: Session): StepUpMethod {
  switch (session.accessToken) {
    case "saml": return "saml";
    case "oauth2": return "oauth2";
    case "magic": return "magic";
    default: return "oidc";
  }
}

interface StepUpFlow { sub: string; returnTo: string }
function setStepUpFlow(res: Response, flow: StepUpFlow): void {
  res.cookie(STEPUP_COOKIE, sealFlowCookie("stepup-flow", flow), { ...cookieBase(), httpOnly: true, secure: requireTls(), maxAge: FLOW_COOKIE_TTL_MS }); // flags explicit (cookieBase sets them too) so static analysis sees them on this secret-bearing cookie
}
/** The step-up flow binding, when present + well-formed. */
function readStepUpFlow(req: Request): StepUpFlow | null {
  const d = openFlowCookie<StepUpFlow>("stepup-flow", req.signedCookies?.[STEPUP_COOKIE]);
  return d && typeof d.sub === "string" && typeof d.returnTo === "string" ? d : null;
}

router.post("/auth/step-up", (req, res) => {
  const session = readSession(req);
  if (!session) { res.status(401).json({ error: "authentication required" }); return; }
  const returnTo = safeLocalPath((req.body as { returnTo?: unknown })?.returnTo);
  // Demo has no real identity — confirming in place is the only option and leaks nothing.
  if (isDemoAuth()) {
    setSession(res, { ...session, stepUpAt: Date.now() });
    res.json({ ok: true, stepUpAt: Date.now() });
    return;
  }
  // Magic-link can't be driven by a browser redirect, so re-challenge the session's own email with a
  // fresh single-use step-up link; verifying it (proving current mailbox control) stamps freshness.
  if (stepUpMethodFor(session) === "magic") {
    const email = session.email;
    if (!email) { res.status(409).json({ error: "no email on file for magic-link step-up" }); return; }
    const token = mintMagicToken(email, Date.now(), "stepup");
    const link = `${baseUrl(req)}/api/auth/magic/verify?token=${encodeURIComponent(token)}&returnTo=${encodeURIComponent(returnTo)}`;
    void sendMagicLink(email, link).catch((err) => req.log.warn({ err }, "magic step-up send failed"));
    res.status(202).json({ ok: false, code: "step_up_magic_sent", ...(isDevMode() ? { devLink: link } : {}) });
    return;
  }
  // OIDC / SAML / OAuth2: a real re-auth goes through the provider — tell the SPA where to send the user.
  res.status(409).json({ error: "re-authentication required", code: "step_up_redirect", url: `/api/auth/step-up?returnTo=${encodeURIComponent(returnTo)}` });
});

// Public, secret-free list of configured OIDC providers so the login screen can render a
// branded "Sign in with <label>" button per provider.
router.get("/auth/providers", (_req, res) => {
  res.json({ providers: oidcProviderList() });
});

// GET initiator: demo stamps + returns; every real method bounces through its provider for a genuine
// re-auth, and that method's callback stamps stepUpAt (OIDC prompt=login + auth_time; SAML ForceAuthn
// bound to the same sub via the step-up cookie; OAuth2 prompt=login bound to the same sub in its flow
// cookie). It NEVER self-stamps for a real method — that was the bypass this closes.
router.get("/auth/step-up", async (req, res) => {
  const returnTo = safeLocalPath(req.query["returnTo"]);
  const session = readSession(req);
  if (!session) { res.redirect(`/api/auth/login?returnTo=${encodeURIComponent(returnTo)}`); return; }

  // Demo: no real identity — stamp in place (the only option; leaks nothing).
  if (isDemoAuth()) {
    setSession(res, { ...session, stepUpAt: Date.now() });
    res.redirect(returnTo);
    return;
  }

  const method = stepUpMethodFor(session);

  // SAML: ForceAuthn re-challenge; the ACS stamps step-up only when the SAME sub re-authenticates.
  if (method === "saml" && isSamlConfigured()) {
    setStepUpFlow(res, { sub: session.sub, returnTo });
    try {
      const url = await samlLoginUrl(returnTo, { forceAuthn: true });
      if (!url) { res.status(503).send("SAML step-up is unavailable (provider library not installed)."); return; }
      res.redirect(url);
    } catch (err) {
      req.log.error({ err }, "SAML step-up initiation failed");
      res.status(err instanceof SamlReplayUnavailableError ? 503 : 502).send("Re-authentication is temporarily unavailable.");
    }
    return;
  }

  // OAuth2: prompt=login re-challenge; the callback stamps step-up only when the SAME sub returns.
  if (method === "oauth2" && oauth2Config) {
    const { state, verifier } = newOAuth2Flow();
    res.cookie(OAUTH2_FLOW_COOKIE, sealFlowCookie("nonoidc-flow", { state, verifier, returnTo, stepup: true, sub: session.sub }), { ...cookieBase(), httpOnly: true, secure: requireTls(), maxAge: FLOW_COOKIE_TTL_MS }); // flags explicit (cookieBase sets them too) so static analysis sees them on this secret-bearing cookie
    const redirectUri = `${baseUrl(req)}/api/auth/oauth2/callback`;
    res.redirect(await buildAuthUrl({ config: oauth2Config, redirectUri, state, codeVerifier: verifier, reauth: true }));
    return;
  }

  // Magic-link is initiated from POST /api/auth/step-up (needs the email round-trip, not a redirect).
  if (method === "magic") {
    res.status(409).send("Re-authentication for magic-link sign-in is initiated from the app (POST /api/auth/step-up).");
    return;
  }

  const provider = getOidcProvider(typeof req.query["provider"] === "string" ? req.query["provider"] : null);
  if (!provider) {
    // Real auth is configured but no provider resolved — fail closed rather than self-stamp.
    res.status(409).send("Re-authentication is required but no provider is available for this session.");
    return;
  }
  try {
    const config = await discoverConfig(provider);
    const state = randomToken();
    const verifier = randomToken(48);
    const nonce = randomToken();
    const redirectUri = `${baseUrl(req)}/api/auth/callback`;
    res.cookie(FLOW_COOKIE, sealFlowCookie("oidc-flow", { state, verifier, nonce, returnTo, stepup: true, provider: provider.id }), { ...cookieBase(), httpOnly: true, secure: requireTls(), maxAge: FLOW_COOKIE_TTL_MS }); // flags explicit (cookieBase sets them too) so static analysis sees them on this secret-bearing cookie
    res.redirect(await buildOidcAuthUrl({ config, provider, redirectUri, state, nonce, verifier, prompt: "login" }));
  } catch (err) {
    req.log.error({ err }, "step-up initiation failed");
    res.status(502).send("Re-authentication is temporarily unavailable.");
  }
});

// ── App-native TOTP two-factor (authenticator app), alongside passkeys ───────────────────────────────────
// Same shape as the passkey step-up: any signed-in session (local or IdP) can enrol an authenticator, and a
// verified code re-issues the session with an `otp` amr + a fresh `stepUpAt`, so `requireStepUp` passes. The
// crypto is the audited `otpauth` library (lib/totp); the secret + recovery-code hashes live in a
// separately-keyed sealed store (lib/totp-store). A code is single-use inside its window (the store's
// `lastStep` replay lock). These verify paths are covered by the strict `loginLimiter` (index.ts).
const totpIssuer = (): string => process.env["BRAND_APP_NAME"]?.trim() || "OmniProject";
const strField = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * Verify a presented TOTP code (replay-locked) OR a single-use recovery code against an enrolled record.
 * Returns true iff valid, consuming the recovery code / advancing the replay lock as a side effect. The
 * user-supplied credential is CONFINED here so the route handlers gate their sensitive action (session
 * step-up / disabling 2FA) on this boolean RESULT — never directly on raw request input.
 */
function passesTotpChallenge(sub: string, rec: TotpRecord, body: { code?: unknown; recoveryCode?: unknown }, nowSec: number): boolean {
  const recoveryCode = strField(body.recoveryCode);
  if (recoveryCode) return consumeRecovery(sub, recoveryCode);
  const step = verifyTotpStep(rec.secret, strField(body.code), nowSec);
  if (step === null || step <= rec.lastStep) return false; // wrong/expired code, or a replay inside the window
  recordStep(sub, step);
  return true;
}

// GET /auth/totp/status — is 2FA available on this instance, and is this user enrolled / mid-enrolment?
router.get("/auth/totp/status", (req, res) => {
  const s = readSession(req);
  if (!s) { res.status(401).json({ error: "Not signed in." }); return; }
  res.json({ available: totpStoreEnabled(), ...totpStatus(s.sub) });
});

// POST /auth/totp/enrol — start enrolment: mint a secret, return it + the otpauth:// URI for the QR code.
// The enrolment isn't active until /auth/totp/confirm proves a code, so a half-finished enrol can't lock a user out.
router.post("/auth/totp/enrol", async (req, res) => {
  const s = readSession(req);
  if (!s) { res.status(401).json({ error: "Not signed in." }); return; }
  if (!totpStoreEnabled()) { res.status(503).json({ error: "Two-factor is not configured on this instance (set OMNI_CONFIG_DIR or TOTP_FILE)." }); return; }
  if (getTotp(s.sub)?.confirmed) { res.status(409).json({ error: "Two-factor is already enabled. Disable it first to re-enrol." }); return; }
  // Enrolling a factor needs a FRESH proof of identity, not just a held cookie — otherwise a hijacked session
  // mints its own authenticator and steps up with it (audit H1). Same gate as passkey enrolment.
  const denial = enrolmentReauthDenial(s, Date.now());
  if (denial) {
    recordRequestAudit(req, { category: "request", action: "auth.totp.enrol", write: true, result: "error", status: 403 });
    res.status(403).json(denial); return;
  }
  // The account already has a factor (a passkey): a fresh password is not enough to add another (AUTHN-2).
  const factorDenial = factorAdditionDenial(s, await accountHasFactor(s.sub), Date.now());
  if (factorDenial) {
    recordRequestAudit(req, { category: "request", action: "auth.totp.enrol", write: true, result: "error", status: 403 });
    res.status(403).json(factorDenial); return;
  }
  const secret = generateTotpSecret();
  beginEnrolment(s.sub, secret, Date.now());
  const account = s.email || s.sub;
  recordRequestAudit(req, { category: "request", action: "auth.totp.enrol", write: true, result: "success" });
  res.json({ secret, otpauthUrl: otpauthUrl({ secret, account, issuer: totpIssuer() }) });
});

// POST /auth/totp/confirm — finish enrolment: verify a code against the pending secret, then activate 2FA,
// hand back the one-time recovery codes (shown once), and step the session up.
router.post("/auth/totp/confirm", async (req, res) => {
  const s = readSession(req);
  if (!s) { res.status(401).json({ error: "Not signed in." }); return; }
  const rec = getTotp(s.sub);
  if (!rec || rec.confirmed) { res.status(409).json({ error: "No pending 2FA enrolment. Start with /auth/totp/enrol." }); return; }
  // A pending enrolment can outlive the proof it was started under (or predate a passkey): re-check here.
  const factorDenial = factorAdditionDenial(s, await accountHasFactor(s.sub), Date.now());
  if (factorDenial) {
    recordRequestAudit(req, { category: "request", action: "auth.totp.confirm", write: true, result: "error", status: 403 });
    res.status(403).json(factorDenial); return;
  }
  const step = verifyTotpStep(rec.secret, strField((req.body as { code?: unknown })?.code), Math.floor(Date.now() / 1000));
  if (step === null) {
    recordRequestAudit(req, { category: "request", action: "auth.totp.confirm", write: true, result: "error", status: 400 });
    res.status(400).json({ error: "That code is incorrect or expired. Check your authenticator and try again." }); return;
  }
  const recoveryCodes = generateRecoveryCodes();
  confirmEnrolment(s.sub, recoveryCodes, step, Date.now());
  const amr = Array.from(new Set([...(s.amr ?? []), "otp"]));
  setSession(res, { ...s, amr, stepUpAt: Date.now(), factorAt: Date.now() });
  recordRequestAudit(req, { category: "request", action: "auth.totp.confirm", write: true, result: "success" });
  res.json({ ok: true, recoveryCodes });
});

// POST /auth/totp/step-up — prove a code (or a recovery code) to strengthen the session. Replay-protected:
// a TOTP code's step must exceed the last consumed one, so it can't be re-used inside its ~90s window.
router.post("/auth/totp/step-up", async (req, res) => {
  const s = readSession(req);
  if (!s) { res.status(401).json({ error: "Not signed in." }); return; }
  const rec = getTotp(s.sub);
  if (!rec?.confirmed) { res.status(409).json({ error: "No authenticator is enrolled for this account.", needsEnrolment: true }); return; }
  if (await accountThrottled("factor", s.sub)) { sendAccountThrottled(res); return; }
  if (!passesTotpChallenge(s.sub, rec, (req.body ?? {}) as { code?: unknown; recoveryCode?: unknown }, Math.floor(Date.now() / 1000))) {
    await noteAuthFailure("factor", s.sub);
    recordRequestAudit(req, { category: "request", action: "auth.totp.stepup", write: true, result: "error", status: 401 });
    res.status(401).json({ error: "That code is incorrect, expired, or already used." }); return;
  }
  const amr = Array.from(new Set([...(s.amr ?? []), "otp"]));
  await clearAuthFailures("factor", s.sub);
  setSession(res, { ...s, amr, stepUpAt: Date.now(), factorAt: Date.now() });
  recordRequestAudit(req, { category: "request", action: "auth.totp.stepup", write: true, result: "success" });
  res.json({ ok: true });
});

// ── Account recovery codes ───────────────────────────────────────────────────────────────────────────────
// The way back in for someone who has lost their only factor. The first factor's enrolment returns a set of
// single-use codes once (authenticator: /auth/totp/confirm; passkey: POST /approvals/passkey). Presenting
// one here counts as proving a factor the account holds — enough to enrol a replacement, and nothing more:
// it stamps `factorAt` (+ the enrolment re-check anchor), NOT `stepUpAt`, and adds no strong `amr`, so a
// recovery code never unlocks a step-up-gated action or the admin strong-auth gate by itself.

// GET /auth/recovery/status — how many unused codes remain, and whether the account has a factor at all.
router.get("/auth/recovery/status", async (req, res) => {
  const s = readSession(req);
  if (!s) { res.status(401).json({ error: "Not signed in." }); return; }
  res.json({ hasFactor: await accountHasFactor(s.sub), remaining: await recoveryCodesRemaining(s.sub) });
});

// POST /auth/recovery/verify — spend one recovery code to prove a factor. Rate-limited (loginLimiter).
router.post("/auth/recovery/verify", async (req, res) => {
  const s = readSession(req);
  if (!s) { res.status(401).json({ error: "Not signed in." }); return; }
  const code = strField((req.body as { recoveryCode?: unknown } | undefined)?.recoveryCode);
  if (await accountThrottled("factor", s.sub)) { sendAccountThrottled(res); return; }
  if (!(await consumeRecoveryCode(s.sub, code))) {
    await noteAuthFailure("factor", s.sub);
    recordRequestAudit(req, { category: "request", action: "auth.recovery.verify", write: true, result: "error", status: 401 });
    res.status(401).json({ error: "That recovery code is not valid, or has already been used." }); return;
  }
  await clearAuthFailures("factor", s.sub);
  setSession(res, { ...s, factorAt: Date.now(), reauthAt: Date.now() });
  recordRequestAudit(req, { category: "request", action: "auth.recovery.verify", write: true, result: "success" });
  res.json({ ok: true, remaining: await recoveryCodesRemaining(s.sub) });
});

// POST /auth/recovery/regenerate — replace the passkey recovery set with a fresh one, shown once. Needs a
// fresh factor proof (so a password holder cannot mint themselves a way in).
router.post("/auth/recovery/regenerate", async (req, res) => {
  const s = readSession(req);
  if (!s) { res.status(401).json({ error: "Not signed in." }); return; }
  const hasFactor = await accountHasFactor(s.sub);
  if (!hasFactor) { res.status(409).json({ error: "Add a passkey or an authenticator app first; recovery codes come with it." }); return; }
  const denial = factorAdditionDenial(s, hasFactor, Date.now());
  if (denial) {
    recordRequestAudit(req, { category: "request", action: "auth.recovery.regenerate", write: true, result: "error", status: 403 });
    res.status(403).json(denial); return;
  }
  const recoveryCodes = await issueRecoveryCodes(s.sub);
  recordRequestAudit(req, { category: "request", action: "auth.recovery.regenerate", write: true, result: "success" });
  res.json({ ok: true, recoveryCodes });
});

// POST /auth/totp/disable — turn 2FA off. Requires proving a current code (or recovery code) so a hijacked
// live session can't silently strip the second factor.
router.post("/auth/totp/disable", async (req, res) => {
  const s = readSession(req);
  if (!s) { res.status(401).json({ error: "Not signed in." }); return; }
  const rec = getTotp(s.sub);
  if (!rec?.confirmed) { res.status(409).json({ error: "Two-factor isn't enabled for this account." }); return; }
  if (await accountThrottled("factor", s.sub)) { sendAccountThrottled(res); return; }
  if (!passesTotpChallenge(s.sub, rec, (req.body ?? {}) as { code?: unknown; recoveryCode?: unknown }, Math.floor(Date.now() / 1000))) {
    await noteAuthFailure("factor", s.sub);
    recordRequestAudit(req, { category: "request", action: "auth.totp.disable", write: true, result: "error", status: 401 });
    res.status(401).json({ error: "Confirm a current authenticator code to disable two-factor." }); return;
  }
  disableTotp(s.sub);
  recordRequestAudit(req, { category: "request", action: "auth.totp.disable", write: true, result: "success" });
  res.json({ ok: true });
});

// ── Device & active-session inventory (IAM S8) ────────────────────────────────────────────────────────
// A signed-in user can see their own active sessions (this browser plus any other devices they're logged
// in on) and sign a device out. Sessions are stateless sealed cookies, so "active" is sourced from the
// best-effort session directory (lib/session-registry); a revoked session reads as signed-out on its next
// request (fleet-wide via the shared revoke marker). The raw per-session salt never leaves the server —
// each session is identified by a non-reversible public handle.

// GET /auth/sessions — the caller's own active sessions, the current one flagged.
router.get("/auth/sessions", (req, res) => {
  const s = readSession(req);
  if (!s) { res.status(401).json({ error: "Not signed in." }); return; }
  const currentId = s.salt ? sessionPublicId(s.salt) : null;
  const sessions = listUserSessions(s.sub, Date.now()).map((info) => ({
    id: info.id,
    current: info.id === currentId,
    firstSeen: info.first,
    lastSeen: info.last,
    ...(info.ua ? { userAgent: info.ua } : {}),
    ...(info.ip ? { ip: info.ip } : {}),
  }));
  res.json({ sessions });
});

// POST /auth/sessions/revoke — sign a device out. `{ id }` revokes one session by its handle; `{ others: true }`
// signs out every OTHER device (keeping the caller's current session). Revoking the current session is a logout,
// so this browser's cookies are cleared too. Any signed-in session may manage only its OWN principal's sessions.
router.post("/auth/sessions/revoke", (req, res) => {
  const s = readSession(req);
  if (!s) { res.status(401).json({ error: "Not signed in." }); return; }
  const body = (req.body ?? {}) as { id?: unknown; others?: unknown };
  const currentId = s.salt ? sessionPublicId(s.salt) : "";
  if (body.others === true) {
    const revoked = revokeOtherSessions(s.sub, currentId);
    recordRequestAudit(req, { category: "request", action: "auth.session.revoke-others", write: true, result: "success" });
    res.json({ ok: true, revoked });
    return;
  }
  const id = strField(body.id);
  if (!id) { res.status(400).json({ error: "Provide a session id, or { others: true } to sign out all other devices." }); return; }
  if (!revokeSession(s.sub, id)) {
    recordRequestAudit(req, { category: "request", action: "auth.session.revoke", write: true, result: "error", status: 404 });
    res.status(404).json({ error: "No matching active session." }); return;
  }
  const isCurrent = id === currentId;
  if (isCurrent) {
    // Revoking your own current session behaves like a logout — clear this browser's cookies now.
    res.clearCookie(SESSION_COOKIE, cookieBase());
    res.clearCookie("omni_csrf", { ...cookieBase(), httpOnly: false, signed: false });
  }
  recordRequestAudit(req, { category: "request", action: "auth.session.revoke", write: true, result: "success" });
  res.json({ ok: true, current: isCurrent });
});

export default router;
