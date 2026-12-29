// SAML must be configured BEFORE the app boots (lib/saml reads its env once at load).
process.env["SAML_IDP_ENTRY_POINT"] = "https://idp.example.com/sso";
process.env["SAML_IDP_CERT"] = "-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----";
process.env["SAML_CALLBACK_URL"] = "https://omni.example.com/api/auth/saml/callback";
// pmo/admin authority needs proof of strong auth; let the IdP assert it through an attribute so the test
// can reach a step-up-gated admin action and observe the step-up gate itself.
process.env["OIDC_ADMIN_ROLES"] = "omni-admins"; // the IdP group → admin mapping (shared by OIDC and SAML)
process.env["SAML_ACR_ATTR"] = "acr";
process.env["OIDC_STRONG_ACR_VALUES"] = "phr";
process.env["SESSION_SECRET"] ??= "integration-harness-secret-for-tests-only";
process.env["CSRF_DISABLED"] = "true";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "saml-stepup-"));
process.env["OMNI_CONFIG_DIR"] = CONFIG_DIR;
process.env["TOTP_FILE"] = path.join(CONFIG_DIR, "totp.sealed");
process.env["TOTP_SECRET"] = "test-totp-root-secret-not-real";

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { startHarness, type Harness } from "./_harness";

/**
 * SAML step-up over the REAL app (audit SAML-1). The SAML library is a runtime-optional dependency that
 * isn't installed here, so a stand-in constructor plays the IdP: it records the options each instance is
 * built with and "validates" a response into whatever profile the test scripted. What is pinned is OUR
 * contract around the library:
 *   - a step-up AuthnRequest is built by an instance constructed with `forceAuthn: true` (node-saml
 *     ignores that flag when passed per call — which is how the gateway used to pass it);
 *   - step-up freshness is granted only when the SIGNED assertion's AuthnInstant is recent — an IdP that
 *     answers from its existing SSO session gets a session, but no step-up;
 *   - a sign-in the IdP satisfied from an old session does not open the second-factor enrolment gate.
 */
interface FakeProfile { nameID: string; attributes: Record<string, unknown>; getAssertion: () => unknown }
const built: Record<string, unknown>[] = [];
let nextProfile: FakeProfile | null = null;

class FakeSaml {
  private readonly opts: Record<string, unknown>;
  constructor(opts: Record<string, unknown>) { this.opts = opts; built.push(opts); }
  async getAuthorizeUrlAsync(relayState: string): Promise<string> {
    return `https://idp.example.com/sso?force=${this.opts["forceAuthn"] === true}&RelayState=${encodeURIComponent(relayState)}`;
  }
  async validatePostResponseAsync(): Promise<{ profile: FakeProfile | null; loggedOut: boolean }> {
    return { profile: nextProfile, loggedOut: false };
  }
}

/** A validated profile whose signed assertion states the user authenticated `agoMs` ago (null = no statement). */
function profile(sub: string, agoMs: number | null): FakeProfile {
  return {
    nameID: sub,
    attributes: { email: `${sub}@x.io`, groups: ["omni-admins"], acr: "phr" },
    getAssertion: () => ({
      Assertion: { AuthnStatement: agoMs === null ? [] : [{ $: { AuthnInstant: new Date(Date.now() - agoMs).toISOString(), SessionIndex: "_s1" } }] },
    }),
  };
}

let h: Harness;
// lib/saml reads its env at module load and static imports are hoisted above the assignments at the top
// of this file — so it is imported dynamically, after the env is in place.
let setCtor: (ctor: never) => void;
before(async () => {
  setCtor = (await import("../lib/saml")).__setSamlCtorForTest as (ctor: never) => void;
  setCtor(FakeSaml as never);
  h = await startHarness();
});
after(() => { h?.close(); setCtor?.(null as never); fs.rmSync(CONFIG_DIR, { recursive: true, force: true }); });
beforeEach(() => { nextProfile = null; });

/** Fold Set-Cookie into a cookie jar (a cleared cookie is removed, like a browser). */
function absorb(jar: Map<string, string>, r: Response): void {
  const set = (r.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
  for (const c of set) {
    const kv = c.split(";")[0]!;
    const name = kv.slice(0, kv.indexOf("="));
    if (kv.endsWith("=") || /expires=Thu, 01 Jan 1970/i.test(c)) jar.delete(name); else jar.set(name, kv);
  }
}
const header = (jar: Map<string, string>): string => [...jar.values()].join("; ");

/** One request with redirects NOT followed (a 302's Set-Cookie is the thing under test), cookies from `jar`. */
function call(path: string, jar: Map<string, string> | null, opts: { method?: string; body?: unknown } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (jar && jar.size) headers["cookie"] = header(jar);
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  return fetch(`${h.base}/api${path}`, {
    method: opts.method ?? "GET", headers, redirect: "manual",
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
}

/** Complete an ACS POST as the IdP would, carrying the browser's cookies; returns the updated jar. */
async function acs(jar: Map<string, string>, p: FakeProfile): Promise<Response> {
  nextProfile = p;
  const r = await call("/auth/saml/callback", jar, { method: "POST", body: { SAMLResponse: "c2lnbmVk", RelayState: "/" } });
  absorb(jar, r);
  return r;
}
/** A step-up-gated admin action: 403 `step_up_required` without fresh step-up, 200 with it. */
const gated = (jar: Map<string, string>) => call("/ai/providers/rollback", jar, { method: "POST", body: {} });
/** The refusal code from the gated action (undefined when it succeeded) — so a test proves it was the
 *  STEP-UP gate that refused, not a missing role. */
const gateCode = async (jar: Map<string, string>): Promise<string | undefined> => ((await (await gated(jar)).json()) as { code?: string }).code;

test("real auth is on (SAML configured ⇒ not demo), and login uses a NON-forcing request", async () => {
  const r = await call("/auth/saml/login", null);
  assert.equal(r.status, 302);
  assert.match(r.headers.get("location") ?? "", /force=false/);
});

test("SAML-1: the step-up request is built by an instance constructed with forceAuthn (not a per-call flag)", async () => {
  const jar = new Map<string, string>();
  assert.equal((await acs(jar, profile("ada", 1000))).status, 302);
  const r = await call("/auth/step-up?returnTo=/settings", jar);
  assert.equal(r.status, 302);
  assert.match(r.headers.get("location") ?? "", /force=true/, "the IdP must be told to re-challenge");
  const stepUpInstance = built.find((o) => o["forceAuthn"] === true);
  assert.ok(stepUpInstance, "a forceAuthn instance was constructed");
  assert.equal(built.filter((o) => o["forceAuthn"] !== true).length >= 1, true, "ordinary login keeps its own non-forcing instance");
  // Both instances validate against the same IdP and share the replay cache settings.
  assert.equal(stepUpInstance["idpCert"], built[0]!["idpCert"]);
  assert.equal(stepUpInstance["wantAssertionsSigned"], true);
});

test("SAML-1: an IdP that answers the step-up from its EXISTING session does not grant step-up", async () => {
  const jar = new Map<string, string>();
  await acs(jar, profile("ada", 1000));                                  // signed in a moment ago
  // Age the picture: the user has been signed in at the IdP for an hour, then asks to step up.
  absorb(jar, await call("/auth/step-up?returnTo=/settings", jar));
  const back = await acs(jar, profile("ada", 60 * 60_000));              // IdP ignored ForceAuthn: AuthnInstant is an hour old
  assert.equal(back.status, 302);
  const denied = await gated(jar);
  assert.equal(denied.status, 403);
  assert.equal(((await denied.json()) as { code: string }).code, "step_up_required");
});

test("SAML-1: a response with NO AuthnStatement proves nothing, so no step-up either", async () => {
  const jar = new Map<string, string>();
  await acs(jar, profile("ada", 1000));
  absorb(jar, await call("/auth/step-up", jar));
  await acs(jar, profile("ada", null));
  assert.equal(await gateCode(jar), "step_up_required");
});

test("SAML-1: an AuthnInstant implausibly in the future is not trusted", async () => {
  const jar = new Map<string, string>();
  await acs(jar, profile("ada", 1000));
  absorb(jar, await call("/auth/step-up", jar));
  await acs(jar, profile("ada", -10 * 60_000));
  assert.equal(await gateCode(jar), "step_up_required");
});

test("a genuine re-authentication (fresh AuthnInstant, same user) grants step-up", async () => {
  const jar = new Map<string, string>();
  await acs(jar, profile("ada", 60 * 60_000));
  assert.equal(await gateCode(jar), "step_up_required", "an ordinary sign-in is not a step-up");
  absorb(jar, await call("/auth/step-up?returnTo=/settings", jar));
  const back = await acs(jar, profile("ada", 2000));
  assert.equal(back.headers.get("location"), "/settings");
  assert.equal((await gated(jar)).status, 200);
});

test("a fresh re-authentication as a DIFFERENT user never stamps step-up on the flow", async () => {
  const jar = new Map<string, string>();
  await acs(jar, profile("ada", 1000));
  absorb(jar, await call("/auth/step-up", jar));
  await acs(jar, profile("mallory", 2000));
  assert.equal(await gateCode(jar), "step_up_required");
});

test("a sign-in the IdP satisfied from an old session does not open the second-factor enrolment gate", async () => {
  // Hours-old IdP session: the gateway session is new, but nobody proved who they are just now.
  const old = new Map<string, string>();
  await acs(old, profile("ada", 3 * 60 * 60_000));
  const refused = await call("/auth/totp/enrol", old, { method: "POST" });
  assert.equal(refused.status, 403);
  const body = (await refused.json()) as { code: string; method: string };
  assert.equal(body.code, "reauth_required");
  assert.equal(body.method, "step_up");

  // The user really just authenticated at the IdP: enrolment proceeds with no extra prompt.
  const fresh = new Map<string, string>();
  await acs(fresh, profile("grace", 5000));
  assert.equal((await call("/auth/totp/enrol", fresh, { method: "POST" })).status, 200);

  // An IdP that states no authentication time is given the benefit of the doubt (as before).
  const silent = new Map<string, string>();
  await acs(silent, profile("linus", null));
  assert.equal((await call("/auth/totp/enrol", silent, { method: "POST" })).status, 200);
});
