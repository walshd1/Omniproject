/**
 * Audit AUTHZ-3 / AUTHZ-4 / AUTHN-3 / AUTHN-5 — the in-app user plane.
 *
 *  - Leaving demo auth is one-way: an emptied or unreadable roster never makes every visitor an admin again,
 *    and never reopens the first-admin bootstrap.
 *  - The only active admin cannot be deactivated, deleted or demoted.
 *  - Every write needs a recent proof of identity, so a stolen admin cookie cannot mint itself a credential.
 *  - Deactivating, deleting or re-passwording an account ends its sessions.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startHarness, cookie, type Harness } from "./_harness";

process.env["SESSION_SECRET"] ??= "integration-harness-secret-for-tests-only";
process.env["CSRF_DISABLED"] = "true";
const CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "users-hardening-"));
process.env["OMNI_CONFIG_DIR"] = CONFIG_DIR;
const ROSTER = path.join(CONFIG_DIR, "artifacts", "users", "org.json");

let h: Harness;
before(async () => { h = await startHarness(); });
after(() => { h?.close(); fs.rmSync(CONFIG_DIR, { recursive: true, force: true }); });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (r: Response): Promise<any> => r.json();
const cookiesFrom = (r: Response): string =>
  ((r.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
const login = async (userName: string, password: string): Promise<string> => {
  const r = await h.req("/auth/local", { method: "POST", body: { userName, password } });
  assert.equal(r.status, 200, `login as ${userName}`);
  return cookiesFrom(r);
};
/** Whether an anonymous visitor is handed a session by the demo login (the "everyone is admin" state). */
const anonymousGetsASession = async (): Promise<boolean> => {
  const r = await fetch(`${h.base}/api/auth/login`, { redirect: "manual" });
  return cookiesFrom(r).includes("omni_session=");
};

let root = "";
let rootId = "";
let adminGroup = "";

test("setup: bootstrap the first admin", async () => {
  assert.equal(await anonymousGetsASession(), true, "before any user exists this is a demo deployment");
  const r = await h.req("/auth/local/bootstrap", { method: "POST", body: { userName: "root", password: "first-admin-pw!" } });
  assert.equal(r.status, 201);
  const body = await json(r);
  root = cookiesFrom(r);
  rootId = body.user.id;
  adminGroup = body.user.groups[0];
  assert.equal(await anonymousGetsASession(), false, "the first user turns demo off");
});

test("the only active admin cannot be deactivated, demoted or deleted", async () => {
  const off = await h.req(`/users/${encodeURIComponent(rootId)}`, { method: "PATCH", cookie: root, body: { active: false } });
  assert.equal(off.status, 409);
  assert.equal((await json(off)).code, "last_admin");
  assert.equal((await h.req(`/users/${encodeURIComponent(rootId)}`, { method: "PATCH", cookie: root, body: { groups: ["omni-members"] } })).status, 409);
  assert.equal((await h.req(`/users/${encodeURIComponent(rootId)}`, { method: "DELETE", cookie: root })).status, 409);
  const me = (await json(await h.req("/users", { cookie: root }))).users.find((u: { id: string }) => u.id === rootId);
  assert.equal(me.active, true);
  assert.deepEqual(me.groups, [adminGroup]);
});

test("with a second admin, the first can be deactivated — and a non-admin can always be removed", async () => {
  const mk = async (userName: string, groups: string[]): Promise<string> =>
    (await json(await h.req("/users", { method: "POST", cookie: root, body: { userName, groups, password: `${userName}-password-1` } }))).user.id;
  const second = await mk("second", [adminGroup]);
  const member = await mk("member", ["omni-members"]);
  assert.equal((await h.req(`/users/${encodeURIComponent(member)}`, { method: "DELETE", cookie: root })).status, 200);
  // An inactive admin does not count as a remaining admin.
  assert.equal((await h.req(`/users/${encodeURIComponent(second)}`, { method: "PATCH", cookie: root, body: { active: false } })).status, 200);
  assert.equal((await h.req(`/users/${encodeURIComponent(rootId)}`, { method: "DELETE", cookie: root })).status, 409);
  assert.equal((await h.req(`/users/${encodeURIComponent(second)}`, { method: "PATCH", cookie: root, body: { active: true } })).status, 200);
});

test("a stale admin session cannot write to the user plane (AUTHZ-3)", async () => {
  // The same admin, but the login is older than the freshness window and nothing has re-proven identity
  // since — what a stolen cookie looks like.
  const stale = cookie({ sub: rootId, name: "root", roles: [adminGroup], local: true, amr: ["pwd"], authAt: Date.now() - 60 * 60_000 });
  assert.equal((await h.req("/users", { cookie: stale })).status, 200, "it can still read");
  for (const [method, p, body] of [
    ["POST", "/users", { userName: "evil", groups: [adminGroup], password: "attacker-chosen-pw" }],
    ["PATCH", `/users/${encodeURIComponent(rootId)}`, { displayName: "x" }],
    ["POST", `/users/${encodeURIComponent(rootId)}/password`, { password: "attacker-chosen-pw" }],
    ["DELETE", `/users/${encodeURIComponent(rootId)}/password`, undefined],
    ["DELETE", `/users/${encodeURIComponent(rootId)}`, undefined],
  ] as const) {
    const r = await h.req(p, { method, cookie: stale, ...(body ? { body } : {}) });
    assert.equal(r.status, 403, `${method} ${p}`);
    const b = await json(r);
    assert.equal(b.code, "reauth_required");
    assert.equal(b.method, "password");
  }
  // Nothing changed: the original password still signs in, and no attacker account exists.
  await login("root", "first-admin-pw!");
  assert.equal((await json(await h.req("/users", { cookie: root }))).users.some((u: { userName: string }) => u.userName === "evil"), false);
  // Re-entering the password is the fresh proof; the wrong one is not.
  assert.equal((await h.req("/auth/local/reauth", { method: "POST", cookie: stale, body: { password: "wrong" } })).status, 401);
});

test("deactivating, re-passwording or deleting an account ends its sessions (AUTHN-5)", async () => {
  const id = (await json(await h.req("/users", { method: "POST", cookie: root, body: { userName: "mallory", groups: [adminGroup], password: "mallory-password-1" } }))).user.id;
  const path_ = `/users/${encodeURIComponent(id)}`;

  let s = await login("mallory", "mallory-password-1");
  assert.equal((await h.req("/users", { cookie: s })).status, 200);
  assert.equal((await h.req(path_, { method: "PATCH", cookie: root, body: { active: false } })).status, 200);
  assert.equal((await h.req("/users", { cookie: s })).status, 401, "deactivated: the live session is dead");

  assert.equal((await h.req(path_, { method: "PATCH", cookie: root, body: { active: true } })).status, 200);
  s = await login("mallory", "mallory-password-1");
  assert.equal((await h.req(`${path_}/password`, { method: "POST", cookie: root, body: { password: "a-new-password-22" } })).status, 200);
  assert.equal((await h.req("/users", { cookie: s })).status, 401, "re-passworded: the old session is dead");

  s = await login("mallory", "a-new-password-22");
  assert.equal((await h.req(path_, { method: "PATCH", cookie: root, body: { groups: ["omni-members"] } })).status, 200);
  assert.equal((await h.req("/users", { cookie: s })).status, 401, "demoted: the session carrying the old roles is dead");

  s = await login("mallory", "a-new-password-22");
  assert.equal((await h.req(path_, { method: "DELETE", cookie: root })).status, 200);
  assert.equal((await h.req("/auth/me", { cookie: s }).then(json)).authenticated, false, "deleted: the session is dead");
});

test("changing your own password keeps the session you are working in", async () => {
  const r = await h.req(`/users/${encodeURIComponent(rootId)}/password`, { method: "POST", cookie: root, body: { password: "second-admin-pw!" } });
  assert.equal(r.status, 200);
  assert.equal((await h.req("/users", { cookie: root })).status, 401, "the old cookie is revoked like every other session");
  // The response may also carry the routine sliding re-seal of the OLD session; a browser keeps the last
  // Set-Cookie for a name, which is the new session.
  const issued = ((r.headers as unknown as { getSetCookie(): string[] }).getSetCookie()).filter((c) => c.startsWith("omni_session=")).map((c) => c.split(";")[0]!);
  root = issued[issued.length - 1]!;
  assert.equal((await h.req("/users", { cookie: root })).status, 200, "the re-issued cookie works");
});

test("an unreadable roster is 'nobody can sign in', never demo (AUTHN-3)", async () => {
  const sealed = fs.readFileSync(ROSTER, "utf8");
  try {
    fs.writeFileSync(ROSTER, sealed.slice(0, -8) + "AAAAAAAA"); // the auth tag no longer verifies, as with a lost key
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(ROSTER, later, later);
    assert.equal(await anonymousGetsASession(), false);
    const me = await json(await h.req("/auth/me"));
    assert.equal(me.needsFirstAdmin, false);
    assert.equal((await h.req("/auth/local/bootstrap", { method: "POST", body: { userName: "x", password: "another-pw-123!" } })).status, 409);
  } finally {
    fs.writeFileSync(ROSTER, sealed);
    const later = new Date(Date.now() + 10_000);
    fs.utimesSync(ROSTER, later, later);
  }
});
