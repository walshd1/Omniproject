/**
 * verify-n8n-live — prove the gateway-authentication gate against a REAL, running n8n.
 *
 * Every other test of the gate runs our Code-node source in a stand-in for n8n's runtime. This one
 * does not stand in for anything on the n8n side: CI imports a generated workflow into the pinned n8n
 * container from the compose file, activates it, and this script drives its production webhook with
 * the REAL gateway (`ReferenceBroker` — the real seal, the real per-session signature, the real reply
 * handling). A small backend it starts itself stands in for the vendor API behind n8n, so an
 * authentic call runs the whole path:
 *
 *     gateway ──sealed+signed──▶ n8n webhook ▶ Gateway auth ▶ route ▶ HTTP node ──▶ (this backend)
 *     gateway ◀──sealed reply── Respond ◀ Seal reply ◀ Normalize ◀──────────────────────┘
 *
 * It plays three parts:
 *   1. an OUTSIDER who knows only the webhook URL          → refused, backend never touched;
 *   2. the GATEWAY (verify probes, a read, a write)        → served, reply sealed, user token forwarded;
 *   3. an ATTACKER holding one captured gateway request    → replay / tamper / stripped signature refused.
 *
 * Usage (CI: the `n8n-live` job; locally: any n8n with a generated workflow active):
 *   BROKER_PSK=<the key n8n has> N8N_LIVE_URL=http://127.0.0.1:5678/webhook/omniproject \
 *     pnpm --filter @workspace/scripts run verify-n8n-live
 * n8n must reach the backend this script starts: OPENPROJECT_INSTANCE_URL on the n8n host has to point
 * at MOCK_BACKEND_PORT on this machine (the CI compose override does that).
 */
import http from "node:http";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { green, red, bold, dim } from "./lib/ansi";

type Json = Record<string, unknown>;

/** The signed-in user, as the gateway hands one to its broker client. */
interface Actor {
  sub: string; email: string; name: string; role: "admin"; token: string; authHeader: string;
  sessionBind: { sub: string; smono: string; salt: string };
}
/** The part of the gateway's broker client this script drives. */
interface Gateway {
  listProjects(ctx: Actor): Promise<unknown>;
  writeIssue(ctx: Actor, op: "create" | "update" | "delete", input: { projectId: string; title: string }): Promise<unknown>;
}
interface Probe { action: string; ok: boolean; status: number; verifyAware: boolean; message?: string }
interface GatewayModule {
  ReferenceBroker: new () => Gateway;
  probeVerifiableActions(url: string, projectId: string): Promise<Probe[]>;
}

const N8N_URL = process.env["N8N_LIVE_URL"] ?? "http://127.0.0.1:5678/webhook/omniproject";
const PSK = process.env["BROKER_PSK"] ?? "";
const MOCK_PORT = Number(process.env["MOCK_BACKEND_PORT"] ?? "18080");
const MOCK_HOST = process.env["MOCK_BACKEND_HOST"] ?? "0.0.0.0"; // n8n reaches it from its container
const USER_TOKEN = "users-own-token-" + crypto.randomBytes(6).toString("hex");

// The gateway reads its broker URL from the environment at import time, so pin it BEFORE any gateway
// module loads (hence the dynamic imports below).
process.env["BROKER_URL"] = N8N_URL;
process.env["LOG_LEVEL"] ??= "warn"; // the gateway's own audit lines would bury the results

// ── The vendor API behind n8n ────────────────────────────────────────────────────────────────────
interface BackendHit { method: string; path: string; authorization: string | undefined; idempotencyKey: string | undefined; body: string }
const backendHits: BackendHit[] = [];
const PROJECTS = [
  { id: "p1", name: "Programme One", description: "live-n8n fixture" },
  { id: "p2", name: "Programme Two", description: "live-n8n fixture" },
];
const backend = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    backendHits.push({ method: req.method ?? "", path: req.url ?? "", authorization: req.headers.authorization, idempotencyKey: req.headers["x-omniproject-idempotency-key"] as string | undefined, body });
    const json = (status: number, value: unknown) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    if (req.method === "GET" && req.url === "/api/v3/projects") return json(200, PROJECTS);
    if (req.method === "POST" && req.url === "/api/v3/work_packages") return json(201, { id: "wp-1", created: true, received: body ? JSON.parse(body) : null });
    return json(404, { error: "not found" });
  });
});

// ── Reporting ────────────────────────────────────────────────────────────────────────────────────
const results: { name: string; ok: boolean; detail?: string }[] = [];
function check(name: string, ok: boolean, detail?: string): void {
  results.push({ name, ok, ...(detail ? { detail } : {}) });
  console.log(`  ${ok ? green("✓") : red("✗")} ${name}${!ok && detail ? `\n      ${dim(detail)}` : ""}`);
}
const brief = (v: unknown): string => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s && s.length > 600 ? s.slice(0, 600) + "…" : String(s);
};

interface Reply { status: number; text: string; json: Json | null }
/** POST straight at the webhook, exactly as given — no gateway code involved. */
async function post(body: string, headers: Record<string, string> = {}): Promise<Reply> {
  const res = await fetch(N8N_URL, { method: "POST", headers: { "content-type": "application/json", ...headers }, body, signal: AbortSignal.timeout(20_000) });
  const text = await res.text();
  let json: Json | null = null;
  try { json = text ? (JSON.parse(text) as Json) : null; } catch { json = null; }
  return { status: res.status, text, json };
}
/** A refusal is a 401 whose body admits nothing and names the reason, with no backend call made. */
function expectRefused(name: string, r: Reply, hitsBefore: number): void {
  const message = typeof r.json?.["message"] === "string" ? (r.json["message"] as string) : "";
  const ok = r.status === 401 && r.json?.["success"] === false && /gateway authentication failed/.test(message) && backendHits.length === hitsBefore;
  check(name, ok, ok ? undefined : `expected 401 + "gateway authentication failed" and no backend call; got ${r.status} ${brief(r.text)} (backend calls: ${backendHits.length - hitsBefore})`);
}

async function main(): Promise<number> {
  if (PSK.length < 24) {
    console.error(red("verify-n8n-live: BROKER_PSK must be set to the same key the n8n host has (≥24 chars)."));
    return 2;
  }
  await new Promise<void>((resolve, reject) => { backend.once("error", reject); backend.listen(MOCK_PORT, MOCK_HOST, () => resolve()); });
  console.log(bold(`\nverify-n8n-live → ${N8N_URL}`));
  console.log(dim(`  backend fixture on ${MOCK_HOST}:${(backend.address() as AddressInfo).port}\n`));

  // The gateway's broker client, loaded at run time through a non-literal path: its module graph is the
  // whole gateway (Express, routes, tracing), which this tooling package deliberately does not typecheck.
  // What this script uses of it is declared in `Gateway` / `GatewayModule` below.
  const gatewayModule = "../../artifacts/api-server/src/broker/reference-broker";
  const { ReferenceBroker, probeVerifiableActions } = (await import(gatewayModule)) as GatewayModule;
  const settingsModule = "../../artifacts/api-server/src/lib/settings";
  const { updateSettings } = (await import(settingsModule)) as { updateSettings(patch: { brokerUrl: string }): unknown };
  const { sealPayload, sealReply, openReply } = await import("../../artifacts/api-server/src/lib/broker-psk");
  const { signBrokerRequest } = await import("../../artifacts/api-server/src/lib/broker-hmac");
  updateSettings({ brokerUrl: N8N_URL });
  const gateway = new ReferenceBroker();
  // A signed-in user exactly as the gateway builds one from a session (contextFromReq): the access
  // token, the same token as the Authorization to forward, and the per-session signing binding.
  const USER: Actor = {
    sub: "ada", email: "ada@example.test", name: "Ada", role: "admin", token: USER_TOKEN, authHeader: `Bearer ${USER_TOKEN}`,
    sessionBind: { sub: "ada", smono: "123456789", salt: crypto.randomBytes(16).toString("hex") },
  };

  /** Seal + sign an envelope by hand under the static broker key (no user session), like an operator tool. */
  const sealedSigned = (envelope: Json, opts: { sign?: boolean; ageMs?: number } = {}): { body: string; headers: Record<string, string> } => {
    const body = JSON.stringify({ v: 2, enc: sealPayload(JSON.stringify({ ...envelope, auth: `Bearer ${USER_TOKEN}` })) });
    const headers: Record<string, string> = { "X-OmniProject-Enc": "p2" };
    if (opts.sign !== false) {
      const realNow = Date.now;
      if (opts.ageMs) Date.now = () => realNow() - opts.ageMs!; // sign as if it were sent earlier
      try {
        const sig = signBrokerRequest({ action: String(envelope["action"]), source: String(envelope["source"]), idempotencyKey: String(envelope["idempotencyKey"]), origin: String(envelope["origin"]), body });
        Object.assign(headers, { "X-Omni-Sig": sig.sig, "X-Omni-Ts": String(sig.ts), "X-Omni-Nonce": sig.nonce });
      } finally { Date.now = realNow; }
    }
    return { body, headers };
  };
  const envelope = (action: string, payload: Json = {}): Json => ({
    action, payload: { ...payload, origin: "omniproject", userContext: { sub: "ada", email: "ada@example.test", role: "admin" } },
    source: "all", origin: "omniproject", idempotencyKey: crypto.randomUUID(),
  });

  /** Capture the exact bytes + headers the real gateway sends for one session-bound call. */
  const captureGatewayRequest = async (): Promise<{ body: string; headers: Record<string, string> }> => {
    let captured: { body: string; headers: Record<string, string> } | null = null;
    const tap = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        captured = { body: raw, headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)])) };
        // The gateway refuses a reply that is not sealed under the reply key, so the tap answers as a broker would.
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ v: 2, enc: sealReply(JSON.stringify({ success: true, data: [] })) }));
      });
    });
    await new Promise<void>((r) => tap.listen(0, "127.0.0.1", () => r()));
    const tapUrl = `http://127.0.0.1:${(tap.address() as AddressInfo).port}`;
    process.env["BROKER_URL"] = tapUrl; updateSettings({ brokerUrl: tapUrl });
    try { await gateway.listProjects(USER); }
    finally {
      process.env["BROKER_URL"] = N8N_URL; updateSettings({ brokerUrl: N8N_URL });
      await new Promise<void>((r) => tap.close(() => r()));
    }
    if (!captured) throw new Error("the gateway sent no request to the tap");
    return captured;
  };
  const wire = (h: Record<string, string>): Record<string, string> =>
    Object.fromEntries(Object.entries(h).filter(([k]) => k.startsWith("x-omni")));

  // Is a workflow serving this URL at all? Without this, a missing workflow reads as 22 separate failures.
  const hello = await post("{}").catch((err: Error) => ({ status: 0, text: err.message, json: null }));
  if (hello.status === 0 || hello.status === 404) {
    console.error(red(`No workflow is serving ${N8N_URL} (${hello.status === 0 ? hello.text : "HTTP 404"}).`));
    console.error(dim("  Import a generated workflow, activate it, and (re)start n8n — see scripts/ci/n8n-live.sh.\n"));
    return 2;
  }

  // ── 1. An outsider who knows only the URL ────────────────────────────────────────────────────
  console.log(bold("An outsider who knows only the webhook URL"));
  {
    let before = backendHits.length;
    expectRefused("a plaintext request is refused", await post(JSON.stringify(envelope("list_projects"))), before);
    before = backendHits.length;
    expectRefused("a plaintext write is refused", await post(JSON.stringify(envelope("create_issue", { projectId: "p1", title: "injected" }))), before);
    before = backendHits.length;
    expectRefused("a plaintext verify probe is refused", await post(JSON.stringify({ ...envelope("list_projects"), verify: true })), before);
    before = backendHits.length;
    // Right shape, wrong key: seal + sign under a key the workflow does not hold.
    const realKey = process.env["BROKER_PSK"];
    process.env["BROKER_PSK"] = "not-the-shared-key-" + crypto.randomBytes(12).toString("hex");
    let forged: { body: string; headers: Record<string, string> };
    try { forged = sealedSigned(envelope("list_projects")); } finally { process.env["BROKER_PSK"] = realKey; }
    expectRefused("a request sealed and signed under a different key is refused", await post(forged.body, forged.headers), before);
  }

  // ── 2. The gateway ───────────────────────────────────────────────────────────────────────────
  console.log(bold("\nThe gateway"));
  {
    const before = backendHits.length;
    const probes = await probeVerifiableActions(N8N_URL, "sample");
    const failed = probes.filter((p) => !p.ok || !p.verifyAware);
    check(`the Configurator's verify probes are acknowledged (${probes.length} actions)`, probes.length > 0 && failed.length === 0,
      `failing probes: ${brief(failed.slice(0, 3))}`);
    check("verify probes never reach the backend", backendHits.length === before, `${backendHits.length - before} backend call(s) during probing`);
  }
  {
    // A probe is sealed but, by protocol, unsigned — so whatever it names, it must get the no-op and
    // nothing else. Send a WRITE as a probe, flagged the other way the contract allows (in the payload).
    const before = backendHits.length;
    const probe = { action: "create_issue", payload: { projectId: "p1", title: "must never be created", verify: true }, source: "all", origin: "omniproject" };
    const r = await post(JSON.stringify({ v: 1, enc: sealPayload(JSON.stringify(probe)) }), { "X-OmniProject-Enc": "p2" });
    const opened = typeof r.json?.["enc"] === "string" ? openReply(r.json["enc"] as string) : null;
    const reply = opened ? (JSON.parse(opened) as { success?: boolean; data?: { verified?: boolean } }) : null;
    check("a write sent as a verify probe gets the no-op acknowledgement and no backend call",
      r.status === 200 && reply?.success === true && reply.data?.verified === true && backendHits.length === before,
      `got ${r.status} ${brief(reply ?? r.text)} (backend calls: ${backendHits.length - before})`);
  }
  {
    const before = backendHits.length;
    try {
      const projects = await gateway.listProjects(USER);
      check("a session-signed read returns the backend's data through the sealed reply",
        JSON.stringify(projects) === JSON.stringify(PROJECTS), `got ${brief(projects)}`);
    } catch (err) {
      check("a session-signed read returns the backend's data through the sealed reply", false, `gateway call failed: ${(err as Error).message}`);
    }
    const hit = backendHits.slice(before).find((h) => h.method === "GET" && h.path === "/api/v3/projects");
    check("n8n called the backend exactly once for it", backendHits.length === before + 1 && !!hit, `backend calls: ${brief(backendHits.slice(before))}`);
    check("the backend was called as the signed-in user (their token, forwarded inside the seal)",
      hit?.authorization === `Bearer ${USER_TOKEN}`, `Authorization seen by the backend: ${brief(hit?.authorization)}`);
  }
  {
    const before = backendHits.length;
    try {
      const issue = (await gateway.writeIssue(USER, "create", { projectId: "p1", title: "Created through live n8n" })) as Json | null;
      check("a session-signed write reaches the backend and its result comes back", issue?.["id"] === "wp-1" && issue?.["created"] === true, `got ${brief(issue)}`);
    } catch (err) {
      check("a session-signed write reaches the backend and its result comes back", false, `gateway call failed: ${(err as Error).message}`);
    }
    const hit = backendHits.slice(before).find((h) => h.method === "POST" && h.path === "/api/v3/work_packages");
    check("the write hit the backend once, as the user", backendHits.length === before + 1 && hit?.authorization === `Bearer ${USER_TOKEN}`,
      `backend calls: ${brief(backendHits.slice(before))}`);
    const sent = hit?.body ? (JSON.parse(hit.body) as Json) : null;
    check("…with the payload the gateway sealed and its idempotency key", sent?.["subject"] === "Created through live n8n" && !!hit?.idempotencyKey,
      `backend received: ${brief(hit)}`);
  }
  {
    // The reply on the wire, without the gateway unwrapping it: ciphertext, nothing in the clear.
    const req = sealedSigned(envelope("list_projects"));
    const r = await post(req.body, req.headers);
    const enc = typeof r.json?.["enc"] === "string" ? (r.json["enc"] as string) : "";
    check("the reply on the wire is sealed (no data in the clear)", r.status === 200 && enc.startsWith("r2.") && !("data" in (r.json ?? {})) && !r.text.includes("Programme One"),
      `got ${r.status} ${brief(r.text)}`);
    const opened = enc ? openReply(enc) : null;
    const reply = opened ? (JSON.parse(opened) as Json) : null;
    check("…and opens under the shared key to the backend's data", reply?.["success"] === true && JSON.stringify(reply["data"]) === JSON.stringify(PROJECTS), `opened: ${brief(reply)}`);
  }

  // ── 3. An attacker holding one captured gateway request ──────────────────────────────────────
  console.log(bold("\nAn attacker holding a captured gateway request"));
  {
    const captured = await captureGatewayRequest();
    let before = backendHits.length;
    const first = await post(captured.body, wire(captured.headers));
    check("the captured request is authentic the first time it arrives", first.status === 200 && backendHits.length === before + 1, `got ${first.status} ${brief(first.text)}`);
    before = backendHits.length;
    expectRefused("replaying it is refused (the nonce was remembered across executions)", await post(captured.body, wire(captured.headers)), before);
  }
  {
    const captured = await captureGatewayRequest();
    const other = await captureGatewayRequest();
    const h = wire(captured.headers);
    let before = backendHits.length;
    const parsed = JSON.parse(captured.body) as { v: number; enc: string };
    // One character changed in the middle of the ciphertext (every bit there is significant).
    const at = Math.floor(parsed.enc.length / 2);
    const flipped = parsed.enc.slice(0, at) + (parsed.enc[at] === "A" ? "B" : "A") + parsed.enc.slice(at + 1);
    expectRefused("a tampered body is refused", await post(JSON.stringify({ ...parsed, enc: flipped }), h), before);
    before = backendHits.length;
    const { ["x-omni-sig"]: _sig, ...unsigned } = h;
    expectRefused("the same request with its signature stripped is refused", await post(captured.body, unsigned), before);
    before = backendHits.length;
    expectRefused("the same request carrying another request's signature is refused", await post(captured.body, { ...h, "x-omni-sig": other.headers["x-omni-sig"]! }), before);
    before = backendHits.length;
    // Still unused, still authentic: nothing above consumed its nonce or poisoned the workflow.
    const ok = await post(captured.body, h);
    check("…and the untouched original is still served afterwards", ok.status === 200 && backendHits.length === before + 1, `got ${ok.status} ${brief(ok.text)}`);
  }
  {
    let before = backendHits.length;
    const stale = sealedSigned(envelope("list_projects"), { ageMs: 10 * 60_000 });
    expectRefused("a correctly signed but 10-minute-old request is refused", await post(stale.body, stale.headers), before);
    before = backendHits.length;
    const unsignedReal = sealedSigned(envelope("list_projects"), { sign: false });
    expectRefused("a correctly sealed but unsigned request is refused (only verify probes may be unsigned)", await post(unsignedReal.body, unsignedReal.headers), before);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(failed.length === 0
    ? bold(green(`\n✓ All ${results.length} checks passed against live n8n.\n`))
    : bold(red(`\n✗ ${failed.length} of ${results.length} checks failed against live n8n.\n`)));
  return failed.length === 0 ? 0 : 1;
}

main()
  .catch((err) => { console.error(red(`verify-n8n-live crashed: ${(err as Error).stack ?? err}`)); return 1; })
  .then((code) => { backend.close(); process.exit(code); });
