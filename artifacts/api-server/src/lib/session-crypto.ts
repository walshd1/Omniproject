import { aesGcmSeal, aesGcmOpen } from "./crypto-aes-gcm";
import { deriveKey, deriveKeyCached } from "./crypto-keys";

/**
 * Authenticated encryption for the session cookie.
 *
 * The session payload carries the user's OIDC access token and identity claims.
 * Today the cookie is HMAC-*signed* (tamper-proof) but its JSON is *readable*; if
 * the cookie ever leaks (a logging proxy, a browser memory dump, an XSS despite
 * HttpOnly), the bearer token is exposed. Sealing it with AES-256-GCM means a
 * leaked cookie is opaque ciphertext, and any tampering fails the auth tag.
 *
 * Key = HKDF-SHA256(SESSION_SECRET, info="omniproject/session") — the secret is
 * already high-entropy and required to be strong in production (app.ts fails fast
 * on a default); HKDF adds a purpose-built KDF and domain separation. Read lazily
 * so tests and key rotation take effect without a restart.
 *
 * Backward compatibility: new cookies are sealed under "v2." (HKDF). Cookies sealed
 * by an earlier release carry "v1." (legacy SHA-256) and are still opened with the
 * legacy key, so an upgrade does not log everyone out — they migrate to v2 on their
 * next login/refresh.
 *
 * PROVENANCE NOTE: this uses AES-256-GCM directly from Node's OpenSSL-backed `crypto` (via the single
 * shared `crypto-aes-gcm` helper), NOT an imported sealed-cookie library. That is a deliberate,
 * documented choice — the importable alternatives (jose JWE / iron-session) are async while `open()`
 * runs on the synchronous getSession path, and the result would be the same AES-256-GCM either way.
 * See docs/AUTH-PROVENANCE.md. The auth PROTOCOLS (OIDC/OAuth2 via openid-client, SAML via node-saml,
 * JWT via jose) are on peer-reviewed libraries.
 */

const PREFIX = "v2."; // current version: HKDF-derived key
const LEGACY_PREFIX = "v1."; // pre-HKDF: legacy SHA-256(secret) key
const SESSION_INFO = "omniproject/session";
const DEV_SECRET = "omniproject-dev-secret-change-in-production";

function secret(): string {
  return process.env["SESSION_SECRET"]?.trim() || DEV_SECRET;
}
function key(): Buffer {
  return deriveKey(secret(), SESSION_INFO);
}

/** Encrypt + authenticate a string. Returns a versioned base64url token. */
export function seal(plaintext: string): string {
  return PREFIX + aesGcmSeal(plaintext, key());
}

/** Decrypt + verify. Returns null on a non-sealed value, tamper, or wrong key —
 *  never throws, so callers treat any failure as "no session". Opens both the
 *  current "v2." (HKDF) and legacy "v1." (SHA-256) envelopes. */
export function open(token: string): string | null {
  if (typeof token !== "string") return null;
  if (token.startsWith(PREFIX)) return aesGcmOpen(token.slice(PREFIX.length), key());
  if (token.startsWith(LEGACY_PREFIX)) return aesGcmOpen(token.slice(LEGACY_PREFIX.length), deriveKeyCached(secret()));
  return null;
}

export const SEALED_PREFIX = PREFIX;

// ── Purpose-separated sealing ────────────────────────────────────────────────────────────────────
// `seal`/`open` above are the SESSION key. Anything else the server seals and hands to a browser
// (login flow cookies, step-up bindings) must NOT be openable as a session: cookie-parser's signature
// does not cover the cookie NAME, so a value the server signed for one cookie can be presented under
// another. Each purpose therefore gets its own HKDF-derived key and its own prefix — a flow cookie
// renamed to `omni_session` is not a sealed session, not valid JSON, and is refused (audit AUTHN-1).
const PURPOSE_PREFIX = "p1.";
const PURPOSE_RE = /^[a-z][a-z0-9-]{1,40}$/;
function purposeKey(purpose: string): Buffer {
  if (!PURPOSE_RE.test(purpose)) throw new Error("invalid sealing purpose");
  return deriveKey(secret(), `omniproject/sealed/${purpose}`);
}
/** Encrypt + authenticate `plaintext` for ONE named purpose. Only `openFor` with the same purpose opens it. */
export function sealFor(purpose: string, plaintext: string): string {
  return PURPOSE_PREFIX + aesGcmSeal(plaintext, purposeKey(purpose));
}
/** Open a value sealed with `sealFor(purpose, …)`. Null for anything else — a session token, another
 *  purpose's token, plaintext, or a tampered value. Never throws on input. */
export function openFor(purpose: string, token: unknown): string | null {
  if (typeof token !== "string" || !token.startsWith(PURPOSE_PREFIX)) return null;
  return aesGcmOpen(token.slice(PURPOSE_PREFIX.length), purposeKey(purpose));
}
