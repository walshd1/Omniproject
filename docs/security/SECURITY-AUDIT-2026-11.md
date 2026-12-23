# Security audit — November 2026

Adversarial ("state-level attacker" threat model), defensive review of the OmniProject
gateway, broker seam, input handling, crypto-at-rest, and deployment/supply-chain surface.
Conducted read-only across four parallel review passes; **every finding below was then
re-verified against the source before any fix was written** (an agent handed a hypothesis
tends to confirm it, so nothing here is trusted on an agent's say-so alone — the status
column records how each was confirmed).

## Headline

The codebase is unusually well-hardened. Three of the four surfaces (input handling,
crypto-at-rest, deploy/supply-chain) yielded **no high-severity exploitable bug** — the
AEAD/KDF chain, prototype-pollution defenses, SSRF `safeFetch` pinning, audit hash-chain,
license (Ed25519, public-key-only in the image), and CI posture (`pull_request` only,
SHA-pinned actions in `ci.yml`, fail-closed advisory audit, `minimumReleaseAge`) all held.
The real issues cluster in the **auth fallback** and the **egress IP-range parser**.

Five fixes landed with the audit, with regression tests. **Every remaining finding was fixed in
follow-ups (2026-12)** — each entry below records what changed and what still depends on the operator.

---

## Fixed in this change (with regression tests)

### C1 — Demo-session fallback is an unauthenticated auth bypass on non-OIDC deployments · **Critical** · FIXED
- **Where:** `artifacts/api-server/src/routes/auth.ts` — `GET /auth/login`, the `if (!provider)` branch.
- **Verified:** reproduced via the HTTP harness (`__tests__/auth-demo-fallback.test.ts`). With native
  local users configured (a real, non-OIDC login method ⇒ `isDemoAuth()` is false) and OIDC unset, an
  anonymous `GET /api/auth/login` returned `302` + a sealed `omni_session` cookie. (The repro initially
  false-passed because `fetch` auto-follows the 302 and the mint rides the intermediate `Set-Cookie`;
  `redirect:"manual"` exposed it.)
- **Attack:** the branch keyed only on `!getOidcProvider()`, never on the demo posture. On any
  deployment whose real auth is SAML / OAuth2 / magic-link / native local users, OIDC is absent but the
  deployment is **not** demo — so an unauthenticated caller received a valid session resolving to
  `defaultBaseRole()` = **contributor** (create/update/delete issues, import, contributor-level broker
  commands). Remote, pre-auth, one GET.
- **Fix:** gate the demo mint on the runtime `isDemoAuth()` (the same predicate the file's other
  demo-only branches already use); otherwise `404`. Demo deployments are unaffected.

### SSRF-1 — IPv4-mapped / NAT64 IPv6 bypasses the metadata floor on the DNS path · **High** · FIXED
- **Where:** `artifacts/api-server/src/lib/ip-ranges.ts` — `expandIPv6`, `isLinkLocalIPv6`, `isPrivateOrLoopbackIPv6`.
- **Verified:** empirically — current code returned `isLinkLocalIPv6("::ffff:169.254.169.254") === false`
  and `isBlockedIp("::ffff:169.254.169.254", 6) === false`.
- **Attack:** the `::`-split parsed a trailing dotted-quad (`169.254.169.254`, the form `inet_ntop`/
  `dns.lookup` render for a v4-mapped AAAA) as a single `parseInt(…,16)` slot, shifting `0xffff` off
  hextet 5 so the mapped-address check missed it. An attacker-controlled domain publishing
  `AAAA ::ffff:169.254.169.254` passes the resolve-time guard, gets pinned, and on dual-stack Linux the
  socket reaches IPv4 `169.254.169.254` — the cloud metadata endpoint (the exact pattern the module
  promises to stop). The literal path was safe (WHATWG normalises `[…]` to hex). NAT64
  (`64:ff9b::/96`) and the `::` unspecified address were also uncovered.
- **Fix:** expand a trailing dotted-quad into its two hextets before the range checks; add NAT64
  well-known-prefix extraction and `::`. Tests pin the dotted, hex, NAT64 and unspecified forms.

### RESTORE-1 — `POST /setup/restore` bypasses the dual-control sign-off for security settings · **High** · FIXED
- **Where:** `artifacts/api-server/src/routes/setup/config-io.ts` (`/setup/restore`, admin-only, no
  step-up/sign-off) → `artifacts/api-server/src/lib/config-snapshot.ts` (`applySnapshot`).
- **Verified:** by code path + unit test. `PATCH /settings` routes every `SECURITY_SETTINGS` key
  (incl. `brokerUrl`, `oidcIssuerUrl`, `requireTls`) through a passkey sign-off (`settings-guard`);
  `brokerUrl` is in `SECURITY_SETTINGS` but **not** in the snapshot `EXCLUDED_KEYS`, so plaintext
  restore wrote it with admin cookie alone.
- **Attack:** a compromised admin cookie `POST`s `{settings:{brokerUrl:"https://attacker/hook"}}` and
  redirects every user's IdP bearer token (and subsequently-delegated vendor credentials) to the
  attacker — the precise invariant the dual-control gate exists to protect, reached by a side door.
- **Fix:** the plaintext restore path now skips `SECURITY_SETTINGS` keys (with a warning pointing to
  Settings); the sealed, AES-GCM-authenticated full-restore path still applies them.

### F1 — Broker reply parsed with raw `JSON.parse` at the zero-trust boundary · **Low (defense-in-depth)** · FIXED
- **Where:** `artifacts/api-server/src/broker/reference-broker/index.ts` — response parse.
- **Fix:** use the prototype-safe `safeParseJson` (the standard the other broker boundaries already
  use) so a `__proto__`/`constructor` key in an untrusted broker reply can't pollute a downstream merge.
  No concrete in-process pollution sink was demonstrated; this closes the inconsistency.

### SECRET-1 — Known committed placeholder secrets pass the production session-secret guard · **Low** · FIXED
- **Where:** `artifacts/api-server/src/lib/session-secret-guard.ts` — `evaluateSessionSecret`.
- **Attack:** the guard flagged a weak secret only when empty or exactly the one `DEV_SESSION_SECRET`
  constant. The repo's other committed defaults (`dev-only-insecure-session-secret-change-me` in
  `docker-compose.dev.yml`, `loadtest-not-a-secret-change-me`) are different public strings, so a
  deployment reusing one would boot in production on a git-history-known secret — which also roots the
  at-rest vault key.
- **Fix:** reject any secret carrying a placeholder marker (`insecure`, `change-me`, `not-a-secret`,
  `dev-only`, `loadtest`, …), not just the single constant.

---

## Fixed in follow-ups (2026-12)

### H1 — Passkey / TOTP enrolment is ungated and ceremony-free · **High** · **FIXED (2026-12, both options)**
- **Where:** `artifacts/api-server/src/routes/approvals.ts` (`POST /approvals/passkey`, `requireAuth`
  only) → `artifacts/api-server/src/lib/passkey.ts` `registerCredential` (stored an attacker-supplied
  SPKI with **no** WebAuthn create ceremony / attestation / challenge). Same shape for TOTP enrol.
- **Attack:** a hijacked session whose IdP claims map to admin/PMO but which was withheld the authority
  for lack of strong auth (`hasStrongAuth`) could enrol a locally-generated key, then pass
  `/auth/passkey/step-up` by signing the server challenge with it (authoring its own `clientDataJSON`)
  — self-minting `amr:["hwk"]` + a fresh `stepUpAt`. That defeated the hardware-MFA gate on pmo/admin
  **and** every `requireStepUp` action (key revocation, role-map edits, egress/governance, the raw
  escape hatch).
- **Fix (b) — fresh re-authentication before enrolment** (`lib/step-up.ts` `enrolmentReauthDenial`).
  Passkey enrolment (both steps) and `POST /auth/totp/enrol` now refuse a session that has not proven
  its identity inside the step-up window (`STEP_UP_MINUTES`, default 5) with
  `403 { code: "reauth_required", method }`. Any one of these counts: the login itself (`authAt`,
  stamped only by the login paths, so first-factor enrolment right after sign-in — the local-admin
  bootstrap — needs no extra prompt); a step-up (`stepUpAt`); or, for an in-app account, a password
  re-check via the new `POST /auth/local/reauth` (`reauthAt`). An impossible-travel flag voids the
  login anchor and any anchor stamped before it. The password re-check deliberately does **not** stamp
  `stepUpAt` or a strong `amr`: it opens enrolment only, never a step-up-gated action. **This is the
  control that stops a session holder.**
- **Fix (a) — server-verified registration ceremony** (`lib/webauthn-registration.ts`, via
  `@simplewebauthn/server`). The server issues a one-time, per-user challenge
  (`POST /approvals/passkey/options`) and verifies the authenticator's response — `webauthn.create`
  type, challenge, origin, rpIdHash, user-present + user-verified, ES256 — then stores the public key
  **it extracted** from the attested credential data. A client-asserted `publicKeySpki` is no longer
  accepted at all.
- **Residual, stated plainly.** By default the ceremony accepts attestation format `none` (Apple's
  synced passkeys never attest), and a `none` registration can be produced in software — so (a) binds
  the key to this server's challenge and origin but does **not** prove a hardware authenticator; (b) is
  what closes the hijack. Deployments that need hardware-backed keys set
  `WEBAUTHN_REQUIRE_ATTESTATION=true`, which **fails closed**: it refuses `none`, self-attestation, and
  any chain in a format with no trust anchors (the verifier skips path validation when it has none, so
  a bare chain proves nothing) — pin vendor roots with `WEBAUTHN_ATTESTATION_ROOTS`. A cookie stolen
  *inside* the freshness window is still fresh; that is the same exposure every sudo-mode design carries.
- **Regression tests:** `__tests__/enrolment-reauth-routes.test.ts` (the hijack, end to end, in real
  non-demo auth), `lib/webauthn-registration.test.ts`, `lib/step-up.test.ts`.

### EGRESS-2 — `guardedLookup` TOCTOU on the hardened broker keep-alive path · **Medium** · **FIXED (2026-12)**
- **Where:** `artifacts/api-server/src/lib/egress.ts` `guardedLookup` (wired in `broker-transport.ts`).
- It enforced only the link-local/metadata floor at connect time, not `EGRESS_BLOCK_PRIVATE` (that ran
  once, pre-flight, against the resolved address — but the pooled Agent re-resolves at connect). A
  rebinding DNS broker host (public at check, RFC1918 at connect) reached internal services on the
  `brokerFetch` path even with `EGRESS_BLOCK_PRIVATE` on.
- **Fix:** `guardedLookup` now re-applies the private / loopback / ULA / CGNAT block at connect time
  when the flag is set, with the same `EGRESS_ALLOWLIST` per-host escape hatch as the pre-flight check.
  A mixed public+private answer is refused whole, and an empty answer fails closed. The allowlist and
  residency rules are host-based and the hostname cannot change between check and connect, so they are
  not repeated. Default deployments (flag off) are unchanged.
- **Regression tests:** `lib/egress.test.ts` ("EGRESS-2: …"), including the public-then-private
  rebinding sequence; they fail against the pre-fix code.

### WEBHOOK-1 — Generated n8n workflows have no webhook authentication · **High (architectural)** · **FIXED (2026-12)**
- **Where:** `lib/backend-catalogue/src/workflow-generator.ts` + every workflow under `artifacts/n8n-blueprints/`.
- The gateway signs every broker request (`X-Omni-Sig`), but no generated/shipped workflow verified it.
  Anyone who learned the webhook URL (compose files, the n8n UI, devtools, `/setup/verify-workflow`
  responses) got read/write to the backend with n8n's stored credential and an arbitrary payload — no
  OmniProject session, role, scope, ruleset or payload guard applied.
- **Applying the fix found a second, larger defect.** Outside dev mode the gateway refuses to call a
  live broker without `BROKER_PSK` (`broker/key-guard.ts`), and with it set it *seals* the request — the
  body is ciphertext. The shipped workflows read the body as plaintext, and the Traefik compose set no
  key at all. So as shipped, the production n8n path could not have carried a request: the audit's
  "unauthenticated webhook" was reachable only by an attacker, never by the gateway.
- **Fix:** `withGatewayAuth` (`lib/backend-catalogue/src/n8n-gateway-auth.ts`) puts a `Gateway auth` →
  `Authentic?` head on every Webhook node and a `Seal reply` before every response. The head opens the
  AES-256-GCM envelope, verifies the signature (per-session key when the request is session-bound),
  enforces a 5-minute freshness window and a one-time nonce, and answers `401` otherwise; with no key
  configured it refuses everything. It is applied by the generator, by `POST /api/setup/generate-workflow`,
  and to the two hand-maintained blueprints. The compose and k8s files now give the gateway and n8n the
  same `BROKER_PSK` and give n8n the two settings the Code node needs; `guard-compose` fails CI if a
  production compose file drops any of them.
- **Regression tests:** `broker/n8n-gateway-auth.test.ts` drives the generated node source with the real
  `ReferenceBroker` (accepts a real sealed+signed call; refuses plaintext, a wrong key, a tampered body,
  a replay, a stale timestamp, a stripped or swapped signature, another session's key, and a missing
  key / crypto module / env access). `lib/backend-catalogue/src/n8n-gateway-auth.test.ts` asserts that
  in every catalogue backend's workflow and every shipped blueprint no node is reachable from a Webhook
  except through the gate. Disabling the signature comparison makes three of the interop tests fail.
- **How far this was verified, and what remains:**
  - **Run against a real n8n.** `scripts/ci/n8n-live.sh` imports the generated OpenProject workflow
    into n8n with n8n's own CLI, activates it, and drives its production webhook with the real
    `ReferenceBroker` and a fixture backend (`scripts/src/verify-n8n-live.ts`, 23 checks): an outsider
    with only the URL is refused and the backend is never called; the gateway's probes, a read and a
    write are served end to end with sealed replies and the user's own token reaching the backend; a
    captured request cannot be replayed (the nonce survives across executions in n8n's static data),
    altered, re-signed or sent late. The CI job `n8n-live` runs it on every pull request against the
    n8n container image the compose files pin (`n8nio/n8n:1.123.61`) and against `n8nio/n8n:2.49.9`;
    both pass. n8n 2.x needs a 1 GB memory limit to start (under the slim profile's 512 MB it runs out
    of heap), so that leg raises it. The check was developed against the same two versions installed
    from npm, where a host missing `BROKER_PSK`,
    `NODE_FUNCTION_ALLOW_BUILTIN=crypto` or (2.x) `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` was also
    confirmed to answer `401` naming the setting.
  - **Running it found three defects the stand-in tests could not**, all fixed:
    1. *A verify probe could run a real action in the two hand-maintained workflows.* The gate lets the
       Configurator's probe through unsigned (a connectivity check, per the broker protocol) on the
       assumption that it only reaches a no-op. Generated workflows had that no-op branch;
       `omniproject-core-sync.json` and `omniproject-time-travel.json` did not, so a probe went on to
       the backend nodes — and, being exempt from the signature, timestamp and nonce, a captured probe
       could be replayed without limit. The generated branch also tested a narrower condition than the
       gate's exemption (`body.verify` vs. `body.verify || payload.verify`). Now `withGatewayAuth` puts
       a `Verify probe?` node directly after the gate in every workflow, branching on the gate's own
       `omniAuth.probe` flag; a structural test requires that with its "not a probe" branch cut only
       code and respond nodes remain reachable, for every catalogue backend and every shipped file.
    2. Generated workflows had no `webhookId`, so imported through n8n's CLI or API (not the editor)
       they were served at `/webhook/<workflow id>/webhook/omniproject` and the documented URL
       answered 404.
    3. Reads reached a per-user-token backend with an empty bearer, because the gateway puts the token
       in the payload only on writes (see the changelog).
  - Not covered by the CI run: only the generated OpenProject workflow is driven end to end. The two
    hand-maintained workflows were run by hand on n8n 1.123.61 — outsider, probe, replay, tamper and
    signature checks pass; their data paths were not exercised (they expect a different backend than
    the fixture). Also not covered: other vendors' nodes and n8n credentials, n8n queue mode, and a
    real vendor API.
  - **Existing installs must re-import their workflow** and set `BROKER_PSK`,
    `NODE_FUNCTION_ALLOW_BUILTIN=crypto` and `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` on n8n.
  - The replay guard is per workflow and best-effort across n8n queue-mode workers.
  - Replies are sealed but carry no `X-Omni-Resp-Sig`; `BROKER_REQUIRE_RESP_SIG` is not supported with
    the n8n workflows.
  - Body fields still interpolate into backend request URLs. That is now reachable only by the gateway,
    which validates them; the workflows themselves do not re-validate.
  - `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` lets *any* Code node in that n8n read its environment — treat
    workflow-edit rights on that n8n as equivalent to holding the key.

### M2 — Logout does not revoke the session server-side · **Medium** · **FIXED (2026-12)**
- **Where:** `artifacts/api-server/src/routes/auth.ts` `POST /auth/logout` cleared cookies only, so a
  captured cookie copy stayed valid until idle (15 min) / absolute (4 h) expiry.
- **Fix:** logout now calls `revokeSession(sub, sessionPublicId(salt))` — the machinery
  `/auth/sessions/revoke` uses — and audits `auth.logout`. Revocation is as durable as the session
  registry: shared across replicas with `REDIS_URL`, per-process without it.
- **Regression tests:** `__tests__/sessions-routes.test.ts` (a copied cookie is refused after logout).

### Lower-severity · **FIXED (2026-12)**
- **F2** Residency region rules matched URLs with an unanchored `startsWith`, so
  `https://eu.example.com.evil.test` matched the rule for `https://eu.example.com`. Rules now match on
  the parsed origin plus a whole-path-segment prefix (`urlHasPrefix`, `lib/residency-policy.ts`).
- **F3** Log redaction covered one level of nesting; `req.body.password`-shaped fields two levels down
  were not redacted. Redaction paths are now generated to depth 3 for every secret key
  (`lib/logger.ts`). Deeper nesting is still not covered — do not log arbitrary request bodies.
- **SAML-1 / OAuth2 step-up** A step-up through SAML or OAuth2 stamped the session "freshly
  authenticated" without proof. **Worse than first reported:** the SAML step-up never asked the IdP to
  re-authenticate at all — the library takes `forceAuthn` as a constructor option and ignores it
  per call, so a step-up was a silent SSO round-trip. Now: step-up uses a dedicated SAML instance built
  with `forceAuthn: true`, and is honoured only when the signed assertion's `AuthnInstant` is inside the
  step-up window (OIDC: `auth_time`). The session's "authenticated at" time is the IdP's stated time,
  not the time the round-trip finished, which also closes a walk-up bypass of the H1 enrolment gate.
  **Residual:** OAuth2 has no standard proof of re-authentication. `auth_time` is honoured when a
  provider returns it; otherwise a step-up round-trip is accepted by default and refused under the
  new `OAUTH2_STEP_UP_STRICT=true`. An IdP that states no authentication time is treated as before.
  **Behaviour change:** an SSO user whose IdP session is older than the step-up window is asked to
  re-authenticate before enrolling a second factor.
- **SAML-2** `validateInResponseTo: "ifPresent"` (the single-replica default without Redis) accepts
  unsolicited assertions, so a captured one can be replayed until it expires. The default is unchanged —
  forcing `always` would break IdP-initiated sign-in — but the security self-check now reports it
  (`saml-replay-not-strict`, and `saml-replay-off` when strict replay is explicitly disabled), and
  `.env.example` recommends `SAML_STRICT_REPLAY=1`. **Residual: operators must opt in.**

---

## Deployment / CI hardening · **FIXED (2026-12)**

- **CI-1 (Medium)** Third-party actions on mutable tags in the workflows that hold the registry push
  and signing identity. Every action in every workflow is now pinned to a full commit SHA (resolved
  from the upstream tags: `docker/login-action` v4.8.0, `actions/attest-build-provenance` v4.2.2,
  `actions/attest-sbom` v4.1.0, `softprops/action-gh-release` v3.1.0, `github/codeql-action` v4.39.7).
- **CI-2 (Medium)** trivy / gitleaks / kubeconform were checked only against a checksum file from the
  same release. Their SHA-256 digests are now committed in `ci.yml` (computed from the release assets
  and matching the publishers' checksum files); a re-published asset fails the job.
- **CI-3 (Low)** `github.head_ref` / `github.ref_name` / `inputs.tag` were spliced into `run:`
  scripts. They now travel as quoted environment variables in `ci.yml`, `release.yml` and
  `backfill-attest.yml`.
- `scripts/src/guard-workflows.test.ts` keeps all three true: it fails on an unpinned action, an empty
  or malformed digest pin, or a caller-controlled expression inside a `run:` block. **Residual:** a
  version bump of a pinned tool needs its digest updated by hand.
- **TRUST_PROXY (Medium, operational)** No shipped artifact set `TRUST_PROXY`, so behind a proxy every
  client shared the proxy's IP and the per-IP login/step-up limiter was one global bucket (a cheap
  deployment-wide login lock-out; impossible-travel detection inert). Now `1` in the Traefik compose
  and the k8s ConfigMap, default `1` (overridable) in the enterprise compose (loopback-published for
  the operator's own proxy), and explicitly `0` in the slim compose, which is reached directly.
  `guard-compose` fails CI if a compose file that bundles Traefik leaves it unset. **Residual:** it
  is a hop count the operator must keep true — more than one proxy needs a higher number, and setting
  it on a directly exposed port lets callers forge their IP.

---

## What was attacked and held (not exhaustive)

OIDC core (full ID-token validation, PKCE S256, CSPRNG state/nonce, SSRF-guarded discovery);
`resolveBaseUrl` host-header injection (hard-fails without `PUBLIC_URL` in production-like env);
open-redirect (`safeLocalPath`); session cookie crypto (AES-256-GCM + HKDF, fail-safe default-secret
refusal, seq fork-detection, per-login CSRF rotation); local passwords (scrypt + constant-time + dummy
work); magic-link (sealed, 15-min TTL, atomic single-use `jti`, no enumeration, header-injection-safe);
TOTP (step replay-lock, hashed recovery codes); the central `requireAuth` + viewer-floor gate (no
mutating route escapes it); break-glass (≥24-char token, constant-time, containment-only);
`safeFetch` redirect re-validation + credential-header stripping + IP pinning; AEAD IV uniqueness +
tag enforcement; audit HMAC hash-chain; Ed25519 license (public-key-only); Dockerfiles (digest-pinned,
non-root, no secrets in layers); k8s manifest (`runAsNonRoot`, `readOnlyRootFilesystem`, cap-drop,
default-deny + anti-metadata NetworkPolicy, no token automount); supply chain (`minimumReleaseAge`,
install-scripts disabled, fail-closed audit).

---

*Method: four parallel read-only reviewers (identity/session; broker/egress; input/crypto;
deploy/supply-chain), each finding independently re-verified against source before any fix. Fixes
follow a failing-test-then-patch discipline; no exploit tooling was produced.*
