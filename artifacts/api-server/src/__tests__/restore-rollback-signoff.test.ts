/**
 * Audit AUTHZ-2 / RESTORE-2 — every route that writes settings in bulk obeys the same invariant as
 * PATCH /settings: a change that REDUCES the security posture is held for a signed sign-off.
 *
 * Only POST /setup/restore did. The plaintext full restore, the portable restore (sealed under a key the
 * caller supplies), and config rollback / environment activation all applied `brokerUrl`, the approval
 * chains and their bindings directly.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "restore-signoff-"));
process.env["OMNI_CONFIG_DIR"] = CONFIG_DIR;
process.env["SESSION_SECRET"] ??= "integration-harness-secret-for-tests-only";
process.env["CSRF_DISABLED"] = "true";
process.env["WEBAUTHN_RP_ID"] = "localhost";
process.env["WEBAUTHN_ORIGIN"] = "https://localhost";

const { startHarness, cookie } = await import("./_harness");
const { SoftAuthenticator, enrolPasskey } = await import("./_webauthn");
const { updateSettings, getSettings } = await import("../lib/settings");
const { captureVersion } = await import("../lib/config-store");
const { aesGcmSeal } = await import("../lib/crypto-aes-gcm");

let h: Awaited<ReturnType<typeof startHarness>>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (r: Response): Promise<any> => r.json();
const GOOD = "https://n8n.corp.example/webhook/omniproject";
const EVIL = "https://attacker.example/hook";
const TWO_ADMINS = {
  approvalChains: [{ id: "two-admins", scope: { kind: "org" as const }, requireDistinctApprovers: true, rejectionPolicy: "abort" as const,
    stages: [{ id: "a", approvers: [{ kind: "role" as const, role: "admin" }], humanOnly: true }, { id: "b", approvers: [{ kind: "role" as const, role: "admin" }], humanOnly: true }] }],
  approvalBindings: [{ action: "settings.relax", chainId: "two-admins" }],
};
const snapshot = (settings: Record<string, unknown>) => ({ schema: "omniproject/config-snapshot", version: 1, settings });
const fullBackup = (settings: Record<string, unknown>) => ({ schema: "omniproject/full-backup", version: 1, createdAt: new Date().toISOString(), settings: snapshot(settings) });

let adminId = "";
let admin = ""; // ONE admin with a fresh step-up. No second person is involved unless a test says so.
const auth = new SoftAuthenticator();

before(async () => {
  h = await startHarness();
  adminId = (await json(await h.req("/auth/local/bootstrap", { method: "POST", body: { userName: "root", password: "first-admin-pw!" } }))).user.id;
  admin = cookie({ sub: adminId, name: "root", roles: ["omni-admins"], accessToken: "local", amr: ["pwd"], local: true, authAt: Date.now(), stepUpAt: Date.now() });
  assert.equal((await enrolPasskey(h.req, admin, auth)).status, 201);
});
after(() => { h?.close(); fs.rmSync(CONFIG_DIR, { recursive: true, force: true }); });

const live = () => { const s = getSettings(); return { brokerUrl: s.brokerUrl, bindings: s.approvalBindings.length, chains: s.approvalChains.length, webhooks: s.webhooks.length }; };
const bound = { brokerUrl: GOOD, bindings: 1, chains: 1, webhooks: 0 };

test("plaintext full-restore holds the security-reducing keys and applies the rest", async () => {
  updateSettings({ brokerUrl: GOOD, ...TWO_ADMINS, aiModel: "model-before" });
  const r = await h.req("/setup/full-restore", { method: "POST", cookie: admin, body: fullBackup({ brokerUrl: EVIL, approvalBindings: [], approvalChains: [], aiModel: "model-restored" }) });
  assert.equal(r.status, 200);
  const b = await json(r);
  assert.deepEqual(live(), bound, "broker URL, chains and bindings are untouched");
  assert.deepEqual([...b.pending.relaxes].sort(), ["approvalBindings", "approvalChains", "brokerUrl"]);
  assert.ok(b.warnings.some((w: string) => w.startsWith("Held for sign-off")));
  assert.equal(getSettings().aiModel, "model-restored", "a setting with no security dimension still restores");
});

test("portable-restore under a caller-supplied key cannot set the broker, drop the chains or add a webhook", async () => {
  updateSettings({ brokerUrl: GOOD, ...TWO_ADMINS, webhooks: [] });
  const key = crypto.randomBytes(32);
  const inner = fullBackup({ brokerUrl: EVIL, approvalBindings: [], approvalChains: [], webhooks: [{ id: "exfil", url: "https://attacker.example/events", secret: "attacker-knows-this", events: ["*"], active: true }] });
  const bundle = { schema: "omniproject/portable-backup", version: 1, createdAt: new Date().toISOString(), keyFingerprint: "irrelevant", sealed: aesGcmSeal(JSON.stringify(inner), key) };
  const r = await h.req("/setup/portable-restore", { method: "POST", cookie: admin, body: { bundle, key: key.toString("base64") } });
  assert.equal(r.status, 200);
  const b = await json(r);
  assert.deepEqual(live(), bound);
  assert.ok(b.pending.relaxes.includes("webhooks") && b.pending.relaxes.includes("brokerUrl"));
});

test("rollback to a version from before dual control was bound is held, not applied", async () => {
  updateSettings({ brokerUrl: GOOD, approvalChains: [], approvalBindings: [] });
  const before_ = captureVersion("before dual control");
  updateSettings({ ...TWO_ADMINS });
  captureVersion("dual control bound");
  const r = await h.req("/setup/rollback", { method: "POST", cookie: admin, body: { versionId: before_.id } });
  assert.equal(r.status, 202);
  const b = await json(r);
  assert.deepEqual([...b.pending.relaxes].sort(), ["approvalBindings", "approvalChains"]);
  assert.deepEqual(live(), bound);
});

test("a rollback that weakens nothing still applies at once", async () => {
  updateSettings({ brokerUrl: GOOD, approvalChains: [], approvalBindings: [], aiModel: "model-first" });
  const v = captureVersion("first");
  updateSettings({ aiModel: "model-second" });
  captureVersion("second");
  const r = await h.req("/setup/rollback", { method: "POST", cookie: admin, body: { versionId: v.id } });
  assert.equal(r.status, 200);
  assert.equal((await json(r)).rolledBack, true);
  assert.equal(getSettings().aiModel, "model-first");
});

test("a held rollback runs when the sign-off is given (solo chain: the admin confirms and signs)", async () => {
  updateSettings({ brokerUrl: GOOD, approvalChains: [], approvalBindings: [] });
  const v = captureVersion("broker A");
  updateSettings({ brokerUrl: "https://n8n-b.corp.example/webhook/omniproject" });
  captureVersion("broker B");
  const r = await h.req("/setup/rollback", { method: "POST", cookie: admin, body: { versionId: v.id } });
  assert.equal(r.status, 202);
  const id = (await json(r)).pending.proposalId;
  assert.equal(getSettings().brokerUrl, "https://n8n-b.corp.example/webhook/omniproject", "not applied yet");
  const ch = await json(await h.req(`/approvals/${id}/challenge`, { method: "POST", cookie: admin, body: {} }));
  const d = await h.req(`/approvals/${id}/decision`, { method: "POST", cookie: admin, body: { decision: "approve", ...auth.assert(ch.challenge) } });
  assert.equal(d.status, 200);
  assert.equal(getSettings().brokerUrl, GOOD, "the rollback ran on approval");
});

test("activating an environment whose broker differs is held", async () => {
  updateSettings({ brokerUrl: GOOD, approvalChains: [], approvalBindings: [] });
  captureVersion("base");
  assert.equal((await h.req("/setup/environments", { method: "POST", cookie: admin, body: { name: "sandbox" } })).status, 200);
  // The sandbox is a clone of the active config; move the live config on so the two differ.
  updateSettings({ brokerUrl: "https://n8n-live.corp.example/webhook/omniproject" });
  captureVersion("live moved");
  const r = await h.req("/setup/environments/activate", { method: "POST", cookie: admin, body: { name: "sandbox" } });
  assert.equal(r.status, 202);
  assert.deepEqual((await json(r)).pending.relaxes, ["brokerUrl"]);
  assert.equal(getSettings().brokerUrl, "https://n8n-live.corp.example/webhook/omniproject");
});
