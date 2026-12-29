/**
 * Gateway authentication for n8n workflows (audit WEBHOOK-1).
 *
 * An n8n webhook URL is, on its own, a bearer secret: whoever can POST to it drives the workflow with
 * n8n's stored backend credentials and a payload of their choosing — no OmniProject session, role, scope
 * or ruleset in the way. The gateway has always sealed and signed what it sends to a broker
 * (docs/BROKER-HTTP-BINDING.md §2a/§2b); what was missing is a workflow that CHECKS. This module is that
 * check, as two n8n Code nodes plus the wiring that puts them around any workflow:
 *
 *   Webhook → Gateway auth → Authentic? ─ yes → Verify probe? ─ no  → …the workflow… → Seal reply → Respond
 *                                        │                      └ yes → Verify ACK (no-op) → Seal reply → Respond
 *                                        └ no  → Reject (401)
 *
 * `Gateway auth` refuses anything that is not a request this deployment's gateway produced:
 *   1. it OPENS the seal — AES-256-GCM under a key derived from `BROKER_PSK` (HKDF-SHA256). Only a holder
 *      of the key can produce a body that opens, so this alone authenticates the sender; a plaintext body
 *      is refused outright (otherwise an attacker would simply not seal);
 *   2. it VERIFIES `X-Omni-Sig` over the canonical request (action, source, idempotency key, origin,
 *      timestamp, nonce, session binding, body hash) under the per-session key;
 *   3. it bounds REPLAY — the timestamp must be within five minutes and the nonce unused.
 * It then hands the opened envelope downstream in the same `{ headers, body }` shape the Webhook node
 * emits, so every `$json.body.…` expression in a backend mapping keeps working unchanged.
 *
 * What the n8n host needs (documented in artifacts/n8n-blueprints/README.md and set in the compose files):
 *   - `BROKER_PSK`                          the same value as the gateway;
 *   - `NODE_FUNCTION_ALLOW_BUILTIN=crypto`  Code nodes may not `require('crypto')` otherwise;
 *   - `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`  n8n 2.x blocks `$env` by default.
 * Each missing piece fails CLOSED with a 401 that names it. `OMNI_BROKER_ALLOW_UNSIGNED=true` — honoured
 * only while `BROKER_PSK` is unset — passes plaintext through, for a local gateway running in dev mode.
 *
 * What the gate gives away, and keeps (security audit BRK-10):
 *   - a refused request is told only that it was refused. WHY (not sealed, seal did not open, bad
 *     signature, stale, replayed, retired key version) is a verdict on the caller's material and is
 *     withheld unless `OMNI_BROKER_VERBOSE_REJECT=true` is set on the n8n host while it is being set up.
 *     A host that is itself misconfigured (no key, crypto or `$env` blocked) still says so: that is the
 *     same answer for every caller and it is how an operator finds the missing piece;
 *   - `OMNI_BROKER_MIN_KEY_VERSION=N` refuses a request signed under a broker-key version below N, which
 *     is how a key revoked in the gateway is retired on the n8n side without changing `BROKER_PSK`;
 *   - the workflow saves NO run data (see {@link NO_EXECUTION_DATA}): the opened request carries
 *     the signed-in user's credential, and n8n would otherwise keep it in its database until pruned.
 *
 * The node sources are plain strings (n8n runs them, not us), kept dependency-free and pure so the
 * gateway's test-suite can execute them against the real signer/sealer.
 */

/** Node names — referenced by wiring, by `$('…')` lookups in generated Code nodes, and by tests. */
export const GATEWAY_AUTH_NODE = "Gateway auth";
export const AUTHENTIC_NODE = "Authentic?";
export const REJECT_NODE = "Reject (unauthenticated)";
/** The IF right after the gate that answers a verify probe with a no-op instead of running the workflow. */
export const VERIFY_PROBE_NODE = "Verify probe?";
export const VERIFY_ACK_NODE = "Verify ACK";
export const VERIFY_RESPOND_NODE = "Respond (verify)";
/** What `Verify probe?` branches on: the gate's own decision, never a second reading of the body. */
export const VERIFY_PROBE_EXPR = "={{ $json.omniAuth.probe }}";
export const SEAL_REPLY_NODE = "Seal reply";

/**
 * Workflow settings that stop n8n persisting run data. Every execution of these workflows holds the
 * OPENED request — the signed-in user's bearer token included — in the data of its first nodes, and
 * n8n's default is to write that to its database and keep it until pruning (security audit BRK-10).
 * With these, n8n 1.x deletes the execution; n8n 2.x keeps a stub holding the request as it ARRIVED
 * (still sealed) until it prunes it. The live-n8n job checks the database for the opened form on both.
 * Applied by {@link withGatewayAuth}, so generated and hand-maintained workflows both carry it. To debug
 * a run, switch saving back on for that workflow in the n8n editor and off again afterwards. The
 * replay memory is workflow STATIC data, which n8n saves separately and is not affected.
 */
export const NO_EXECUTION_DATA = {
  saveDataSuccessExecution: "none",
  saveDataErrorExecution: "none",
  saveManualExecutions: false,
  saveExecutionProgress: false,
} as const;

/** Freshness window for a signed request, and the cap on remembered nonces (both mirrored in the JS). */
export const GATEWAY_AUTH_MAX_AGE_MS = 5 * 60_000;
export const GATEWAY_AUTH_MAX_NONCES = 5000;

/**
 * Shared preamble: load `crypto`, read the key from the n8n environment, and derive the AES key the
 * gateway seals with — HKDF-SHA256(ikm = BROKER_PSK, salt = "omniproject/hkdf/v1", info = "broker-psk/v2"),
 * written out as its two HMACs (RFC 5869, one 32-byte block) so it needs nothing beyond `createHmac`.
 * Leaves `crypto`, `psk`, `problem` (a string when something is missing) and `aesKey()` in scope.
 */
const PREAMBLE = String.raw`let crypto = null;
let psk = '';
let allowUnsigned = false;
let staticVersion = 1;
let minVersion = 0;
let verboseReject = false;
let problem = '';
try { crypto = require('crypto'); } catch (e) { problem = 'n8n does not allow the crypto module in Code nodes (set NODE_FUNCTION_ALLOW_BUILTIN=crypto)'; }
try {
  psk = String($env.BROKER_PSK || '').trim();
  allowUnsigned = String($env.OMNI_BROKER_ALLOW_UNSIGNED || '').trim().toLowerCase() === 'true';
  staticVersion = Number($env.OMNI_BROKER_KEY_VERSION) || 1;
  minVersion = Number($env.OMNI_BROKER_MIN_KEY_VERSION) || 0;
  verboseReject = String($env.OMNI_BROKER_VERBOSE_REJECT || '').trim().toLowerCase() === 'true';
} catch (e) { problem = problem || 'n8n is blocking environment access, so the broker key cannot be read (set N8N_BLOCK_ENV_ACCESS_IN_NODE=false)'; }
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const hkdf = (info) => hmac(hmac(Buffer.from('omniproject/hkdf/v1'), Buffer.from(psk, 'utf8')), Buffer.concat([Buffer.from(info), Buffer.from([1])]));
const aesKey = () => hkdf('broker-psk/v2');
// Replies are sealed under their OWN key, so a request can never be played back as a reply.
const replyKey = () => hkdf('broker-psk/v2/reply');`;

/** The `Gateway auth` Code node (Run Once for All Items). */
export function gatewayAuthJs(): string {
  return String.raw`// OmniProject gateway authentication — GENERATED, do not edit (regenerate the workflow instead).
// Opens the gateway's sealed request and verifies its signature, freshness and single use, so the
// webhook URL alone grants nothing. Needs on this n8n host: BROKER_PSK (same value as the gateway),
// NODE_FUNCTION_ALLOW_BUILTIN=crypto, and on n8n 2.x N8N_BLOCK_ENV_ACCESS_IN_NODE=false.
const MAX_AGE_MS = ${GATEWAY_AUTH_MAX_AGE_MS};
const MAX_NONCES = ${GATEWAY_AUTH_MAX_NONCES};
const input = $input.first().json || {};
const headers = input.headers || {};
const wire = input.body;
// A refusal says THAT the request was refused. The reason is a verdict on the caller's material — it tells
// someone probing the webhook which check their attempt reached — so it is withheld unless the operator
// has switched OMNI_BROKER_VERBOSE_REJECT on while setting the host up. 'setup' marks the refusals that
// describe this HOST (no key, crypto or $env blocked): identical for every caller, and always named.
const deny = (reason, setup) => [{ json: { success: false, data: {}, message: 'gateway authentication failed' + (setup || verboseReject ? ': ' + reason : ''), omniAuth: { ok: false } } }];
// The gateway forwards the signed-in user's credential ONCE: as 'auth' inside the seal, or as the
// Authorization header on an unsealed (dev) request. It puts a token in payload.userContext only on
// writes. Present the credential where workflow nodes read it — headers.authorization and
// payload.userContext.token — so a read reaches the backend as that user too. On a sealed request a
// cleartext Authorization header is not covered by the signature, so it is never trusted.
// A verify probe: the Configurator's dry run. It is sealed but, by protocol, unsigned — so it must never
// reach a backend node. The "Verify probe?" node right after the gate branches on THIS flag, which is
// what keeps "may skip the signature" and "is answered with a no-op" the same set of requests.
const isProbe = (env) => !!env && typeof env === 'object' && (env.verify === true || (!!env.payload && typeof env.payload === 'object' && env.payload.verify === true));
const forwardCredential = (env, sealed) => {
  const out = Object.assign({}, headers);
  if (sealed) delete out.authorization;
  const credential = sealed ? env.auth : out.authorization;
  if (typeof credential !== 'string' || !credential) return out;
  out.authorization = credential;
  const bearer = /^Bearer\s+(\S+)$/i.exec(credential);
  const user = env.payload && typeof env.payload === 'object' ? env.payload.userContext : null;
  if (bearer && user && typeof user === 'object' && !user.token) user.token = bearer[1];
  return out;
};
${PREAMBLE}

if (!psk) {
  // No key on this host. Plaintext is accepted ONLY by explicit opt-in (a local gateway in dev mode).
  if (allowUnsigned && !problem) {
    const plain = wire && typeof wire === 'object' ? wire : {};
    return [{ json: { omniAuth: { ok: true, sealed: false, probe: isProbe(plain) }, headers: forwardCredential(plain, false), body: plain } }];
  }
  return deny(problem || 'BROKER_PSK is not set on the n8n host', true);
}
if (problem) return deny(problem, true);
if (!wire || typeof wire !== 'object' || typeof wire.enc !== 'string' || wire.enc.slice(0, 3) !== 'p2.') return deny('request is not sealed');

let envelope = null;
try {
  const raw = Buffer.from(wire.enc.slice(3), 'base64url');
  if (raw.length < 28) throw new Error('short');
  const opener = crypto.createDecipheriv('aes-256-gcm', aesKey(), raw.subarray(0, 12));
  opener.setAuthTag(raw.subarray(12, 28));
  envelope = JSON.parse(Buffer.concat([opener.update(raw.subarray(28)), opener.final()]).toString('utf8'));
} catch (e) { return deny('seal did not open (wrong key, or tampered)'); }
if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return deny('malformed envelope');

const bind = envelope.__bind && typeof envelope.__bind === 'object' ? envelope.__bind : null;
delete envelope.__bind; // transport-only: never handed to a backend node
const pass = (extra) => [{ json: { omniAuth: Object.assign({ ok: true, sealed: true, probe: false }, extra), headers: forwardCredential(envelope, true), body: envelope } }];

// A dry-run probe: the seal has authenticated its sender, and the next node answers it without
// touching a backend. Everything else must be signed, fresh and unused.
if (isProbe(envelope)) return pass({ probe: true });

const sig = String(headers['x-omni-sig'] || '');
const nonce = String(headers['x-omni-nonce'] || '');
const ts = Number(headers['x-omni-ts']);
if (!sig || !nonce || !Number.isFinite(ts)) return deny('missing request signature');

const text = (v) => String(v === undefined || v === null ? '' : v);
const version = bind && bind.bkver !== undefined && bind.bkver !== null ? bind.bkver : staticVersion;
// A broker-key version the operator has retired on this host. The version travels inside the seal and
// is covered by the signature, so it cannot be raised by anyone who lacks the key for the version claimed.
if (minVersion > 0 && !(Number(version) >= minVersion)) return deny('retired key version');
const master = hmac(psk, 'broker:v' + version).toString('hex');
const key = bind ? hmac(master, [bind.sub, bind.smono, bind.salt].join('\n')).toString('hex') : master;
const bindCanon = bind ? [bind.sub, bind.smono, bind.salt, text(bind.bkver)].join('\x1f') : '';
const bodyHash = crypto.createHash('sha256').update(JSON.stringify({ v: wire.v, enc: wire.enc })).digest('hex');
const canonical = ['v2', 'POST', text(envelope.action), text(envelope.source), text(envelope.idempotencyKey), text(envelope.origin), String(ts), nonce, bindCanon, bodyHash].join('\n');
const expected = hmac(key, canonical).toString('hex');
// Constant-time compare, in plain JS so it behaves identically in every n8n sandbox.
let differs = expected.length ^ sig.length;
for (let i = 0; i < expected.length; i++) differs |= expected.charCodeAt(i) ^ sig.charCodeAt(i % (sig.length || 1));
if (differs !== 0) return deny('bad signature');

const now = Date.now();
if (Math.abs(now - ts) > MAX_AGE_MS) return deny('stale request');

// Single use. Workflow static data persists between production executions; it is not a lock, so under
// concurrent executions this is best-effort — the freshness window above is the hard bound.
//
// Each nonce is remembered against the request's SIGNING time and kept for as long as that request can
// still pass the freshness check (until ts + MAX_AGE_MS). Keeping it only for MAX_AGE_MS after ARRIVAL
// forgot a request signed by a clock running ahead while it was still fresh — a replay window.
// The memory is bounded. When it is full the oldest entries go, and a FLOOR is raised to the newest
// signing time dropped: nothing signed at or before the floor is accepted again, so a dropped nonce can
// never be replayed. Under overload this refuses the oldest in-flight requests rather than forgetting them.
try {
  const store = $getWorkflowStaticData('global');
  const seen = store.omniNonces && typeof store.omniNonces === 'object' ? store.omniNonces : {};
  const floor = Number(store.omniNonceFloor) || 0;
  if (ts <= floor) return deny('stale request (replay window exceeded)');
  const kept = {};
  for (const k of Object.keys(seen)) if (now - seen[k] <= MAX_AGE_MS) kept[k] = seen[k];
  if (Object.prototype.hasOwnProperty.call(kept, nonce)) return deny('replayed request');
  kept[nonce] = ts;
  const keys = Object.keys(kept);
  if (keys.length > MAX_NONCES) {
    const dropped = keys.sort((a, b) => kept[a] - kept[b]).slice(0, keys.length - MAX_NONCES);
    store.omniNonceFloor = Math.max(floor, kept[dropped[dropped.length - 1]]);
    dropped.forEach((k) => { delete kept[k]; });
    // The request being admitted may itself be among the oldest: it is then refused, not half-remembered.
    if (!Object.prototype.hasOwnProperty.call(kept, nonce)) { store.omniNonces = kept; return deny('stale request (replay window exceeded)'); }
  }
  store.omniNonces = kept;
} catch (e) { /* static data unavailable (a manual test run) */ }

return pass({ sub: bind ? text(bind.sub) : null });`;
}

/** The `Seal reply` Code node: answer a sealed request with a sealed reply, so the hop is opaque both ways.
 *  The reply uses the reply-direction key and the `r2.` prefix (the gateway's `openReply`). */
export function sealReplyJs(): string {
  return String.raw`// OmniProject reply sealing — GENERATED, do not edit. A sealed request gets a sealed reply.
const reply = $input.first().json;
${PREAMBLE}
// Seal whenever the request arrived sealed. If the gate's verdict cannot be read — the node was renamed,
// or this node was wired somewhere the gate did not run — fall back to the KEY: a host that holds one
// seals, so a broken lookup can never turn a sealed conversation into a plaintext reply.
let sealed = false;
try { sealed = !!$('${GATEWAY_AUTH_NODE}').first().json.omniAuth.sealed; } catch (e) { sealed = !!psk; }
if (!sealed) return [{ json: reply }];
if (problem || !psk) throw new Error('cannot seal the reply: ' + (problem || 'BROKER_PSK is not set on the n8n host'));
const iv = crypto.randomBytes(12);
const sealer = crypto.createCipheriv('aes-256-gcm', replyKey(), iv);
const body = Buffer.concat([sealer.update(JSON.stringify(reply), 'utf8'), sealer.final()]);
return [{ json: { v: 2, enc: 'r2.' + Buffer.concat([iv, sealer.getAuthTag(), body]).toString('base64url') } }];`;
}

// ── Wiring ──────────────────────────────────────────────────────────────────────────────────────

/** An n8n workflow node, as it appears in workflow JSON. */
export interface N8nNode {
  parameters: Record<string, unknown>;
  id: string;
  name: string;
  type: string;
  typeVersion: number;
  position: [number, number];
  credentials?: Record<string, { id: string; name: string }>;
  notes?: string;
  /** Webhook triggers only: what makes n8n serve the node at `/webhook/<path>`. */
  webhookId?: string;
}
type Node = N8nNode;
type Edge = { node: string; type: "main"; index: number };
/** n8n wires nodes by NAME, addressed by output index. */
export type N8nConnections = Record<string, { main: Edge[][] }>;
type Connections = N8nConnections;

/** The minimum a workflow must look like to be wrapped (both the generator's and n8n's export shape). */
export interface WrappableWorkflow {
  nodes: N8nNode[];
  connections: N8nConnections;
  /** n8n workflow settings; {@link NO_EXECUTION_DATA} is merged in. */
  settings?: Record<string, unknown>;
}

const WEBHOOK_TYPE = "n8n-nodes-base.webhook";
const RESPOND_TYPE = "n8n-nodes-base.respondToWebhook";
const CODE_TYPE = "n8n-nodes-base.code";
/** `$('Webhook')` in any quoting — the lookups that must read the OPENED envelope instead. */
const lookupOf = (name: string) => new RegExp(`\\$\\((['"])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\1\\)`, "g");

/** Deep-rewrite `$('<from>')` → `$('<to>')` in every string of a node's parameters. */
function rewriteLookups<T>(value: T, from: string, to: string): T {
  if (typeof value === "string") return value.replace(lookupOf(from), `$('${to}')`) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => rewriteLookups(v, from, to)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = rewriteLookups(v, from, to);
    return out as T;
  }
  return value;
}

const suffixed = (base: string, n: number) => (n === 0 ? base : `${base} ${n + 1}`);

/**
 * Put gateway authentication around a workflow: every Webhook trigger is followed by
 * `Gateway auth → Authentic?` (false → a 401 `Reject`) and then a `Verify probe?` that answers the
 * Configurator's dry run with a no-op, every Respond-to-Webhook node is preceded by `Seal reply`, and
 * lookups of the raw webhook item are pointed at the opened envelope. The workflow's settings are set
 * to save no run data.
 *
 * Pure, deterministic (ids come from `nextId`) and IDEMPOTENT — wrapping an already-wrapped workflow
 * only refreshes the two Code nodes' source, so the hand-maintained blueprints can be re-run through it
 * whenever the check changes.
 */
export function withGatewayAuth<W extends WrappableWorkflow>(workflow: W, nextId: () => string): W {
  const nodes: Node[] = workflow.nodes.map((n) => ({ ...n }));
  const connections: Connections = {};
  for (const [from, c] of Object.entries(workflow.connections)) connections[from] = { main: c.main.map((out) => out.map((e) => ({ ...e }))) };
  const byName = new Map(nodes.map((n) => [n.name, n]));
  const code = (id: string, name: string, jsCode: string, position: [number, number], notes: string): Node =>
    ({ parameters: { jsCode }, id, name, type: CODE_TYPE, typeVersion: 2, position, notes });

  nodes.filter((n) => n.type === WEBHOOK_TYPE).forEach((webhook, i) => {
    const authName = suffixed(GATEWAY_AUTH_NODE, i);
    const existing = byName.get(authName);
    if (existing) { existing.parameters = { ...existing.parameters, jsCode: gatewayAuthJs() }; return; } // already wrapped: refresh
    const [x, y] = webhook.position;
    const downstream = connections[webhook.name]?.main[0] ?? [];
    // Make room on the canvas: the webhook slides left, the two new nodes take its place.
    webhook.position = [x - 440, y];
    const auth = code(nextId(), authName, gatewayAuthJs(), [x - 220, y],
      "Opens the gateway's sealed request and verifies its signature, freshness and nonce. Needs BROKER_PSK and NODE_FUNCTION_ALLOW_BUILTIN=crypto on this n8n host.");
    const gate: Node = {
      parameters: {
        conditions: {
          options: { caseSensitive: true, typeValidation: "loose" }, combinator: "and",
          conditions: [{ leftValue: "={{ $json.omniAuth.ok }}", rightValue: true, operator: { type: "boolean", operation: "true", singleValue: true } }],
        },
        options: {},
      },
      id: nextId(), name: suffixed(AUTHENTIC_NODE, i), type: "n8n-nodes-base.if", typeVersion: 2, position: [x, y],
      notes: "Only a request the gateway sealed and signed goes any further.",
    };
    const reject: Node = {
      parameters: { respondWith: "firstIncomingItem", options: { responseCode: 401 } },
      id: nextId(), name: suffixed(REJECT_NODE, i), type: RESPOND_TYPE, typeVersion: 1, position: [x, y + 220],
      notes: "401 — the caller did not prove it is the gateway. Nothing downstream ran.",
    };
    nodes.push(auth, gate, reject);
    connections[webhook.name] = { main: [[{ node: auth.name, type: "main", index: 0 }]] };
    connections[auth.name] = { main: [[{ node: gate.name, type: "main", index: 0 }]] };
    connections[gate.name] = { main: [downstream, [{ node: reject.name, type: "main", index: 0 }]] };
    // Anything that looked the raw webhook item up by name must now read the opened envelope.
    for (const n of nodes) if (n !== auth) n.parameters = rewriteLookups(n.parameters, webhook.name, auth.name);
  });

  // A verify probe is let through the gate UNSIGNED (it is a connectivity check), so it must be answered
  // before any backend node. Guarantee that structurally: the gate's "authentic" output leads to exactly
  // one node — a `Verify probe?` IF on the gate's own flag — whose true branch is a no-op acknowledgement.
  // The generator's scaffold already has one; a hand-built workflow gets it here.
  const boolTrue = (leftValue: string) => ({
    options: { caseSensitive: true, typeValidation: "loose" }, combinator: "and",
    conditions: [{ leftValue, rightValue: true, operator: { type: "boolean", operation: "true", singleValue: true } }],
  });
  const taken = () => new Set(nodes.map((n) => n.name));
  const unused = (base: string) => (taken().has(base) ? `${base} (gate)` : base);
  nodes.filter((n) => n.type === WEBHOOK_TYPE).forEach((webhook, i) => {
    const gate = nodes.find((n) => n.name === suffixed(AUTHENTIC_NODE, i));
    if (!gate) return;
    const wired = connections[gate.name]!;
    const onward = wired.main[0] ?? [];
    const first = onward.length === 1 ? nodes.find((n) => n.name === onward[0]!.node) : undefined;
    if (first && first.type === "n8n-nodes-base.if" && first.name.startsWith(VERIFY_PROBE_NODE)) {
      first.parameters = { ...first.parameters, conditions: boolTrue(VERIFY_PROBE_EXPR) }; // already there: pin the condition
      return;
    }
    // Slide the gate one slot left; the probe check takes its place and the ACK sits above the main line.
    const [x, y] = gate.position;
    const authName = suffixed(GATEWAY_AUTH_NODE, i);
    const rejectName = wired.main[1]?.[0]?.node;
    for (const n of nodes) if (n === webhook || n === gate || n.name === authName || n.name === rejectName) n.position = [n.position[0] - 220, n.position[1]];
    const probe: Node = {
      parameters: { conditions: boolTrue(VERIFY_PROBE_EXPR), options: {} },
      id: nextId(), name: unused(suffixed(VERIFY_PROBE_NODE, i)), type: "n8n-nodes-base.if", typeVersion: 2, position: [x, y],
      notes: "A verify probe is answered here with a no-op acknowledgement — it never reaches a backend node.",
    };
    nodes.push(probe);
    const ack = code(nextId(), unused(suffixed(VERIFY_ACK_NODE, i)),
      "// No-op acknowledgement for the OmniProject workflow verifier.\nconst body = $input.first().json.body || {};\nreturn [{ json: { success: true, data: { action: body.action, verified: true }, message: 'verify ok' } }];",
      [x, y - 240], "Acknowledges a verify probe. No backend call.");
    nodes.push(ack);
    const respond: Node = {
      parameters: { respondWith: "firstIncomingItem", options: {} },
      id: nextId(), name: unused(suffixed(VERIFY_RESPOND_NODE, i)), type: RESPOND_TYPE, typeVersion: 1, position: [x + 220, y - 240],
      notes: "Returns the verify acknowledgement.",
    };
    nodes.push(respond);
    connections[gate.name] = { main: [[{ node: probe.name, type: "main", index: 0 }], wired.main[1] ?? []] };
    connections[probe.name] = { main: [[{ node: ack.name, type: "main", index: 0 }], onward] };
    connections[ack.name] = { main: [[{ node: respond.name, type: "main", index: 0 }]] };
  });

  const rejectNames = new Set(nodes.filter((n) => n.type === RESPOND_TYPE && n.name.startsWith(REJECT_NODE)).map((n) => n.name));
  nodes.filter((n) => n.type === RESPOND_TYPE && !rejectNames.has(n.name)).forEach((respond, i) => {
    const sealName = suffixed(SEAL_REPLY_NODE, i);
    const existing = nodes.find((n) => n.name === sealName);
    if (existing) { existing.parameters = { ...existing.parameters, jsCode: sealReplyJs() }; return; }
    const [x, y] = respond.position;
    respond.position = [x + 220, y];
    const seal = code(nextId(), sealName, sealReplyJs(), [x, y], "Seals the reply when the request arrived sealed, so the hop is opaque in both directions.");
    nodes.push(seal);
    for (const c of Object.values(connections)) for (const out of c.main) for (const e of out) if (e.node === respond.name) e.node = seal.name;
    connections[seal.name] = { main: [[{ node: respond.name, type: "main", index: 0 }]] };
  });

  // A workflow with no webhook never opens a gateway request, so its settings are its own.
  if (!nodes.some((n) => n.type === WEBHOOK_TYPE)) return { ...workflow, nodes, connections };
  // The opened request (and with it the user's credential) must not be written to n8n's database.
  return { ...workflow, nodes, connections, settings: { ...(workflow.settings ?? {}), ...NO_EXECUTION_DATA } };
}
