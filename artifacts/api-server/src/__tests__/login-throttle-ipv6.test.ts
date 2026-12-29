/**
 * Security audit AUTHN-4 — the login throttle keys an IPv6 client on its /64, not the full address.
 * One IPv6 customer holds 2^64 addresses; keyed on the full address, rotating the low bits gave an
 * attacker a fresh bucket for every guess.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "throttle-v6-"));
process.env["OMNI_CONFIG_DIR"] = DIR;
process.env["SESSION_SECRET"] ??= "integration-harness-secret-for-tests-only";
process.env["CSRF_DISABLED"] = "true";
process.env["RATE_LIMIT_DISABLED"] = "false";
process.env["AUTH_RATE_LIMIT_MAX"] = "5";
process.env["TRUST_PROXY"] = "1";

const { startHarness } = await import("./_harness");
let h: Awaited<ReturnType<typeof startHarness>>;
before(async () => {
  h = await startHarness();
  await h.req("/auth/local/bootstrap", { method: "POST", body: { userName: "root", password: "correct horse battery staple 1!" }, headers: { "x-forwarded-for": "198.51.100.7" } });
});
after(() => { h?.close(); fs.rmSync(DIR, { recursive: true, force: true }); });

const guess = async (ip: string, i: number): Promise<number> =>
  (await h.req("/auth/local", { method: "POST", body: { userName: "root", password: `guess-${i}` }, headers: { "x-forwarded-for": ip } })).status;

test("rotating addresses inside one IPv6 /64 shares one bucket; another /64 has its own", async () => {
  const sameSubnet: number[] = [];
  for (let i = 0; i < 12; i++) sameSubnet.push(await guess(`2001:db8:1:2::${(i + 1).toString(16)}`, i));
  assert.equal(sameSubnet.filter((s) => s === 401).length, 5, "only the limit's worth of guesses were evaluated");
  assert.equal(sameSubnet.filter((s) => s === 429).length, 7, "the rest were throttled despite a new address each time");
  assert.equal(await guess("2001:db8:1:3::1", 99), 401, "a different /64 is a different client");
});
