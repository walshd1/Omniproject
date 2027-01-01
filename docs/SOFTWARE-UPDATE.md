# Software update — release-delta and operational safety extension

> **Status: proposed, not implemented.** This design recovers the useful decisions from
> [the original software-update proposal](https://github.com/walshd1/Omniproject/blob/b65b7e86f2738f1267cc842a368cf4fa809f1b5f/docs/SOFTWARE-UPDATE.md)
> and reconciles them with [UPDATE-MECHANISM.md](UPDATE-MECHANISM.md), which remains the
> authoritative description of the existing release machinery. Nothing here changes a deployment
> or asserts that the additional controls exist today.

Read alongside [DESIGN-PRINCIPLES.md](DESIGN-PRINCIPLES.md),
[ENTERPRISE-OPS.md](ENTERPRISE-OPS.md) and [CLOUD-HOSTING.md](CLOUD-HOSTING.md).

## 1. What to retain and extend

OmniProject is a stateless overlay: the code is an immutable container, the gateway's state is
sealed configuration, and the authoritative project data stays below the broker seam. Replacing the
container does not itself migrate external project data. A safe update preserves the deployment's
configuration, encryption/key continuity, security state and audit history. The gateway must not
have unrestricted access to the host orchestrator.

| Area | Current repository | Proposed extension |
| --- | --- | --- |
| Provenance | `release-provenance.ts`: signed manifest, trusted public key, optional strict boot and expected-digest checks | Signed release delta with explicit predecessor, target, migration and review metadata |
| Promotion | `release-promotion.ts`, `routes/release.ts`: human-only digest approval; held for sign-off when an approval chain is bound | Mandatory update-specific step-up and approval policy, binding the exact reviewed descriptor |
| Backup | `release-backup.ts`: sealed backup tagged with outgoing digest; capture on recorded promotion is best-effort | Verified, durable pre-change backup as a prerequisite for deployment; retain rollback generations |
| Canary | `release-canary.ts`: app-layer record and sealed seed; external deployment/isolation still required | Isolated evaluation environment, externally verified health, controlled teardown |
| Migrations | `release-migration.ts`: signed migration IDs, irreversible-migration promotion guard, sealed applied ledger | Explicit input/output schema contract and restart-safe execution; bind migrations to the release digest |
| Deployment | Kubernetes digest policy, verification preflight and boot checks; release workflow publishes provenance and SBOM attestations | External deploy coordinator, maintenance fence, health-gated rollback and verified runtime digest |

The extension is deliberately incremental. Reuse the existing release routes and approval backbone rather than
introducing a second competing `/setup/update` API, second migration engine or separate security policy.
Strict mode must be an explicit prerequisite of automated production promotion; the current configurable
`RELEASE_VERIFY` modes are not changed by this design.

## 2. Reviewable releases, not in-place binary patches

Every update is an immutable, content-addressed image promoted by digest. OCI manifests describe the
layers and a registry fetches missing blobs; no proprietary or sub-layer binary patch algorithm is
needed. The delta is a reviewable description of what will change, not executable instructions.
A pinned and reproducible build makes unchanged layers reusable where possible, but actual download
size and deduplication depend on platform, compression and the recipient's cache.

Extend the existing signed manifest through an explicitly versioned descriptor format. The following
is a design sketch, **not a deployed API or replacement for the current ReleaseManifest**:

```ts
interface ReleaseDeltaV1 {
  schema: "omniproject/release-delta/v1";
  version: string;
  channel: "stable" | "beta" | "edge";
  releasedAt: string; // informational, not a trust or ordering source
  image: {
    repository: string;             // approved registry/repository
    platform: string;               // identify the actual image manifest
    predecessorDigest: string;      // immutable approved source
    targetDigest: string;            // immutable approved target
  };
  delta: {
    addedLayers: { digest: string; sizeBytes: number }[];
    removedLayers: string[];
    estimatedDownloadBytes: number; // estimate, not an enforcement input
  };
  config: {
    fromSchema: number;
    toSchema: number;
    changedKeys: { added: string[]; removed: string[]; changed: string[] };
    forwardMigrationIds: string[];
    backwardMigrationIds: string[];
  };
  changelog: string;
  notes?: string;
  // Optional separately distributed artifact (e.g. offline OCI archive).
  artifact?: { mediaType: string; sizeBytes: number; sha256: string };
}

interface SignedReleaseDeltaV1 {
  descriptor: ReleaseDeltaV1;
  keyId: string;
  algorithm: "Ed25519";
  signature: string;
}
```

The release pipeline emits this descriptor alongside the existing provenance and SBOM evidence.
Use a specified versioned canonical representation with a domain separator, deterministic encoding
and test vectors. The signature binds all descriptor fields plus the algorithm and key identity;
reject unsupported schema versions, unknown fields, duplicate keys, malformed digests and ambiguous
platform/index selection. Do not change the existing manifest's canonicalisation silently.

### Origin, integrity and trust

A valid signature authenticates the signed content against a trusted key and protects that content
from alteration. A SHA-256 digest independently checks that the referenced bytes are complete and
unchanged **relative to a trusted expected digest**, but does not by itself prove their publisher.
Both properties matter; the image digest already supplies the OCI checksum. If an offline assembled
artifact is distributed separately, define the exact bytes and media type and bind its additional
checksum into the signed descriptor; do not invent an ambiguous second checksum of an image.

The current `RELEASE_PUBLIC_KEY` is operator-provided. Extend that explicit trust model to a
versioned, operator-managed set of publisher public keys, with key IDs, activation and revocation.
An organisation may pin a vetted publisher key or re-sign a vetted release under its own key, but
must not trust a key merely because a descriptor includes it. No publisher private key is shipped
to the gateway. A descriptor signed by an unknown, invalid or revoked key is refused.

Production verification must be performed by a trusted deployment boundary against the actual
registry/platform digest, before execution. The existing boot/preflight checks are defence in depth:
an image's own embedded assertion alone is not independent verification of its identity. Retain
digest pinning, registry provenance/SBOM verification, and separately verified release signing.
Avoid a self-referential build (an image cannot embed a manifest of its own final digest without
changing that digest); distribute the final digest attestation/descriptor outside the image.

### Key compromise: roll, re-bootstrap, resume

1. Revoke the compromised key in the trusted deployment configuration and stop affected automated
   updates. Treat prior approvals and releases signed by that key as requiring review; a replacement
   key does not prove an already-running image was unaffected.
2. An authorised operator obtains the replacement **public** trust anchor from an independently
   authenticated out-of-band channel, verifies its fingerprint using a separately trusted source,
   and applies the reviewed configuration change with strong authentication and approval. A checksum
   downloaded over the same untrusted channel does not authenticate the replacement.
3. Verify known-good release provenance, review audit records and assess potential compromise of
   deployments which already ran affected releases. Resume only after the new trust anchor and a
   vetted release have passed strict verification. The compromised update channel cannot re-pin itself.

This follows the existing break-glass design in spirit, not a claim that the break-glass credential
already operates a release trust-anchor facility.

## 3. One update session, one verified decision

Reuse the existing promotion, backup, canary and migration records, correlated by session ID and
immutable descriptor hash. Persist transitions durably; reject conflicting concurrent updates and
stale approvals across replicas. The desired lifecycle is:

```
verify descriptor and current digest
  -> stage + render code/config diff
  -> optional isolated canary + health report
  -> admin step-up + required human approval bound to descriptor hash
  -> fence writes + verify durable rollback point
  -> external deploy agent adopts exact approved target digest
  -> verify runtime digest + migrate before serving + health gate
  -> promoted, or failed / rolled back with an audited result
```

The approval binds the source and target digests, descriptor hash, config schema/migrations, deployment
identity and evaluation outcome (including any authorised waiver). A change invalidates approval.
Record who approved what and which trusted key verified it. Keep immutable audit evidence and distinguish
an approved promotion record from actual deployment completion.

Before deployment, engage a maintenance/write fence that covers all mutation paths, including background
jobs and broker dispatch, drain in-flight writes, and confirm a durable, readable, digest-bound backup.
The current best-effort backup hook is not sufficient evidence for this proposed strict path. A missing
backup or an unverified write fence must block automated deployment. Preserve the out-of-band operator
recovery path if the application fails to boot; do not assume the gateway can restart itself.

## 4. Config compatibility, canary and rollback

- Define a monotonic configuration schema version, supported source and target schemas, and explicit,
  signed migration IDs tied to the verified target digest. New code must read supported old config.
  Unknown-field tolerance is not a guarantee that older code can safely write newer configuration.
- Run approved migrations before serving; require durable migration ledger evidence, idempotent or
  restart-safe semantics, and verified backup. Fail closed for missing/incompatible migrations.
  An irreversible migration must not enter the automatic promotion path.
- Evaluation runs the exact target digest on isolated data. Use test-only identities, credentials,
  key material and backend endpoints as appropriate; ensure broker writes, notifications, webhooks,
  background workers and production secrets cannot escape the canary. A copied config PVC or sealed
  snapshot alone does not isolate external systems. The deployment layer, not the app-layer record,
  must enforce isolation and teardown.
- Pin the outgoing known-good digest, backup, relevant ledger and configuration version. On failure
  keep the write fence engaged. Roll back code and compatible config as a coordinated recovery,
  using either a validated inverse migration or a verified paired backup as the chosen recovery
  strategy, not blindly applying both. Do not silently roll back newer security revocations or
  discard audit evidence. Any partial restore, key mismatch or failed health gate requires operator
  intervention; do not mark it green or reopen writes.
- External systems of record are outside the gateway's backup scope. Their rollback/reconciliation
  needs its own documented operator plan where migration or external side effects are possible.
  Retain known-good digests and backups long enough to recover; test restoration rather than assuming
  it is instantaneous.

## 5. Deployment boundary and priority

The gateway requests, gates, records and reports updates. The external deployment actor verifies
and changes the actual workload. It never accepts arbitrary shell commands, image refs or user-supplied
code from the gateway.

| Target | Proposed deploy actor | Evaluation / recovery |
| --- | --- | --- |
| External CD (recommended default) | Argo/Flux or an approved pipeline; reconcile approved digest | CD-owned preview, deployment health and rollback |
| Self-host Compose | Operator or narrowly scoped external agent | Separate isolated stack; no raw Docker socket in the gateway |
| Kubernetes / Helm | Dedicated Job/controller or GitOps identity restricted to target workload | Isolated volume/namespace and backend; account for RWO volumes and Recreate strategy |
| Managed control plane | Only if a managed deployment mode is developed | Control-plane-owned stages; out of current scope |

Docker socket access can be host-equivalent even when mounted read-only. Do not widen the current
Traefik-only filtered socket boundary. A self-hosted agent needs a designed allowlist, separate identity,
authenticated/replay-protected requests, audit and least-privilege controls before implementation.

## 6. Delivery and acceptance gates

1. **Spec / compatibility:** agree descriptor version, canonical encoding, trusted key rotation,
   digest verification at admission and migration schema; retain current manifest compatibility.
2. **Operational safety next:** prove durable rollback point, write fence, strong promotion gating,
   fail-closed health/restore behavior and operator recovery without requiring automated swapping.
3. **External CD first:** implement minimal digest-only deploy signalling; verify the actual runtime
   digest and rollback to the known-good release. Decide what Compose and Kubernetes adapters require.
4. **Canary/blue-green:** isolate evaluation and bind its findings to approval; test teardown and
   external-system isolation. Managed control plane remains deferred.

Acceptance tests for subsequent implementation must cover tampered descriptor and artifact, missing
or revoked trust key, wrong predecessor/platform/digest, old or replayed approval, duplicate/concurrent
sessions, failed backup and migration, canary escape to production brokers, unhealthy deployment,
partial restore, key compromise recovery and loss of the gateway during a swap. No implementation
change is proposed by this document.

### Remaining decisions

- Isolated canary mandatory by security tier, or explicitly waived by an authorised operator?
- Which external-CD interface comes first, and how are evidence and health status authenticated?
- What retention window supports the agreed recovery objectives for signed digests and backups?
- Which trust-anchor rotation and dual-control UX should be mandated for single- versus multi-admin deployments?
- What schema changes are forward-safe and when does policy require a paired restore?

Resolve these explicitly in implementation PRs rather than bypassing existing release controls.
