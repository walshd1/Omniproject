import crypto from "node:crypto";
import { getSettings } from "../../lib/settings";
import { safeParseJson } from "../../lib/safe-json";
import { configuredBrokerUrl } from "../../lib/broker-url";
import { assertResidency } from "../../lib/data-residency";
import { currentEndpointOverride } from "../endpoint-context";
import { recordAudit } from "../../lib/audit";
import { INDICATIVE_FX_RATES } from "../../lib/fx-fallback";
import { VERIFIABLE_ACTIONS } from "../verifiable-actions";
import { poolMap } from "../../lib/concurrency-pool";
import { actorKey } from "../cache";
import {
  BrokerError,
  type Broker,
  type ActorContext,
  type Project,
  type Issue,
  type IssueWrite,
  type ProjectWrite,
  type ProjectMember,
  type TaskItem,
  type TaskItemWrite,
  type TaskComment,
  type TaskCommentWrite,
  type TaskAttachment,
  type TaskAttachmentWrite,
  type Summary,
  type HistoryPoint,
  type HistoryState,
  type Baseline,
  type PortfolioRow,
  type FxRates,
  type CapabilityFlags,
  type VerifyReport,
  type Row,
} from "../types";
import { GATEWAY_ORIGIN, REQUEST_HEADERS, type BrokerEnvelope } from "../contract";
import { addUpstreamMs } from "../../lib/request-timing";
import { assertEgressAllowed } from "../../lib/egress";
import { pskEnabled, sealPayload, openPayload, openReply, isRequestDirectionToken, PSK_HEADER, PSK_PREFIX } from "../../lib/broker-psk";
import { signBrokerRequest, verifyBrokerResponse, type CanonicalRequest } from "../../lib/broker-hmac";
import { currentVersion } from "../../lib/key-registry";
import { envInt, isTruthy } from "../../lib/env-config";
import { logger } from "../../lib/logger";
import type { SessionBind } from "../../lib/session-key";
import { assertSafeBrokerPayload, assertSafeAuthHeader } from "../../lib/payload-guard";
import { currentTraceparent } from "../../lib/tracing";
import { brokerFetch } from "../../lib/broker-transport";
import { isTimeoutError } from "../../lib/timeout-error";
import type { RequestInit as BrokerRequestInit, Response as BrokerResponse } from "undici";

/**
 * n8n broker — THE one place that knows the broker is n8n.
 *
 * Every n8n-specific detail lives here and nowhere else: the webhook URL, the
 * `{ action, payload, source, origin, idempotencyKey }` envelope + matching
 * `X-OmniProject-*` headers, the per-user-context block for impersonation, the
 * idempotency key, response unwrapping (`{ success, data, message }`), and the
 * upstream→`BrokerError` mapping. Each domain method translates to its n8n
 * action + source label; nothing above the seam ever sees these strings.
 *
 * This module is the sole exception in the architecture guard (docs/BROKER.md).
 */

/**
 * The single broker webhook URL from the environment, via the neutral resolver (which owns the
 * deprecated `N8N_WEBHOOK_URL` alias). `BROKER_URL` is the current, broker-neutral name; the
 * alias is a code-only safety net for pre-0.2.0 deployments.
 */
function brokerUrlFromEnv(): string | undefined {
  return configuredBrokerUrl();
}

/** True when a broker is wired via the environment (selection signal at boot). */
const ENV_WEBHOOK = brokerUrlFromEnv();
export const BROKER_ENV_CONFIGURED = !!ENV_WEBHOOK;

/** The canonical response envelope (see broker/contract.ts). */
type AdapterResult<T = unknown> = BrokerEnvelope<T>;

const DEFAULT_WEBHOOK = "http://localhost:5678/webhook/omniproject";

/** Concurrency bound for the `verify()` probe fan-out over VERIFIABLE_ACTIONS. */
const VERIFY_PROBE_FANOUT_LIMIT = 5;

/**
 * The pool of n8n webhook endpoints. For horizontal scale, set `BROKER_URLS` to a
 * comma-separated list of n8n instances and the adapter load-balances across them
 * (round-robin) with connection-level failover. Otherwise the single
 * settings/env URL is used. Read live so config changes take effect without a
 * restart. This is entirely below the seam — nothing above ReferenceBroker knows.
 */
export function webhookPool(): string[] {
  const pool = resolvePool();
  // Data-residency guard (opt-in, fail-closed): refuse — before any egress — a pool that
  // would route to an endpoint outside the deployment's allowed region(s). No-op when unset.
  assertResidency(pool);
  return pool;
}

function resolvePool(): string[] {
  // A per-kind routing scope (the broker router) overrides the pool for this call —
  // so a command routed to a specific connected broker kind hits that kind's URL.
  const routed = currentEndpointOverride();
  if (routed) return routed;
  const list = process.env["BROKER_URLS"]?.trim();
  if (list) {
    const urls = list.split(",").map((u) => u.trim()).filter(Boolean);
    if (urls.length) return urls;
  }
  return [getSettings().brokerUrl || brokerUrlFromEnv() || DEFAULT_WEBHOOK];
}

let rrCounter = 0;

/** The pool rotated by a round-robin offset, so consecutive calls spread load
 *  and a failed instance is followed by the next one. */
export function orderedTargets(): string[] {
  const pool = webhookPool();
  if (pool.length <= 1) return pool;
  const offset = rrCounter++ % pool.length;
  return [...pool.slice(offset), ...pool.slice(0, offset)];
}

function webhookUrl(): string {
  // The first instance — for single-shot probes (the verifier).
  return webhookPool()[0]!;
}

/**
 * Deterministic idempotency key:
 *   sha256(action + projectId + issueId + omniInstanceId + timestamp_rounded_to_nearest_minute)
 * Identical actions on the same entity within the same minute collapse to the
 * same key, letting n8n drop duplicate triggers / webhook storms.
 *
 * A CREATE carries neither projectId nor issueId (the entity doesn't exist yet), so without a
 * third dimension every create in a given minute — a single UI double-submit OR a legitimate batch
 * of N distinct new projects — collapses to ONE key, and n8n drops all but the first. The
 * gateway-minted per-create correlation GUID (`omniInstanceId`, server-minted once per create,
 * unique per project) distinguishes them: distinct creates get distinct keys, while a transport
 * redelivery of the SAME create still carries the same GUID and is still deduped. For updates it's
 * absent, so their key is unchanged.
 */
export function idempotencyKey(action: string, payload: Record<string, unknown>): string {
  const projectId = String(payload["projectId"] ?? "");
  const issueId = String(payload["issueId"] ?? "");
  const instance = String(payload["omniInstanceId"] ?? "");
  const minute = Math.round(Date.now() / 60_000);
  return crypto.createHash("sha256").update(`${action}:${projectId}:${issueId}:${instance}:${minute}`).digest("hex");
}

/** The backend routing hint sent as the "source" for CRUD/list actions. */
function backendSource(): string {
  return getSettings().backendSource;
}

/** The plaintext envelope callBroker sends (or seals under PSK) + the bookkeeping
 *  (idempotency key, actor) the rest of the call needs. */
interface BuiltEnvelope {
  envelope: { action: string; payload: Record<string, unknown>; source: string; origin: string; idempotencyKey: string };
  actor: { sub: string | undefined; email: string | undefined; name: string | undefined; role: string | undefined; token: string | undefined } | undefined;
  key: string;
  origin: string;
}

/**
 * Step 1: assemble the envelope — origin, idempotency key, the per-user-context
 * block (when `withActor`), and the injection guards. Everything downstream
 * (signing, sending, auditing) is derived from this.
 */
function buildEnvelope(
  action: string,
  payload: Record<string, unknown>,
  opts: { ctx: ActorContext; source: string; withActor: boolean },
): BuiltEnvelope {
  const origin = GATEWAY_ORIGIN;
  const key = idempotencyKey(action, payload);
  // Audit/return actor: unchanged — present only for actor'd (write) calls.
  const actor = opts.withActor
    ? { sub: opts.ctx.sub, email: opts.ctx.email, name: opts.ctx.name, role: opts.ctx.role, token: opts.ctx.token }
    : undefined;

  // Forwarded userContext: ALWAYS carry the verified identity + DATA scope so the backend can
  // authorize BOTH reads and writes per-user/per-programme (it rides in the PSK-signed envelope,
  // so the backend can confirm it wasn't client-forged). Include the write token only on writes.
  const identity = opts.ctx.sub
    ? { sub: opts.ctx.sub, email: opts.ctx.email, name: opts.ctx.name, role: opts.ctx.role, ...(opts.ctx.scope ? { scope: opts.ctx.scope } : {}) }
    : undefined;
  const userContext = identity
    ? { ...identity, ...(opts.withActor ? { token: opts.ctx.token } : {}) }
    : undefined;

  const enrichedPayload: Record<string, unknown> = {
    ...payload,
    origin,
    ...(userContext ? { userContext } : {}),
  };

  // Injection guard at the egress: no control characters anywhere (CRLF/NUL header &
  // response splitting), and identifier-shaped fields carry no URL-structural characters
  // (so a crafted id can't reshape the backend request path/query). Broker-agnostic
  // defence-in-depth — a hostile value never reaches the backend.
  assertSafeBrokerPayload(enrichedPayload);
  assertSafeAuthHeader(opts.ctx.authHeader);

  // The plaintext request envelope. When PSK is OFF this is the body and the
  // routing details ride in X-OmniProject-* headers + Authorization (TLS is then
  // what protects them on the wire — see lib/broker-psk.ts for the hierarchy).
  const envelope = { action, payload: enrichedPayload, source: opts.source, origin, idempotencyKey: key };
  return { envelope, actor, key, origin };
}

/**
 * Step 2: turn the envelope into a signed, optionally-sealed `RequestInit` —
 * PSK encryption (or plain headers), the detached HMAC signature (+ session
 * binding), and the trace context. `psk` is threaded in (rather than
 * re-read) so the encrypt decision here and the decrypt decision in
 * `unwrapResponse` always agree, even though `pskEnabled()` is just an env read.
 */
function signAndEncrypt(envelope: BuiltEnvelope["envelope"], ctx: ActorContext, psk: boolean): BrokerRequestInit {
  // Stamp the broker-key version onto the binding up-front so the SAME bound value is
  // sealed into the envelope (F2, PSK path) and used to key the signature (F3).
  const bind = ctx.sessionBind ? { ...ctx.sessionBind, bkver: ctx.sessionBind.bkver ?? currentVersion("broker") } : undefined;

  // When PSK is ON, encrypt the WHOLE envelope including the forwarded auth token AND the
  // session binding (F2), and send only an opaque ciphertext + a version marker. Nothing
  // sensitive — not the action, the backend source, the bearer token, nor the acting
  // user's identity (the binding `sub`) — appears in cleartext on the wire, so a packet
  // capture on a plaintext hop sees ciphertext, not a breach.
  const init: BrokerRequestInit = psk
    ? {
        method: "POST",
        headers: { "Content-Type": "application/json", [PSK_HEADER]: PSK_PREFIX.replace(/\.$/, "") },
        body: JSON.stringify({ v: 2, enc: sealPayload(JSON.stringify({ ...envelope, auth: ctx.authHeader ?? null, ...(bind ? { __bind: bind } : {}) })) }),
      }
    : {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(ctx.authHeader ? { Authorization: ctx.authHeader } : {}),
          [REQUEST_HEADERS.source]: envelope.source,
          [REQUEST_HEADERS.action]: envelope.action,
          [REQUEST_HEADERS.origin]: envelope.origin,
          [REQUEST_HEADERS.idempotencyKey]: envelope.idempotencyKey,
        },
        body: JSON.stringify(envelope),
      };

  // Detached request signature (+ timestamp + nonce) over the CANONICAL request (F3): the
  // action, source, idempotency key, origin, binding and a hash of the wire body — so a
  // PSK-aware broker can refuse REPLAYED, STALE or header-tampered requests. The same keyed
  // MAC underpins the provenance chain. The PSK seal already covers confidentiality +
  // integrity; this adds replay/tamper defence and a verifiable signature.
  const canonical: CanonicalRequest = {
    action: envelope.action,
    source: envelope.source,
    idempotencyKey: envelope.idempotencyKey,
    origin: envelope.origin,
    body: typeof init.body === "string" ? init.body : "",
  };
  const sig = signBrokerRequest(canonical, bind);
  init.headers = { ...(init.headers as Record<string, string>), "X-Omni-Sig": sig.sig, "X-Omni-Ts": String(sig.ts), "X-Omni-Nonce": sig.nonce };
  // The binding travels as cleartext headers ONLY when the hop is NOT sealed (TLS then
  // covers them); under PSK it already rides inside the ciphertext above (F2), so a
  // plaintext-hop capture never sees the acting user.
  if (sig.bind && !psk) {
    init.headers = {
      ...(init.headers as Record<string, string>),
      "X-Omni-Bind-Sub": sig.bind.sub,
      "X-Omni-Bind-Mono": sig.bind.smono,
      "X-Omni-Bind-Salt": sig.bind.salt,
      "X-Omni-Bind-Kver": String(sig.bind.bkver ?? ""),
    };
  }

  // Forward the W3C trace context so the broker hop joins the same distributed trace.
  const traceparent = currentTraceparent();
  if (traceparent) init.headers = { ...(init.headers as Record<string, string>), traceparent };

  return init;
}

/**
 * Step 3: round-robin across the n8n pool; fail over to the next instance ONLY
 * on a connection-level error (a returned HTTP status is a real response, not
 * an unreachable instance). Each attempt gets a fresh timeout signal.
 */
async function sendWithFailover(init: BrokerRequestInit): Promise<{ res: BrokerResponse | undefined; targets: string[]; lastErr: unknown }> {
  const targets = orderedTargets();
  let res: BrokerResponse | undefined;
  let lastErr: unknown;
  for (const target of targets) {
    try {
      await assertEgressAllowed(target); // SSRF guard: never let the broker URL reach metadata/link-local
      res = await brokerFetch(target, { ...init, signal: AbortSignal.timeout(10_000) });
      break;
    } catch (e) {
      lastErr = e;
    }
  }
  return { res, targets, lastErr };
}

/** Remove the `userContext` / `__bind` transport keys from a reply, at any depth (bounded; mutates in place —
 *  the value was just parsed from the wire and is owned by this call). */
function stripTransportContext(v: unknown, depth: number): void {
  if (!v || typeof v !== "object" || depth > 8) return;
  if (Array.isArray(v)) { for (const item of v) stripTransportContext(item, depth + 1); return; }
  const o = v as Record<string, unknown>;
  delete o["userContext"];
  delete o["__bind"];
  for (const child of Object.values(o)) stripTransportContext(child, depth + 1);
}

/**
 * Open a sealed broker reply. A reply is sealed under the REPLY-direction key (`r2.`), which nothing the
 * gateway sends is ever sealed under — so a sealed request played back as the reply cannot open.
 * Returns the plaintext, null when it does not open, or `"request-key"` for a token sealed in the request
 * direction: a broker (or imported workflow) from before the reply key. `BROKER_ALLOW_LEGACY_REPLY_KEY=true`
 * accepts those during a rolling upgrade; the caller then falls back to refusing request-shaped bodies.
 */
function openSealedReply(enc: string): string | null | "request-key" {
  if (!isRequestDirectionToken(enc)) return openReply(enc);
  if (!isTruthy(process.env["BROKER_ALLOW_LEGACY_REPLY_KEY"])) return "request-key";
  return openPayload(enc);
}

/** True for a value shaped like a gateway REQUEST envelope (never a legitimate reply): it carries the
 *  forwarded credential or session binding, or an action + payload with no `success` verdict. */
function looksLikeRequestEnvelope(v: unknown): boolean {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if ("auth" in o || "__bind" in o) return true;
  return !("success" in o) && typeof o["action"] === "string" && "payload" in o;
}

/** The largest broker reply the gateway will read (`BROKER_MAX_REPLY_BYTES`, default 64 MiB). */
const maxReplyBytes = (): number => envInt("BROKER_MAX_REPLY_BYTES", 64 * 1024 * 1024, { min: 1024 });

/**
 * Read a broker response body as text, up to `limit` bytes. `res.text()` buffers whatever arrives, so
 * a broker (or anything answering in its place) could make one ordinary read hold hundreds of megabytes
 * in the gateway (security audit BRK-9). Past the limit the stream is cancelled and the call fails as
 * "unavailable"; any other read failure yields "" as before, which the caller treats as an unusable reply.
 */
async function readReplyText(res: BrokerResponse, limit: number = maxReplyBytes()): Promise<string> {
  const tooLarge = (): BrokerError => new BrokerError("unavailable", `broker reply is larger than the ${limit}-byte limit (BROKER_MAX_REPLY_BYTES)`);
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    await res.body?.cancel().catch(() => { /* already closed */ });
    throw tooLarge();
  }
  if (!res.body) return res.text().catch(() => "");
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
      total += chunk.byteLength;
      if (total > limit) throw tooLarge(); // leaving the loop cancels the stream
      chunks.push(chunk);
    }
  } catch (err) {
    if (err instanceof BrokerError) throw err;
    return "";
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Step 4: unwrap the upstream response into the normalized `AdapterResult`,
 * mapping non-2xx / network-level failures onto `BrokerError`, and auditing
 * every outcome via the caller's `audit` closure.
 */
async function unwrapResponse<T>(
  res: BrokerResponse,
  psk: boolean,
  bind: SessionBind | undefined,
  audit: (result: "success" | "error", status: number, extra?: Record<string, unknown>) => void,
): Promise<AdapterResult<T>> {
  try {
    if (!res.ok) {
      // Propagate meaningful upstream codes — notably 409 (optimistic-concurrency
      // conflict) and 404; 5xx collapses to "unavailable". The upstream body is
      // kept for server-side diagnostics (audit meta) only — it is never surfaced
      // to the client, which receives a generic, code-derived message.
      const detail = await readReplyText(res, 64 * 1024).catch(() => "");
      audit("error", res.status, detail ? { upstreamBody: detail.slice(0, 500) } : undefined);
      throw BrokerError.fromStatus(res.status);
    }

    // Read the raw wire bytes (so a response signature can be checked over the exact body the
    // broker signed) before parsing / decrypting.
    const text = await readReplyText(res);
    // Response-signature verification (broker→gateway): when the broker signed its reply, prove it
    // came from a master-holder and wasn't tampered on the hop. Verify-when-present; a missing
    // signature is allowed unless BROKER_REQUIRE_RESP_SIG is set (the strict opt-in).
    const respSig = res.headers.get("x-omni-resp-sig");
    if (respSig) {
      const verdict = verifyBrokerResponse({ body: text, ts: Number(res.headers.get("x-omni-resp-ts")), sig: respSig, bind });
      if (verdict !== "ok") {
        audit("error", res.status, { responseSignature: verdict });
        throw new BrokerError("unavailable", "broker response failed signature verification");
      }
    } else if (isTruthy(process.env["BROKER_REQUIRE_RESP_SIG"])) {
      audit("error", res.status, { responseSignature: "missing" });
      throw new BrokerError("unavailable", "broker response was not signed");
    }

    // The broker/n8n reply is UNTRUSTED (the seam's zero-trust boundary), so parse it with the
    // prototype-safe parser — the same standard the other broker boundaries use (shared-cache,
    // reference-broker-blueprint) — not raw JSON.parse, so a `__proto__`/`constructor` key in the
    // reply can never pollute an object a caller later merges this data into.
    let json: unknown = {};
    try { json = text ? safeParseJson(text) : {}; } catch { json = {}; }
    // When PSK is on, the reply must be sealed the same way and must OPEN: the seal is the only thing that
    // says the reply came from a key-holder. Before this, a plaintext reply was accepted as backend data
    // and a sealed reply that failed to open was reported as a successful empty result, so anyone able to
    // answer on the hop could feed the gateway fabricated data, or have a failed write shown as saved
    // (security audit BRK-3). `BROKER_ALLOW_PLAINTEXT_REPLY=true` restores the old leniency for a broker
    // that accepts sealed requests but cannot seal replies.
    if (psk) {
      const enc = json && typeof json === "object" ? (json as { enc?: unknown }).enc : undefined;
      if (typeof enc === "string") {
        const opened = openSealedReply(enc);
        if (opened === "request-key") {
          audit("error", res.status, { reply: "sealed with the request key" });
          throw new BrokerError("unavailable", "broker reply was sealed with the request key (re-import the workflow, or update the broker to seal replies with the reply key)");
        }
        if (opened === null) {
          audit("error", res.status, { reply: "sealed reply did not open" });
          throw new BrokerError("unavailable", "broker reply could not be opened");
        }
        try { json = safeParseJson(opened); } catch { json = null; }
        // Only reachable for a request-shaped body under the transitional BROKER_ALLOW_LEGACY_REPLY_KEY
        // (one key, both directions): a reply is never request-shaped; refuse one that is.
        if (looksLikeRequestEnvelope(json)) {
          audit("error", res.status, { reply: "request envelope reflected as reply" });
          throw new BrokerError("unavailable", "broker reply was not a reply");
        }
      } else if (!isTruthy(process.env["BROKER_ALLOW_PLAINTEXT_REPLY"])) {
        audit("error", res.status, { reply: "not sealed" });
        throw new BrokerError("unavailable", "broker reply was not sealed");
      }
    }
    const result: AdapterResult<T> =
      json && typeof json === "object" && "success" in json ? (json as AdapterResult<T>) : { success: true, data: json as T };
    // The gateway's own transport context must never come back as record data. A store that persisted the
    // whole write payload (OmniStore did, before security audit BRK-1) holds the writer's `userContext` —
    // bearer token included — inside its rows; drop it from anything a backend returns.
    stripTransportContext(result.data, 0);
    audit(result.success === false ? "error" : "success", res.status, result.success === false ? { message: result.message } : undefined);
    return result;
  } catch (err) {
    if (err instanceof BrokerError) throw err;
    const isTimeout = isTimeoutError(err);
    audit("error", 0, { error: err instanceof Error ? err.name : "error" });
    throw new BrokerError("unavailable", isTimeout ? "backend request timed out" : "backend unreachable");
  }
}

/**
 * Forward an action to n8n and return its normalized result. Bare payloads are
 * wrapped so callers always see `{ success, data, message }`. Composes the four
 * steps above in sequence: build the envelope, sign/encrypt it, send it with
 * pool failover, then unwrap the response — auditing every outcome along the way.
 */
/** How many times a 429 (backend rate-limit) is retried in-request before the error surfaces. Small,
 *  so a sustained overload fails fast (as 429) rather than holding the request open. */
const MAX_RATE_LIMIT_RETRIES = 2;
/** Upper bound on a single honoured Retry-After wait — we absorb short bursts, not long stalls. */
const MAX_RETRY_WAIT_MS = 3_000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Delay before a 429 retry: honour the backend's `Retry-After` (delta-seconds or HTTP-date), bounded;
 *  fall back to a capped exponential backoff when it's absent/unparseable. */
export function retryAfterMs(res: { headers: { get(name: string): string | null } }, attempt: number, now: number): number {
  const raw = res.headers.get("retry-after");
  if (raw) {
    const secs = Number(raw);
    if (Number.isFinite(secs)) return Math.min(Math.max(secs * 1000, 0), MAX_RETRY_WAIT_MS);
    const when = Date.parse(raw);
    if (!Number.isNaN(when)) return Math.min(Math.max(when - now, 0), MAX_RETRY_WAIT_MS);
  }
  return Math.min(250 * 2 ** attempt, MAX_RETRY_WAIT_MS); // 250ms, 500ms, …
}

async function callBroker<T = unknown>(
  action: string,
  payload: Record<string, unknown>,
  opts: { ctx: ActorContext; source: string; withActor: boolean },
): Promise<AdapterResult<T>> {
  const { envelope, actor, key, origin } = buildEnvelope(action, payload, opts);

  const startedAt = Date.now();
  const audit = (result: "success" | "error", status: number, extra?: Record<string, unknown>) => {
    // Attribute this call's wait to the request's upstream-timing total (no-op
    // outside a request context, e.g. the conformance harness).
    addUpstreamMs(Date.now() - startedAt);
    recordAudit({
      ts: new Date().toISOString(),
      category: "broker",
      action,
      actor: actor ? { sub: actor.sub, email: actor.email, role: actor.role } : null,
      projectId: (payload["projectId"] as string | undefined) ?? null,
      origin,
      write: /^(create|update|delete)_/.test(action),
      result,
      status,
      ms: Date.now() - startedAt,
      meta: { idempotencyKey: key, source: opts.source, ...extra },
    });
  };

  const psk = pskEnabled();
  const init = signAndEncrypt(envelope, opts.ctx, psk);
  // Backpressure-aware send: when the backend/sidecar replies 429 (rate-limited), honour its
  // Retry-After and re-send a BOUNDED number of times before surfacing the 429. Safe to retry — a
  // 429 means the request was REJECTED, not applied, and the idempotency key dedupes it regardless.
  let res: BrokerResponse | undefined;
  let targets: string[] = [];
  let lastErr: unknown;
  for (let attempt = 0; ; attempt++) {
    ({ res, targets, lastErr } = await sendWithFailover(init));
    if (!res || res.status !== 429 || attempt >= MAX_RATE_LIMIT_RETRIES) break;
    await res.text().catch(() => ""); // drain the rejected response body before retrying
    await sleep(retryAfterMs(res, attempt, Date.now()));
  }

  if (!res) {
    const isTimeout = isTimeoutError(lastErr);
    audit("error", 0, { error: lastErr instanceof Error ? lastErr.name : "error", instancesTried: targets.length });
    throw new BrokerError("unavailable", isTimeout ? "all broker instances timed out" : "all broker instances unreachable");
  }

  return unwrapResponse<T>(res, psk, opts.ctx.sessionBind, audit);
}

/**
 * Lightweight readiness probe: is the broker reachable RIGHT NOW? One bounded
 * POST to the first pool endpoint — any HTTP response counts as reachable (we are
 * checking connectivity, not authorisation); only a connection error/timeout is
 * "not ready". Egress-guarded and time-boxed so a readiness check can never hang
 * or be turned into an SSRF. Used by GET /api/readyz.
 */
export async function pingBroker(timeoutMs = 2000): Promise<{ reachable: boolean; status?: number; detail?: string }> {
  const url = webhookPool()[0]!;
  try {
    await assertEgressAllowed(url);
    const res = await brokerFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", [REQUEST_HEADERS.action]: "__ready", [REQUEST_HEADERS.origin]: GATEWAY_ORIGIN },
      body: JSON.stringify({ action: "__ready", payload: {}, source: "readiness", origin: GATEWAY_ORIGIN, verify: true }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { reachable: true, status: res.status };
  } catch (err) {
    const isTimeout = isTimeoutError(err);
    return { reachable: false, detail: isTimeout ? "timed out" : err instanceof Error ? err.name : "unreachable" };
  }
}

// ── Capabilities probe cache (n8n-specific resilience) ──────────────────────────
const CONSERVATIVE: CapabilityFlags = {
  issues: true, scheduling: true, portfolio: true,
  resources: false, financials: false, baseline: false, blockers: false, history: false, raid: false,
  // Superset domains default off — a backend must declare them to light up.
  quality: false, crm: false, service: false,
};
// Per-actor cache (was a single process-global value): capabilities are probed `withActor:true`, so
// a scope-dependent backend response for one principal must not be served to every other principal.
const capCache = new Map<string, { value: CapabilityFlags; at: number }>();
const CAP_TTL_MS = 60_000;

// Indicative FX fallback used when the backend FX read fails (graceful
// degradation in the n8n path). Shared with the demo adapter — single source.
const FALLBACK_FX: FxRates = INDICATIVE_FX_RATES;

// Brokers we've already warned about (by URL) for missing v2 signature support — warn once, not
// every capability probe.
const protocolWarned = new Set<string>();

/** PURE: the warning message when a broker's advertised `protocol` doesn't include v2
 *  request-signature verification (or omits `protocol`, reading as v1-only), else null. The gateway
 *  signs every request; a broker that doesn't verify it silently ignores the signature. */
export function brokerProtocolWarning(data: unknown): string | null {
  const proto = (data && typeof data === "object" ? (data as Record<string, unknown>)["protocol"] : undefined) as { sig?: unknown } | undefined;
  const sigVersions = Array.isArray(proto?.sig) ? proto!.sig.map(String) : [];
  if (sigVersions.includes("v2")) return null;
  return "broker does not advertise v2 request-signature verification — signed requests may not be checked by this broker";
}

/** Warn ONCE per broker URL when `brokerProtocolWarning` fires. Observational only — the gateway
 *  still speaks v2 regardless (a v1-only broker simply won't verify). */
function detectBrokerProtocol(data: unknown): void {
  const msg = brokerProtocolWarning(data);
  if (!msg) return;
  const url = webhookPool()[0] ?? "broker";
  if (protocolWarned.has(url)) return;
  protocolWarned.add(url);
  logger.warn({ broker: url, advertisedProtocol: (data as { protocol?: unknown })?.protocol ?? null }, msg);
}

/** Test-only: forget which brokers have been warned about. */
export function __resetProtocolWarnings(): void {
  protocolWarned.clear();
}

/**
 * The one probe both the adapter's `verify()` (VerifyReport, the live broker's
 * self-check) and `POST /setup/verify-workflow` (an admin pointing at a
 * candidate/not-yet-wired webhook URL) run: POST every `VERIFIABLE_ACTIONS`
 * entry as a dry-run (`verify: true`) probe with an 8s timeout, bounded fan-out,
 * and report `{ action, ok, status, ms, verifyAware, message }` for each.
 *
 * PSK-aware: when `BROKER_PSK` is set, probes are sealed the same way a real
 * call would be. This isn't optional here — a PSK-only broker (the honest
 * hierarchy in lib/broker-psk.ts assumes TLS is unavailable on the hop) can't
 * even parse a plaintext probe, so a PSK-blind prober would report every
 * action "unreachable"/failing against a broker that is, in fact, fine. Callers
 * that don't need `verifyAware` (the adapter's `verify()`) just ignore it.
 */
export async function probeVerifiableActions(
  url: string,
  projectId: string,
): Promise<Array<{ action: string; ok: boolean; status: number; ms: number; verifyAware: boolean; message: string | null }>> {
  return poolMap(VERIFIABLE_ACTIONS, VERIFY_PROBE_FANOUT_LIMIT, async (action) => {
    const started = Date.now();
    try {
      await assertEgressAllowed(url); // SSRF guard on the verify probe too
      const probe = { action, payload: { projectId }, source: "verify", origin: GATEWAY_ORIGIN, verify: true };
      const psk = pskEnabled();
      const res = await brokerFetch(url, {
        method: "POST",
        headers: psk
          ? { "Content-Type": "application/json", [PSK_HEADER]: PSK_PREFIX.replace(/\.$/, "") }
          : { "Content-Type": "application/json", "X-OmniProject-Action": action, "X-OmniProject-Origin": GATEWAY_ORIGIN },
        body: psk
          ? JSON.stringify({ v: 1, enc: sealPayload(JSON.stringify(probe)) })
          : JSON.stringify(probe),
        signal: AbortSignal.timeout(8_000),
      });
      // The candidate URL is admin-supplied and unproven: read its reply bounded and prototype-safe,
      // exactly as a live reply is (a probe answer is a few hundred bytes).
      const probeText = await readReplyText(res, 256 * 1024).catch(() => "");
      type ProbeReply = { success?: boolean; message?: string; enc?: string; data?: { verified?: boolean } };
      let json: ProbeReply = {};
      try { json = ((probeText ? safeParseJson(probeText) : null) ?? {}) as ProbeReply; } catch { json = {}; }
      if (psk && typeof json.enc === "string") {
        const o = openSealedReply(json.enc);
        const opened = o === "request-key" ? null : o;
        // Untrusted broker reply — prototype-safe parse (see the response path above).
        json = opened ? (safeParseJson(opened) as typeof json) : {};
      }
      return {
        action,
        ok: res.ok && json?.success !== false,
        status: res.status,
        ms: Date.now() - started,
        verifyAware: !!json?.data?.verified,
        message: json?.message ?? null,
      };
    } catch (err) {
      const isTimeout = isTimeoutError(err);
      return { action, ok: false, status: 0, ms: Date.now() - started, verifyAware: false, message: isTimeout ? "timed out" : "unreachable" };
    }
  });
}

export class ReferenceBroker implements Broker {
  readonly kind = "n8n";
  readonly live = true;

  async listProjects(ctx: ActorContext): Promise<Project[]> {
    const r = await callBroker<Project[]>("list_projects", {}, { ctx, source: backendSource(), withActor: false });
    return r.data ?? [];
  }

  async listIssues(ctx: ActorContext, projectId: string): Promise<Issue[]> {
    const r = await callBroker<Issue[]>("list_issues", { projectId }, { ctx, source: backendSource(), withActor: false });
    return r.data ?? [];
  }

  async createProject(ctx: ActorContext, input: ProjectWrite): Promise<Project> {
    const r = await callBroker<Project>("create_project", { ...input }, { ctx, source: backendSource(), withActor: true });
    if (!r.data) throw new BrokerError("bad_request", "create_project returned no project");
    return r.data;
  }

  async updateProject(ctx: ActorContext, projectId: string, input: ProjectWrite): Promise<Project> {
    const r = await callBroker<Project>("update_project", { projectId, ...input }, { ctx, source: backendSource(), withActor: true });
    if (!r.data) throw new BrokerError("bad_request", "update_project returned no project");
    return r.data;
  }

  async getIssue(ctx: ActorContext, projectId: string, issueId: string): Promise<Issue | null> {
    const r = await callBroker<Issue | null>("get_issue", { projectId, issueId }, { ctx, source: backendSource(), withActor: false });
    return r.data ?? null;
  }

  async writeIssue(ctx: ActorContext, op: "create" | "update" | "delete", input: IssueWrite): Promise<Issue | null> {
    const action = `${op}_issue`;
    const { projectId, issueId, ...rest } = input;
    const payload: Record<string, unknown> = { projectId, ...(issueId ? { issueId } : {}), ...rest };
    const r = await callBroker<Issue>(action, payload, { ctx, source: backendSource(), withActor: true });
    return op === "delete" ? null : (r.data ?? null);
  }

  async projectMembers(ctx: ActorContext, projectId: string): Promise<ProjectMember[]> {
    const r = await callBroker<ProjectMember[]>("list_project_members", { projectId }, { ctx, source: backendSource(), withActor: false });
    return r.data ?? [];
  }

  async listTaskItems(ctx: ActorContext, projectId: string, taskId: string): Promise<TaskItem[]> {
    const r = await callBroker<TaskItem[]>("list_task_items", { projectId, taskId }, { ctx, source: backendSource(), withActor: false });
    return r.data ?? [];
  }

  async createTaskItem(ctx: ActorContext, projectId: string, taskId: string, input: TaskItemWrite): Promise<TaskItem> {
    const r = await callBroker<TaskItem>("create_task_item", { projectId, taskId, ...input }, { ctx, source: backendSource(), withActor: true });
    if (!r.data) throw new BrokerError("bad_request", "create_task_item returned no item");
    return r.data;
  }

  // Comments (Jira-class) — OPTIONAL: a backend that stores comments first-class (e.g. OmniStore) serves
  // these; one that doesn't answers 501, which surfaces as a "not supported" backend error the caller
  // handles (the gateway degrades the comment feature to its ephemeral thread store). issueId is the
  // task/work-item id — the gateway's optional `Broker` signature carries it as `taskId`.
  async listTaskComments(ctx: ActorContext, taskId: string): Promise<TaskComment[]> {
    const r = await callBroker<TaskComment[]>("list_task_comments", { issueId: taskId }, { ctx, source: backendSource(), withActor: false });
    return r.data ?? [];
  }

  async addTaskComment(ctx: ActorContext, taskId: string, input: TaskCommentWrite): Promise<TaskComment> {
    const r = await callBroker<TaskComment>("add_task_comment", { issueId: taskId, ...input }, { ctx, source: backendSource(), withActor: true });
    if (!r.data) throw new BrokerError("bad_request", "add_task_comment returned no comment");
    return r.data;
  }

  // Attachments (Jira-class) — OPTIONAL, same contract as comments: file REFERENCES only (zero-at-rest).
  // A backend that tracks attachment refs (e.g. OmniStore) serves these; one that doesn't answers 501.
  async listTaskAttachments(ctx: ActorContext, taskId: string): Promise<TaskAttachment[]> {
    const r = await callBroker<TaskAttachment[]>("list_task_attachments", { issueId: taskId }, { ctx, source: backendSource(), withActor: false });
    return r.data ?? [];
  }

  async addTaskAttachment(ctx: ActorContext, taskId: string, input: TaskAttachmentWrite): Promise<TaskAttachment> {
    const r = await callBroker<TaskAttachment>("add_task_attachment", { issueId: taskId, ...input }, { ctx, source: backendSource(), withActor: true });
    if (!r.data) throw new BrokerError("bad_request", "add_task_attachment returned no attachment");
    return r.data;
  }

  async listActivity(ctx: ActorContext): Promise<Row[]> {
    const r = await callBroker<Row[]>("list_activity", {}, { ctx, source: backendSource(), withActor: false });
    return r.data ?? [];
  }

  async projectSummary(ctx: ActorContext, projectId: string): Promise<Summary> {
    const r = await callBroker<Summary>("project_summary", { projectId }, { ctx, source: backendSource(), withActor: false });
    // The contract requires a Summary. If the backend returns nothing/non-object,
    // surface it as a backend error (502) rather than emitting `undefined` cast as
    // a Summary, which would crash consumers or render as bogus all-undefined data.
    if (!r.data || typeof r.data !== "object") {
      throw new BrokerError("unavailable", "the backend returned no project summary");
    }
    return { ...r.data, projectId: r.data.projectId ?? projectId };
  }

  async projectHistory(ctx: ActorContext, projectId: string): Promise<HistoryPoint[]> {
    const r = await callBroker<HistoryPoint[]>("get_project_history", { projectId }, { ctx, source: "history_provider", withActor: false });
    return (r.data ?? []).map((p) => ({ ...p, provenance: p.provenance ?? "sourced" }));
  }

  async baseline(ctx: ActorContext, projectId: string): Promise<Baseline | null> {
    const r = await callBroker<Baseline | null>("get_baseline", { projectId }, { ctx, source: "baseline_store", withActor: false });
    return r.data ? { ...r.data, provenance: r.data.provenance ?? "sourced" } : null;
  }

  async listRaid(ctx: ActorContext, projectId: string): Promise<Row[]> {
    const r = await callBroker<Row[]>("get_raid", { projectId }, { ctx, source: "raid_register", withActor: false });
    return (r.data ?? []).map((e) => ({ provenance: "sourced", ...e }));
  }

  async addRaid(ctx: ActorContext, projectId: string, input: Record<string, unknown>): Promise<Row> {
    const r = await callBroker<Row>("create_raid_entry", { projectId, ...input }, { ctx, source: "raid_register", withActor: true });
    return (r.data ?? {}) as Row;
  }

  async notifications(ctx: ActorContext): Promise<Row[]> {
    const r = await callBroker<Row[]>("get_notifications", {}, { ctx, source: "notification_center", withActor: false });
    return r.data ?? [];
  }

  async portfolioHealth(ctx: ActorContext): Promise<PortfolioRow[]> {
    const r = await callBroker<PortfolioRow[]>("get_portfolio_health", {}, { ctx, source: "portfolio_master", withActor: true });
    return r.data ?? [];
  }

  async resourceCapacity(ctx: ActorContext, projectId: string): Promise<Row[]> {
    const r = await callBroker<Row[]>("get_resource_capacity", { projectId }, { ctx, source: "capacity_engine", withActor: true });
    return r.data ?? [];
  }

  async projectFinancials(ctx: ActorContext, projectId: string): Promise<Row> {
    const r = await callBroker<Record<string, unknown>>("get_project_financials", { projectId }, { ctx, source: "financial_ledger", withActor: true });
    return { provenance: "sourced", ...(r.data ?? {}) };
  }

  async capabilities(ctx: ActorContext): Promise<CapabilityFlags> {
    const key = actorKey(ctx);
    const hit = capCache.get(key);
    if (hit && Date.now() - hit.at < CAP_TTL_MS) return hit.value;
    try {
      const r = await callBroker<Partial<CapabilityFlags>>("get_capabilities", {}, { ctx, source: "capability_probe", withActor: true });
      const data = r.data;
      // Detect (and warn once about) a broker that doesn't advertise v2 request-signature
      // verification — signing then protects nothing on the request leg.
      detectBrokerProtocol(data);
      const value = (data && typeof data === "object" ? { ...CONSERVATIVE, ...data } : { ...CONSERVATIVE }) as CapabilityFlags;
      capCache.set(key, { value, at: Date.now() });
      return value;
    } catch (err) {
      // Degrade to the conservative flag set, but leave a trail — a silently-degraded broker
      // (features disabled fleet-wide) is otherwise invisible until someone notices the gap.
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, "capabilities probe failed; using conservative flags");
      return { ...CONSERVATIVE };
    }
  }

  async fxRates(ctx: ActorContext, opts?: { asOf?: string }): Promise<FxRates> {
    try {
      // `asOf` is a best-effort hint forwarded to the workflow; a workflow that can't resolve a
      // historical rate is free to ignore it and answer with its current spot rate (as ours does).
      const r = await callBroker<Partial<FxRates>>("get_fx_rates", { asOf: opts?.asOf }, { ctx, source: "fx_provider", withActor: false });
      const data = r.data;
      if (data && data.rates && typeof data.rates === "object") {
        return { base: data.base || "GBP", rates: data.rates, provenance: "sourced", asOf: data.asOf || opts?.asOf || new Date().toISOString() };
      }
    } catch (err) {
      // Graceful degradation → indicative rates below, but record why: an FX outage silently
      // swaps sourced rates for indicative ones, which changes every converted money figure.
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, "fx rate fetch failed; using indicative rates");
    }
    return FALLBACK_FX;
  }

  async replay(ctx: ActorContext, opts: { from?: string; to?: string }): Promise<HistoryState[]> {
    const r = await callBroker<HistoryState[]>("replay", { from: opts.from, to: opts.to }, { ctx, source: "history_provider", withActor: false });
    // Recorded states default to `replayed` provenance unless the workflow says otherwise.
    return (r.data ?? []).map((p) => ({ ...p, provenance: p.provenance ?? "replayed" }));
  }

  /**
   * Source-preserving passthrough for the frozen broker-command edge (which carries
   * the caller's `source` label as part of the shipped contract). Not on the
   * Broker interface — `source` is an n8n-envelope concern.
   */
  async commandWithSource(ctx: ActorContext, name: string, payload: Record<string, unknown>, source: string): Promise<unknown> {
    return callBroker(name, payload, { ctx, source, withActor: true });
  }

  async verify(_ctx: ActorContext, opts: { projectId?: string } = {}): Promise<VerifyReport> {
    const projectId = opts.projectId ?? "sample";
    const url = webhookUrl();
    const probes = await probeVerifiableActions(url, projectId);
    const actions = probes.map((p) => ({ name: p.action, ok: p.ok, status: p.status, ms: p.ms, note: p.message }));
    return { ok: actions.every((a) => a.ok), actions };
  }
}

/** The n8n adapter exposes its generic command path for the broker-command route. */
export type { AdapterResult };
