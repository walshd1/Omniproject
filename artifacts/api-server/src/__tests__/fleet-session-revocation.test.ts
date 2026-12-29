/**
 * Security audit AUTHN-8 — a per-session revoke (logout, "sign out this device") must reach every replica.
 *
 * It used to be reconciled from the shared store only on a replica's FIRST sight of a session, and only as
 * a fire-and-forget read: the first request there was served, a failed read was never retried, and a
 * replica that already knew the session never asked again — so a cookie signed out on one replica kept
 * working on the others until it expired.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-revoke-"));
process.env["OMNI_CONFIG_DIR"] = DIR;
process.env["SESSION_SECRET"] = "a-strong-random-production-secret-3f9c1b7e5d2a4c68";
process.env["CSRF_DISABLED"] = "true";
process.env["RATE_LIMIT_DISABLED"] = "true";
process.env["SECURITY_STRICT"] = "off";
process.env["REDIS_URL"] = "redis://redis.invalid:6379"; // a declared fleet
process.env["SESSION_REVOKE_RECHECK_SECONDS"] = "1";

const { startHarness } = await import("./_harness");
const { FakeRedis } = await import("./fake-redis");
const shared = await import("../lib/shared-state");
const registry = await import("../lib/session-registry");

// The fleet's shared store, with two switches a test can flip for the revoke-marker reads only.
const redis = new FakeRedis();
const realGet = redis.get.bind(redis);
let markerReads: "ok" | "fail" | "hidden" = "ok";
redis.get = async (k: string) => {
  if (k.includes("sess:revoked:")) {
    if (markerReads === "fail") throw new Error("redis: connection reset");
    if (markerReads === "hidden") return null;
  }
  return realGet(k);
};

let h: Awaited<ReturnType<typeof startHarness>>;
before(async () => { shared.__setRedisKvForTest(redis); h = await startHarness(); });
after(() => { h?.close(); fs.rmSync(DIR, { recursive: true, force: true }); });

const PASSWORD = "correct horse battery staple 1!";
const jar = (r: Response): string => {
  const m = new Map<string, string>();
  for (const c of r.headers.getSetCookie()) { const kv = c.split(";")[0]!; m.set(kv.slice(0, kv.indexOf("=")), kv); }
  return [...m.values()].join("; ");
};
const me = async (cookie: string) => (await (await h.req("/auth/me", { cookie })).json()) as { authenticated?: boolean; user?: { sub?: string } };
const authed = async (cookie: string): Promise<boolean> => (await me(cookie)).authenticated === true;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const markers = async (): Promise<number> => (await shared.sharedKv.list("sess:revoked:")).length;

test("a session signed out on one replica is refused on another — on its FIRST request there", async () => {
  const cookie = jar(await h.req("/auth/local/bootstrap", { method: "POST", body: { userName: "root", password: PASSWORD } }));
  assert.equal(await authed(cookie), true);
  assert.equal((await h.req("/auth/logout", { method: "POST", cookie })).status, 200);
  await sleep(30);
  assert.equal(await markers(), 1, "the revoke marker is in the shared store");
  registry.__resetSessionRegistry(); // == another replica: same shared store, no local knowledge of the session
  assert.equal(await authed(cookie), false, "the copied cookie is refused on the very first request");
});

test("a replica that ALREADY knows a session learns of a revoke made elsewhere, and a failed check is retried", async () => {
  registry.__resetSessionRegistry();
  const cookie = jar(await h.req("/auth/local", { method: "POST", body: { userName: "root", password: PASSWORD } }));
  const sub = (await me(cookie)).user!.sub!;
  const before = await markers();

  // "Another replica" revokes the session: publish the shared marker, then put THIS replica back to
  // "knows the session as live, and has a fresh answer from the fleet saying so".
  const [session] = registry.listUserSessions(sub, Date.now());
  assert.equal(registry.revokeSession(sub, session!.id), true);
  await sleep(30);
  assert.equal(await markers(), before + 1);
  registry.__resetSessionRegistry();
  markerReads = "hidden";
  assert.equal(await authed(cookie), true, "this replica sees the session as live");
  markerReads = "ok";

  assert.equal(await authed(cookie), true, "inside the re-check window its last answer still stands");
  await sleep(1100);
  markerReads = "fail";
  assert.equal(await authed(cookie), true, "a failed re-check proves nothing either way…");
  markerReads = "ok";
  assert.equal(await authed(cookie), false, "…and is retried at once: the revoke lands as soon as the store answers");
  assert.equal(await authed(cookie), false, "and stays landed");
});
