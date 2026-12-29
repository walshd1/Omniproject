/**
 * Audit AUTHN-1 — a login-flow cookie must never be accepted as a session.
 *
 * Starting a login sets a signed, sealed flow cookie. cookie-parser's signature does not cover the
 * cookie NAME, and the flow cookie used to be sealed under the session key, so sending the same value
 * back as `omni_session` produced a signed-in session with the default role for an anonymous caller.
 * These drive the real app: the exact value the server hands out is replayed under the session name.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omni-authn1-"));
const SECRET = "a-strong-random-test-secret-3f9c1b7e5d2a4c68";
process.env["OMNI_CONFIG_DIR"] = DIR;
process.env["SESSION_SECRET"] = SECRET;
process.env["NODE_ENV"] = "production";
process.env["SECURITY_STRICT"] = "off";
process.env["PUBLIC_URL"] = "https://omni.example.test";
// A real (non-demo) OAuth2 deployment. No network is touched: the authorize URL is built locally.
process.env["OAUTH2_AUTH_URL"] = "https://idp.example.test/authorize";
process.env["OAUTH2_TOKEN_URL"] = "https://idp.example.test/token";
process.env["OAUTH2_USERINFO_URL"] = "https://idp.example.test/userinfo";
process.env["OAUTH2_CLIENT_ID"] = "cid";
process.env["OAUTH2_CLIENT_SECRET"] = "csecret";

const { startHarness } = await import("./_harness");
let h: Awaited<ReturnType<typeof startHarness>>;
before(async () => { h = await startHarness(); });
after(() => { h.close(); fs.rmSync(DIR, { recursive: true, force: true }); });

const setCookies = (r: Response): string[] => (r.headers as unknown as { getSetCookie(): string[] }).getSetCookie();
const valueOf = (cookies: string[], name: string): string | undefined =>
  cookies.find((c) => c.startsWith(name + "="))?.split(";")[0]?.slice(name.length + 1);
/** Sign `value` exactly as cookie-parser does, so a test can present an arbitrary SIGNED cookie. */
const signed = (value: string): string =>
  encodeURIComponent("s:" + value + "." + crypto.createHmac("sha256", SECRET).update(value).digest("base64").replace(/=+$/, ""));

async function assertNotASession(cookie: string, what: string): Promise<void> {
  const me = await (await h.req("/auth/me", { cookie })).json() as { authenticated?: boolean };
  assert.notEqual(me.authenticated, true, `${what}: /auth/me must not report a signed-in session`);
  assert.equal((await h.req("/projects", { cookie })).status, 401, `${what}: a protected route must refuse`);
  const reissued = setCookies(await h.req("/auth/me", { cookie })).some((c) => /^omni_session=[^;]+/.test(c) && !/Max-Age=0|Expires=Thu, 01 Jan 1970/.test(c));
  assert.equal(reissued, false, `${what}: the server must not re-issue it as a real session cookie`);
}

test("the OAuth2 login flow cookie, renamed to omni_session, is not a session", async () => {
  const start = await fetch(`${h.base}/api/auth/oauth2/login`, { redirect: "manual" });
  assert.equal(start.status, 302);
  const value = valueOf(setCookies(start), "omni_oauth2_flow");
  assert.ok(value, "the login start must set the flow cookie");
  await assertNotASession(`omni_session=${value}`, "oauth2 flow cookie");
});

test("a signed cookie that names no principal is not a session, sealed or plaintext", async () => {
  const { seal } = await import("../lib/session-crypto");
  for (const [what, payload] of [
    ["flow-shaped", { state: "s", verifier: "v", returnTo: "/" }],
    ["empty sub", { sub: "", roles: ["omni-admins"] }],
    ["non-string sub", { sub: { $ne: null }, roles: ["omni-admins"] }],
    ["array", [{ sub: "admin" }]],
    ["roles only", { roles: ["omni-admins"], iat: Date.now(), seen: Date.now() }],
  ] as const) {
    await assertNotASession(`omni_session=${signed(seal(JSON.stringify(payload)))}`, `sealed ${what}`);
    await assertNotASession(`omni_session=${signed(JSON.stringify(payload))}`, `plaintext ${what}`);
  }
});

test("control: a genuine session is still accepted", async () => {
  const { seal } = await import("../lib/session-crypto");
  const cookie = `omni_session=${signed(seal(JSON.stringify({ sub: "u-1", name: "Real User", roles: ["omni-members"] })))}`;
  const me = await (await h.req("/auth/me", { cookie })).json() as { authenticated?: boolean; user?: { sub?: string } };
  assert.equal(me.authenticated, true);
  assert.equal(me.user?.sub, "u-1");
});
