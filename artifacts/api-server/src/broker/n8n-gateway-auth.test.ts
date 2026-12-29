import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import nodeCrypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { generateWorkflow, getBackend, withGatewayAuth, GATEWAY_AUTH_NODE, SEAL_REPLY_NODE, GATEWAY_AUTH_MAX_NONCES } from "@workspace/backend-catalogue";
import { updateSettings } from "../lib/settings";
import { openReply, sealPayload, sealReply } from "../lib/broker-psk";
import { signBrokerRequest } from "../lib/broker-hmac";
import type { ActorContext } from "./types";

/**
 * Audit WEBHOOK-1, proven against the real thing on both ends.
 *
 * The generated n8n workflow's authentication is two Code nodes whose source WE ship but n8n runs. So
 * this suite runs that exact source — lifted from a generated workflow, not re-typed — inside a stand-in
 * for the n8n Code-node runtime (`$input`, `$env`, `$('…')`, `$getWorkflowStaticData`, an allow-listed
 * `require`), behind a real HTTP server, and drives it with the REAL gateway (`ReferenceBroker`): the
 * real seal, the real per-session signature, the real reply handling. If the gateway's wire format and
 * the workflow's check ever drift, this fails.
 */
const PSK = "integration-test-shared-broker-key";
const workflow = generateWorkflow(getBackend("jira")!, {});
const codeOf = (name: string): string => workflow.nodes.find((n) => n.name === name)!.parameters["jsCode"] as string;
const AUTH_JS = codeOf(GATEWAY_AUTH_NODE);
const SEAL_JS = codeOf(SEAL_REPLY_NODE);

type Json = Record<string, unknown>;
interface Runtime { env: Record<string, string>; staticData: Json; allowCrypto: boolean; blockEnv: boolean }
const runtime: Runtime = { env: {}, staticData: {}, allowCrypto: true, blockEnv: false };

/** Run one Code node the way n8n does: the source is a function body with n8n's built-ins in scope. */
function runCode(js: string, item: Json, upstream: Record<string, Json> = {}): Json[] {
  const $env = new Proxy({}, {
    get: (_t, name) => {
      if (runtime.blockEnv) throw new Error("access to env vars denied"); // n8n 2.x default
      return runtime.env[String(name)];
    },
  });
  const requireFn = (mod: string): unknown => {
    if (mod === "crypto" && runtime.allowCrypto) return nodeCrypto;
    throw new Error(`Module '${mod}' is disallowed`); // NODE_FUNCTION_ALLOW_BUILTIN unset
  };
  const lookup = (name: string) => ({ first: () => ({ json: upstream[name] }) });
  const fn = new Function("$input", "$env", "$getWorkflowStaticData", "$", "require", "Buffer", js) as (...a: unknown[]) => { json: Json }[];
  return fn({ first: () => ({ json: item }) }, $env, () => runtime.staticData, lookup, requireFn, Buffer).map((i) => i.json);
}

/** What the n8n Webhook node hands the first node: lower-cased headers and the parsed JSON body. */
const webhookItem = (headers: http.IncomingHttpHeaders, raw: string): Json => ({ headers, params: {}, query: {}, body: raw ? JSON.parse(raw) : {} });

interface Seen { status: number; auth: Json; opened: Json | null; wire: string; headers: Json | null }
const seen: Seen[] = [];
/** The backend's answer for an authentic request (stands in for the per-action nodes). */
let backendReply: Json = { success: true, data: [{ id: "p1", name: "Programme One" }], message: "ok" };

/** A workflow in miniature: Webhook → Gateway auth → Authentic? → (backend) → Seal reply → Respond | Reject 401. */
const n8n = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    const [authOut] = runCode(AUTH_JS, webhookItem(req.headers, raw));
    const auth = authOut!["omniAuth"] as Json;
    if (auth["ok"] !== true) {
      seen.push({ status: 401, auth, opened: null, wire: raw, headers: null });
      res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify(authOut));
      return;
    }
    // `Verify probe?` — the IF right after the gate, on the gate's own flag: a probe gets the no-op
    // acknowledgement and the "backend" is never consulted.
    const probe = auth["probe"] === true;
    if (!probe) backendCalls++;
    const answer = probe ? { success: true, data: { action: (authOut!["body"] as Json)["action"], verified: true }, message: "verify ok" } : backendReply;
    const [reply] = runCode(SEAL_JS, answer, { [GATEWAY_AUTH_NODE]: authOut! });
    seen.push({ status: 200, auth, opened: authOut!["body"] as Json, wire: raw, headers: authOut!["headers"] as Json });
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(reply));
  });
});

let backendCalls = 0;
let url = "";
const saved = { url: process.env["BROKER_URL"], psk: process.env["BROKER_PSK"] };
before(async () => {
  await new Promise<void>((r) => n8n.listen(0, () => r()));
  url = `http://127.0.0.1:${(n8n.address() as AddressInfo).port}`;
  process.env["BROKER_URL"] = url;
  process.env["BROKER_PSK"] = PSK;
  updateSettings({ brokerUrl: url });
});
after(async () => {
  if (saved.url === undefined) delete process.env["BROKER_URL"]; else process.env["BROKER_URL"] = saved.url;
  if (saved.psk === undefined) delete process.env["BROKER_PSK"]; else process.env["BROKER_PSK"] = saved.psk;
  updateSettings({ brokerUrl: null });
  await new Promise<void>((r) => n8n.close(() => r()));
});
beforeEach(() => {
  seen.length = 0;
  backendCalls = 0;
  // OMNI_BROKER_VERBOSE_REJECT is the operator's set-up switch: with it the 401 says which check refused
  // the request, which is what most tests below assert on. The default (withheld) has its own tests.
  Object.assign(runtime, { env: { BROKER_PSK: PSK, OMNI_BROKER_VERBOSE_REJECT: "true" }, staticData: {}, allowCrypto: true, blockEnv: false });
  backendReply = { success: true, data: [{ id: "p1", name: "Programme One" }], message: "ok" };
});

const USER: ActorContext = {
  sub: "ada", email: "ada@example.test", role: "admin", authHeader: "Bearer users-own-token",
  sessionBind: { sub: "ada", smono: "123456789", salt: "a1b2c3d4e5f60718293a4b5c6d7e8f90" },
};
const broker = async () => new (await import("./reference-broker")).ReferenceBroker();

/** POST straight at the webhook, as someone who only knows its URL would. */
async function post(body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: Json }> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  return { status: res.status, json: (await res.json()) as Json };
}
/** Capture the exact request the real gateway sends for one call (body + signature headers). */
const captureGatewayRequest = (): Promise<{ body: string; headers: Record<string, string> }> => captureGatewayRequestAs(USER);
async function captureGatewayRequestAs(actor: ActorContext): Promise<{ body: string; headers: Record<string, string> }> {
  let captured: { body: string; headers: Record<string, string> } | null = null;
  const tap = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      captured = { body: raw, headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)])) };
      // Reply the way a conformant broker does under PSK — sealed. The gateway refuses a plaintext reply.
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ v: 1, enc: sealReply(JSON.stringify({ success: true, data: [] })) }));
    });
  });
  await new Promise<void>((r) => tap.listen(0, () => r()));
  const tapUrl = `http://127.0.0.1:${(tap.address() as AddressInfo).port}`;
  process.env["BROKER_URL"] = tapUrl; updateSettings({ brokerUrl: tapUrl });
  try { await (await broker()).listProjects(actor); }
  finally {
    process.env["BROKER_URL"] = url; updateSettings({ brokerUrl: url });
    await new Promise<void>((r) => tap.close(() => r()));
  }
  assert.ok(captured, "the gateway sent a request");
  return captured!;
}
const sigHeaders = (h: Record<string, string>) => ({ "x-omni-sig": h["x-omni-sig"]!, "x-omni-ts": h["x-omni-ts"]!, "x-omni-nonce": h["x-omni-nonce"]! });

// ── The real gateway is served ──────────────────────────────────────────────────────────────────

test("the real gateway's sealed, session-signed call is opened, verified and answered", async () => {
  const projects = await (await broker()).listProjects(USER);
  assert.deepEqual(projects, [{ id: "p1", name: "Programme One" }], "the gateway opened the workflow's sealed reply");

  assert.equal(seen.length, 1);
  const call = seen[0]!;
  assert.equal(call.status, 200);
  assert.deepEqual(call.auth, { ok: true, sealed: true, probe: false, sub: "ada" });
  // Downstream nodes get the envelope in the Webhook node's own shape — `$json.body.action` etc. just work.
  assert.equal(call.opened!["action"], "list_projects");
  assert.equal(call.opened!["origin"], "omniproject");
  assert.equal(typeof call.opened!["idempotencyKey"], "string");
  assert.equal((call.opened!["payload"] as Json)["userContext"] !== undefined, true, "per-user impersonation context survives");
  assert.equal(call.opened!["auth"], "Bearer users-own-token", "the forwarded bearer rides inside the seal");
  assert.equal("__bind" in call.opened!, false, "transport-only binding is never handed to a backend node");
  // And nothing readable was on the wire in either direction.
  assert.ok(!call.wire.includes("list_projects") && !call.wire.includes("users-own-token"));
});

test("a write is served too, and its reply is sealed on the way back", async () => {
  backendReply = { success: true, data: { id: "proj-9", name: "Ship it", identifier: "SHIP" }, message: "create_project ok" };
  const [replyOnWire] = runCode(SEAL_JS, backendReply, { [GATEWAY_AUTH_NODE]: { omniAuth: { ok: true, sealed: true } } });
  assert.deepEqual(Object.keys(replyOnWire!), ["v", "enc"]);
  assert.ok(!JSON.stringify(replyOnWire).includes("Ship it"), "reply body is ciphertext");
  assert.deepEqual(JSON.parse(openReply(replyOnWire!["enc"] as string)!), backendReply, "…that the gateway's own opener accepts");

  const project = await (await broker()).createProject(USER, { name: "Ship it" } as never);
  assert.equal((project as unknown as Json)["id"], "proj-9");
  assert.equal(seen[0]!.opened!["action"], "create_project");
  assert.equal((seen[0]!.opened!["payload"] as Json)["name"], "Ship it");
});

// ── The user's credential reaches backend nodes — on reads too ──────────────────────────────────
// Found by driving a real n8n: the gateway puts `userContext.token` in the payload only on WRITES; on a
// read the user's credential travels once, as the forwarded `auth`. Generated workflows call the backend
// with `Bearer {{ $json.body.payload.userContext.token }}`, so every read went out with no token.

test("a READ carries the user's forwarded credential to the backend nodes (userContext.token + headers.authorization)", async () => {
  await (await broker()).listProjects(USER); // USER has an authHeader and NO ctx.token, exactly like a read
  const call = seen[0]!;
  const user = (call.opened!["payload"] as Json)["userContext"] as Json;
  assert.equal(user["sub"], "ada");
  assert.equal(user["token"], "users-own-token", "what `Bearer {{ $json.body.payload.userContext.token }}` resolves to");
  assert.equal(call.headers!["authorization"], "Bearer users-own-token", "and the same credential where a header-reading node looks");
});

test("a write keeps the gateway's own userContext.token rather than the forwarded one", async () => {
  backendReply = { success: true, data: { id: "proj-9", name: "Ship it" }, message: "ok" };
  await (await broker()).createProject({ ...USER, token: "the-session-access-token" }, { name: "Ship it" } as never);
  const user = (seen[0]!.opened!["payload"] as Json)["userContext"] as Json;
  assert.equal(user["token"], "the-session-access-token");
});

test("a sealed request cannot have its credential swapped by a cleartext Authorization header", async () => {
  // The signature covers the sealed body, not arbitrary headers — so a header added in flight must not
  // become the credential the backend is called with.
  const captured = await captureGatewayRequest();
  const r = await post(captured.body, { ...sigHeaders(captured.headers), authorization: "Bearer attackers-token" });
  assert.equal(r.status, 200);
  assert.equal(seen.at(-1)!.headers!["authorization"], "Bearer users-own-token");
  assert.equal(((seen.at(-1)!.opened!["payload"] as Json)["userContext"] as Json)["token"], "users-own-token");

  // …and when the gateway forwarded NO credential (a system call), a smuggled header is dropped, not adopted.
  const system = await captureGatewayRequestAs({ sub: "ada", role: "admin" });
  const s = await post(system.body, { ...sigHeaders(system.headers), authorization: "Bearer attackers-token" });
  assert.equal(s.status, 200);
  assert.equal("authorization" in seen.at(-1)!.headers!, false);
  assert.equal("token" in (((seen.at(-1)!.opened!["payload"] as Json)["userContext"] ?? {}) as Json), false);
});

test("a system call with no session binding verifies under the static broker key", async () => {
  const { sessionBind: _none, ...system } = USER;
  await (await broker()).listProjects(system);
  assert.deepEqual(seen[0]!.auth, { ok: true, sealed: true, probe: false, sub: null });
});

test("the gateway's own readiness probe (sealed, unsigned by design) is let through as a probe", async () => {
  const { probeVerifiableActions } = await import("./reference-broker");
  const results = await probeVerifiableActions(url, "sample");
  assert.ok(results.length > 0);
  assert.ok(results.every((r) => r.ok && r.status === 200 && r.verifyAware), JSON.stringify(results));
  assert.ok(seen.every((s) => s.auth["probe"] === true));
  assert.equal(backendCalls, 0, "a probe is acknowledged without the backend being consulted");
});

test("the probe flag is the gate's alone: only a real probe carries it, and a signed call never does", async () => {
  // The workflow's `Verify probe?` branches on `omniAuth.probe`, so the set of requests allowed to skip the
  // signature and the set answered with a no-op cannot drift apart.
  await (await broker()).listProjects(USER);
  assert.equal(seen[0]!.auth["probe"], false);
  assert.equal(backendCalls, 1);

  // Both spellings of a probe the gateway contract allows are recognised — and neither reaches a backend.
  for (const envelope of [
    { action: "delete_issue", payload: { projectId: "p1", issueId: "i1" }, source: "all", origin: "omniproject", verify: true },
    { action: "delete_issue", payload: { projectId: "p1", issueId: "i1", verify: true }, source: "all", origin: "omniproject" },
  ]) {
    const r = await post({ v: 1, enc: sealPayload(JSON.stringify(envelope)) }, { "x-omniproject-enc": "p2" });
    assert.equal(r.status, 200);
    assert.equal(seen.at(-1)!.auth["probe"], true);
    assert.deepEqual(JSON.parse(openReply(r.json["enc"] as string)!), { success: true, data: { action: "delete_issue", verified: true }, message: "verify ok" });
  }
  assert.equal(backendCalls, 1, "still only the one signed call");

  // `verify` anywhere else, or any other truthy value, is not a probe: the request needs its signature.
  for (const envelope of [
    { action: "delete_issue", payload: { projectId: "p1", nested: { verify: true } }, source: "all", origin: "omniproject" },
    { action: "delete_issue", payload: { projectId: "p1" }, source: "all", origin: "omniproject", verify: "true" },
    { action: "delete_issue", payload: { projectId: "p1" }, source: "all", origin: "omniproject", verify: 1 },
  ]) {
    const r = await post({ v: 1, enc: sealPayload(JSON.stringify(envelope)) }, { "x-omniproject-enc": "p2" });
    assert.equal(r.status, 401, JSON.stringify(envelope));
    assert.match(String(r.json["message"]), /missing request signature/);
  }
  assert.equal(backendCalls, 1);
});

// ── Everyone else is refused ────────────────────────────────────────────────────────────────────

test("WEBHOOK-1: knowing the webhook URL is not enough — a plaintext request is refused", async () => {
  const forged = { action: "delete_issue", payload: { projectId: "p1", issueId: "iss-1" }, source: "jira", origin: "omniproject", idempotencyKey: "x" };
  const r = await post(forged, { "x-omniproject-action": "delete_issue" });
  assert.equal(r.status, 401);
  assert.match(String(r.json["message"]), /not sealed/);
  // …and claiming to be a probe in plaintext earns nothing either.
  assert.equal((await post({ ...forged, verify: true })).status, 401);
});

test("a body sealed under the WRONG key does not open", async () => {
  process.env["BROKER_PSK"] = "an-attackers-guess-at-the-key";
  let enc: string;
  try { enc = sealPayload(JSON.stringify({ action: "list_projects", payload: {}, verify: true })); }
  finally { process.env["BROKER_PSK"] = PSK; }
  const r = await post({ v: 2, enc });
  assert.equal(r.status, 401);
  assert.match(String(r.json["message"]), /did not open/);
});

test("a tampered ciphertext does not open", async () => {
  const { body } = await captureGatewayRequest();
  const wire = JSON.parse(body) as { v: number; enc: string };
  const flipped = wire.enc.slice(0, -4) + (wire.enc.endsWith("AAAA") ? "BBBB" : "AAAA");
  assert.equal((await post({ v: wire.v, enc: flipped })).status, 401);
});

test("the real request replays exactly ONCE: the second copy is refused by its nonce", async () => {
  const { body, headers } = await captureGatewayRequest();
  assert.equal((await post(body, sigHeaders(headers))).status, 200, "first delivery is authentic");
  const again = await post(body, sigHeaders(headers));
  assert.equal(again.status, 401);
  assert.match(String(again.json["message"]), /replayed/);
});

test("a captured request goes stale: outside the freshness window it is refused even with a fresh nonce cache", async () => {
  const { body, headers } = await captureGatewayRequest();
  const realNow = Date.now;
  Date.now = () => realNow() + 6 * 60_000;
  try {
    const r = await post(body, sigHeaders(headers));
    assert.equal(r.status, 401);
    assert.match(String(r.json["message"]), /stale/);
  } finally { Date.now = realNow; }
});

test("a sealed body with the signature stripped, or with a swapped timestamp/nonce, is refused", async () => {
  const { body, headers } = await captureGatewayRequest();
  const stripped = await post(body);
  assert.equal(stripped.status, 401);
  assert.match(String(stripped.json["message"]), /missing request signature/);
  const s = sigHeaders(headers);
  assert.match(String((await post(body, { ...s, "x-omni-nonce": "00000000-0000-4000-8000-000000000000" })).json["message"]), /bad signature/);
  assert.match(String((await post(body, { ...s, "x-omni-ts": String(Number(s["x-omni-ts"]) + 1) })).json["message"]), /bad signature/);
  assert.match(String((await post(body, { ...s, "x-omni-sig": "0".repeat(64) })).json["message"]), /bad signature/);
});

test("a signature made for ANOTHER user's session does not verify (per-session key)", async () => {
  // Someone holding the key seals a body bound to ada, but signs it under mallory's session key.
  const envelope = { action: "list_projects", payload: {}, source: "all", origin: "omniproject", idempotencyKey: "k1", auth: null, __bind: { sub: "ada", smono: "1", salt: "aa", bkver: 1 } };
  const body = JSON.stringify({ v: 2, enc: sealPayload(JSON.stringify(envelope)) });
  const req = { action: "list_projects", source: "all", idempotencyKey: "k1", origin: "omniproject", body };
  const wrong = signBrokerRequest(req, { sub: "mallory", smono: "1", salt: "aa" });
  assert.equal((await post(body, { "x-omni-sig": wrong.sig, "x-omni-ts": String(wrong.ts), "x-omni-nonce": wrong.nonce })).status, 401);
  // The same body signed under ada's own binding verifies — the check is the binding, nothing else.
  const right = signBrokerRequest(req, { sub: "ada", smono: "1", salt: "aa" });
  assert.equal((await post(body, { "x-omni-sig": right.sig, "x-omni-ts": String(right.ts), "x-omni-nonce": right.nonce })).status, 200);
});

test("a signature over a different action/source than the sealed one does not verify (routing is bound)", async () => {
  const envelope = { action: "delete_issue", payload: { projectId: "p1", issueId: "i1" }, source: "jira", origin: "omniproject", idempotencyKey: "k2", auth: null };
  const body = JSON.stringify({ v: 2, enc: sealPayload(JSON.stringify(envelope)) });
  const benign = signBrokerRequest({ action: "list_issues", source: "jira", idempotencyKey: "k2", origin: "omniproject", body });
  assert.equal((await post(body, { "x-omni-sig": benign.sig, "x-omni-ts": String(benign.ts), "x-omni-nonce": benign.nonce })).status, 401);
});

// ── A misconfigured n8n host fails CLOSED, and says why ─────────────────────────────────────────

test("no key on the n8n host: every request is refused", async () => {
  runtime.env = {};
  await assert.rejects((await broker()).listProjects(USER), /unauthor/i);
  assert.match(String((await post({ action: "list_projects" })).json["message"]), /BROKER_PSK is not set/);
});

test("crypto not allow-listed, or env access blocked (n8n 2.x default): refused with the setting to change", async () => {
  runtime.allowCrypto = false;
  const noCrypto = await post({ v: 2, enc: "p2.AAAA" });
  assert.equal(noCrypto.status, 401);
  assert.match(String(noCrypto.json["message"]), /NODE_FUNCTION_ALLOW_BUILTIN=crypto/);

  Object.assign(runtime, { allowCrypto: true, blockEnv: true });
  const noEnv = await post({ v: 2, enc: "p2.AAAA" });
  assert.equal(noEnv.status, 401);
  assert.match(String(noEnv.json["message"]), /N8N_BLOCK_ENV_ACCESS_IN_NODE=false/);
});

test("OMNI_BROKER_ALLOW_UNSIGNED passes plaintext ONLY while no key is configured", async () => {
  const plain = { action: "list_projects", payload: {}, source: "all", origin: "omniproject", idempotencyKey: "k" };
  runtime.env = { OMNI_BROKER_ALLOW_UNSIGNED: "true" };
  const dev = await post(plain);
  assert.equal(dev.status, 200);
  assert.deepEqual(seen.at(-1)!.auth, { ok: true, sealed: false, probe: false });
  assert.deepEqual(dev.json, backendReply, "an unsealed request gets an unsealed reply");
  // Unsealed (dev) requests carry the credential as a real Authorization header: same presentation.
  const withUser = { ...plain, payload: { userContext: { sub: "ada" } } };
  await post(withUser, { authorization: "Bearer dev-users-token" });
  assert.equal(((seen.at(-1)!.opened!["payload"] as Json)["userContext"] as Json)["token"], "dev-users-token");
  // With a key present the opt-out is ignored: plaintext is still refused.
  runtime.env = { BROKER_PSK: PSK, OMNI_BROKER_ALLOW_UNSIGNED: "true" };
  assert.equal((await post(plain)).status, 401);
});

test("the nonce memory is bounded and forgets what has aged out", async () => {
  const stale = Date.now() - 10 * 60_000;
  runtime.staticData = { omniNonces: Object.fromEntries(Array.from({ length: 50 }, (_v, i) => [`old-${i}`, stale])) };
  await (await broker()).listProjects(USER);
  assert.equal(Object.keys(runtime.staticData["omniNonces"] as Json).length, 1, "expired nonces are pruned");

  const fresh = Date.now();
  runtime.staticData = { omniNonces: Object.fromEntries(Array.from({ length: GATEWAY_AUTH_MAX_NONCES + 25 }, (_v, i) => [`n-${i}`, fresh - 1000 - i])) }; // live, and all signed before the next request
  await (await broker()).listProjects(USER);
  assert.equal(Object.keys(runtime.staticData["omniNonces"] as Json).length, GATEWAY_AUTH_MAX_NONCES, "capped");
});

test("BRK-6: a request signed by a clock running ahead is remembered until it can no longer be fresh", async () => {
  // Signed 4 minutes in the future: it stays fresh for 9 minutes from now. The gate must still remember
  // its nonce 6 minutes from now — remembering it for only 5 minutes after arrival let it replay.
  const realNow = Date.now;
  const captured = await captureGatewayRequest();
  const ahead = realNow() - 4 * 60_000; // run the gate with its clock 4 minutes BEHIND the signer
  try {
    Date.now = () => ahead;
    assert.equal((await post(captured.body, sigHeaders(captured.headers))).status, 200);
    Date.now = () => ahead + 6 * 60_000; // 6 minutes later on the gate's clock: 2 minutes past the signing time
    const replay = await post(captured.body, sigHeaders(captured.headers));
    assert.equal(replay.status, 401);
    assert.match(String(replay.json["message"]), /replayed/);
  } finally { Date.now = realNow; }
});

test("BRK-6: when the nonce memory is full, dropped nonces cannot be replayed (a floor is raised instead)", async () => {
  const captured = await captureGatewayRequest();
  assert.equal((await post(captured.body, sigHeaders(captured.headers))).status, 200);
  const ts = Number(captured.headers["x-omni-ts"]);
  // Flood the memory with newer live nonces so the captured one is the oldest and gets dropped.
  const store = runtime.staticData as { omniNonces: Record<string, number>; omniNonceFloor?: number };
  for (let i = 0; i < GATEWAY_AUTH_MAX_NONCES; i++) store.omniNonces[`flood-${i}`] = ts + 1 + i;
  await (await broker()).listProjects(USER); // one more admitted request triggers the trim
  assert.equal(Object.prototype.hasOwnProperty.call(store.omniNonces, captured.headers["x-omni-nonce"]!), false, "the old nonce was dropped");
  assert.ok((store.omniNonceFloor ?? 0) >= ts, "…and the floor now covers its signing time");
  const replay = await post(captured.body, sigHeaders(captured.headers));
  assert.equal(replay.status, 401, "so replaying it is refused even though its nonce is forgotten");
  assert.match(String(replay.json["message"]), /replay window exceeded/);
});

// ── Every workflow we ship carries the check ────────────────────────────────────────────────────

test("wrapping is idempotent and only refreshes the check's source", () => {
  let n = 0;
  const again = withGatewayAuth(workflow, () => `extra-${n++}`);
  assert.equal(n, 0, "no new nodes for an already-wrapped workflow");
  assert.deepEqual(again, workflow);
});

// ── Security audit BRK-10: what the gate gives away, and a retired key version ─────────────────────
test("BRK-10: by default a refusal does not say which check refused it", async () => {
  runtime.env = { BROKER_PSK: PSK }; // no OMNI_BROKER_VERBOSE_REJECT — the shipped default
  const plain = await post({ action: "list_projects", payload: {} });
  process.env["BROKER_PSK"] = "an-attackers-guess-at-the-key";
  let enc: string;
  try { enc = sealPayload(JSON.stringify({ action: "list_projects", payload: {} })); }
  finally { process.env["BROKER_PSK"] = PSK; }
  const wrongKey = await post({ v: 2, enc });
  const { body, headers } = await captureGatewayRequest();
  assert.equal((await post(body, sigHeaders(headers))).status, 200);
  const replay = await post(body, sigHeaders(headers));
  const forged = await post(body, { ...sigHeaders(headers), "x-omni-sig": "0".repeat(64) });
  for (const r of [plain, wrongKey, replay, forged]) {
    assert.equal(r.status, 401);
    assert.equal(r.json["message"], "gateway authentication failed", "the same words for every refusal");
    assert.deepEqual(r.json["omniAuth"], { ok: false });
  }
});

test("BRK-10: a host that is itself misconfigured still names the missing piece", async () => {
  runtime.env = {};
  assert.match(String((await post({ action: "list_projects" })).json["message"]), /BROKER_PSK is not set/);
  runtime.env = { BROKER_PSK: PSK };
  runtime.allowCrypto = false;
  assert.match(String((await post({ action: "list_projects" })).json["message"]), /NODE_FUNCTION_ALLOW_BUILTIN=crypto/);
});

test("BRK-10: OMNI_BROKER_MIN_KEY_VERSION retires a broker-key version on the n8n side", async () => {
  const { body, headers } = await captureGatewayRequest(); // signed under the gateway's current version, 1
  runtime.env = { BROKER_PSK: PSK, OMNI_BROKER_VERBOSE_REJECT: "true", OMNI_BROKER_MIN_KEY_VERSION: "2" };
  const refused = await post(body, sigHeaders(headers));
  assert.equal(refused.status, 401);
  assert.match(String(refused.json["message"]), /retired key version/);
  assert.equal(backendCalls, 0);
  runtime.env = { BROKER_PSK: PSK, OMNI_BROKER_MIN_KEY_VERSION: "1" };
  assert.equal((await post(body, sigHeaders(headers))).status, 200, "the current version passes; the refused attempt consumed nothing");
});

test("BRK-10: `Seal reply` seals by KEY when it cannot read the gate's verdict (a renamed gate node)", () => {
  // A long marker: the sealed text is random base64url, so a two-character id would turn up in it by
  // chance every few dozen runs.
  const answer = { success: true, data: [{ id: "plaintext-marker-project-0001" }], message: "ok" };
  // The lookup of the gate node fails: with a key on the host the reply is sealed anyway…
  const [sealed] = runCode(SEAL_JS, answer, {});
  assert.equal(typeof sealed!["enc"], "string");
  assert.match(String(sealed!["enc"]), /^r2\./);
  assert.equal(JSON.stringify(sealed).includes("plaintext-marker-project-0001"), false, "no plaintext in the reply");
  // …an unsealed (dev) conversation the gate vouched for is still answered in plaintext…
  assert.deepEqual(runCode(SEAL_JS, answer, { [GATEWAY_AUTH_NODE]: { omniAuth: { ok: true, sealed: false } } })[0], answer);
  // …and a host with no key has nothing to seal with.
  runtime.env = {};
  assert.deepEqual(runCode(SEAL_JS, answer, {})[0], answer);
});
