import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateSessionSecret, resolveSessionSecret, DEV_SESSION_SECRET } from "./session-secret-guard";

/**
 * The session-cookie secret's boot-time guard. `evaluateSessionSecret` is pure so the
 * full matrix is tested directly; `resolveSessionSecret` additionally exercises the
 * throw-on-failure boot hook.
 *
 * The scenario this exists to close: a deployment that points at a real IdP (or has a
 * licence, or a public hostname) but never set SESSION_SECRET, while NODE_ENV isn't the
 * exact string "production" (unset, "staging", a typo, ...). Before this guard existed,
 * that combination booted fine and signed every session with a hardcoded, public
 * secret — this test proves it now refuses to.
 */

test("a plain dev/test environment (no production signals) is fine with no secret set", () => {
  const r = evaluateSessionSecret({ NODE_ENV: "development" });
  assert.equal(r.ok, true);
  assert.equal(r.looksProduction, false);
  assert.equal(r.secret, DEV_SESSION_SECRET);
});

test("NODE_ENV=production with no secret set is refused (the original, already-covered case)", () => {
  const r = evaluateSessionSecret({ NODE_ENV: "production" });
  assert.equal(r.ok, false);
  assert.equal(r.looksProduction, true);
});

test("NODE_ENV=production with the literal dev-default secret is still refused", () => {
  const r = evaluateSessionSecret({ NODE_ENV: "production", SESSION_SECRET: DEV_SESSION_SECRET });
  assert.equal(r.ok, false);
});

test("NODE_ENV=production with a real secret is accepted", () => {
  const r = evaluateSessionSecret({ NODE_ENV: "production", SESSION_SECRET: "a-strong-random-secret-of-real-length" });
  assert.equal(r.ok, true);
  assert.equal(r.secret, "a-strong-random-secret-of-real-length");
});

test("a publicly-known committed placeholder secret is refused in production (not just the one dev constant)", () => {
  // These are the exact strings that ship in the repo's compose/example files — all in public git history.
  for (const placeholder of [
    "dev-only-insecure-session-secret-change-me", // docker-compose.dev.yml
    "loadtest-not-a-secret-change-me",            // docker-compose.loadtest.yml
    "changeme",
  ]) {
    const r = evaluateSessionSecret({ NODE_ENV: "production", SESSION_SECRET: placeholder });
    assert.equal(r.ok, false, `"${placeholder}" must be refused as a known placeholder`);
  }
  // A production-SIGNAL deployment (OIDC configured) with a placeholder is refused too, even when
  // NODE_ENV isn't literally "production".
  const signalled = evaluateSessionSecret({ NODE_ENV: "development", OIDC_ISSUER_URL: "https://idp.example.com", SESSION_SECRET: "my-insecure-dev-secret" });
  assert.equal(signalled.ok, false);
});

test("real OIDC configured + NODE_ENV NOT literally 'production' + no secret is now refused (the gap this closes)", () => {
  const r = evaluateSessionSecret({ NODE_ENV: "development", OIDC_ISSUER_URL: "https://idp.example.com" });
  assert.equal(r.ok, false);
  assert.equal(r.looksProduction, true);
  assert.ok(r.signals.some((s) => s.includes("OIDC")));
});

test("real OIDC configured + NODE_ENV unset + no secret is also refused", () => {
  const r = evaluateSessionSecret({ OIDC_ISSUER_URL: "https://idp.example.com" });
  assert.equal(r.ok, false);
});

test("real OIDC configured + a genuinely strong secret set (NODE_ENV not 'production') is accepted", () => {
  const r = evaluateSessionSecret({
    NODE_ENV: "staging",
    OIDC_ISSUER_URL: "https://idp.example.com",
    SESSION_SECRET: "a-strong-random-secret-of-real-length",
  });
  assert.equal(r.ok, true);
});

// The modern real-auth methods (named OIDC / OAuth2 / SAML / magic-link) that the LEGACY
// OIDC_ISSUER_URL-only signal used to miss — each must now, on its own, mark the deployment as
// production so a default/missing SESSION_SECRET is refused (the auth-bypass gap this closes).
test("named OIDC provider (OIDC_PROVIDERS trio) + no secret is refused", () => {
  const r = evaluateSessionSecret({
    OIDC_PROVIDERS: "okta",
    OIDC_OKTA_ISSUER_URL: "https://acme.okta.com",
    OIDC_OKTA_CLIENT_ID: "cid",
    OIDC_OKTA_CLIENT_SECRET: "csecret",
  });
  assert.equal(r.ok, false);
  assert.ok(r.signals.some((s) => s.includes("real authentication method")));
});

test("SAML (entry point + cert + callback) + no secret is refused", () => {
  const r = evaluateSessionSecret({
    SAML_IDP_ENTRY_POINT: "https://idp.example.com/sso",
    SAML_IDP_CERT: "MIIC...cert",
    SAML_CALLBACK_URL: "https://omni.example.com/api/auth/saml/callback",
  });
  assert.equal(r.ok, false);
});

test("generic OAuth2 (all five vars) + no secret is refused", () => {
  const r = evaluateSessionSecret({
    OAUTH2_AUTH_URL: "https://idp/authorize",
    OAUTH2_TOKEN_URL: "https://idp/token",
    OAUTH2_USERINFO_URL: "https://idp/userinfo",
    OAUTH2_CLIENT_ID: "cid",
    OAUTH2_CLIENT_SECRET: "csecret",
  });
  assert.equal(r.ok, false);
});

test("magic-link enabled + no secret is refused", () => {
  const r = evaluateSessionSecret({ MAGIC_LINK_ENABLED: "true" });
  assert.equal(r.ok, false);
});

test("an incomplete named-OIDC config (still demo auth) does NOT trip the guard", () => {
  // Only OIDC_PROVIDERS set, no trio → isDemoAuthFrom stays true → no real-auth signal.
  const r = evaluateSessionSecret({ OIDC_PROVIDERS: "okta" });
  assert.equal(r.ok, true);
  assert.equal(r.looksProduction, false);
});

test("a licence configured, no secret, NODE_ENV not production is refused", () => {
  const r = evaluateSessionSecret({ LICENSE_KEY: "some-licence" });
  assert.equal(r.ok, false);
  assert.ok(r.signals.some((s) => s.includes("licence")));
});

test("a public PUBLIC_URL, no secret, NODE_ENV not production is refused", () => {
  const r = evaluateSessionSecret({ PUBLIC_URL: "https://omni.example.com" });
  assert.equal(r.ok, false);
  assert.ok(r.signals.some((s) => s.includes("PUBLIC_URL")));
});

test("a LOCAL PUBLIC_URL (localhost) is not treated as a production signal", () => {
  const r = evaluateSessionSecret({ PUBLIC_URL: "http://localhost:3000" });
  assert.equal(r.ok, true);
});

test("resolveSessionSecret throws with a message naming the specific signal", () => {
  assert.throws(
    () => resolveSessionSecret({ OIDC_ISSUER_URL: "https://idp.example.com" }),
    /looks like a production deployment.*OIDC_ISSUER_URL/,
  );
});

test("resolveSessionSecret returns the secret when the guard passes", () => {
  assert.equal(resolveSessionSecret({ NODE_ENV: "development" }), DEV_SESSION_SECRET);
  assert.equal(
    resolveSessionSecret({ NODE_ENV: "production", SESSION_SECRET: "a-strong-random-secret-of-real-length" }),
    "a-strong-random-secret-of-real-length",
  );
});

// ── Security audit SECRET-2: a real but short secret is refused, not just reported ──────────────────
test("SECRET-2: a short secret is refused on a production-like deployment, and says how to replace it safely", async () => {
  const { sessionSecretTooShort, SESSION_SECRET_MIN_LENGTH } = await import("./session-secret-guard");
  const short = "x".repeat(SESSION_SECRET_MIN_LENGTH - 1);
  const r = evaluateSessionSecret({ NODE_ENV: "production", SESSION_SECRET: short });
  assert.equal(r.ok, false);
  assert.equal(r.problem, "short");
  assert.throws(() => resolveSessionSecret({ NODE_ENV: "production", SESSION_SECRET: short }), /at least 32 are required.*AT_REST_SECRET.*SESSION_SECRET_ALLOW_SHORT/s);
  // Production signals count exactly as they do for a default secret.
  assert.equal(evaluateSessionSecret({ NODE_ENV: "staging", OIDC_ISSUER_URL: "https://idp.example.com", SESSION_SECRET: short }).ok, false);
  // Exactly at the floor is fine.
  assert.equal(evaluateSessionSecret({ NODE_ENV: "production", SESSION_SECRET: "x".repeat(SESSION_SECRET_MIN_LENGTH) }).ok, true);
  // The override is explicit and exact.
  assert.equal(evaluateSessionSecret({ NODE_ENV: "production", SESSION_SECRET: short, SESSION_SECRET_ALLOW_SHORT: "true" }).ok, true);
  assert.equal(evaluateSessionSecret({ NODE_ENV: "production", SESSION_SECRET: short, SESSION_SECRET_ALLOW_SHORT: "1" }).ok, false);
  assert.equal(sessionSecretTooShort(short, {}), true);
  // A development instance is not refused (the self-check still reports it).
  assert.equal(evaluateSessionSecret({ NODE_ENV: "development", SESSION_SECRET: short }).ok, true);
});

test("SECRET-2: an instance with local accounts refuses a short secret too", async () => {
  const { assertSessionSecretForLocalPrincipals } = await import("./session-secret-guard");
  assert.throws(() => assertSessionSecretForLocalPrincipals(true, { SESSION_SECRET: "only-twenty-chars-xx" }), /at least 32 are required/);
  assert.doesNotThrow(() => assertSessionSecretForLocalPrincipals(true, { SESSION_SECRET: "only-twenty-chars-xx", SESSION_SECRET_ALLOW_SHORT: "true" }));
  assert.doesNotThrow(() => assertSessionSecretForLocalPrincipals(false, { SESSION_SECRET: "only-twenty-chars-xx" }));
});
