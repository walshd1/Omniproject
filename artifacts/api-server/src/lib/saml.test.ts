import { test } from "node:test";
import assert from "node:assert/strict";

// Configure SAML BEFORE importing the module (it reads env once at load). The optional
// provider library is NOT installed, so this also exercises the configured-but-absent path.
process.env["SAML_IDP_ENTRY_POINT"] = "https://idp.example.com/sso";
process.env["SAML_IDP_CERT"] = "-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----";
process.env["SAML_CALLBACK_URL"] = "https://omni.example.com/api/auth/saml/callback";

const { isSamlConfigured, samlLoginUrl, validateSamlResponse, samlMetadata, profileToClaims, samlConfigStatus, samlConfigStatusFrom, replayProtection, authnInstantOf, __setSamlCtorForTest } = await import("./saml");

const cfg = {
  entryPoint: "", idpCert: "", issuer: "", callbackUrl: "", audience: "",
  emailAttr: "email", nameAttr: "displayName", groupsAttr: "groups", wantResponseSigned: false,
};

test("SAML reports configured when entry point + cert + callback are present", () => {
  assert.equal(isSamlConfigured(), true);
});

// ── Config status: the first-class, actionable diagnostics (pure over an arbitrary env) ─────
test("samlConfigStatus reflects the fully-configured process env", () => {
  const s = samlConfigStatus();
  assert.equal(s.configured, true);
  assert.equal(s.partial, false);
  assert.deepEqual(s.missing, []);
  assert.deepEqual(s.present, { entryPoint: true, idpCert: true, callbackUrl: true });
});

test("a fully-unset env is neither configured nor partial (no false alarm)", () => {
  const s = samlConfigStatusFrom({});
  assert.equal(s.configured, false);
  assert.equal(s.partial, false);
  assert.deepEqual(s.missing, ["SAML_IDP_ENTRY_POINT", "SAML_IDP_CERT", "SAML_CALLBACK_URL (or PUBLIC_URL)"]);
});

test("a HALF-configured env is flagged partial with the exact missing vars", () => {
  const s = samlConfigStatusFrom({ SAML_IDP_ENTRY_POINT: "https://idp/sso" });
  assert.equal(s.configured, false);
  assert.equal(s.partial, true);
  assert.deepEqual(s.missing, ["SAML_IDP_CERT", "SAML_CALLBACK_URL (or PUBLIC_URL)"]);
});

test("PUBLIC_URL alone satisfies the callback requirement; SAML_ENTRY_POINT is an accepted alias", () => {
  const s = samlConfigStatusFrom({ SAML_ENTRY_POINT: "https://idp/sso", SAML_IDP_CERT: "x", PUBLIC_URL: "https://omni.example.com" });
  assert.equal(s.configured, true);
  assert.equal(s.partial, false);
});

test("configured-but-not-installed degrades gracefully (never throws, never a session)", async () => {
  // The optional '@node-saml/node-saml' package isn't installed, so the provider is null and
  // every entry point returns null instead of crashing — OIDC/demo stay usable.
  assert.equal(await samlLoginUrl("/"), null);
  assert.equal(await validateSamlResponse("anything"), null);
  assert.equal(await samlMetadata(), null);
});

// ── profileToClaims: the role-mapping logic, in isolation (no library needed) ─────
test("maps nameID + attributes-object claims, groups as an array", () => {
  const claims = profileToClaims(
    { nameID: "u1", attributes: { email: "a@b.c", displayName: "Alice", groups: ["pmo", "delivery"] } },
    cfg,
  );
  assert.deepEqual(claims, { sub: "u1", email: "a@b.c", name: "Alice", roles: ["pmo", "delivery"] });
});

test("reads top-level profile keys and splits a comma/space group string", () => {
  const claims = profileToClaims({ nameID: "u2", email: "x@y.z", groups: "admins, delivery leads" }, cfg);
  assert.equal(claims.sub, "u2");
  assert.equal(claims.email, "x@y.z");
  assert.deepEqual(claims.roles, ["admins", "delivery", "leads"]);
});

test("sub falls back to email, then to 'unknown'; roles default to empty", () => {
  assert.equal(profileToClaims({ email: "e@f.g" }, cfg).sub, "e@f.g");
  const empty = profileToClaims({}, cfg);
  assert.equal(empty.sub, "unknown");
  assert.deepEqual(empty.roles, []);
});

test("honours configured attribute names (e.g. an IdP URN for groups)", () => {
  const urn = "http://schemas.xmlsoap.org/claims/Group";
  const claims = profileToClaims(
    { nameID: "u3", attributes: { [urn]: ["g1", "g2"] } },
    { ...cfg, groupsAttr: urn },
  );
  assert.deepEqual(claims.roles, ["g1", "g2"]);
});

test("a SAML group lands in the same role-map as an OIDC claim (single-value attribute)", () => {
  // node-saml exposes a single-valued attribute as a bare string; it must still map to a role.
  const claims = profileToClaims({ nameID: "u4", attributes: { groups: "omni-admins" } }, cfg);
  assert.deepEqual(claims.roles, ["omni-admins"]);
});

test("firstString picks the first string from an array attribute (email/name as arrays)", () => {
  const claims = profileToClaims(
    { nameID: "u5", attributes: { email: ["primary@x.com", "alt@x.com"], displayName: ["Ada Lovelace"] } },
    cfg,
  );
  assert.equal(claims.email, "primary@x.com");
  assert.equal(claims.name, "Ada Lovelace");
});

test("an array attribute with no string members yields no email/name (omitted)", () => {
  const claims = profileToClaims({ nameID: "u6", attributes: { email: [123, {}], displayName: [] } }, cfg);
  assert.equal(claims.email, undefined);
  assert.equal(claims.name, undefined);
  assert.equal("email" in claims, false); // absent, not just undefined
});

test("the ACR attribute is surfaced only when SAML_ACR_ATTR is configured", () => {
  const withAcr = profileToClaims(
    { nameID: "u7", attributes: { authnContext: "https://refeds.org/profile/mfa" } },
    { ...cfg, acrAttr: "authnContext" },
  );
  assert.equal(withAcr.acr, "https://refeds.org/profile/mfa");

  // No acrAttr configured → no acr claim, even if a matching attribute is present.
  const withoutAcr = profileToClaims({ nameID: "u8", attributes: { authnContext: "x" } }, cfg);
  assert.equal("acr" in withoutAcr, false);
});

test("replay protection: 'ifPresent' by default single-replica; 'always' when forced; REFUSED for a declared fleet with no Redis", () => {
  delete process.env["SAML_STRICT_REPLAY"];
  delete process.env["REDIS_URL"];
  // Single-replica default (redirect + ACS hit the same process): protect SP-initiated login by
  // validating InResponseTo when present, WITHOUT failing an IdP-initiated response that carries none.
  const def = replayProtection();
  assert.equal(def["validateInResponseTo"], "ifPresent");
  assert.ok(def["cacheProvider"]);

  // Force-on ⇒ strictest (every response must echo a known request id).
  process.env["SAML_STRICT_REPLAY"] = "1";
  assert.equal(replayProtection()["validateInResponseTo"], "always");

  // Explicit force-off ⇒ no strict options (rely on signature + NotOnOrAfter + audience).
  process.env["SAML_STRICT_REPLAY"] = "0";
  assert.deepEqual(replayProtection(), {});
  delete process.env["SAML_STRICT_REPLAY"];

  // A declared fleet (REDIS_URL) whose Redis isn't actually up (ioredis absent in CI): there is no
  // correct mode to pick, so SAML sign-in is refused instead of running unbound (security audit AUTHN-9)…
  process.env["REDIS_URL"] = "redis://localhost:6379";
  try {
    assert.throws(() => replayProtection(), (err: Error) => err.name === "SamlReplayUnavailableError" && /SAML_STRICT_REPLAY=1/.test(err.message));
    // …unless the operator has chosen: bound with a per-replica cache, or knowingly unbound.
    process.env["SAML_STRICT_REPLAY"] = "1";
    assert.equal(replayProtection()["validateInResponseTo"], "always");
    process.env["SAML_STRICT_REPLAY"] = "0";
    assert.deepEqual(replayProtection(), {});
  } finally {
    delete process.env["SAML_STRICT_REPLAY"];
    delete process.env["REDIS_URL"];
  }
});

// ── Audit SAML-1: the verified assertion's AuthnInstant, and ForceAuthn as a CONSTRUCTOR option ──
/** A validated profile in node-saml's shape (xml2js, prefixes stripped) with the given AuthnStatements. */
const withStatements = (statements: unknown): { nameID: string; getAssertion: () => unknown } =>
  ({ nameID: "ada", getAssertion: () => ({ Assertion: { AuthnStatement: statements } }) });

test("authnInstantOf reads the signed assertion's AuthnInstant as epoch ms", () => {
  const at = "2026-12-22T17:01:43.487Z";
  assert.equal(authnInstantOf(withStatements([{ $: { AuthnInstant: at, SessionIndex: "_s1" } }])), Date.parse(at));
});

test("authnInstantOf takes the most recent of several statements", () => {
  const p = withStatements([{ $: { AuthnInstant: "2026-12-22T10:00:00Z" } }, { $: { AuthnInstant: "2026-12-22T12:00:00Z" } }, { $: { AuthnInstant: "2026-12-22T11:00:00Z" } }]);
  assert.equal(authnInstantOf(p), Date.parse("2026-12-22T12:00:00Z"));
});

test("authnInstantOf is null when the assertion gives no usable instant (never a guess)", () => {
  assert.equal(authnInstantOf({ nameID: "ada" }), null, "no getAssertion accessor");
  assert.equal(authnInstantOf(withStatements(undefined)), null);
  assert.equal(authnInstantOf(withStatements([])), null);
  assert.equal(authnInstantOf(withStatements([{ $: {} }, {}, null])), null);
  assert.equal(authnInstantOf(withStatements([{ $: { AuthnInstant: "not a date" } }])), null);
  assert.equal(authnInstantOf(withStatements([{ $: { AuthnInstant: 12345 } }])), null);
  assert.equal(authnInstantOf({ nameID: "ada", getAssertion: () => { throw new Error("boom"); } }), null);
  assert.equal(authnInstantOf({ nameID: "ada", getAssertion: () => null }), null);
});

test("profileToClaims carries authnInstant only when the assertion states one", () => {
  const at = "2026-12-22T17:01:43Z";
  assert.equal(profileToClaims(withStatements([{ $: { AuthnInstant: at } }]), cfg).authnInstant, Date.parse(at));
  assert.equal("authnInstant" in profileToClaims({ nameID: "ada" }, cfg), false);
});

test("the step-up AuthnRequest comes from an instance CONSTRUCTED with forceAuthn; login never forces", async () => {
  const built: Record<string, unknown>[] = [];
  const calls: { forced: boolean; perCall: unknown }[] = [];
  class Fake {
    private readonly opts: Record<string, unknown>;
    constructor(opts: Record<string, unknown>) { this.opts = opts; built.push(opts); }
    async getAuthorizeUrlAsync(_relay: string, _host: unknown, perCall: unknown): Promise<string> {
      calls.push({ forced: this.opts["forceAuthn"] === true, perCall });
      return `https://idp.example.com/sso?force=${this.opts["forceAuthn"] === true}`;
    }
    async validatePostResponseAsync(): Promise<{ profile: null; loggedOut: boolean }> { return { profile: null, loggedOut: false }; }
  }
  __setSamlCtorForTest(Fake as never);
  try {
    assert.equal(await samlLoginUrl("/"), "https://idp.example.com/sso?force=false");
    assert.equal(await samlLoginUrl("/", { forceAuthn: true }), "https://idp.example.com/sso?force=true");
    await samlLoginUrl("/again", { forceAuthn: true });
    assert.equal(built.length, 2, "one cached instance per request profile");
    assert.equal(built.filter((o) => o["forceAuthn"] === true).length, 1);
    // node-saml ignores a per-call forceAuthn, so nothing may rely on one being passed.
    assert.ok(calls.every((c) => !(c.perCall as { forceAuthn?: unknown } | null)?.forceAuthn));
    // Apart from forceAuthn the two instances are configured identically.
    const strip = (o: Record<string, unknown>) => { const { forceAuthn: _f, cacheProvider: _c, ...rest } = o; return rest; };
    assert.deepEqual(strip(built[0]!), strip(built[1]!));
    assert.equal(built[0]!["wantAssertionsSigned"], true);
  } finally { __setSamlCtorForTest(null); }
});

// ── Security audit AUTHN-9: a declared fleet with no working shared state refuses SAML sign-in ──────
test("AUTHN-9: with REDIS_URL set but no Redis, SAML sign-in and the ACS are refused — and work again once it is resolved", async () => {
  class Fake {
    async getAuthorizeUrlAsync(): Promise<string> { return "https://idp.example.com/sso"; }
    async validatePostResponseAsync(): Promise<{ profile: null; loggedOut: boolean }> { return { profile: null, loggedOut: false }; }
  }
  __setSamlCtorForTest(Fake as never);
  delete process.env["SAML_STRICT_REPLAY"];
  process.env["REDIS_URL"] = "redis://localhost:6379"; // declared; shared state in this process is not Redis-backed
  try {
    const refused = (err: Error) => err.name === "SamlReplayUnavailableError";
    await assert.rejects(samlLoginUrl("/"), refused);
    await assert.rejects(samlLoginUrl("/", { forceAuthn: true }), refused);
    await assert.rejects(validateSamlResponse("PHNhbWw+"), refused, "the ACS refuses before looking at the assertion");
    // The refusal is not cached: the operator's explicit choice takes effect on the next sign-in.
    process.env["SAML_STRICT_REPLAY"] = "1";
    assert.equal(await samlLoginUrl("/"), "https://idp.example.com/sso");
  } finally {
    delete process.env["SAML_STRICT_REPLAY"];
    delete process.env["REDIS_URL"];
    __setSamlCtorForTest(null);
  }
});
