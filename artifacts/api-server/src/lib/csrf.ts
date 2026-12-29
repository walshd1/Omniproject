import { randomBytes } from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import { envFlag } from "./env";
import { requireTls } from "./deployment-profile";
import { constantTimeEqual } from "./crypto-keys";
import { configuredCorsOrigins } from "./origin-allowlist";
import { firstForwardedValue } from "./trust-proxy";
import { sessionCookieMaxAgeMs } from "./session-timeout";

/**
 * CSRF hardening for cookie-authenticated mutations (security item B).
 *
 * The session cookie is SameSite=Lax already — a strong baseline. This adds
 * defence-in-depth, scoped to requests that ride the ambient session cookie:
 *
 *  1. Origin/Referer check — if the request announces where it came from, it MUST
 *     be our own origin. This is the primary defence: a cross-site `fetch`/XHR
 *     always carries an attacker Origin, which we reject.
 *  2. Double-submit token — a non-httpOnly `omni_csrf` cookie echoed in an
 *     `X-CSRF-Token` header; required for BROWSER-driven requests. A cross-site
 *     HTML form can't set a custom header and can't read our cookie, so it's
 *     blocked even when it omits Origin.
 *
 * Scope: only UNSAFE methods (POST/PUT/PATCH/DELETE) on `/api`, and only when the
 * session cookie is present. Machine callers (broker, webhook ingest, MCP, API
 * tokens) authenticate with their own bearer secret and carry no session cookie,
 * so they're naturally exempt — CSRF only targets ambient browser credentials.
 *
 * "Browser-driven" is decided by `Sec-Fetch-Site` (a forbidden header the page's
 * JS cannot forge) or the presence of Origin/Referer. A request with NONE of
 * these is not a browser navigation (curl/server-to-server), so it cannot be a
 * CSRF vector and the token isn't demanded — only the Origin check, which it
 * passes by having no cross-origin marker.
 */
const CSRF_COOKIE = "omni_csrf";
const SESSION_COOKIE = "omni_session";
const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Sign-in endpoints a browser form can post to before any session exists. The guard below only covered
 * requests that already carry a session cookie, so a cross-site form could post an ATTACKER's username
 * and password here and sign the victim's browser into the attacker's account — login CSRF (security
 * audit AUTHN-11). These get the Origin check with no session. Endpoints an identity provider posts to
 * from its own origin (the SAML callback) are deliberately not listed.
 */
const SIGN_IN_PATHS = new Set(["/api/auth/local", "/api/auth/local/bootstrap", "/api/auth/magic/request"]);

/** Off-switch for emergencies / unusual proxies (logged at boot by the self-check). */
function disabled(): boolean {
  return envFlag("CSRF_DISABLED");
}

/** Our own origin(s): PUBLIC_URL / CORS_ALLOWED_ORIGINS / CSRF_TRUSTED_ORIGINS (shared with the
 *  CORS allowlist — see lib/origin-allowlist.ts), plus the request's own derived origin. */
function allowedOrigins(req: Request): Set<string> {
  const out = configuredCorsOrigins();
  // Only fold X-Forwarded-* into the allowed origin when a trusted proxy is configured — otherwise a
  // client-supplied X-Forwarded-Host would add itself to the CSRF Origin allowlist (the primary
  // allowlist is PUBLIC_URL / CORS_ALLOWED_ORIGINS, so a correctly-configured deploy is unaffected).
  const trustProxy = !!req.app?.get("trust proxy"); // absent app ⇒ safe default: don't trust forwarded headers
  const proto = (trustProxy ? firstForwardedValue(req, "x-forwarded-proto") : "") || req.protocol;
  const host = (trustProxy ? firstForwardedValue(req, "x-forwarded-host") : "") || req.get("host");
  if (host) out.add(`${proto}://${host}`.toLowerCase());
  return out;
}

/** The origin a request announces (Origin header, else the Referer's origin). */
function announcedOrigin(req: Request): string | null {
  const origin = req.headers["origin"];
  if (typeof origin === "string" && origin && origin !== "null") return origin.toLowerCase();
  const referer = req.headers["referer"];
  if (typeof referer === "string" && referer) {
    try { return new URL(referer).origin.toLowerCase(); } catch { /* malformed */ }
  }
  return null;
}

/** Mint a fresh CSRF token (hex). */
export function newCsrfToken(): string {
  return randomBytes(24).toString("hex");
}

/** Set the double-submit cookie (readable by the SPA's JS so it can echo the header). */
export function setCsrfCookie(res: Response, token: string): void {
  res.cookie(CSRF_COOKIE, token, {
    httpOnly: false, // the SPA must read it to echo X-CSRF-Token
    sameSite: "lax",
    secure: requireTls(), // mirror the session cookie's Secure decision (TLS-aware, not NODE_ENV)
    path: "/",
    maxAge: sessionCookieMaxAgeMs(), // track the session's absolute cap (shared helper — no drift)
  });
}

/** Ensure a session-bearing request has a CSRF token; mint one if absent (upgrade path). */
export function ensureCsrfCookie(req: Request, res: Response): void {
  if (!req.signedCookies?.[SESSION_COOKIE]) return;
  if (!req.cookies?.[CSRF_COOKIE]) setCsrfCookie(res, newCsrfToken());
}

/** The CSRF guard middleware (mount after cookieParser + slideSession). */
export function csrfGuard(req: Request, res: Response, next: NextFunction): void {
  // Case-insensitive `/api` match: Express routes case-insensitively by default, so `/API/...` still
  // reaches a mutation handler — the guard's scope filter must agree or it silently skips CSRF there.
  if (SAFE.has(req.method) || disabled() || !req.path.toLowerCase().startsWith("/api")) { next(); return; }
  // Only ambient-cookie requests are CSRF-able; bearer/secret callers carry no session cookie.
  if (!req.signedCookies?.[SESSION_COOKIE]) {
    // …except signing in, where the thing being forged is the session itself.
    if (SIGN_IN_PATHS.has(req.path.toLowerCase().replace(/\/+$/, ""))) {
      const from = announcedOrigin(req);
      if (from && !allowedOrigins(req).has(from)) {
        res.status(403).json({ error: "CSRF: cross-origin sign-in rejected" });
        return;
      }
    }
    next();
    return;
  }

  // 1) Origin/Referer must be us, if the request announces one.
  const origin = announcedOrigin(req);
  if (origin && !allowedOrigins(req).has(origin)) {
    res.status(403).json({ error: "CSRF: cross-origin request rejected" });
    return;
  }

  // 2) Browser-driven requests must present the double-submit token.
  const secFetch = req.headers["sec-fetch-site"];
  const browserDriven = !!origin || (typeof secFetch === "string" && secFetch !== "" && secFetch !== "none");
  if (browserDriven) {
    const cookieTok = req.cookies?.[CSRF_COOKIE];
    const headerTok = req.get("x-csrf-token");
    if (!cookieTok || !headerTok || !constantTimeEqual(String(cookieTok), String(headerTok))) {
      res.status(403).json({ error: "CSRF: missing or invalid token" });
      return;
    }
  }
  next();
}
