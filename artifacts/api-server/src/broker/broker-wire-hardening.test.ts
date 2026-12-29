/**
 * Security audit BRK-1 / BRK-2 / BRK-3 — the broker wire.
 *
 *  BRK-1  gateway transport fields (`userContext` with the caller's bearer token, `origin`) never reach a
 *         backend as record data.
 *  BRK-2  a broker that holds a key refuses callers who don't use it, and a sealed request's action and
 *         credential come from inside the seal, not from cleartext headers.
 *  BRK-3  under PSK the gateway only accepts a reply that is sealed, opens, and is actually a reply.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { processBrokerCall, backend, type BrokerBackend } from "./reference-broker-blueprint";
import { signBrokerRequest, __resetBrokerHmac, type CanonicalRequest } from "../lib/broker-hmac";
import { sealPayload, sealReply } from "../lib/broker-psk";
import { updateSettings } from "../lib/settings";
import type { ActorContext } from "./types";

const PSK = "a-test-shared-broker-key-of-decent-length";
let prev: Record<string, string | undefined> = {};
beforeEach(() => {
  __resetBrokerHmac();
  prev = { BROKER_PSK: process.env["BROKER_PSK"], BROKER_REQUIRE_SIG: process.env["BROKER_REQUIRE_SIG"], BROKER_URL: process.env["BROKER_URL"], BROKER_ALLOW_PLAINTEXT_REPLY: process.env["BROKER_ALLOW_PLAINTEXT_REPLY"] };
  delete process.env["BROKER_REQUIRE_SIG"];
  delete process.env["BROKER_ALLOW_PLAINTEXT_REPLY"];
});
afterEach(() => {
  for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  updateSettings({ brokerUrl: null });
});

/** A backend that records what it was asked to do. */
function recorder() {
  const calls: { action: string; input?: Record<string, unknown>; token?: string | undefined }[] = [];
  const be = {
    ...backend,
    async listProjects() { calls.push({ action: "list_projects" }); return [{ id: "p1" }]; },
    async createIssue(ctx: { token?: string }, _projectId: string, input: Record<string, unknown>) { calls.push({ action: "create_issue", input, token: ctx.token }); return { id: "i1", ...input }; },
    async deleteIssue(ctx: { token?: string }) { calls.push({ action: "delete_issue", token: ctx.token }); return null; },
  } as unknown as BrokerBackend;
  return { be, calls };
}

/** A request sealed and signed exactly as the gateway does under PSK. */
function sealedSigned(envelope: Record<string, unknown>) {
  const full: Record<string, unknown> = { source: "pm", origin: "omniproject", idempotencyKey: "idem-1", ...envelope };
  const body = JSON.stringify({ v: 1, enc: sealPayload(JSON.stringify(full)) });
  const canonical: CanonicalRequest = { action: String(full["action"]), source: String(full["source"]), idempotencyKey: String(full["idempotencyKey"]), origin: String(full["origin"]), body };
  const sig = signBrokerRequest(canonical);
  return { rawBody: body, headers: { "x-omni-sig": sig.sig, "x-omni-ts": String(sig.ts), "x-omni-nonce": sig.nonce } as Record<string, string> };
}

test("BRK-1: userContext and origin are lifted into the actor context and never dispatched as record data", async () => {
  delete process.env["BROKER_PSK"];
  const { be, calls } = recorder();
  const body = JSON.stringify({ action: "create_issue", payload: { projectId: "p1", title: "Rotate keys", origin: "omniproject", userContext: { sub: "dave", role: "contributor", token: "DAVE-IDP-ACCESS-TOKEN" } } });
  const r = await processBrokerCall({ rawBody: body, actionHeader: "create_issue" }, be);
  assert.equal(r.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.token, "DAVE-IDP-ACCESS-TOKEN", "the backend still gets the caller's credential — through ctx");
  assert.deepEqual(Object.keys(calls[0]!.input!).sort(), ["projectId", "title"]);
  assert.ok(!JSON.stringify(r.body).includes("DAVE-IDP-ACCESS-TOKEN"), "and it is not echoed back in the stored row");
});

test("BRK-1: a row that already carries a stored userContext is cleaned on the way back through the gateway", async () => {
  delete process.env["BROKER_PSK"];
  // What a store contaminated before the fix returns: the writer's context, token included, inside the row.
  const call = await gatewayAgainst(() => JSON.stringify({ success: true, data: [{ id: "p1", name: "P", userContext: { sub: "alice", token: "ALICE-ADMIN-IDP-ACCESS-TOKEN" }, nested: [{ userContext: { token: "ALICE-ADMIN-IDP-ACCESS-TOKEN" }, keep: 1 }] }] }));
  const rows = await call();
  assert.ok(!JSON.stringify(rows).includes("ALICE-ADMIN-IDP-ACCESS-TOKEN"));
  assert.deepEqual(rows, [{ id: "p1", name: "P", nested: [{ keep: 1 }] }]);
});

test("BRK-2: a broker holding a key refuses a plaintext request, and an unsigned sealed one", async () => {
  process.env["BROKER_PSK"] = PSK;
  const { be, calls } = recorder();
  const plain = await processBrokerCall({ rawBody: JSON.stringify({ action: "delete_issue", payload: { projectId: "p1", issueId: "i1" } }), actionHeader: "delete_issue" }, be);
  assert.equal(plain.status, 401);
  assert.match(String((plain.body as { message: string }).message), /sealed request required/);
  const { rawBody } = sealedSigned({ action: "list_projects", payload: {} });
  const unsigned = await processBrokerCall({ rawBody }, be);
  assert.equal(unsigned.status, 401);
  assert.match(String((unsigned.body as { message: string }).message), /missing request signature/);
  assert.equal(calls.length, 0, "nothing reached the backend");
});

test("BRK-2: the unauthenticated verify probe still answers, without touching the backend", async () => {
  process.env["BROKER_PSK"] = PSK;
  const { be, calls } = recorder();
  const r = await processBrokerCall({ rawBody: JSON.stringify({ action: "delete_issue", payload: {}, verify: true }), actionHeader: "delete_issue" }, be);
  assert.equal(r.status, 200);
  assert.equal((r.body as { data: { verified: boolean } }).data.verified, true);
  assert.equal(calls.length, 0);
});

test("BRK-2: BROKER_REQUIRE_SIG=false is the explicit opt-out; with no key the default is unchanged", async () => {
  const { be, calls } = recorder();
  const plain = { rawBody: JSON.stringify({ action: "list_projects", payload: {} }), actionHeader: "list_projects" };
  process.env["BROKER_PSK"] = PSK;
  process.env["BROKER_REQUIRE_SIG"] = "false";
  assert.equal((await processBrokerCall(plain, be)).status, 200);
  delete process.env["BROKER_PSK"];
  delete process.env["BROKER_REQUIRE_SIG"];
  assert.equal((await processBrokerCall(plain, be)).status, 200);
  assert.equal(calls.length, 2);
});

test("BRK-2: cleartext headers cannot change a sealed request's action or credential", async () => {
  process.env["BROKER_PSK"] = PSK;
  const { be, calls } = recorder();
  const { rawBody, headers } = sealedSigned({ action: "create_issue", auth: "Bearer VICTIM-TOKEN", payload: { projectId: "p1", title: "t" } });
  // On the wire an attacker adds a routing header and swaps the Authorization header. Neither is sealed.
  const r = await processBrokerCall({ rawBody, headers, actionHeader: "delete_issue", authHeader: "Bearer ATTACKER-TOKEN" }, be);
  assert.equal(r.status, 200);
  assert.deepEqual(calls.map((c) => c.action), ["create_issue"], "the sealed action ran, not the header's");
  assert.equal(calls[0]!.token, "VICTIM-TOKEN", "the sealed credential was used, not the header's");
});

// ── BRK-3: the gateway's side of the reply ───────────────────────────────────────────────────────────
const ctx: ActorContext = { sub: "tester", email: "t@example.test", role: "admin", authHeader: "Bearer SECRET-USER-TOKEN" };

async function gatewayAgainst(reply: (requestBody: string) => string): Promise<() => Promise<unknown>> {
  const server = http.createServer((req, res) => {
    let raw = ""; req.on("data", (c) => { raw += c; });
    req.on("end", () => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(reply(raw)); });
  });
  await new Promise<void>((r) => server.listen(0, () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env["BROKER_URL"] = url;
  updateSettings({ brokerUrl: url });
  const { ReferenceBroker } = await import("./reference-broker");
  const broker = new ReferenceBroker();
  return async () => { try { return await broker.listProjects(ctx); } finally { await new Promise<void>((r) => server.close(() => r())); } };
}

test("BRK-3: under PSK a sealed reply that opens is accepted", async () => {
  process.env["BROKER_PSK"] = PSK;
  const call = await gatewayAgainst(() => JSON.stringify({ v: 1, enc: sealReply(JSON.stringify({ success: true, data: [{ id: "p1", name: "P" }] })) }));
  assert.deepEqual(await call(), [{ id: "p1", name: "P" }]);
});

test("BRK-3: a plaintext reply is refused, not treated as backend data", async () => {
  process.env["BROKER_PSK"] = PSK;
  const { BrokerError } = await import("./types");
  const call = await gatewayAgainst(() => JSON.stringify({ success: true, data: [{ id: "forged", name: "Forged by whoever answered" }] }));
  await assert.rejects(call, (e: unknown) => e instanceof BrokerError && /not sealed/.test(e.message));
});

test("BRK-3: a sealed reply that does not open is an error, not an empty success", async () => {
  process.env["BROKER_PSK"] = PSK;
  const { BrokerError } = await import("./types");
  const call = await gatewayAgainst(() => { const t = sealReply(JSON.stringify({ success: true, data: [] })); return JSON.stringify({ v: 1, enc: t.slice(0, -6) + "AAAAAA" }); });
  await assert.rejects(call, (e: unknown) => e instanceof BrokerError && /could not be opened/.test(e.message));
});

test("BRK-3: the gateway's own sealed request played back as the reply is refused (no token reflection)", async () => {
  process.env["BROKER_PSK"] = PSK;
  const { BrokerError } = await import("./types");
  const call = await gatewayAgainst((requestBody) => requestBody); // echo of the gateway's own sealed request
  // The request is sealed under the request key; the gateway opens replies only under the reply key.
  await assert.rejects(call, (e: unknown) => e instanceof BrokerError && /sealed with the request key/.test(e.message) && !e.message.includes("SECRET-USER-TOKEN"));
});

test("BRK-3: a reply sealed under the REQUEST key is refused; the transitional flag accepts it but still refuses a reflected request", async () => {
  process.env["BROKER_PSK"] = PSK;
  const { BrokerError } = await import("./types");
  const legacyReply = () => JSON.stringify({ v: 1, enc: sealPayload(JSON.stringify({ success: true, data: [{ id: "p1", name: "P" }] })) });
  await assert.rejects(await gatewayAgainst(legacyReply), (e: unknown) => e instanceof BrokerError && /sealed with the request key/.test(e.message));
  process.env["BROKER_ALLOW_LEGACY_REPLY_KEY"] = "true";
  try {
    assert.deepEqual(await (await gatewayAgainst(legacyReply))(), [{ id: "p1", name: "P" }]);
    await assert.rejects(await gatewayAgainst((requestBody) => requestBody), (e: unknown) => e instanceof BrokerError && /not a reply/.test(e.message));
  } finally { delete process.env["BROKER_ALLOW_LEGACY_REPLY_KEY"]; }
});

test("BRK-3: the two directions use different keys — neither opener accepts the other's token", async () => {
  process.env["BROKER_PSK"] = PSK;
  const { openPayload, openReply } = await import("../lib/broker-psk");
  const request = sealPayload("to the broker"), reply = sealReply("to the gateway");
  assert.equal(openPayload(request), "to the broker");
  assert.equal(openReply(reply), "to the gateway");
  assert.equal(openReply(request), null);
  assert.equal(openPayload(reply), null);
  // Same ciphertext body under the other prefix still fails: it is the KEY that differs, not just the label.
  assert.equal(openReply("r2." + request.slice(3)), null);
  assert.equal(openPayload("p2." + reply.slice(3)), null);
});

test("BRK-3: BROKER_ALLOW_PLAINTEXT_REPLY restores the old leniency for a broker that cannot seal replies", async () => {
  process.env["BROKER_PSK"] = PSK;
  process.env["BROKER_ALLOW_PLAINTEXT_REPLY"] = "true";
  const call = await gatewayAgainst(() => JSON.stringify({ success: true, data: [{ id: "p1", name: "P" }] }));
  assert.deepEqual(await call(), [{ id: "p1", name: "P" }]);
});

test("BRK-9: a broker reply larger than BROKER_MAX_REPLY_BYTES is refused instead of buffered", async () => {
  process.env["BROKER_PSK"] = PSK;
  process.env["BROKER_MAX_REPLY_BYTES"] = "4096";
  const { BrokerError } = await import("./types");
  const sealed = (name: string) => JSON.stringify({ v: 2, enc: sealReply(JSON.stringify({ success: true, data: [{ id: "p1", name }] })) });
  try {
    assert.deepEqual(await (await gatewayAgainst(() => sealed("small")))(), [{ id: "p1", name: "small" }], "a reply under the limit is read as usual");
    await assert.rejects(await gatewayAgainst(() => sealed("A".repeat(20_000))), (e: unknown) => e instanceof BrokerError && e.code === "unavailable" && /larger than the 4096-byte limit/.test(e.message));
  } finally { delete process.env["BROKER_MAX_REPLY_BYTES"]; }
});
