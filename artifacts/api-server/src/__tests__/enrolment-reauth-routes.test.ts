// Sealed 2FA store for this process — set BEFORE the app (and its lazy env reads) boot.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "enrolment-reauth-"));
process.env["OMNI_CONFIG_DIR"] = CONFIG_DIR;
process.env["TOTP_FILE"] = path.join(CONFIG_DIR, "totp.sealed");
process.env["TOTP_SECRET"] = "test-totp-root-secret-not-real";
process.env["SESSION_SECRET"] ??= "integration-harness-secret-for-tests-only";
process.env["CSRF_DISABLED"] = "true";
process.env["WEBAUTHN_RP_ID"] = "localhost";
process.env["WEBAUTHN_ORIGIN"] = "https://localhost";

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startHarness, cookie, type Harness } from "./_harness";
import { SoftAuthenticator, enrolPasskey } from "./_webauthn";

/**
 * Security audit H1 — second-factor ENROLMENT over the REAL app, with real (non-demo) auth.
 *
 * The hole: a session cookie alone used to be enough to enrol an arbitrary passkey (or TOTP secret) and then
 * step up with it, self-minting strong auth. These tests pin the two fixes:
 *   (b) enrolment demands a FRESH proof of identity — the login itself, a step-up, or a password re-check;
 *   (a) passkey enrolment is a server-verified WebAuthn registration ceremony — the server issues the
 *       challenge and stores the key IT extracted, never one the client asserts.
 * Deployment shape: an IdP-less instance whose first admin is bootstrapped, which turns demo auth OFF.
 */
let h: Harness;
before(async () => { h = await startHarness(); });
after(() => { h?.close(); fs.rmSync(CONFIG_DIR, { recursive: true, force: true }); });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (r: Response): Promise<any> => r.json();
/** Fold Set-Cookie into a cookie header for the next request (last value per name wins, like a browser). */
function cookiesFrom(r: Response): string {
  const set = (r.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
  const byName = new Map<string, string>();
  for (const c of set) { const kv = c.split(";")[0]!; byName.set(kv.slice(0, kv.indexOf("=")), kv); }
  return [...byName.values()].join("; ");
}

/** Test cleanup between cases (the store primitive directly — the revoke ROUTE needs PMO strong auth). */
const clearPasskeys = async (): Promise<void> => (await import("../lib/passkey")).revokeCredentials(adminId);

const PASSWORD = "first-admin-pw!";
let adminId = "";
let freshLogin = "";
/** The SAME account's session as an attacker holds it: a valid cookie, but no recent proof of identity. */
const stolen = (extra: Record<string, unknown> = {}): string =>
  cookie({ sub: adminId, name: "root", roles: ["omni-admins"], accessToken: "local", amr: ["pwd"], local: true, authAt: Date.now() - 60 * 60_000, ...extra });

test("bootstrap the first admin — real auth is now on (demo off)", async () => {
  const r = await h.req("/auth/local/bootstrap", { method: "POST", body: { userName: "root", password: PASSWORD } });
  assert.equal(r.status, 201);
  adminId = (await json(r)).user.id;
  freshLogin = cookiesFrom(r);
  assert.equal((await json(await h.req("/auth/me"))).needsFirstAdmin, false);
});

test("a just-signed-in user enrols their first passkey with no extra prompt (the bootstrap path stays open)", async () => {
  const auth = new SoftAuthenticator();
  const r = await enrolPasskey(h.req, freshLogin, auth);
  assert.equal(r.status, 201);
  const body = await json(r);
  assert.equal(body.credentialId, auth.credentialId);
  assert.equal(body.attested, false, "an attestation-less registration is never reported as hardware-attested");
  await clearPasskeys();
});

test("H1: a held session with no fresh proof of identity cannot enrol a passkey", async () => {
  const attacker = new SoftAuthenticator();
  const opts = await h.req("/approvals/passkey/options", { method: "POST", cookie: stolen(), body: {} });
  assert.equal(opts.status, 403);
  const denial = await json(opts);
  assert.equal(denial.code, "reauth_required");
  assert.equal(denial.method, "password", "a local session is told to re-enter its password");
  // Skipping straight to the finishing step is refused by the same gate (and there is no challenge anyway).
  const fin = await h.req("/approvals/passkey", { method: "POST", cookie: stolen(), body: attacker.register("made-up-challenge") });
  assert.equal(fin.status, 403);
  assert.equal((await json(fin)).code, "reauth_required");
  // Nothing was enrolled, so there is nothing to step up with.
  assert.deepEqual((await json(await h.req("/approvals/passkey", { cookie: stolen() }))).credentials, []);
  assert.equal((await h.req("/auth/passkey/step-up/challenge", { method: "POST", cookie: stolen() })).status, 409);
});

test("H1: the same held session cannot enrol a TOTP authenticator either", async () => {
  const r = await h.req("/auth/totp/enrol", { method: "POST", cookie: stolen() });
  assert.equal(r.status, 403);
  assert.equal((await json(r)).code, "reauth_required");
  assert.equal((await json(await h.req("/auth/totp/status", { cookie: stolen() }))).pending, false, "no pending enrolment was minted");
});

test("a non-local (IdP) session is pointed at the provider step-up, not a password prompt", async () => {
  const idp = cookie({ sub: "idp-user", name: "I", email: "i@x.io", roles: ["omni-admins"], accessToken: "tok", authAt: Date.now() - 60 * 60_000 });
  const r = await h.req("/approvals/passkey/options", { method: "POST", cookie: idp, body: {} });
  assert.equal(r.status, 403);
  assert.equal((await json(r)).method, "step_up");
});

test("an impossible-travel flag voids the fresh-login allowance", async () => {
  const flagged = stolen({ authAt: Date.now(), impossibleTravelAt: Date.now() - 1000 });
  assert.equal((await h.req("/approvals/passkey/options", { method: "POST", cookie: flagged, body: {} })).status, 403);
});

test("a legacy cookie with no authentication timestamp counts as stale", async () => {
  const legacy = cookie({ sub: adminId, name: "root", roles: ["omni-admins"], accessToken: "local", amr: ["pwd"], local: true });
  assert.equal((await h.req("/approvals/passkey/options", { method: "POST", cookie: legacy, body: {} })).status, 403);
});

test("the password re-check opens enrolment — and ONLY enrolment", async () => {
  // Wrong password: refused, nothing stamped.
  const bad = await h.req("/auth/local/reauth", { method: "POST", cookie: stolen(), body: { password: "not-the-password" } });
  assert.equal(bad.status, 401);
  // A non-local session has no password to check here.
  const idp = cookie({ sub: "idp-user", roles: ["omni-admins"], accessToken: "tok" });
  assert.equal((await h.req("/auth/local/reauth", { method: "POST", cookie: idp, body: { password: PASSWORD } })).status, 404);
  assert.equal((await h.req("/auth/local/reauth", { method: "POST", body: { password: PASSWORD } })).status, 401);

  // Right password: the re-issued session may now enrol.
  const ok = await h.req("/auth/local/reauth", { method: "POST", cookie: stolen(), body: { password: PASSWORD } });
  assert.equal(ok.status, 200);
  const reauthed = cookiesFrom(ok);
  const auth = new SoftAuthenticator();
  const enrolled = await enrolPasskey(h.req, reauthed, auth);
  assert.equal(enrolled.status, 201);
  // The account now HAS a factor, so the password re-check alone no longer adds another (audit AUTHN-2)…
  const refused = await h.req("/auth/totp/enrol", { method: "POST", cookie: reauthed });
  assert.equal(refused.status, 403);
  assert.equal((await json(refused)).code, "factor_required");
  // …while the session that just proved the new passkey may.
  const totp = await h.req("/auth/totp/enrol", { method: "POST", cookie: cookiesFrom(enrolled) });
  assert.equal(totp.status, 200);

  // …but a password re-check is NOT a step-up and NOT strong auth: it confers no extra authority.
  const me = await json(await h.req("/auth/me", { cookie: reauthed }));
  assert.equal(me.strongAuth, false);
  await clearPasskeys();
});

test("the registration ceremony is verified: forged or replayed responses are refused and nothing is stored", async () => {
  const session = cookiesFrom(await h.req("/auth/local", { method: "POST", body: { userName: "root", password: PASSWORD } }));
  const challengeFor = async (): Promise<string> =>
    (await json(await h.req("/approvals/passkey/options", { method: "POST", cookie: session, body: {} }))).options.challenge;
  const finish = (body: unknown) => h.req("/approvals/passkey", { method: "POST", cookie: session, body });
  const auth = new SoftAuthenticator();

  // The pre-fix request shape — a client-asserted public key — is no longer accepted at all.
  assert.equal((await finish({ credentialId: "cred-x", publicKeySpki: auth.publicKeySpki })).status, 400);
  // A challenge the server never issued.
  await challengeFor();
  assert.equal((await finish(auth.register("not-the-issued-challenge"))).status, 403);
  // The wrong origin (a phishing page relaying the ceremony).
  assert.equal((await finish(auth.register(await challengeFor(), { origin: "https://evil.example" }))).status, 403);
  // The wrong relying party.
  assert.equal((await finish(auth.register(await challengeFor(), { rpId: "evil.example" }))).status, 403);
  // An assertion ceremony's clientData replayed as a registration.
  assert.equal((await finish(auth.register(await challengeFor(), { type: "webauthn.get" }))).status, 403);
  // No user verification (presence only).
  assert.equal((await finish(auth.register(await challengeFor(), { flags: 0x41 }))).status, 403);
  assert.deepEqual((await json(await h.req("/approvals/passkey", { cookie: session }))).credentials, [], "no forged attempt stored a key");

  // A genuine response is accepted once; replaying it finds its challenge already spent.
  const genuine = auth.register(await challengeFor());
  const accepted = await finish(genuine);
  assert.equal(accepted.status, 201);
  assert.equal((await finish(genuine)).status, 403);
  const creds = (await json(await h.req("/approvals/passkey", { cookie: session }))).credentials;
  assert.deepEqual(creds.map((c: { credentialId: string }) => c.credentialId), [auth.credentialId]);

  // A challenge is bound to the account it was issued for: another user can't finish with it.
  const other = cookie({ sub: "someone-else", roles: ["omni-members"], accessToken: "tok", authAt: Date.now() });
  // (The account now has a factor, so its next challenge is issued to the session that proved the new key.)
  const mine: string = (await json(await h.req("/approvals/passkey/options", { method: "POST", cookie: cookiesFrom(accepted), body: {} }))).options.challenge;
  assert.equal((await h.req("/approvals/passkey", { method: "POST", cookie: other, body: new SoftAuthenticator().register(mine) })).status, 403);
});
