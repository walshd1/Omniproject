import { createHash } from "node:crypto";
import { getSettings } from "./settings";
import { relaxingKeys } from "./security-settings";
import { applySnapshot, type ConfigSnapshot } from "./config-snapshot";
import { canonicalJson } from "./canonical-json";
import { registerApprovalExecutor } from "./approval-service";
import { holdForRelaxSignOff, relaxAutoApplies } from "./settings-guard";
import {
  rollbackTo, lastKnownGood, activateEnvironment, promote,
  versionSnapshot, environmentSnapshot, activeEnvironment,
  type StoreView, type ConfigVersion,
} from "./config-store";

/**
 * The config store's three "apply a stored snapshot to the live settings" operations — rollback to a
 * version, activate an environment, promote one environment onto the active one — under the same
 * invariant as PATCH /settings: if the snapshot would REDUCE the security posture relative to what is live,
 * the operation is held for a signed sign-off and runs only once the chain approves.
 *
 * Without this, each was a way around dual control (security audit AUTHZ-2): an admin could roll back to a
 * version captured before the approval chains were bound, or activate a sandbox whose broker URL differs,
 * with no second signature. A snapshot that changes nothing security-relevant, or only tightens it, still
 * applies at once — so the "fast rollback after a bad change" case is unaffected unless the bad change was
 * itself a tightening.
 *
 * The proposal carries a hash of the snapshot it was raised for. The executor refuses if the stored
 * snapshot is no longer that one, so what is signed is what runs.
 */

export const CONFIG_ROLLBACK_ACTION = "config.rollback";
export const CONFIG_ACTIVATE_ACTION = "config.activate";
export const CONFIG_PROMOTE_ACTION = "config.promote";

export type GuardedConfigResult<T> =
  | { applied: true; result: T }
  | { applied: false; pending: { proposalId: string; relaxes: string[] } };

const hashOf = (snapshot: ConfigSnapshot): string => createHash("sha256").update(canonicalJson(snapshot)).digest("hex");

/** The security settings a stored snapshot would relax if applied to the live settings now. */
function relaxesOf(snapshot: ConfigSnapshot): string[] {
  return relaxingKeys(getSettings() as unknown as Record<string, unknown>, applySnapshot(snapshot).patch);
}

async function guard<T>(snapshot: ConfigSnapshot | null, action: string, params: Record<string, unknown>, by: string, run: () => T): Promise<GuardedConfigResult<T>> {
  // No snapshot to judge (unknown id/name): let the operation run and raise its own "unknown …" error.
  const relaxes = snapshot ? relaxesOf(snapshot) : [];
  if (relaxes.length === 0 || relaxAutoApplies()) return { applied: true, result: run() };
  const proposalId = await holdForRelaxSignOff(action, { ...params, relaxes, snapshotHash: hashOf(snapshot!) }, by);
  return { applied: false, pending: { proposalId, relaxes } };
}

const field = (params: unknown, key: string): string => {
  const v = (params as Record<string, unknown> | null)?.[key];
  if (typeof v !== "string" || !v) throw new Error(`held config operation is missing "${key}"`);
  return v;
};
function assertUnchanged(snapshot: ConfigSnapshot | null, params: unknown): void {
  if (!snapshot || hashOf(snapshot) !== field(params, "snapshotHash")) {
    throw new Error("the stored configuration changed after this sign-off was raised; raise it again");
  }
}

registerApprovalExecutor(CONFIG_ROLLBACK_ACTION, (params) => {
  const id = field(params, "versionId");
  assertUnchanged(versionSnapshot(id)?.snapshot ?? null, params);
  rollbackTo(id);
});
registerApprovalExecutor(CONFIG_ACTIVATE_ACTION, (params) => {
  const name = field(params, "name");
  assertUnchanged(environmentSnapshot(name), params);
  activateEnvironment(name);
});
registerApprovalExecutor(CONFIG_PROMOTE_ACTION, (params) => {
  const from = field(params, "from");
  assertUnchanged(environmentSnapshot(from), params);
  promote(from, field(params, "to"));
});

/** Roll back to a version (or the active environment's last known-good one), or hold it for sign-off. */
export async function guardedRollback(target: { versionId: string } | { toKnownGood: true }, by: string): Promise<GuardedConfigResult<{ applied: ConfigVersion; warnings: string[] }>> {
  let versionId: string;
  if ("toKnownGood" in target) {
    const good = lastKnownGood(activeEnvironment());
    if (!good) throw new Error(`No known-good version for "${activeEnvironment()}"`);
    versionId = good.id;
  } else {
    versionId = target.versionId;
  }
  return guard(versionSnapshot(versionId)?.snapshot ?? null, CONFIG_ROLLBACK_ACTION, { versionId }, by, () => rollbackTo(versionId));
}

/** Activate an environment, or hold it for sign-off. */
export function guardedActivate(name: string, by: string): Promise<GuardedConfigResult<StoreView>> {
  return guard(environmentSnapshot(name), CONFIG_ACTIVATE_ACTION, { name }, by, () => activateEnvironment(name));
}

/** Promote one environment onto another. Only a promotion onto the ACTIVE environment touches the live
 *  settings, so only that can need a sign-off. */
export function guardedPromote(from: string, to: string, by: string): Promise<GuardedConfigResult<StoreView>> {
  const touchesLive = to === activeEnvironment();
  return guard(touchesLive ? environmentSnapshot(from) : null, CONFIG_PROMOTE_ACTION, { from, to }, by, () => promote(from, to));
}
