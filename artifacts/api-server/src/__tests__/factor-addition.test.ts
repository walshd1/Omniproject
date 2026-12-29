/**
 * Security audit AUTHN-2 — once an account has a second factor, a PASSWORD ALONE cannot add another.
 *
 * Before: signing in with the password counted as the fresh proof for enrolment, so a password holder
 * enrolled their own passkey on an account already protected by a passkey + authenticator, stepped up with
 * it, and held strong authentication. Now adding a factor needs proof of a factor the account already has —
 * or a single-use recovery code, the path for someone who has lost their only factor.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "factor-add-"));
process.env["OMNI_CONFIG_DIR"] = DIR;
process.env["TOTP_FILE"] = path.join(DIR, "totp.sealed");
process.env["TOTP_SECRET"] = "test-totp-root-secret";
process.env["SESSION_SECRET"] ??= "integration-harness-secret-for-tests-only";
process.env["CSRF_DISABLED"] = "true";
process.env["RATE_LIMIT_DISABLED"] = "true";
process.env["WEBAUTHN_RP_ID"] = "localhost";
process.env["WEBAUTHN_ORIGIN"] = "https://localhost";
process.env["LOCAL_ADMIN_REQUIRE_PASSKEY"] = "true";

const { startHarness } = await import("./_harness");
const { SoftAuthenticator, enrolPasskey } = await import("./_webauthn");
const { totpCode } = await import("../lib/totp");

type Json = Record<string, unknown>;
let h: Awaited<ReturnType<typeof startHarness>>;
const PASSWORD = "correct horse battery staple 1!";
/** The cookie jar after a response (last Set-Cookie per name wins), merged over `prev`. */
function jar(r: Response, prev = ""): string {
  const m = new Map<string, string>();
  for (const kv of prev.split("; ").filter(Boolean)) m.set(kv.slice(0, kv.indexOf("=")), kv);
  for (const c of r.headers.getSetCookie()) { const kv = c.split(";")[0]!; m.set(kv.slice(0, kv.indexOf("=")), kv); }
  return [...m.values()].join("; ");
}
const login = async (): Promise<string> => jar(await h.req("/auth/local", { method: "POST", body: { userName: "root", password: PASSWORD } }));

let ownerKey: InstanceType<typeof SoftAuthenticator>;
let recoveryCodes: string[] = [];

before(async () => {
  h = await startHarness();
  let owner = jar(await h.req("/auth/local/bootstrap", { method: "POST", body: { userName: "root", password: PASSWORD } }));
  ownerKey = new SoftAuthenticator();
  // The FIRST factor is enrolled on the strength of the sign-in alone, and comes with recovery codes — once.
  const first = await enrolPasskey(h.req, owner, ownerKey);
  assert.equal(first.status, 201);
  recoveryCodes = ((await first.clone().json()) as { recoveryCodes?: string[] }).recoveryCodes ?? [];
  owner = jar(first, owner);
  assert.equal(recoveryCodes.length, 10, "the first factor returns the recovery codes");
  // Having just proved the new key, the owner can go straight on to add an authenticator app.
  const en = (await (await h.req("/auth/totp/enrol", { method: "POST", cookie: owner })).json()) as { secret: string };
  const conf = await h.req("/auth/totp/confirm", { method: "POST", cookie: owner, body: { code: totpCode(en.secret, Math.floor(Date.now() / 1000)) } });
  assert.equal(conf.status, 200);
});
after(() => { h?.close(); fs.rmSync(DIR, { recursive: true, force: true }); });

test("a password-only session cannot add a passkey to an account that already has a factor", async () => {
  const atk = await login();
  const evil = new SoftAuthenticator();
  const enr = await enrolPasskey(h.req, atk, evil);
  assert.equal(enr.status, 403);
  assert.equal(((await enr.json()) as Json)["code"], "factor_required");
  // …so there is no attacker-held key to step up with, and the session stays weak.
  const ch = (await (await h.req("/auth/passkey/step-up/challenge", { method: "POST", cookie: atk })).json()) as { challenge: string; credentialIds: string[] };
  assert.equal(ch.credentialIds.length, 1, "only the owner's key is registered");
  const su = await h.req("/auth/passkey/step-up", { method: "POST", cookie: atk, body: { ...evil.assert(ch.challenge), challenge: ch.challenge } });
  assert.notEqual(su.status, 200);
  const me = (await (await h.req("/auth/me", { cookie: atk })).json()) as Json;
  assert.notEqual(me["strongAuth"], true);
  // Nor can it mint itself recovery codes.
  assert.equal((await h.req("/auth/recovery/regenerate", { method: "POST", cookie: atk })).status, 403);
});

test("a later passkey does not re-issue recovery codes, and needs an existing factor first", async () => {
  let owner = await login();
  const second = new SoftAuthenticator();
  assert.equal((await enrolPasskey(h.req, owner, second)).status, 403, "password alone: refused, even for the owner");
  const ch = (await (await h.req("/auth/passkey/step-up/challenge", { method: "POST", cookie: owner })).json()) as { challenge: string };
  const su = await h.req("/auth/passkey/step-up", { method: "POST", cookie: owner, body: { ...ownerKey.assert(ch.challenge), challenge: ch.challenge } });
  assert.equal(su.status, 200);
  owner = jar(su, owner);
  const enr = await enrolPasskey(h.req, owner, second);
  assert.equal(enr.status, 201, "after proving the existing passkey it works");
  assert.equal(((await enr.json()) as Json)["recoveryCodes"], undefined, "the codes are shown once, with the first factor only");
});

test("recovery path: a single-use code lets the owner enrol a replacement, and cannot be used twice", async () => {
  let s = await login();
  const status = (await (await h.req("/auth/recovery/status", { cookie: s })).json()) as { hasFactor: boolean; remaining: number };
  assert.equal(status.hasFactor, true);
  assert.equal(status.remaining, 20, "ten with the passkey, ten with the authenticator app");

  assert.equal((await h.req("/auth/recovery/verify", { method: "POST", cookie: s, body: { recoveryCode: "aaaa-bbbb-cccc-dddd" } })).status, 401);
  const ok = await h.req("/auth/recovery/verify", { method: "POST", cookie: s, body: { recoveryCode: recoveryCodes[0] } });
  assert.equal(ok.status, 200);
  assert.equal(((await ok.clone().json()) as { remaining: number }).remaining, 19);
  s = jar(ok, s);

  // A recovery code proves a factor for ENROLMENT only: it is not a step-up and not strong authentication.
  const me = (await (await h.req("/auth/me", { cookie: s })).json()) as Json;
  assert.notEqual(me["strongAuth"], true);

  const replacement = new SoftAuthenticator();
  assert.equal((await enrolPasskey(h.req, s, replacement)).status, 201, "the replacement passkey enrols");

  // Spent: the same code is refused from a fresh session.
  const again = await login();
  assert.equal((await h.req("/auth/recovery/verify", { method: "POST", cookie: again, body: { recoveryCode: recoveryCodes[0] } })).status, 401);
});

test("regenerating the codes needs a factor proof, replaces the old set, and shows the new one once", async () => {
  let s = await login();
  const ok = await h.req("/auth/recovery/verify", { method: "POST", cookie: s, body: { recoveryCode: recoveryCodes[1] } });
  s = jar(ok, s);
  const regen = await h.req("/auth/recovery/regenerate", { method: "POST", cookie: s });
  assert.equal(regen.status, 200);
  const fresh = ((await regen.json()) as { recoveryCodes: string[] }).recoveryCodes;
  assert.equal(fresh.length, 10);
  const other = await login();
  assert.equal((await h.req("/auth/recovery/verify", { method: "POST", cookie: other, body: { recoveryCode: recoveryCodes[2] } })).status, 401, "the old set is gone");
  assert.equal((await h.req("/auth/recovery/verify", { method: "POST", cookie: other, body: { recoveryCode: fresh[0] } })).status, 200);
});
