/**
 * Security audit F4 — a personal task's owner is matched on the IdP-vouched `sub`/`email`, never on the
 * display name. A user who sets their display name to a colleague's email must not read that colleague's
 * personal tasks or calendar entries.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

process.env["OIDC_ISSUER_URL"] = "https://idp.example"; // real RBAC: a plain member is user-scoped
process.env["OIDC_ADMIN_ROLES"] = "omni-admins";
process.env["OIDC_PMO_ROLES"] = "omni-pmo";
process.env["OIDC_MANAGER_ROLES"] = "omni-managers";

const { startHarness, cookie } = await import("./_harness");
let h: Awaited<ReturnType<typeof startHarness>>;
before(async () => { h = await startHarness(); });
after(() => { h?.close(); delete process.env["TASK_OWNER_MATCH_NAME"]; });

const owner = cookie({ sub: "u-owner", email: "owner@corp.io", name: "Olive Owner", roles: ["omni-managers"], amr: ["hwk"] });
const renamed = cookie({ sub: "u-other", email: "other@corp.io", name: "owner@corp.io", roles: ["omni-users"] });

test("a display name equal to the owner's email does not grant access to their personal task", async () => {
  const made = await (await h.req("/tasks", { cookie: owner, method: "POST", body: { title: "PRIVATE: draft the reorganisation", assignee: "owner@corp.io" } })).json() as { id: string };
  assert.ok(made.id);

  assert.equal((await h.req(`/tasks/${made.id}`, { cookie: owner })).status, 200, "the owner reads it");
  assert.equal((await h.req(`/tasks/${made.id}`, { cookie: renamed })).status, 403);
  const list = await (await h.req("/tasks", { cookie: renamed })).json() as { id: string }[];
  assert.ok(!list.some((t) => t.id === made.id), "nor does it appear in their task list");
  const ics = await (await h.req(`/calendar.ics?taskId=${made.id}`, { cookie: renamed })).text();
  assert.ok(!ics.includes("reorganisation"), "nor in their calendar feed");
});

test("ownerTokens: sub and email by default; the display name only under the explicit opt-in", async () => {
  const { ownerTokens } = await import("../lib/project-scope");
  const s = { sub: "u1", email: "a@b.io", name: "Sam Lee" };
  assert.deepEqual(ownerTokens(s), ["u1", "a@b.io"]);
  process.env["TASK_OWNER_MATCH_NAME"] = "true";
  assert.deepEqual(ownerTokens(s), ["u1", "a@b.io", "Sam Lee"]);
  delete process.env["TASK_OWNER_MATCH_NAME"];
  assert.deepEqual(ownerTokens(null), []);
});
