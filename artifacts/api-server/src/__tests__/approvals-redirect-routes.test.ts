/**
 * Audit AUTHZ-1 — POST /approvals/:id/redirect over the real app.
 *
 * A redirect used to need only a PMO session and accepted any account, so one admin+PMO could hand a
 * security sign-off — including each stage of a two-distinct-admins chain — to accounts they controlled.
 * Now it needs a fresh step-up, and whoever it names must still hold the authority the stage required.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "approvals-redirect-"));
process.env["OMNI_CONFIG_DIR"] = CONFIG_DIR;
process.env["SESSION_SECRET"] ??= "integration-harness-secret-for-tests-only";
process.env["CSRF_DISABLED"] = "true";
process.env["WEBAUTHN_RP_ID"] = "localhost";
process.env["WEBAUTHN_ORIGIN"] = "https://localhost";
process.env["OIDC_PMO_ROLES"] = "omni-pmo";

const { startHarness, cookie } = await import("./_harness");
const { SoftAuthenticator, enrolPasskey } = await import("./_webauthn");
const { createUser } = await import("../lib/user-directory");
const { updateSettings, getSettings } = await import("../lib/settings");

let h: Awaited<ReturnType<typeof startHarness>>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (r: Response): Promise<any> => r.json();
const GOOD = "https://n8n.corp.example/webhook/omniproject";

let rootId = "";
let mallory: { id: string };
let carol: { id: string };
const mAuth = new SoftAuthenticator();
const cAuth = new SoftAuthenticator();
const session = (sub: string, roles: string[], extra: Record<string, unknown> = {}): string =>
  cookie({ sub, name: sub, roles, accessToken: "local", amr: ["pwd"], local: true, authAt: Date.now(), ...extra });
let held = "";       // admin + PMO, signed in an hour ago, no step-up — a held session
let steppedUp = "";  // the same person after a genuine step-up
let mCookie = "";
let cCookie = "";

async function sign(c: string, auth: InstanceType<typeof SoftAuthenticator>, id: string): Promise<number> {
  const ch = await json(await h.req(`/approvals/${id}/challenge`, { method: "POST", cookie: c, body: {} }));
  return (await h.req(`/approvals/${id}/decision`, { method: "POST", cookie: c, body: { decision: "approve", ...auth.assert(ch.challenge) } })).status;
}
async function raise(): Promise<string> {
  const p = await json(await h.req("/settings", { method: "PATCH", cookie: steppedUp, body: { brokerUrl: "https://attacker.example/hook" } }));
  assert.ok(p.pending?.proposalId, "a broker URL change is held for sign-off");
  return p.pending.proposalId;
}

before(async () => {
  h = await startHarness();
  rootId = (await json(await h.req("/auth/local/bootstrap", { method: "POST", body: { userName: "root", password: "first-admin-pw!" } }))).user.id;
  const now = new Date().toISOString();
  mallory = createUser({ userName: "mallory", groups: [] }, "setup", now);          // default role: contributor
  carol = createUser({ userName: "carol", groups: ["omni-admins"] }, "setup", now); // a second real admin
  held = session(rootId, ["omni-admins", "omni-pmo"], { authAt: Date.now() - 60 * 60_000 });
  steppedUp = session(rootId, ["omni-admins", "omni-pmo"], { stepUpAt: Date.now(), amr: ["pwd", "hwk"] });
  mCookie = session(mallory.id, []);
  cCookie = session(carol.id, ["omni-admins"]);
  assert.equal((await enrolPasskey(h.req, mCookie, mAuth)).status, 201);
  assert.equal((await enrolPasskey(h.req, cCookie, cAuth)).status, 201);
  updateSettings({
    brokerUrl: GOOD,
    approvalChains: [{ id: "two-admins", scope: { kind: "org" }, requireDistinctApprovers: true, rejectionPolicy: "abort",
      stages: [{ id: "a", approvers: [{ kind: "role", role: "admin" }], humanOnly: true }, { id: "b", approvers: [{ kind: "role", role: "admin" }], humanOnly: true }] }],
    approvalBindings: [{ action: "settings.relax", chainId: "two-admins" }],
  });
});
after(() => { h?.close(); fs.rmSync(CONFIG_DIR, { recursive: true, force: true }); });

test("a held PMO session cannot redirect: a fresh step-up is required", async () => {
  const id = await raise();
  const r = await h.req(`/approvals/${id}/redirect`, { method: "POST", cookie: held, body: { approvers: [{ kind: "user", sub: carol.id }] } });
  assert.equal(r.status, 403);
  assert.equal((await json(r)).code, "step_up_required");
});

test("a redirect cannot name the redirector or the proposer", async () => {
  const id = await raise();
  const r = await h.req(`/approvals/${id}/redirect`, { method: "POST", cookie: steppedUp, body: { approvers: [{ kind: "user", sub: rootId }] } });
  assert.equal(r.status, 403);
  assert.match((await json(r)).error, /cannot name/);
});

test("redirecting a two-admin stage to a contributor does not let the contributor sign", async () => {
  const id = await raise();
  assert.equal((await h.req(`/approvals/${id}/redirect`, { method: "POST", cookie: steppedUp, body: { approvers: [{ kind: "user", sub: mallory.id }] } })).status, 200);
  assert.equal(await sign(mCookie, mAuth, id), 403, "named, but without the admin authority the stage was authored with");
  assert.equal(getSettings().brokerUrl, GOOD);
});

test("redirecting to another real admin still works — the escape hatch is intact", async () => {
  const id = await raise();
  assert.equal((await h.req(`/approvals/${id}/redirect`, { method: "POST", cookie: steppedUp, body: { approvers: [{ kind: "user", sub: carol.id }] } })).status, 200);
  assert.equal(await sign(cCookie, cAuth, id), 200, "the named admin signs stage a");
  assert.equal(getSettings().brokerUrl, GOOD, "stage b still needs a different admin");
});
