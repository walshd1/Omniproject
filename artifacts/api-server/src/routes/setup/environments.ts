/**
 * Setup environments plane — the sandbox → promote → rollback lifecycle over versioned config:
 * list/create/activate environments, promote one env's config onto another, pin a known-good
 * version, and fast-rollback. Split out of the setup god router (Stage 3) as one cohesive concern:
 * every route is an admin-gated operation on the config-store's environment/version model.
 *
 * Mounted by ./setup.ts under the same base, so every path stays `/setup/...` exactly as before.
 */
import { Router, type Request, type Response } from "express";
import { requireRole } from "../../lib/rbac";
import { mountCommand, type CommandDescriptor } from "../../lib/action-base";
import {
  storeView,
  storeViewShared,
  createEnvironment,
  markKnownGood,
} from "../../lib/config-store";
import { guardedActivate, guardedPromote, guardedRollback, type GuardedConfigResult } from "../../lib/config-store-guard";
import { getSession } from "../auth";

/**
 * Activate, promote and rollback apply a STORED snapshot to the live settings. When that snapshot would
 * reduce the security posture they are held for the same signed sign-off as a relaxing PATCH /settings
 * (lib/config-store-guard): the route answers 202 with the pending proposal, and the operation runs when the
 * chain approves. Otherwise they apply at once, as before.
 */
const HELD_MESSAGE = "This would reduce the security posture and needs a signed sign-off before it applies. See /api/approvals/inbox.";
const actor = (req: Request): string => getSession(req)?.sub ?? "admin";
/** Send the 202 for a held operation and note it for the audit entry; returns the result when it applied. */
function settle<T>(res: Response, guarded: GuardedConfigResult<T>): T | undefined {
  if (guarded.applied) return guarded.result;
  res.locals["heldProposal"] = guarded.pending;
  res.status(202).json({ pending: guarded.pending, message: HELD_MESSAGE });
  return undefined;
}
const heldMeta = (res: Response): Record<string, unknown> => {
  const held = res.locals["heldProposal"] as { proposalId: string; relaxes: string[] } | undefined;
  return held ? { held: true, proposalId: held.proposalId, relaxes: held.relaxes } : {};
};

const router = Router();

// GET /api/setup/environments — environments, active env, version history (fleet-wide when
// Redis-backed, else this replica's local history).
router.get("/setup/environments", requireRole("admin"), async (_req, res) => {
  res.json(await storeViewShared());
});

/**
 * LANE 2: the config-store lifecycle verbs (create/activate a sandbox env, promote config between envs, pin a
 * known-good version, fast-rollback) are admin mutations on the versioned config store. Each is a mountCommand
 * whose `run` calls the store and returns its result; a thrown domain error (bad env name / version id — the
 * store validates) surfaces as a 400 via onError, exactly as the hand-written `handle()` wrapper did. Each
 * gains a success audit the wrapper lacked (additive, no-op under default config).
 */
const store400: (res: Response, err: unknown) => void = (res, err) => {
  res.status(400).json({ error: err instanceof Error ? err.message : "error" });
};

// POST /api/setup/environments { name } — create a sandbox (clone of active).
export const setupEnvironmentCreateCommand: CommandDescriptor<{ name: string }> = {
  name: "setup.environments.create",
  method: "post",
  path: "/setup/environments",
  role: "admin",
  parse: (req) => ({ name: String(req.body?.name ?? "") }),
  run: async (_req, _res, { name }) => createEnvironment(name),
  audit: "setup.environments.create",
  auditCategory: "admin",
  onError: store400,
};
mountCommand(router, setupEnvironmentCreateCommand);

// POST /api/setup/environments/activate { name } — switch the active environment.
export const setupEnvironmentActivateCommand: CommandDescriptor<{ name: string }> = {
  name: "setup.environments.activate",
  method: "post",
  path: "/setup/environments/activate",
  role: "admin",
  parse: (req) => ({ name: String(req.body?.name ?? "") }),
  run: async (req, res, { name }) => settle(res, await guardedActivate(name, actor(req))),
  audit: "setup.environments.activate",
  auditCategory: "admin",
  auditMeta: (req) => ({ name: String(req.body?.name ?? ""), ...heldMeta(req.res!) }),
  onError: store400,
};
mountCommand(router, setupEnvironmentActivateCommand);

// POST /api/setup/promote { from, to } — copy one env's config onto another.
export const setupPromoteCommand: CommandDescriptor<{ from: string; to: string }> = {
  name: "setup.promote",
  method: "post",
  path: "/setup/promote",
  role: "admin",
  parse: (req) => ({ from: String(req.body?.from ?? ""), to: String(req.body?.to ?? "") }),
  run: async (req, res, { from, to }) => settle(res, await guardedPromote(from, to, actor(req))),
  audit: "setup.promote",
  auditCategory: "admin",
  auditMeta: (req) => ({ from: String(req.body?.from ?? ""), to: String(req.body?.to ?? ""), ...heldMeta(req.res!) }),
  onError: store400,
};
mountCommand(router, setupPromoteCommand);

// POST /api/setup/versions/:id/known-good — pin a version as known-good.
export const setupVersionKnownGoodCommand: CommandDescriptor<{ id: string }> = {
  name: "setup.version.known-good",
  method: "post",
  path: "/setup/versions/:id/known-good",
  role: "admin",
  parse: (req) => ({ id: String(req.params["id"]) }),
  run: async (_req, _res, { id }) => markKnownGood(id),
  audit: "setup.version.known-good",
  auditCategory: "admin",
  onError: store400,
};
mountCommand(router, setupVersionKnownGoodCommand);

// POST /api/setup/rollback { versionId? , toKnownGood? } — fast rollback (custom result shape + error body).
export const setupRollbackCommand: CommandDescriptor<{ toKnownGood: boolean; versionId: string }> = {
  name: "setup.rollback",
  method: "post",
  path: "/setup/rollback",
  role: "admin",
  parse: (req) => ({ toKnownGood: Boolean((req.body as { toKnownGood?: unknown } | undefined)?.toKnownGood), versionId: String(req.body?.versionId ?? "") }),
  run: async (req, res, { toKnownGood, versionId }) => {
    const result = settle(res, await guardedRollback(toKnownGood ? { toKnownGood: true } : { versionId }, actor(req)));
    if (!result) return undefined; // held for sign-off — 202 already sent
    return { rolledBack: true, appliedVersion: result.applied.id, warnings: result.warnings, store: storeView() };
  },
  audit: "setup.rollback",
  auditCategory: "admin",
  auditMeta: (req) => heldMeta(req.res!),
  onError: (res, err) => { res.status(400).json({ rolledBack: false, error: err instanceof Error ? err.message : "error" }); },
};
mountCommand(router, setupRollbackCommand);

export default router;
