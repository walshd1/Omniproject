import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { parse } from "yaml";

/**
 * Compose correctness guard — parses every docker-compose file in the repo and asserts a focused set
 * of deployment-safety invariants that `docker compose config` (a pure syntax/interpolation check)
 * does NOT catch:
 *
 *   1. Every `depends_on: { x: { condition: service_healthy } }` target actually DEFINES a
 *      healthcheck — otherwise the dependant waits forever (or Compose errors at up time).
 *   2. Every image is PINNED (an explicit, non-`latest` tag or a digest) — reproducible deploys.
 *   3. Production-intent compose files (standalone/enterprise/slim) run the gateway hardened:
 *      no-new-privileges, cap_drop ALL, read_only — matching the stateless posture.
 *   4. Traefik never exposes its dashboard via the insecure API (`--api.insecure`).
 *   5. Production-intent files wire the broker hop for AUTHENTICATED use (audit WEBHOOK-1): a gateway
 *      that points at a broker carries `BROKER_PSK`, and every n8n service carries the same key plus
 *      `NODE_FUNCTION_ALLOW_BUILTIN` including `crypto` — without them the workflows' gateway
 *      authentication refuses everything (or, worse, somebody "fixes" that by turning it off).
 *   6. A gateway deployed behind a bundled reverse proxy (a Traefik service in the same file) sets
 *      `TRUST_PROXY`, so the client IP is the client's and per-IP login throttling is per client
 *      (audit TRUST_PROXY).
 *
 * Pure + exported so the unit test drives the same checker over fixtures. Run in CI (verify job);
 * the deploy-lint job additionally runs `docker compose config` for syntax/interpolation.
 */

export interface ComposeIssue { file: string; service?: string; message: string }

interface ComposeService {
  image?: string;
  build?: unknown;
  healthcheck?: unknown;
  depends_on?: unknown;
  security_opt?: string[];
  cap_drop?: string[];
  read_only?: boolean;
  command?: unknown;
  environment?: unknown;
}

/** A service's environment as a name → value map (map form or `KEY=value` list form). */
function envOf(svc: ComposeService): Record<string, string> {
  const env = svc.environment;
  if (Array.isArray(env)) {
    return Object.fromEntries(env.filter((e): e is string => typeof e === "string").map((e) => {
      const i = e.indexOf("=");
      return i === -1 ? [e, ""] : [e.slice(0, i), e.slice(i + 1)];
    }));
  }
  if (env && typeof env === "object") return Object.fromEntries(Object.entries(env as Record<string, unknown>).map(([k, v]) => [k, v == null ? "" : String(v)]));
  return {};
}
const isSet = (v: string | undefined): boolean => !!v && v.trim() !== "";
interface ComposeDoc { services?: Record<string, ComposeService> }

/** An image reference is pinned when it has an explicit tag (not `latest`) or a digest. */
export function isPinnedImage(image: string): boolean {
  if (image.includes("@sha256:")) return true;
  const tag = image.slice(image.lastIndexOf(":") + 1);
  // No tag at all (no colon, or colon is part of a registry:port) ⇒ implicit :latest ⇒ not pinned.
  const hasTag = image.includes(":") && !tag.includes("/");
  return hasTag && tag !== "latest" && tag.length > 0;
}

/** Normalise depends_on (list form OR map-with-conditions) to the services that must be healthy. */
function healthDependencies(dependsOn: unknown): string[] {
  if (!dependsOn || typeof dependsOn !== "object" || Array.isArray(dependsOn)) return [];
  const out: string[] = [];
  for (const [dep, spec] of Object.entries(dependsOn as Record<string, unknown>)) {
    if (spec && typeof spec === "object" && (spec as { condition?: string }).condition === "service_healthy") out.push(dep);
  }
  return out;
}

/** Check one parsed compose document; `prod` toggles the hardening invariants. */
export function auditComposeDoc(file: string, doc: ComposeDoc, opts: { prod: boolean } = { prod: false }): ComposeIssue[] {
  const issues: ComposeIssue[] = [];
  const services = doc.services ?? {};
  const names = new Set(Object.keys(services));

  for (const [name, svc] of Object.entries(services)) {
    // (2) Pinned images (services that pull rather than build).
    if (svc.image && !isPinnedImage(svc.image)) {
      issues.push({ file, service: name, message: `image '${svc.image}' is not pinned to an explicit non-latest tag/digest` });
    }
    // (1) Healthcheck-backed depends_on.
    for (const dep of healthDependencies(svc.depends_on)) {
      if (!names.has(dep)) {
        issues.push({ file, service: name, message: `depends_on '${dep}' which is not defined in this file` });
      } else if (!services[dep]!.healthcheck) {
        issues.push({ file, service: name, message: `waits for '${dep}' to be service_healthy, but '${dep}' defines no healthcheck` });
      }
    }
    // (4) No insecure Traefik dashboard.
    const cmd = Array.isArray(svc.command) ? svc.command.join(" ") : typeof svc.command === "string" ? svc.command : "";
    if (cmd.includes("--api.insecure")) {
      issues.push({ file, service: name, message: "Traefik started with --api.insecure (exposes the dashboard unauthenticated)" });
    }
  }

  // (3) Production hardening: the gateway service must drop privileges + run read-only.
  if (opts.prod) {
    const gateway = services["omni-shell"] ?? services["gateway"];
    const gwName = services["omni-shell"] ? "omni-shell" : "gateway";
    if (gateway) {
      if (!(gateway.security_opt ?? []).some((o) => o.includes("no-new-privileges"))) {
        issues.push({ file, service: gwName, message: "gateway is missing security_opt no-new-privileges in a production compose" });
      }
      if (!(gateway.cap_drop ?? []).some((c) => c.toUpperCase() === "ALL")) {
        issues.push({ file, service: gwName, message: "gateway is missing cap_drop: [ALL] in a production compose" });
      }
      if (gateway.read_only !== true) {
        issues.push({ file, service: gwName, message: "gateway is not read_only in a production compose (stateless posture)" });
      }
      const gwEnv = envOf(gateway);
      // (5) An authenticated broker hop.
      if (isSet(gwEnv["BROKER_URL"]) && !isSet(gwEnv["BROKER_PSK"])) {
        issues.push({ file, service: gwName, message: "gateway points at a broker (BROKER_URL) but sets no BROKER_PSK — in production it will refuse every broker call, and the workflows cannot authenticate it" });
      }
      for (const [name, svc] of Object.entries(services)) {
        if (!/(^|\/)n8nio\/n8n[:@]/.test(svc.image ?? "")) continue; // n8n main and workers alike
        const env = envOf(svc);
        if (!isSet(env["BROKER_PSK"])) {
          issues.push({ file, service: name, message: "n8n service sets no BROKER_PSK — the OmniProject workflows authenticate the gateway with it and refuse every request without it" });
        }
        if (!(env["NODE_FUNCTION_ALLOW_BUILTIN"] ?? "").split(",").map((m) => m.trim()).some((m) => m === "crypto" || m === "*")) {
          issues.push({ file, service: name, message: "n8n service does not allow the crypto module (NODE_FUNCTION_ALLOW_BUILTIN=crypto) — the workflows' gateway authentication cannot run" });
        }
      }
      // (6) Behind a bundled reverse proxy ⇒ trust exactly that proxy.
      const behindTraefik = Object.values(services).some((svc) => /(^|\/)traefik[:@]/.test(svc.image ?? ""));
      if (behindTraefik && !isSet(gwEnv["TRUST_PROXY"])) {
        issues.push({ file, service: gwName, message: "gateway sits behind the bundled Traefik but sets no TRUST_PROXY — every client shares the proxy's IP, so per-IP login throttling is one global bucket" });
      }
    } else {
      // Neither known gateway service name resolved: the hardening checks above would silently
      // pass. Fail instead — a renamed/removed gateway must not slip prod hardening unchecked.
      issues.push({ file, message: "production compose defines no 'omni-shell' or 'gateway' service — cannot verify gateway hardening (rename the service or update the compose guard)" });
    }
  }
  return issues;
}

/** The compose files in the repo and whether each carries production-deploy intent. */
export const COMPOSE_FILES: { file: string; prod: boolean }[] = [
  { file: "docker-compose.standalone.yml", prod: true },
  { file: "docker-compose.enterprise.yml", prod: true },
  { file: "docker-compose.slim.yml", prod: true },
  { file: "docker-compose.loadtest.yml", prod: false },
  { file: "docker-compose.dev.yml", prod: false },
];

function repoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
}

/** Audit every repo compose file; returns all invariant violations. */
export function auditRepoCompose(root = repoRoot()): ComposeIssue[] {
  const issues: ComposeIssue[] = [];
  for (const { file, prod } of COMPOSE_FILES) {
    let doc: ComposeDoc;
    try {
      doc = parse(readFileSync(path.join(root, file), "utf8")) as ComposeDoc;
    } catch (err) {
      issues.push({ file, message: `failed to parse: ${(err as Error).message}` });
      continue;
    }
    issues.push(...auditComposeDoc(file, doc, { prod }));
  }
  return issues;
}

// CLI entry: print + exit non-zero on any violation.
if (import.meta.url === `file://${process.argv[1]}`) {
  const issues = auditRepoCompose();
  if (issues.length > 0) {
    for (const i of issues) console.error(`compose guard: ${i.file}${i.service ? ` [${i.service}]` : ""} — ${i.message}`);
    console.error(`\ncompose guard: FAILED — ${issues.length} issue(s).`);
    process.exit(1);
  }
  console.log(`compose guard: OK — ${COMPOSE_FILES.length} compose files satisfy the deployment-safety invariants.`);
}
