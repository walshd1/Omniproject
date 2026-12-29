/**
 * Security audit AUTHN-4 — a per-ACCOUNT ceiling on failed credential checks.
 * The login limiter is keyed by client address, so guesses against one account from many addresses were
 * never slowed. Here the per-address limiter is set far out of reach and every guess comes from a
 * different address: only the per-account ceiling can stop them.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "acct-throttle-"));
process.env["OMNI_CONFIG_DIR"] = DIR;
process.env["SESSION_SECRET"] ??= "integration-harness-secret-for-tests-only";
process.env["CSRF_DISABLED"] = "true";
process.env["RATE_LIMIT_DISABLED"] = "false";
process.env["AUTH_RATE_LIMIT_MAX"] = "100000";
process.env["AUTH_ACCOUNT_FAIL_MAX"] = "4";
process.env["TRUST_PROXY"] = "1";

const PASSWORD = "correct horse battery staple 1!";
const { startHarness } = await import("./_harness");
const { clearAuthFailures } = await import("../lib/account-throttle");
let h: Awaited<ReturnType<typeof startHarness>>;
before(async () => {
  h = await startHarness();
  await h.req("/auth/local/bootstrap", { method: "POST", body: { userName: "root", password: PASSWORD }, headers: { "x-forwarded-for": "198.51.100.7" } });
});
after(() => { h?.close(); fs.rmSync(DIR, { recursive: true, force: true }); });

let n = 0;
const login = (userName: string, password: string) =>
  h.req("/auth/local", { method: "POST", body: { userName, password }, headers: { "x-forwarded-for": `203.0.113.${(n++ % 250) + 1}` } });

test("guesses against one account from many addresses stop at the ceiling — even the right password is then refused", async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 7; i++) statuses.push((await login("root", `guess-${i}`)).status);
  assert.deepEqual(statuses, [401, 401, 401, 401, 429, 429, 429]);
  const right = await login("ROOT ", PASSWORD); // case and padding do not make it a different account
  assert.equal(right.status, 429);
  assert.equal(((await right.json()) as { code?: string }).code, "account_throttled");
  assert.equal(right.headers.get("retry-after"), "900");
});

test("another account is unaffected, and an unknown username is throttled exactly like a real one", async () => {
  const ghost: number[] = [];
  for (let i = 0; i < 6; i++) ghost.push((await login("nobody-here", `guess-${i}`)).status);
  assert.deepEqual(ghost, [401, 401, 401, 401, 429, 429], "no difference that would reveal whether the name exists");
});

test("a successful sign-in clears the count", async () => {
  await clearAuthFailures("password", "root");
  for (let i = 0; i < 3; i++) assert.equal((await login("root", "wrong")).status, 401);
  assert.equal((await login("root", PASSWORD)).status, 200);
  for (let i = 0; i < 3; i++) assert.equal((await login("root", "wrong")).status, 401, "the earlier failures no longer count");
  assert.equal((await login("root", PASSWORD)).status, 200);
});

test("recovery-code guesses on a signed-in session are capped per account as well", async () => {
  await clearAuthFailures("password", "root");
  const signedIn = await login("root", PASSWORD);
  const cookie = (signedIn.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
  const statuses: number[] = [];
  for (let i = 0; i < 6; i++) {
    statuses.push((await h.req("/auth/recovery/verify", { method: "POST", cookie, body: { recoveryCode: `aaaa-bbbb-cccc-${1000 + i}` }, headers: { "x-forwarded-for": `192.0.2.${i + 1}` } })).status);
  }
  assert.deepEqual(statuses, [401, 401, 401, 401, 429, 429]);
});
