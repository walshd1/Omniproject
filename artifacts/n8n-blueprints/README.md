# n8n Blueprints

Importable n8n workflows that implement the OmniProject gateway contract so you
don't have to wire the nodes by hand.

## Generate one for your backend (recommended)

You usually shouldn't edit these by hand. Open the **Configurator** in
the app (or `POST /api/setup/generate-workflow`) and pick your backend — it emits
a complete, importable workflow tailored to that system. Then **Configurator →
Verify** probes your live n8n per action and shows a green/red checklist.

- The backend catalogue lives in `lib/backend-catalogue/src/backend-catalogue.ts`
  (`BACKENDS`, `getBackend`, …). Each entry is a `BackendDefinition` — a
  broker-neutral `BackendManifest` flattened together with its
  `BrokerBinding` (auth header / credential type / per-action node or HTTP
  mapping — n8n's own shape of which this generator consumes). Vendor DATA
  isn't a literal in that file — every backend (Jira,
  OpenProject, GitHub, Asana, Dynamics 365, …) is authored as its own JSON file
  under `lib/backend-catalogue/vendors/backends/<id>.json`, validated against
  `lib/backend-catalogue/vendors/schema/backend.schema.json`, and embedded by
  `pnpm --filter @workspace/scripts run gen-vendors`. Add your own by dropping
  in a JSON file.
- The generator is the pure `generateWorkflow(manifest, opts)` function in
  `lib/backend-catalogue/src/workflow-generator.ts` — it builds workflow JSON only,
  touches no network, and is invoked live from
  `POST /api/setup/generate-workflow` (`artifacts/api-server/src/routes/setup.ts`).
- Pre-generated examples are in [`generated/`](./generated/) — one per backend
  listed there, regenerated from the live generator + current vendor JSON by
  `pnpm --filter @workspace/scripts run gen-workflow-blueprints` (which also
  re-applies the gateway-authentication nodes to the two hand-maintained
  workflows in this folder). CI fails if any of them drift from what the
  generator currently produces.

## Gateway authentication (every workflow here)

A webhook URL is not a credential — it shows up in compose files, the n8n editor, logs and
browser devtools. So every workflow in this folder, generated or hand-maintained, starts with the
same head and serves **only** requests the gateway sealed and signed:

```
Webhook → Gateway auth → Authentic? ─ true ─→ Verify probe? ─ false → (the workflow) → Seal reply → Respond
                                    │                       └ true  → Verify ACK → Seal reply → Respond
                                    └ false → Reject (unauthenticated)  401
```

- **Gateway auth** (a Code node) opens the gateway's `p2.` AES-256-GCM envelope, then checks the
  `X-Omni-Sig` signature (per-session key where the request carries a session binding), a 5-minute
  freshness window and a one-time nonce. Anything else — plaintext, a wrong key, a tampered body, a
  replay, a stale timestamp, a stripped signature — is answered `401` before any backend node runs.
- **Verify probe?** answers the Configurator's `{ "verify": true }` dry run with a no-op
  acknowledgement. A probe is sealed but, by protocol, unsigned, so it must never run an action: the
  node sits directly after the gate in **every** workflow (hand-maintained ones included) and branches
  on the gate's own decision, so "may skip the signature" and "gets only the no-op" are the same set
  of requests.
- It also hands the workflow the **signed-in user's credential**. The gateway forwards it once, inside
  the seal (`auth`); the node exposes it as `headers.authorization` and, when the payload carries no
  token of its own, as `payload.userContext.token` — so
  `Bearer {{ $json.body.payload.userContext.token }}` works on reads as well as writes. A cleartext
  `Authorization` header on a sealed request is never used: the signature does not cover it.
- **Seal reply** encrypts the workflow's answer under the **reply key** (derived from the same
  `BROKER_PSK`, but distinct from the request key; token prefix `r2.`), so the gateway knows the reply
  came from a key holder and a captured request can never be played back as a reply. A workflow imported
  before this change replies under the request key and is refused: **re-import it**.
- The nodes are added by `withGatewayAuth` (`lib/backend-catalogue/src/n8n-gateway-auth.ts`) and the
  wire format is `docs/BROKER-HTTP-BINDING.md` §2a/§2b. A CI test fails if any shipped workflow can
  reach a backend node without passing through them.

**What the n8n host needs** (the bundled compose / k8s files set all three):

| n8n environment variable | Why |
| --- | --- |
| `BROKER_PSK` | The shared key — the **same value** the gateway has. `openssl rand -hex 32`. |
| `NODE_FUNCTION_ALLOW_BUILTIN=crypto` | Lets the Code node use Node's `crypto` module. |
| `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` | Lets the Code node read `BROKER_PSK` (n8n 2.x blocks env access by default). |

Missing any of them, the workflow refuses every request and the `401` message names the setting.
For local experiments only, `OMNI_BROKER_ALLOW_UNSIGNED=true` on the n8n host accepts plaintext
requests when no key is set — never set it on a reachable instance. If you rotate the gateway's
broker key version, set `OMNI_BROKER_KEY_VERSION` on n8n to match (default `1`).

Optional, also on the n8n host:

| n8n environment variable | Why |
| --- | --- |
| `OMNI_BROKER_MIN_KEY_VERSION=N` | Refuse requests signed under a broker-key version below `N`. Set it to the gateway's current version after you revoke the broker key there (Settings → Security → Keys), so the retired version stops working on the n8n side too. |
| `OMNI_BROKER_VERBOSE_REJECT=true` | Make a `401` say which check refused the request (not sealed, seal did not open, bad signature, stale, replayed, retired key version). Use it while wiring a host up, then remove it. |

**Checked against a real n8n.** `scripts/ci/n8n-live.sh` starts the n8n service from a shipped
compose file, imports a generated workflow with n8n's CLI, activates it and drives the production
webhook with the real gateway client and a fixture backend: outsiders are refused, the gateway is
served end to end, and a captured request cannot be replayed, altered or re-signed. CI runs it on
every pull request against the pinned n8n image and an n8n 2.x image; run it yourself with Docker
and pnpm (`N8N_LIVE_IMAGE=n8nio/n8n:<tag>` to try another n8n version). n8n 2.x needs about 1 GB
of memory to start — more than the slim profile's 512 MB limit — so add `N8N_LIVE_MEM=1g` for it,
and raise the limit if you move a deployment to 2.x.

Importing without the editor (`n8n import:workflow`, or the n8n API) works: each Webhook node carries
a `webhookId`, which is what makes n8n serve it at `/webhook/<path>` rather than
`/webhook/<workflow id>/webhook/<path>`.

Limits worth knowing:

- The replay guard keeps recent nonces in the workflow's static data: per workflow, best-effort
  across n8n workers in queue mode (a replay landing on another worker inside the freshness window
  can be served once more). Writes also carry the gateway's idempotency key.
- These workflows seal their reply but do not add the separate `X-Omni-Resp-Sig` header, so leave
  `BROKER_REQUIRE_RESP_SIG` off on the gateway when n8n is the broker.
- Upgrading: **re-import** the workflow after updating — an older copy has no gateway
  authentication and reads the request body as plaintext, which a production gateway never sends.
- `verify-backend --webhook` needs `BROKER_PSK` in its environment to probe an authenticated workflow.
- **No opened request is stored.** A workflow's execution data would include the opened request —
  the signed-in user's bearer token among it — so every shipped workflow sets its own n8n settings to
  save nothing (success, error, manual runs and progress). What that leaves depends on the n8n version.
  n8n 1.x deletes the execution outright. n8n 2.x keeps a stub of each execution holding the request as
  it arrived on the wire — still sealed, so it opens only with `BROKER_PSK` — until n8n's own pruning
  removes it. CI reads n8n's database after the live run, on both versions, and fails if it finds the
  user's token or the gate's output there. Either way n8n's execution list shows no run data for these
  workflows: to debug a run, switch saving on for that workflow in the editor (Workflow settings) and off
  again afterwards — while it is on, treat the n8n database as holding credentials. A workflow imported
  before this change still saves its executions: **re-import it**.
- **Revoking a key.** Revoking the broker key in the gateway moves the gateway to a new key version;
  set `OMNI_BROKER_MIN_KEY_VERSION` on n8n to that version and restart n8n, and requests signed under
  the retired one are refused there too. That covers a leaked *derived* key. If `BROKER_PSK` itself has
  leaked, change it on both sides: every version is derived from it.
- **A refusal does not say why.** The `401` body is `gateway authentication failed` whichever check
  refused the request, so probing the webhook teaches nothing about how far an attempt got. A host that
  is itself misconfigured (no key, `crypto` or `$env` blocked) still names the missing setting. Set
  `OMNI_BROKER_VERBOSE_REJECT=true` on n8n to see the reason while you set a host up.
- **Renaming the `Gateway auth` node** does not unseal replies: `Seal reply` seals whenever the host
  holds a key and it cannot read the gate's verdict.

Generated workflows include a **verify short-circuit**: when the verifier sends
`{ "verify": true }`, the workflow returns a no-op acknowledgement so probing
never touches your backend. See [docs/N8N-WORKFLOWS.md](../../docs/N8N-WORKFLOWS.md).

## `omniproject-core-sync.json`

A production-shaped reference workflow that backs the core CRUD actions for
**Plane** and **OpenProject** (swap the HTTP node URLs for any other backend).

### What it does

1. **Webhook** (`POST /webhook/omniproject`) receives the gateway's request, and **Gateway auth**
   (above) opens and verifies it. Downstream nodes then see the contract:
   ```jsonc
   {
     "action": "create_issue",
     "source": "plane",            // routing hint (free-form)
     "origin": "omniproject",      // who initiated the change
     "idempotencyKey": "…",        // also sent as X-OmniProject-Idempotency-Key
     "payload": {
       "projectId": "…", "issueId": "…",
       "userContext": { "sub": "…", "email": "…", "token": "<oidc access token>" }
     }
   }
   ```
2. **Loop guard** — drops echo events where `origin === payload.lastUpdatedBy`,
   preventing circular Plane↔OpenProject webhook storms.
3. **Route Action** — switches on `list_projects | list_issues | create_issue |
   update_issue` (with a fallback for unsupported actions).
4. **HTTP nodes** call Plane (`PLANE_INSTANCE_URL`) or OpenProject
   (`OPENPROJECT_INSTANCE_URL`) and authenticate **as the active user** via
   `Bearer {{ $json.body.payload.userContext.token }}` — preserving per-user
   auditing instead of a shared admin key. Writes stamp `lastUpdatedBy = origin`.
5. **Normalize** returns the `N8nActionResult` shape the gateway expects:
   `{ success, data, message }`.

### Setup

1. In n8n: **Workflows → Import from File** → select this JSON.
2. Set the n8n environment variables `PLANE_INSTANCE_URL` and
   `OPENPROJECT_INSTANCE_URL` (e.g. `https://plane.example.com`), plus the three
   gateway-authentication variables in the table above.
3. Adjust the HTTP node paths to match your backend API versions (the defaults
   are illustrative `/api/v1/...` routes).
4. Activate the workflow and point the gateway at it via `BROKER_URL`
   (e.g. `https://n8n.example.com/webhook/omniproject`).

### Notes

- The token in `userContext.token` is the end user's OIDC access token forwarded
  by the gateway. Ensure your backends accept it (e.g. OIDC-federated Plane /
  OpenProject), or exchange it for a backend token inside an extra node.
- The workflow is a starting point — extend the switch with `delete_issue`,
  `project_summary`, `list_activity`, etc. following the same pattern.
