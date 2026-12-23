import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "yaml";
import { isPinnedImage, auditComposeDoc, auditRepoCompose, COMPOSE_FILES } from "./guard-compose";

/**
 * Compose correctness guard — invariants `docker compose config` can't see: healthcheck-backed
 * depends_on, pinned images, gateway hardening, no insecure Traefik dashboard.
 */

test("isPinnedImage accepts explicit tags + digests, rejects latest/untagged", () => {
  assert.equal(isPinnedImage("traefik:v3.7.5"), true);
  assert.equal(isPinnedImage("postgres:16.14-alpine"), true);
  assert.equal(isPinnedImage("img@sha256:abc"), true);
  assert.equal(isPinnedImage("nginx:latest"), false);
  assert.equal(isPinnedImage("nginx"), false);
  // A registry with a port but no image tag is still unpinned.
  assert.equal(isPinnedImage("registry:5000/app"), false);
});

test("flags a depends_on that waits on a service with no healthcheck", () => {
  const doc = parse(`
services:
  app:
    image: app:1.0
    depends_on:
      db:
        condition: service_healthy
  db:
    image: postgres:16
`);
  const issues = auditComposeDoc("x.yml", doc);
  assert.equal(issues.length, 1);
  assert.match(issues[0]!.message, /defines no healthcheck/);
});

test("accepts a depends_on when the target has a healthcheck", () => {
  const doc = parse(`
services:
  app:
    image: app:1.0
    depends_on:
      db:
        condition: service_healthy
  db:
    image: postgres:16
    healthcheck:
      test: ["CMD-SHELL", "pg_isready"]
`);
  assert.deepEqual(auditComposeDoc("x.yml", doc), []);
});

test("flags an unpinned image and an insecure Traefik dashboard", () => {
  const doc = parse(`
services:
  proxy:
    image: traefik:latest
    command:
      - "--api.insecure=true"
`);
  const issues = auditComposeDoc("x.yml", doc);
  assert.ok(issues.some((i) => /not pinned/.test(i.message)));
  assert.ok(issues.some((i) => /--api.insecure/.test(i.message)));
});

test("prod hardening: flags a gateway missing read_only / cap_drop / no-new-privileges", () => {
  const doc = parse(`
services:
  omni-shell:
    image: omniproject-shell:0.2.0
`);
  const issues = auditComposeDoc("prod.yml", doc, { prod: true });
  assert.ok(issues.some((i) => /read_only/.test(i.message)));
  assert.ok(issues.some((i) => /cap_drop/.test(i.message)));
  assert.ok(issues.some((i) => /no-new-privileges/.test(i.message)));
});

test("prod hardening: fails closed when no gateway service resolves (renamed/removed)", () => {
  // A prod compose whose gateway service is renamed away from both known names must NOT
  // silently pass the hardening checks — the guard has to flag that it can't verify them.
  const doc = parse(`
services:
  web:
    image: omniproject-shell:0.2.0
    security_opt: ["no-new-privileges:true"]
    cap_drop: ["ALL"]
    read_only: true
`);
  const issues = auditComposeDoc("prod.yml", doc, { prod: true });
  assert.ok(issues.some((i) => /defines no 'omni-shell' or 'gateway' service/.test(i.message)));
});

test("prod hardening passes for a properly locked-down gateway", () => {
  const doc = parse(`
services:
  omni-shell:
    image: omniproject-shell:0.2.0
    security_opt: ["no-new-privileges:true"]
    cap_drop: ["ALL"]
    read_only: true
`);
  assert.deepEqual(auditComposeDoc("prod.yml", doc, { prod: true }), []);
});

test("the repo's real compose files satisfy every invariant", () => {
  // This is the live guard over the actual files — it must stay green.
  assert.deepEqual(auditRepoCompose(), []);
});

test("the slim (small-org) profile is registered as production-intent", () => {
  const slim = COMPOSE_FILES.find((f) => f.file === "docker-compose.slim.yml");
  assert.ok(slim, "docker-compose.slim.yml must be registered in COMPOSE_FILES");
  assert.equal(slim!.prod, true, "slim is a real deploy target, not a dev/test rig — must get gateway hardening");
});

// ── Audit WEBHOOK-1 / TRUST_PROXY: the broker hop is authenticated, and a proxied gateway trusts its proxy ──
const HARDENED = `
    security_opt: ["no-new-privileges:true"]
    cap_drop: ["ALL"]
    read_only: true`;

test("prod: a gateway pointed at a broker without BROKER_PSK is flagged", () => {
  const doc = parse(`
services:
  omni-shell:
    image: omni:1.0${HARDENED}
    environment:
      BROKER_URL: http://n8n:5678/webhook/omniproject
`);
  const issues = auditComposeDoc("x.yml", doc, { prod: true });
  assert.ok(issues.some((i) => i.service === "omni-shell" && /no BROKER_PSK/.test(i.message)), JSON.stringify(issues));
});

test("prod: an n8n service without the shared key, or without crypto allowed, is flagged (map and list env forms)", () => {
  const doc = parse(`
services:
  omni-shell:
    image: omni:1.0${HARDENED}
    environment:
      BROKER_URL: http://n8n:5678/webhook/omniproject
      BROKER_PSK: \${BROKER_PSK:?required}
  n8n:
    image: n8nio/n8n:1.123.61
    environment:
      - N8N_PORT=5678
      - NODE_FUNCTION_ALLOW_BUILTIN=fs
  n8n-worker:
    image: docker.n8n.io/n8nio/n8n:1.123.61
    environment:
      BROKER_PSK: \${BROKER_PSK:?required}
`);
  const issues = auditComposeDoc("x.yml", doc, { prod: true });
  assert.ok(issues.some((i) => i.service === "n8n" && /no BROKER_PSK/.test(i.message)));
  assert.ok(issues.some((i) => i.service === "n8n" && /crypto module/.test(i.message)), "fs alone is not crypto");
  assert.ok(issues.some((i) => i.service === "n8n-worker" && /crypto module/.test(i.message)), "a worker runs Code nodes too");
  assert.ok(!issues.some((i) => i.service === "n8n-worker" && /no BROKER_PSK/.test(i.message)));
});

test("prod: a gateway behind a bundled Traefik must set TRUST_PROXY; without a bundled proxy it need not", () => {
  const withProxy = (trust: string) => parse(`
services:
  traefik:
    image: traefik:v3.7.5
  omni-shell:
    image: omni:1.0${HARDENED}
    environment:
      BROKER_URL: http://n8n:5678/webhook/omniproject
      BROKER_PSK: k${trust}
`);
  assert.ok(auditComposeDoc("x.yml", withProxy(""), { prod: true }).some((i) => /TRUST_PROXY/.test(i.message)));
  assert.deepEqual(auditComposeDoc("x.yml", withProxy("\n      TRUST_PROXY: 1"), { prod: true }), []);

  const direct = parse(`
services:
  omni-shell:
    image: omni:1.0${HARDENED}
    environment:
      BROKER_URL: http://n8n:5678/webhook/omniproject
      BROKER_PSK: k
`);
  assert.deepEqual(auditComposeDoc("x.yml", direct, { prod: true }), []);
});

test("a fully wired prod stack passes; non-prod files are not held to the broker-hop rules", () => {
  const yaml = `
services:
  omni-shell:
    image: omni:1.0${HARDENED}
    environment:
      BROKER_URL: http://n8n:5678/webhook/omniproject
      BROKER_PSK: k
  n8n:
    image: n8nio/n8n:1.123.61
    environment:
      BROKER_PSK: k
      NODE_FUNCTION_ALLOW_BUILTIN: "crypto,util"
`;
  assert.deepEqual(auditComposeDoc("x.yml", parse(yaml), { prod: true }), []);
  const bare = parse(`
services:
  gateway:
    image: omni:1.0
    environment:
      BROKER_URL: http://n8n:5678/webhook/omniproject
  n8n:
    image: n8nio/n8n:1.123.61
`);
  assert.deepEqual(auditComposeDoc("dev.yml", bare, { prod: false }), []);
});
