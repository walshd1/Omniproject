import { test } from "node:test";
import assert from "node:assert/strict";

// A stable secret so the sealing keys derive deterministically (set BEFORE importing auth.ts).
process.env["SESSION_SECRET"] = "test-session-secret-do-not-use-in-prod";

const { sealFlowCookie, openFlowCookie } = await import("./auth");
const { seal, open, sealFor, openFor } = await import("../lib/session-crypto");

/**
 * Flow cookies (OIDC/OAuth2/SAML step-up) carry the PKCE code_verifier + nonce + state + bound sub. They must
 * be SEALED (AES-256-GCM), never stored as clear-text JSON in the browser (CWE-312), and sealed under their
 * OWN key: cookie-parser's signature does not cover the cookie name, so a flow cookie the server signed could
 * otherwise be sent back as `omni_session` and read as a session (audit AUTHN-1).
 */

test("sealFlowCookie does NOT store the payload in clear text", () => {
  const sealed = sealFlowCookie("nonoidc-flow", { state: "ST", verifier: "pkce-code-verifier-secret-123", sub: "user-42" });
  assert.ok(!sealed.includes("pkce-code-verifier-secret-123"), "verifier must not be in clear text");
  assert.ok(!sealed.includes("user-42"), "sub must not be in clear text");
  assert.ok(!sealed.includes("{"), "must not be raw JSON");
});

test("openFlowCookie round-trips a cookie sealed for the same purpose", () => {
  const payload = { state: "abc", verifier: "ver", nonce: "n1", returnTo: "/dash", provider: "primary" };
  assert.deepEqual(openFlowCookie<typeof payload>("oidc-flow", sealFlowCookie("oidc-flow", payload)), payload);
});

test("a flow cookie is not openable as a session, and not as another flow (AUTHN-1)", () => {
  const flow = sealFlowCookie("nonoidc-flow", { state: "ST", verifier: "v", returnTo: "/" });
  assert.equal(open(flow), null, "the session key must not open a flow cookie");
  assert.equal(openFlowCookie("oidc-flow", flow), null, "one flow's cookie must not open as another's");
  assert.equal(openFlowCookie("stepup-flow", flow), null);
  // …and a step-up binding (which does carry a `sub`) is not a session either.
  assert.equal(open(sealFlowCookie("stepup-flow", { sub: "victim", returnTo: "/" })), null);
});

test("a session token, plaintext JSON and garbage are all 'no flow'", () => {
  assert.equal(openFlowCookie("nonoidc-flow", seal(JSON.stringify({ state: "ST", verifier: "v", returnTo: "/" }))), null);
  assert.equal(openFlowCookie("nonoidc-flow", JSON.stringify({ state: "ST", verifier: "v", returnTo: "/" })), null);
  assert.equal(openFlowCookie("nonoidc-flow", undefined), null);
  assert.equal(openFlowCookie("nonoidc-flow", ""), null);
  assert.equal(openFlowCookie("nonoidc-flow", "not json at all {{{"), null);
  assert.equal(openFlowCookie("nonoidc-flow", sealFor("nonoidc-flow", "[1,2]")), null, "only an object is a flow");
});

test("sealFor / openFor are bound to their purpose and reject an invalid purpose name", () => {
  const t = sealFor("oidc-flow", "hello");
  assert.equal(openFor("oidc-flow", t), "hello");
  assert.equal(openFor("nonoidc-flow", t), null);
  assert.equal(openFor("oidc-flow", t.slice(0, -2) + "xx"), null, "tampered");
  assert.equal(openFor("oidc-flow", 42), null);
  assert.throws(() => sealFor("../session", "x"));
  assert.throws(() => sealFor("", "x"));
});
