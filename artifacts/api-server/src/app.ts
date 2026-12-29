/**
 * Express application assembly — wires the middleware chain (security headers,
 * body limits, request logging/timing, session cookies), mounts the `/api`
 * router, and serves the built SPA from STATIC_DIR in single-container mode. The
 * gateway's composition root; route logic lives in routes/, broker logic below
 * the seam in broker/.
 */
import path from "node:path";
import fs from "node:fs";
import express, { type Express } from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import pinoHttp from "pino-http";
import router from "./routes";
import { wellKnownRouter } from "./routes/well-known";
import { logger } from "./lib/logger";
import { runWithTiming, getUpstreamMs } from "./lib/request-timing";
import { runSecuritySelfCheck } from "./lib/security-check";
import { runDevModeGuard } from "./lib/dev-mode-guard";
import { resolveSessionSecret } from "./lib/session-secret-guard";
import { isDevMode } from "./lib/dev-mode";
import { httpRequestStarted, recordHttpRequest } from "./lib/runtime-metrics";
import { errorHandler } from "./lib/error-handler";
import { compression } from "./lib/compression";
import { slideSession, fleetRevocationGate } from "./routes/auth";
import { csrfGuard } from "./lib/csrf";
import { loadSecurityState } from "./lib/security-state";
import { hydrateVault } from "./lib/vault";
import { initKms } from "./lib/kms";
import { contentSecurityPolicy, cspHeaderName, cspNonce } from "./lib/csp";
import { tracingMiddleware } from "./lib/tracing";
import { dataQualityMiddleware } from "./lib/data-quality";
import { readAvailabilityMiddleware } from "./lib/read-availability";
import { ipAllowGuard } from "./lib/ip-allow";
import { maintenanceGuard } from "./lib/maintenance";
import { requireTls } from "./lib/deployment-profile";
import { stripDangerousKeys } from "./lib/safe-json";
import { resolveTrustProxy, normaliseForwardedFor } from "./lib/trust-proxy";
import { configuredCorsOrigins } from "./lib/origin-allowlist";
import { registerBrokerRetentionFromEnv } from "./history/broker-source";
import { registerAttachmentsFromEnv } from "./attachments/sidecar-client";
import { brokerKind } from "./broker";
import { getSettings, updateSettings } from "./lib/settings";
import { restoreActiveEnvironment } from "./lib/config-store";
import { seedSystemDefaultsIfEmpty } from "./lib/system-defs";
import { ensureOrgIdentity } from "./lib/org-identity";
import { engageRecoveryConfigDir } from "./lib/recovery-mode";
import { ensureInstanceKey } from "./lib/instance-key";
import { invalidateDefIndex } from "./lib/def-index";
import { SAMPLE_PROGRAMME_REGISTRY } from "./broker/demo-data";

const app: Express = express();

// Honour X-Forwarded-* headers (Traefik / k8s ingress) so OIDC redirect URIs and secure-cookie
// detection resolve to the public origin — but ONLY when the operator has confirmed a trusted
// proxy is actually there (TRUST_PROXY). Off by default.
app.set("trust proxy", resolveTrustProxy(process.env["TRUST_PROXY"]));
// Some load balancers write `<ip>:<port>` into X-Forwarded-For; reduce every entry to a bare address
// before anything reads req.ip (see normaliseForwardedFor).
app.use(normaliseForwardedFor);

// Response compression (gzip/brotli) — first in the chain so it wraps the final
// body of every API + SPA response. SSE/ranged/binary responses pass through.
app.use(compression());

// App-layer IP allowlisting (defence in depth; no-op unless IP_ALLOWLIST is set). Runs early
// so a disallowed network is refused before any work. Health/readiness probes are exempt so
// orchestration checks from the LB always succeed.
app.use((req, res, next) => {
  if (req.path.endsWith("/healthz") || req.path.endsWith("/readyz")) { next(); return; }
  ipAllowGuard(req, res, next);
});

// The session-cookie signing key. In production it MUST come from the
// environment: an unset/empty/default value would sign auth cookies with a
// world-readable constant, making sessions and roles forgeable (see
// security.test.ts, which mints an admin session from a known secret). So we
// fail fast rather than boot silently-insecure — see lib/session-secret-guard.ts
// for the full threat model and the (pure, unit-tested) decision logic.
const SESSION_SECRET = resolveSessionSecret();

// Loudly surface dangerous production config combinations at boot (and refuse to
// boot in SECURITY_STRICT mode on a critical finding). Complements the hard
// SESSION_SECRET fail-fast above.
runSecuritySelfCheck(process.env, logger);

// Hard interlock: refuse to boot if DEV MODE is active in a production-like
// environment (real SSO / licence / public host). Dev mode can impersonate users
// and toggle paid features, so it must never run where it could be reached.
runDevModeGuard(process.env, logger);

/**
 * Async boot side-effects that must run BEFORE the server serves AND before any sealed
 * config/state is read. Order matters:
 *   1. initKms() — unwrap KMS-wrapped root keys (config + vault) so the at-rest crypto opens
 *      under the right material;
 *   2. loadSecurityState() — restore revocations/grants/etc. (reads the SEALED state file);
 *   3. hydrateVault() — fill the AI key vault cache from its (possibly external) store.
 * The caller (index.ts) awaits this before loadConfigDir() + listen(). No-op-friendly: with
 * no KMS / no state file / local vault, each step is cheap or lazy, so tests that import the
 * app without calling bootstrap() still work.
 */
export async function bootstrap(): Promise<void> {
  // FIRST, before any sealed store is read: if the LOCAL_PASSWORD_RECOVERY break-glass is engaged, redirect
  // OMNI_CONFIG_DIR to an isolated `recovery/` dir so the whole system runs BLANK (original data preserved but
  // not loaded). Re-enabling local passwords on a compromised box then yields no readable data — restore from
  // backup or start afresh. Reversible: disengaging recovery returns to the original data.
  engageRecoveryConfigDir();
  await initKms();
  loadSecurityState();
  await hydrateVault();
  // Restore the persisted config store's ACTIVE environment into live settings (when
  // CONFIG_STORE_FILE / OMNI_CONFIG_DIR persistence is on) so an admin's runtime config survives a
  // restart instead of silently reverting to the env/config-dir seed. No-op with no persisted store.
  // Runs after initKms() (the store is sealed at rest) and before anything that reads settings below.
  restoreActiveEnvironment();
  // Point durable history at the retention-broker when RETENTION_BROKER_URL is set (no-op otherwise);
  // the gateway stays SDK-free — the broker process holds the cloud SDK. See history/broker-source.
  registerBrokerRetentionFromEnv();
  // Point file attachments at the attachments-broker sidecar when ATTACHMENTS_SIDECAR_URL is set (no-op
  // otherwise; the routes answer "not configured"). The gateway holds only the pointer — bytes live in the
  // sidecar. See attachments/sidecar-client.
  registerAttachmentsFromEnv();
  seedDemoProgrammeRegistry();
  // First-boot install of OUR shipped defaults (reports/forms/business-rules/dashboards) into the read-only
  // system def store, sourced from the bundled catalogues. One-shot; no-op when already installed or the store
  // is off. Runtime UPDATES go through the admin-gated approved-update route, not this.
  seedSystemDefaultsIfEmpty();
  // Mint the org's canonical identity (a stable id + placeholder name) as the FIRST row of the org-level JSON, so
  // "org id at the top of the org JSON" holds from first boot. Idempotent — an already-minted id is never
  // rewritten, and it's a no-op when the encrypted store is disabled. The name is set later in first-run setup.
  ensureOrgIdentity({ sub: "system", name: "system" }, new Date().toISOString());
  // Mint the INSTANCE RECOVERY KEY (wrapped at rest) so first-setup always has a key to reveal + save offline.
  // Idempotent; no-op when the encrypted store is disabled.
  ensureInstanceKey(new Date().toISOString());
  // Rebuild-on-doubt: drop the composition child-edge index at boot so a crash that stranded a stale index can't
  // let the importer's fast path wrongly skip a cascade. It is rebuilt from a full scan on first use.
  invalidateDefIndex();
}

/**
 * Make demo mode internally consistent: programme membership is registry-driven (by project
 * correlation GUID), so the sample projects only roll up into programmes once the registry names
 * them. Seed it when the demo broker is active AND the operator hasn't configured a registry of
 * their own — never clobber real settings. No-op for any real backend.
 */
export function seedDemoProgrammeRegistry(): void {
  if (brokerKind() !== "demo") return;
  if (Object.keys(getSettings().programmeRegistry).length > 0) return;
  updateSettings({ programmeRegistry: SAMPLE_PROGRAMME_REGISTRY });
}

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
// W3C trace context: continue/begin a trace, correlate req.log, echo traceparent +
// x-request-id, propagate via AsyncLocalStorage, and export an OTLP span when configured.
// Runs right after pinoHttp so it can enrich the request logger.
app.use(tracingMiddleware);
// CORS: no origin is trusted by default (deny cross-origin reads) — the common single-container/
// reverse-proxy deployment serves the SPA + API from the same origin, where CORS never even
// applies. PUBLIC_URL / CORS_ALLOWED_ORIGINS / CSRF_TRUSTED_ORIGINS opt specific origins in; see
// lib/origin-allowlist.ts. Requests with no Origin header (same-origin, curl, server-to-server)
// are unaffected either way — CORS is a browser-side, cross-origin-only restriction.
app.use(
  cors({
    origin(origin, callback) {
      if (!origin || configuredCorsOrigins().has(origin.toLowerCase())) callback(null, true);
      else callback(null, false);
    },
  }),
);

// Baseline security headers on every response (API + SPA). Deliberately
// conservative — no CSP here (it would need per-deployment tuning for the SPA's
// font/asset origins); these are the safe, universally-applicable ones.
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-DNS-Prefetch-Control", "off");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  // microphone=(self): the on-device / Whisper dictation needs same-origin mic access.
  res.setHeader("Permissions-Policy", "camera=(), microphone=(self), geolocation=()");
  // Content-Security-Policy: strict-by-default, fully overridable per deployment, and
  // settable to report-only while a deployment tunes it for its asset origins. A
  // per-request nonce is minted and added to script-src (defence-in-depth); it's
  // exposed on res.locals so a server-rendered <script> could carry it.
  const nonce = cspNonce();
  res.locals["cspNonce"] = nonce;
  res.setHeader(cspHeaderName(), contentSecurityPolicy(nonce));
  // HSTS only when the deployment is actually served over TLS (per the profile/PUBLIC_TLS) —
  // meaningless/counterproductive on a plain-HTTP LAN deployment.
  if (requireTls()) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
});

app.use(cookieParser(SESSION_SECRET));
// In a declared fleet (REDIS_URL): wait for the shared store's answer on whether this session was signed
// out on another replica, before anything below reads it. A no-op otherwise.
app.use(fleetRevocationGate);
// Enforce + slide the session idle/absolute timeout before any route reads it.
app.use(slideSession);
// CSRF: reject cross-origin / token-less cookie-authenticated mutations. Runs after
// the cookie parser (needs the session + csrf cookies) and after slideSession (which
// issues the csrf cookie for active sessions). Machine callers carry no session cookie
// and pass through untouched.
app.use(csrfGuard);
// Hard-enforce request body size (defence against memory-exhaustion / oversized
// payloads). Explicit + configurable rather than relying on Express's implicit
// 100kb default. Project payloads are small; 256kb is generous headroom.
const BODY_LIMIT = process.env["BODY_LIMIT"]?.trim() || "256kb";
// `reviver` strips __proto__/constructor/prototype keys from EVERY request body at parse
// time — the same guard lib/safe-json.ts applies to uploaded/imported JSON, but here for
// req.body itself, so no individual route can forget it. (express.urlencoded's qs parser
// already defaults allowPrototypes: false, so it needs no equivalent change.)
app.use(express.json({ limit: BODY_LIMIT, reviver: stripDangerousKeys }));
app.use(express.urlencoded({ extended: true, limit: BODY_LIMIT }));

// Dev-mode signalling: mark every response so a proxy/monitor/anyone can see this
// is a developer instance (never set in production — dev mode is gated off there).
if (isDevMode()) {
  app.use((_req, res, next) => {
    res.setHeader("X-OmniProject-Dev-Mode", "true");
    next();
  });
}

// Per-request timing: run the request inside a timing context the broker adds
// upstream wait to, and emit X-Omni-Upstream-Ms / X-Omni-Total-Ms so the gateway
// overhead can be separated from the broker → backend round-trip (load harness).
app.use((_req, res, next) => {
  runWithTiming(() => {
    const start = Date.now();
    const origEnd = res.end.bind(res);
    res.end = ((...args: Parameters<typeof origEnd>) => {
      if (!res.headersSent) {
        const upstream = Math.round(getUpstreamMs());
        const total = Date.now() - start;
        res.setHeader("X-Omni-Upstream-Ms", String(upstream));
        res.setHeader("X-Omni-Total-Ms", String(total));
        // Standard Server-Timing so the browser's Performance API exposes the
        // gateway/upstream split natively (powers the dev-mode timing overlay and
        // shows up in devtools) — no fetch interception or custom-header CORS needed.
        res.setHeader(
          "Server-Timing",
          `upstream;dur=${upstream}, gateway;dur=${Math.max(0, total - upstream)}, total;dur=${total}`,
        );
      }
      return origEnd(...args);
    }) as typeof res.end;
    next();
  });
});

// Data-quality signal: run the request inside a sanitizer tally scope and, when the read seam had to
// repair malformed backend data to serve this response, emit the count as X-OmniProject-Data-Repaired
// (same self-exposing Server-Timing-free approach as the timing headers — same-origin SPA reads it).
app.use(dataQualityMiddleware);

// Read-availability signal: the sibling of the above. Data-quality reports malformed data that DID
// arrive; this reports sources that did not answer at all, as X-OmniProject-Sources-Unavailable. It
// caches nothing — a degraded read is still a live read, and the tally dies with the request.
app.use(readAvailabilityMiddleware);

// RED metrics: count every request, its status class and latency, and track
// in-flight depth. Pure in-process counters → always available at /api/metrics
// even when the backend is down (exactly when you need them). Exposed via
// lib/runtime-metrics.ts.
app.use((_req, res, next) => {
  const start = Date.now();
  httpRequestStarted();
  let recorded = false;
  const done = (): void => {
    if (recorded) return;
    recorded = true;
    recordHttpRequest(res.statusCode, Date.now() - start);
  };
  res.on("finish", done);
  res.on("close", done); // client aborted before finish
  next();
});

// Maintenance lockdown: under read-only mode, refuse mutating requests (auth + the toggle +
// health stay exempt so an admin can sign in and lift it). No-op unless engaged.
app.use(maintenanceGuard);

app.use("/api", router);

// Public security.txt (RFC 9116) — mounted before the SPA fallback so the
// history catch-all below doesn't swallow /.well-known/security.txt.
app.use(wellKnownRouter);

// ── Static SPA (single-container "omni-shell" mode) ───────────────────────────
// When STATIC_DIR points at the built frontend, this one server serves both the
// API (/api/*) and the SPA — matching the single port-3000 container that the
// docker-compose / k8s artifacts deploy. In dev the SPA runs under Vite and
// proxies /api here, so STATIC_DIR is left unset.
const staticDir = process.env["STATIC_DIR"];
if (staticDir && fs.existsSync(staticDir)) {
  // Resolve STATIC_DIR to absolute so the SPA history-fallback below serves the shell regardless of
  // whether STATIC_DIR was given as a relative or absolute path. In Express 5, `res.sendFile(absPath)`
  // rejects with a "Not Found" error (404) for every client-side route (e.g. /login) — the reliable
  // form is `res.sendFile(relative, { root: absDir })`, which we use below.
  const staticRoot = path.resolve(staticDir);
  // Vite emits content-hashed, immutable asset filenames, so they can be cached
  // forever — a big repeat-visit win. The shell entrypoints (index.html, the
  // service worker) must always revalidate so a new deploy is picked up at once.
  const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;
  app.use(
    express.static(staticRoot, {
      maxAge: ONE_YEAR_MS,
      immutable: true,
      setHeaders(res, filePath) {
        if (filePath.endsWith("index.html") || filePath.endsWith("sw.js")) {
          res.setHeader("Cache-Control", "no-cache");
        }
      },
    }),
  );

  // SPA history fallback: serve index.html for non-API GET routes (never cached,
  // so it always references the latest hashed assets).
  app.use((req, res, next) => {
    if (req.method !== "GET" || req.path.startsWith("/api")) {
      next();
      return;
    }
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile("index.html", { root: staticRoot });
  });

  logger.info({ staticDir }, "Serving static SPA");
}

// Central error-capture seam — MUST be last so it catches anything thrown by a
// route. Fingerprints + structured-logs the error, counts it, and returns a safe
// generic 500 (never a stack trace). See lib/error-handler.ts.
app.use(errorHandler);

export default app;
