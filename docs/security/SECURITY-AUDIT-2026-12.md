# Security audit — December 2026 (round 2)

**Scope:** the whole repository at `next` @ `1d5f9dd8` (the 0.10.0 release-preparation commit plus the
Dependabot merges that followed). **Posture asked for:** a well-resourced, patient attacker.
**Method:** five parallel read-only reviewers (authorization; authentication and sessions; the broker
wire and sidecars; untrusted input and the browser; secrets, deployment and supply chain). Each was
told to skip what [the November audit](SECURITY-AUDIT-2026-11.md) already covered and to look for new
weaknesses, incomplete earlier fixes, and regressions introduced by those fixes. Every finding below
that is marked *reproduced* was re-run by the maintainer against the in-process gateway before being
accepted; *read* means confirmed in source but not executed. No exploit tooling was produced; the
proofs of concept are local scripts that assert the flaw against this code.

## Headline

**1 Critical, 10 High, 16 Medium, 16 Low.** The Critical, all ten Highs and every Medium are fixed in
this change, and so is every Low except the parts listed under "Still open". Several are gaps in the November fixes
(RESTORE-1, H1, WEBHOOK-1, TRUST_PROXY), and one (BRK-6) is a defect in the n8n gate that the
November follow-up shipped and reported as verified. The statement in the 0.10.0 changelog draft that
every audit finding was closed did not survive this round.

Status key: **FIXED** (patch + regression test in this change) · **PARTLY FIXED** (the exploitable part is
closed; the remainder is under "Still open") · **OPT-IN** (the control ships but is off until configured) ·
**ACCEPTED** (left as is, with the reason recorded).

## What this change fixes

Test paths are relative to `artifacts/api-server/src` unless they start with `services/`.

| Finding | What changed | Regression test |
|---|---|---|
| AUTHN-1 (Critical) | Login-flow cookies are sealed under their own purpose-bound keys and can no longer open as a session; a session must name a principal. | `__tests__/auth-cookie-confusion.test.ts`, `routes/auth-flow-cookie.test.ts` |
| AUTHZ-4 / AUTHN-3 | Once a local user roster exists, an empty or unreadable roster no longer means demo auth. Removing or demoting the last active admin is refused. | `__tests__/users-hardening.test.ts` |
| AUTHZ-3 | Every user-plane write needs a fresh proof of presence (the same gate as factor enrolment). | `__tests__/users-hardening.test.ts` |
| AUTHN-5 | Deactivating, deleting, re-grouping or re-passwording a local user revokes their sessions. | `__tests__/users-hardening.test.ts` |
| AUTHZ-1 | An approval redirect needs a step-up, cannot name the redirector or proposer, cannot shrink the approver set, and the stage keeps the authority it was created with. | `__tests__/approvals-redirect-routes.test.ts`, `lib/approval-chain.test.ts` |
| AUTHZ-2 / RESTORE-2 | Full restore, portable restore, rollback, environment activate and promote all hold security-relaxing settings for sign-off. | `__tests__/restore-rollback-signoff.test.ts` |
| F1 | Room ids are validated against a fixed grammar; comment and attachment lookups match the exact room. | `lib/room-scope-grammar.test.ts` |
| BRK-1 | Transport fields (`userContext`, `origin`, `auth`, `__bind`) are stripped before a backend sees the payload, and `userContext`/`__bind` from anything a backend returns. | `broker/broker-wire-hardening.test.ts` |
| BRK-2 | A broker holding a key refuses unsealed and unsigned requests; a sealed request's action and credential come only from inside the seal. | `broker/broker-wire-hardening.test.ts` |
| BRK-3 | Under PSK the gateway accepts only a sealed reply that opens. Replies are sealed under their own key (`r2.`, HKDF info `broker-psk/v2/reply`), so a request can never be played back as a reply. Maintainer decision: separate key, accepting the wire-format change. | `broker/broker-wire-hardening.test.ts`, `lib/broker-psk.test.ts`, `broker/n8n-gateway-auth.test.ts` |
| AUTHN-2 | Once an account has a factor, adding another needs an existing factor or a single-use recovery code; the first passkey now issues recovery codes, shown once. Maintainer decision: password alone is not enough; recovery is by single-use code. | `__tests__/factor-addition.test.ts` |
| BRK-4 | An upload ticket reserves its storage key for the room and caller; recording consumes the reservation. | `__tests__/attachments-routes.test.ts` |
| BRK-5 | A malformed percent-escape is a 400; the sidecar's server wrapper cannot be crashed by a handler error; `ATTACHMENTS_MAX_BYTES` is now read. | `services/attachments-broker/src/server.test.mjs` |
| APPROVE-1 | The approvals inbox names the settings a held change weakens, the proposer and the time. API only: the app has no general approvals screen yet. | `lib/settings-guard.test.ts` |
| AUDITKEY-1 (part) | Audit, provenance and session keys are never derived from `BROKER_PSK`. | `lib/key-registry.test.ts` |
| F2 | A guest session is refused at `POST /api/mcp`. | `__tests__/mcp-guest.test.ts` |
| F4 | Personal-task ownership matches `sub` and `email`, not the display name. | `__tests__/task-owner-identity.test.ts` |
| AUTHN-4 (part) | Rate-limit keys reduce an IPv6 client to its /64. | `__tests__/login-throttle-ipv6.test.ts` |
| F6 | The two remaining quadratic patterns are gone. | `lib/recurrence.test.ts` |
| BRK-6 | The n8n gate remembers a nonce until the request it belongs to stops being fresh (`ts + 5 min`), and when its bounded memory drops entries it raises a floor below which requests are refused. All ten workflows regenerated. | `broker/n8n-gateway-auth.test.ts`, `lib/broker-hmac.test.ts` |
| AUTHN-4 (rest) | Failed sign-ins and factor checks are also counted per account (`AUTH_ACCOUNT_FAIL_MAX`, default 10 in 15 minutes), whatever address they come from. | `__tests__/account-throttle.test.ts` |
| AUTHN-6 | Event streams end when their session ends (logout, revoke, expiry, deprovision), and a stream's keep-alive no longer reads as a forked session. | `routes/notifications-stream.test.ts` |
| F3 | A stream whose client is not reading is dropped once `SSE_MAX_BUFFER_BYTES` (1 MiB) is queued for it. | `lib/sse.test.ts` |
| PROXY-2 | `X-Forwarded-For` entries carrying a port (Azure Application Gateway) are normalised; the GKE overlay sets `TRUST_PROXY=2`. | `lib/trust-proxy.test.ts` |
| STANDALONE-1 | The Docker socket proxy sits on its own internal network with Traefik only; the Ollama route requires the dashboard login. | `guard-compose` |
| REL-1 | The release workflow refuses anything but a version tag whose commit is on `main`. | (workflow; exercised on the next tag) |
| SLIM-1 | The slim profile publishes on `127.0.0.1` unless `OMNI_BIND_ADDR` says otherwise. | `guard-compose` |
| AUTHN-7 | `MAGIC_LINK_ALLOWED` restricts magic-link sign-in to listed domains or addresses; the startup check warns when it is unset. | `__tests__/magic-link-allowlist.test.ts`, `lib/magic-link.test.ts` |
| SECRET-2 | A known placeholder `SESSION_SECRET` is refused when local accounts exist; the startup check warns below 32 characters. | `lib/session-secret-local-users.test.ts`, `lib/security-check.test.ts` |
| AUTHN-11 | A sign-in POST that announces a foreign Origin is refused. | `lib/csrf.test.ts` |
| AUTHN-12 | Only a successful sign-in is recorded as the account's location. | `lib/impossible-travel.test.ts` (ordering pinned on the handler source) |
| BRK-7 | An OmniProject API token is not forwarded to the broker as the caller's credential. | `lib/api-token.test.ts` |
| BRK-8 | The generic command edge is behind the broker key guard. | `__tests__/command-edge-key-guard.test.ts` |
| BRK-9 | A broker reply larger than `BROKER_MAX_REPLY_BYTES` (64 MiB) is refused instead of buffered. | `broker/broker-wire-hardening.test.ts` |
| BRK-10 (part) | The verify probe's reply is read bounded and prototype-safe. | `broker/n8n-gateway-auth.test.ts` |
| F5 | Artifact-store filenames are injective: an id with special characters gets a hash-suffixed name, and its scope is stored inside the sealed file. | `lib/artifact-store.test.ts` |
| F7 | A collaboration stream cannot be opened under a client id another participant holds; comments are budgeted per account per hour (`COMMENTS_MAX_PER_USER_HOUR`, default 300). | `__tests__/collab-routes.test.ts`, `lib/comments.test.ts` |
| AUTHN-8 | A per-session revoke reaches every replica: a replica re-asks the shared store on first sight, after a failed read and every `SESSION_REVOKE_RECHECK_SECONDS` (15), and the request waits for the answer. | `__tests__/fleet-session-revocation.test.ts` |
| AUTHN-9 (part) | The SAML replay-protection mode is decided after shared state has settled, and a warning is logged when it ends up off. | `lib/saml.test.ts` |
| AUTHN-10 | The passkey attestation policy is applied when a key is used, not only when it is enrolled. | `lib/webauthn-registration.test.ts` |
| K8S-HA-1 | The HA overlay gives the n8n main and workers the gateway-auth settings. | (manifest) |
| K8S-2 | Azure WireServer is in the metadata egress block; OTLP headers are rendered into the Secret; one n8n pin across compose and Kubernetes. | (manifests; the live-n8n CI job runs the new pin) |
| CI-4 (part) | The semgrep job container is pinned by digest; throwaway `npm install`s name exact versions and run no install scripts; the workflow guard enforces both. | `scripts/src/guard-workflows.test.ts` |

## Still open after this change

Nothing here is reachable by an outsider on a deployment configured as the documentation says. Each item
is a residual with its reason.

- **AUDITKEY-1 (rest) — ACCEPTED.** A chain sealed under a superseded audit-key version still verifies.
  Refusing it needs key versions that survive a restart; they do only when `SECURITY_STATE_FILE` is set,
  and a check that holds on some deployments and silently not on others is worse than none. The key
  separation that made the finding exploitable (the audit key derived from `BROKER_PSK`) is fixed.
- **AUTHN-7 — OPT-IN.** Without `MAGIC_LINK_ALLOWED`, magic-link sign-in still admits any mailbox at the
  default role. Changing the default would lock out existing magic-link deployments; the startup check
  now says so.
- **SECRET-2 — PARTLY FIXED.** A `SESSION_SECRET` shorter than 32 characters is reported, not refused:
  refusing would stop existing deployments from booting on upgrade.
- **AUTHN-8 — residual lag.** A replica that already knows a session learns of a revoke made elsewhere
  within `SESSION_REVOKE_RECHECK_SECONDS` (default 15). If the shared store does not answer within
  500 ms the request goes ahead and the check is retried on the next one.
- **AUTHN-9 (rest) — ACCEPTED.** With `REDIS_URL` set but no working Redis client, SAML replay protection
  is still off (a per-replica cache would reject legitimate sign-ins); it is now logged, and the
  fleet-readiness gate already refuses traffic to such a replica.
- **BRK-10 (rest) — ACCEPTED, documented in `artifacts/n8n-blueprints/README.md`.** n8n stores execution
  data, which includes the opened request and so the user's bearer token, until it prunes it; the gate's
  401 answers name the reason; the `Seal reply` node finds the gate by node name (a renamed node yields an
  unsealed reply, which the gateway refuses); revoking a key version in the gateway does not reach n8n —
  change `BROKER_PSK` on both sides.
- **CI-4 (rest) — ACCEPTED.** Branches other than `main` install the latest pnpm by policy, so a breaking
  pnpm release shows up on `next` and never on a release; `main` and the image stay pinned.
- **F5 — upgrade note.** A collection whose user, programme or project id contains a character outside
  `A–Z a–z 0–9 _ . @ -` (or is longer than 200 characters) moves to a new filename and the old file is no
  longer read. The old name cannot be adopted automatically, because that name is exactly what two ids
  shared. See the changelog for the rename.

---

## Critical

### AUTHN-1 — A login-flow cookie is accepted as a session cookie: anonymous → signed in · reproduced · **FIXED**
- **Where:** `artifacts/api-server/src/routes/auth.ts` (`readSession`, `sealFlowCookie`), `lib/session-crypto.ts`.
- **Who:** anyone, unauthenticated, on a deployment with OAuth2 or OIDC login configured (the OIDC and
  SAML step-up variants were confirmed by reading; OAuth2 was reproduced).
- **Attack:** `GET /api/auth/oauth2/login` sets a signed, sealed flow cookie. cookie-parser's signature
  does not cover the cookie name, and the flow cookie was sealed under the session key, so the same
  value sent back as `omni_session` was parsed as a session. `readSession` never required a `sub`; a
  session without one skipped revocation, the session cap and fork detection, resolved to the default
  role (contributor), and was re-issued by the slide middleware as a normal four-hour session.
- **Fix:** each flow cookie is sealed under its own HKDF-derived key (`sealFor(purpose)`), so it cannot
  be opened as a session or as another flow; the plaintext fallback for flow cookies is gone; and
  `readSession` refuses anything that is not an object naming a principal.
- **Tests:** `__tests__/auth-cookie-confusion.test.ts`, `routes/auth-flow-cookie.test.ts`.

## High

### AUTHZ-4 / AUTHN-3 — Local-user deployments fall back to demo auth (anonymous admin) · reproduced · **FIXED**
- **Where:** `lib/auth-runtime.ts` (`isDemoAuth`), `lib/user-directory.ts`, `lib/artifact-store.ts`, `routes/auth.ts`.
- **Who:** triggered by one admin action (deactivate or delete the last active local user — including
  by mistake), or by the sealed user store becoming unreadable (lost or rotated at-rest key, wrong or
  empty volume). After that, any anonymous caller.
- **Attack:** demo mode is "no auth method configured AND no active local user". Remove the last active
  user and `GET /api/auth/login` hands every visitor a `demo-user` session with every authority, and
  the first-admin bootstrap reopens.
- **Fix direction:** make "local auth was established" a durable, fail-closed latch; refuse to
  deactivate or delete the last active admin; an existing-but-unreadable user store means "sign-in
  unavailable", never "demo".

### AUTHN-2 — A password alone reaches strong authentication on an account that already has a second factor · reproduced · **FIXED**
- **Where:** `lib/step-up.ts` (`reauthFresh`), `routes/approvals.ts`, `routes/auth.ts`.
- **Who:** anyone who knows the first factor (the local password, or an IdP password where the IdP does
  not itself enforce MFA).
- **Attack:** log in with the password, enrol your own passkey (the login counts as the fresh proof),
  step up with it. The session now passes the admin/PMO strong-auth gate and every step-up route. The
  November H1 fix stops a cookie thief; it does not stop a password holder.
- **Fix:** once an account has any confirmed factor, adding another requires proof of an existing
  factor (`factorAt` on the session, stamped by a passkey or authenticator step-up). The recovery path
  for a user who has lost their only factor is a single-use recovery code, issued with the first factor
  and shown once; it counts as a factor proof for enrolment only, not as a step-up.
- **Residual:** an account whose only factor was a passkey enrolled before this change has no recovery
  codes until its owner generates a set (`POST /auth/recovery/regenerate`, after a passkey step-up).
  An account that loses its only factor and has no codes needs an administrator to revoke its passkeys.

### AUTHZ-3 — A hijacked admin session can self-mint strong authentication · reproduced · **FIXED**
- **Where:** `routes/users.ts` (`POST /users/:id/password`, no step-up, works on the caller's own
  account), `routes/auth.ts` (`/auth/local/reauth`).
- **Attack:** with only a stolen admin cookie: reset your own password, pass re-auth with it, enrol a
  passkey, step up.
- **Fix direction:** setting or clearing a password requires a step-up; a password the same session
  just wrote cannot be the fresh proof.

### AUTHZ-1 — Approval "redirect" defeats dual control · reproduced · **FIXED**
- **Where:** `routes/approvals.ts` (`redirectCommand`), `lib/approval-service.ts`, `lib/approval-chain.ts`.
- **Who:** one account holding admin and PMO.
- **Attack:** raise a security-reducing change, redirect each approval stage to accounts you control,
  have them sign. Reproduced against a chain requiring two distinct admins; `brokerUrl` changed.
  The design document requires a redirect to need its own second sign-off and never to target the
  redirector; the implementation enforces neither.

### AUTHZ-2 / RESTORE-2 — Five restore and rollback routes change security settings with no sign-off · reproduced · **FIXED**
- **Where:** `routes/setup/config-io.ts` (`/setup/full-restore` plaintext path, `/setup/portable-restore`),
  `lib/config-store.ts` + `routes/setup/environments.ts` (rollback, activate, promote).
- **Who:** one admin; rollback, activate and promote need no step-up.
- **Attack:** the November RESTORE-1 fix covered only `/setup/restore`. The plaintext full restore still
  applies `brokerUrl`, the approval chains and their bindings; the portable restore trusts a bundle
  sealed under a key supplied in the same request and also writes secrets; rollback restores any
  version captured before dual control was bound.

### BRK-3 — The reply leg of a sealed broker hop is unauthenticated · reproduced · **FIXED**
- **Where:** `broker/reference-broker/index.ts`, `lib/broker-psk.ts`, `lib/backend-catalogue/src/n8n-gateway-auth.ts`.
- **Who:** an attacker who can answer the gateway on a plaintext broker hop, without `BROKER_PSK`.
- **Attack:** (a) a plaintext reply is accepted as backend data; (b) request and reply use the same
  key with no direction binding, so a captured sealed request played back as the reply to the
  attacker's own read is opened by the gateway and returned as data — including the victim's forwarded
  IdP bearer token; (c) a sealed reply that fails to open is reported as a successful write.
- **Fix:** with a key set, the gateway requires a sealed reply that opens, and replies are sealed under
  a separately derived key with their own token prefix. This changes the wire format: workflows must be
  re-imported (`BROKER_ALLOW_LEGACY_REPLY_KEY=true` covers the changeover).

### BRK-2 — OmniStore and every `processBrokerCall` transport accept unauthenticated callers; a cleartext header overrides the signed action · reproduced · **FIXED**
- **Where:** `broker/reference-broker-blueprint.ts`, used by `broker/omnistore/server.ts`, `broker/reference-sidecar.ts`, `broker/templates/*`.
- **Attack:** (a) a plaintext `list_projects` / `update_project` / `delete_issue` with no key is served;
  (b) adding `X-OmniProject-Action: delete_issue` to a captured signed read runs a delete.
- **Fix direction:** with a key set, refuse anything not sealed and signed (make `BROKER_REQUIRE_SIG`
  the default) and take `action` and `auth` only from the opened envelope.

### BRK-1 — OmniStore stores the writer's IdP token in the row and returns it to every reader · reproduced · **FIXED**
- **Where:** `broker/reference-broker/index.ts`, `broker/reference-broker-blueprint.ts`, `broker/omnistore/backend.ts`, `broker/sanitizer.ts`.
- **Who:** any principal who can read the project, on the networked OmniStore topology with OIDC/OAuth2.

### F1 — Room-id prefix confusion exposes other projects' comments and attachments · reproduced · **FIXED**
- **Where:** `lib/room-scope.ts`, `lib/comments.ts`, `lib/attachments-meta.ts`, `routes/comments.ts`, `routes/attachments.ts`.
- **Who:** any signed-in principal, viewer or read-only token included, when the `comments` or
  `attachments` feature is enabled (both off by default).
- **Attack:** room `issue` has no project to check and is a string prefix of every `issue:<p>:<i>` key.

## Medium

| ID | Finding | Proof | Status |
|---|---|---|---|
| SLIM-1 | Slim compose publishes the gateway on all interfaces with demo auth: anyone on the network is admin. Documented as an accepted choice for one trusted operator, but it is the profile's default. | reproduced | **FIXED** (loopback by default) |
| BRK-6 | n8n gate replay gaps: a nonce is forgotten five minutes after arrival while the request stays fresh until `ts + 5 min` (clock skew opens a window), and at 5,000 remembered nonces live ones are evicted. | reproduced | **FIXED** |
| BRK-4 | Attachments: any well-formed `storageKey` is accepted at record time, so a contributor can alias another user's file and delete it, or evict a room's pointers. | reproduced | **FIXED** |
| BRK-5 | One unauthenticated request (`/portal/%zz`) crashes the attachments sidecar. | reproduced | **FIXED** |
| APPROVE-1 | The second approver of `settings.relax` is not shown what the change is. | reproduced | **FIXED** |
| AUDITKEY-1 | The audit-chain key falls back to `BROKER_PSK`, which n8n also holds; chains under a revoked key version still verify. | reproduced | **PARTLY FIXED** (key separation done; version-regress check ACCEPTED) |
| F2 | A portal guest reaches the MCP endpoint and reads uncurated project data (both features off by default). | reproduced | **FIXED** |
| F3 | SSE relay has no backpressure: one contributor can exhaust gateway memory. | reviewer's run | **FIXED** |
| F4 | Personal-task ownership is matched against the session display name. | reproduced | **FIXED** |
| PROXY-2 | Helm's automatic `TRUST_PROXY=1` is wrong for the chart's AKS and GKE overlays. | reproduced (limiter) | **FIXED** |
| AUTHN-4 | Login throttle keys on the raw IPv6 address; no per-account limit. | reproduced | **FIXED** |
| AUTHN-5 | Deactivating, deleting or re-passwording a local user leaves their sessions valid. | reproduced | **FIXED** |
| AUTHN-6 | SSE streams outlive logout; their keep-alive trips fork detection and signs the user out everywhere. | reviewer's run | **FIXED** |
| AUTHN-7 | Magic-link sign-in admits any mailbox at the default role; no allow-list. | reproduced | **OPT-IN** (`MAGIC_LINK_ALLOWED`) |
| STANDALONE-1 | Standalone compose: the Docker socket proxy is reachable by every container; Ollama is routed without auth. | read | **FIXED** |
| REL-1 | The release workflow builds and attests an image from any tag or branch. | read | **FIXED** |

## Low

| ID | Finding | Proof | Status |
|---|---|---|---|
| BRK-7 | An OmniProject API token is forwarded to the vendor as the user credential. | reproduced | **FIXED** |
| BRK-8 | The generic command edge is not behind the broker key guard. | reproduced | **FIXED** |
| BRK-9 | No size bound on a broker reply. | reviewer's run | **FIXED** |
| BRK-10 | Smaller broker items: bearer in n8n execution data, fixed-name `Seal reply` lookup, verbose 401 reasons, an unguarded parse of the verify probe's reply, key revocation not honoured by the gate. | read | **PARTLY FIXED** (probe parse; the rest ACCEPTED and documented) |
| F5 | Artifact-store scope filenames are not injective; two subs can share one file. | reproduced | **FIXED** |
| F6 | Two more polynomial regular expressions (`settings.ts` digest recipients, `recurrence.ts`). | reproduced | **FIXED** |
| F7 | Unbounded number of comment rooms; collab stream ids can be taken over. | read | **FIXED** |
| AUTHN-8 | Fleet revocation is asynchronous and one-shot. On review it was worse than reported: a replica that had already seen a session never asked the shared store again, so a logout on one replica did not reach it at all. | reproduced | **FIXED** (≤ 15 s lag on replicas that know the session) |
| AUTHN-9 | SAML replay protection is decided once and silently off when Redis is declared but not connected. | reviewer's run | **PARTLY FIXED** (start-up race and silence; the rest ACCEPTED) |
| AUTHN-10 | `WEBAUTHN_REQUIRE_ATTESTATION` is enforced at enrolment only. | reproduced | **FIXED** |
| AUTHN-11 | Login CSRF on `/auth/local`. | reproduced | **FIXED** |
| AUTHN-12 | A failed login records the attacker's location as the account's last login. | read | **FIXED** |
| K8S-HA-1 | The HA overlay's n8n Deployment lacks the gateway-auth environment. | read | **FIXED** |
| CI-4 | Pinning gaps the workflow guard does not see (job container tag, pnpm `latest`, unpinned `npm i`). | read | **PARTLY FIXED** (pnpm `latest` off `main` ACCEPTED) |
| K8S-2 | OTLP headers in a ConfigMap; metadata block misses Azure WireServer; n8n pin drift between k8s and compose. | read | **FIXED** |
| SECRET-2 | `SESSION_SECRET` has no length floor; the post-load guard checks one constant. | read | **PARTLY FIXED** (placeholders refused with local accounts; short secrets reported) |

## What was attacked and held (not exhaustive)

Per-project scoping on every `/projects/:id/*` route and at the data seam; read-only API tokens (cannot
write, mint tokens or reach admin surfaces); mass assignment on settings and users; PMO/admin
orthogonality; the enrolment gate against a cookie-only hijacker; step-up lure and account-switch
attacks; WebAuthn registration and assertion checks (challenge binding, origin, RP ID, user
verification); TOTP replay lock and recovery codes; logout CSRF; `X-Forwarded-For` spoofing with a
hop-count `TRUST_PROXY`; the n8n gate's request side (plaintext, short, tampered and wrong-key
envelopes; the probe exemption; the dev-mode switch failing closed); the EGRESS-2 and SSRF-1 fixes;
cross-user caching; the browser (no `dangerouslySetInnerHTML`, strict CSP on every response, scheme
allow-lists on links); CSRF and CORS; prototype pollution and body parsing; CSV formula and path
traversal guards; every server-side fetch going through `safeFetch`; inbound webhook secrets; log
redaction, health and metrics endpoints; the CI-1/2/3 fixes; the lockfile.

## Not covered

A real n8n run of the concurrency race in the nonce cache; a live OIDC or SAML IdP round-trip
(`@node-saml/node-saml` is not installed here); real Redis timing; the eight generated workflows'
per-vendor mappings; `services/*/Dockerfile`, Railway and monitoring deploy files; the vault, KMS,
wipe and recovery-mode internals; GitHub repository settings (branch and tag rules, environments);
anything container-level (no Docker or `helm` binary in the audit environment).
