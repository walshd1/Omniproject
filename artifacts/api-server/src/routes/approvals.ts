import { Router, type IRouter, type Request, type Response } from "express";
import { getSession, getRealSession, setSession } from "./auth";
import type { Session } from "../lib/oidc";
import { hasRole, requireRole, ROLES } from "../lib/rbac";
import { credentialsFor, revokeCredentials, revokeAllCredentials, AssertionError } from "../lib/passkey";
import { beginRegistration, finishRegistration, attestationRequired } from "../lib/webauthn-registration";
import { enrolmentReauthDenial, factorAdditionDenial, requireStepUp } from "../lib/step-up";
import { accountHasFactor, clearRecoveryCodes, issueRecoveryCodes, recoveryCodesRemaining } from "../lib/recovery-codes";
import type { RegistrationResponseJSON } from "@simplewebauthn/server";
import {
  inboxFor, challengeForStage, submitDecision, redirectProposal, bypassProposal,
  challengeForBypass, ApprovalServiceError, type SignedDecision,
} from "../lib/approval-service";
import { ApprovalChainError, type Actor, type ApproverRef } from "../lib/approval-chain";
import {
  challengeForAcceptance, acceptResponsibility, listAcceptances, revokeAcceptance,
} from "../lib/responsibility-acceptance-service";
import { ResponsibilityAcceptanceError } from "../lib/responsibility-acceptance";
import { getSettings } from "../lib/settings";
import { type Role } from "../lib/rbac";
import { recordAudit, recordRequestAudit, actorForAudit } from "../lib/audit";
import { mountCommand, type CommandDescriptor } from "../lib/action-base";
import { logger } from "../lib/logger";

/**
 * Approval-chain endpoints — the human, passkey-signed approver surface (design §3–4). Mounted behind
 * requireAuth. Every decision is verified (one-time challenge → passkey assertion) in the service before
 * the pure engine advances; this router only extracts the caller, validates input shape, and maps errors.
 *
 * The caller's `Actor.roles` are the RBAC roles they hold (hierarchical via `hasRole`), so a role-named
 * stage is satisfied by anyone at or above it; `via` is always `human` here (an AI approver uses a
 * separate, grant-gated path, not this browser surface). PMO-only actions gate with requireRole("pmo").
 */

const router: IRouter = Router();

/** An autonomous principal's identity is namespaced (`automation:<id>` / `agent:<id>:<who>`, see lib/autonomous).
 *  The human approval surface hardcodes `via:"human"`, and that flag is the ONLY thing engaging the AI-approver
 *  gate + the engine's `humanOnly` restriction — so a non-human sub that obtained a session must never be
 *  treated as a human approver, or it would bypass both. Reject it everywhere the human surface mints an actor. */
const isAutonomousSub = (sub: string): boolean => /^(?:automation|agent):/i.test(sub);

function actorFor(req: Request): Actor | null {
  const s = getSession(req);
  if (!s?.sub || isAutonomousSub(s.sub)) return null; // no session, or an autonomous (non-human) principal
  return { sub: s.sub, roles: ROLES.filter((r) => hasRole(req, r)), via: "human" };
}

function str(v: unknown, max = 4096): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t && t.length <= max ? t : null;
}

/** Parse the passkey-assertion body common to a decision / bypass. */
function parseSigned(body: unknown, withDecision: boolean): SignedDecision | null {
  const b = (body ?? {}) as Record<string, unknown>;
  const credentialId = str(b["credentialId"], 512);
  const clientDataJSON = str(b["clientDataJSON"], 8192);
  const authenticatorData = str(b["authenticatorData"], 8192);
  const signature = str(b["signature"], 8192);
  const decision = withDecision ? (b["decision"] === "reject" ? "reject" : b["decision"] === "approve" ? "approve" : null) : "approve";
  if (!credentialId || !clientDataJSON || !authenticatorData || !signature || !decision) return null;
  return { decision, credentialId, clientDataJSON, authenticatorData, signature };
}

/** Map a thrown error to a client status: auth/verify failures are 4xx, everything else 500. */
function fail(res: Response, err: unknown, req: Request, action: string): void {
  if (err instanceof AssertionError || err instanceof ApprovalServiceError || err instanceof ApprovalChainError || err instanceof ResponsibilityAcceptanceError) {
    recordRequestAudit(req, { category: "request", action, write: true, result: "error", status: 403 });
    res.status(403).json({ error: err.message });
    return;
  }
  logger.warn({ err }, `approvals: ${action} failed`);
  res.status(500).json({ error: "approval action failed" });
}

// ── Passkey enrolment ────────────────────────────────────────────────────────
// Enrolment is a two-step, server-verified WebAuthn registration ceremony, and BOTH steps demand a fresh
// proof of identity (security audit H1 — a held session used to be enough to enrol an arbitrary key and then
// step up with it):
//   1. POST /approvals/passkey/options — the server issues the one-time challenge + creation options.
//   2. POST /approvals/passkey         — the browser returns the authenticator's attestation; the server
//      verifies the ceremony and stores the public key IT extracted (never one the client asserts).

/** The human, freshly-re-authenticated session allowed to enrol — or null once a response has been sent. */
async function enrolmentSession(req: Request, res: Response, action: string): Promise<Session | null> {
  const s = getSession(req);
  if (!s?.sub) { res.status(401).json({ error: "authentication required" }); return null; }
  if (isAutonomousSub(s.sub)) { res.status(403).json({ error: "autonomous principals cannot enrol a human passkey" }); return null; }
  const denial = enrolmentReauthDenial(s, Date.now());
  if (denial) {
    recordRequestAudit(req, { category: "request", action, write: true, result: "error", status: 403 });
    res.status(403).json(denial);
    return null;
  }
  // …and once the account HAS a factor, a fresh password is no longer enough: prove an existing factor (or
  // present a recovery code) first (security audit AUTHN-2).
  const factorDenial = factorAdditionDenial(s, await accountHasFactor(s.sub), Date.now());
  if (factorDenial) {
    recordRequestAudit(req, { category: "request", action, write: true, result: "error", status: 403 });
    res.status(403).json(factorDenial);
    return null;
  }
  return s;
}

/** Shape-check a WebAuthn registration response (the browser's `PublicKeyCredential` as base64url JSON). */
function parseRegistration(body: unknown): RegistrationResponseJSON | null {
  const b = (body ?? {}) as Record<string, unknown>;
  const r = (b["response"] ?? {}) as Record<string, unknown>;
  const id = str(b["id"], 1024);
  const clientDataJSON = str(r["clientDataJSON"], 8192);
  const attestationObject = str(r["attestationObject"], 65536); // a full attestation carries a cert chain
  if (!id || b["type"] !== "public-key" || !clientDataJSON || !attestationObject) return null;
  return { id, rawId: str(b["rawId"], 1024) ?? id, type: "public-key", response: { clientDataJSON, attestationObject }, clientExtensionResults: {} };
}

// POST /approvals/passkey/options — begin enrolment: issue the challenge + `navigator.credentials.create` options.
router.post("/approvals/passkey/options", async (req: Request, res: Response) => {
  const s = await enrolmentSession(req, res, "approval.passkey.register");
  if (!s) return;
  try {
    const options = await beginRegistration(s.sub, s.email || s.name || s.sub);
    res.json({ options, attestation: attestationRequired() ? "required" : "none" });
  } catch (err) { fail(res, err, req, "approval.passkey.register"); }
});

// POST /approvals/passkey — finish enrolment: verify the registration ceremony and store the attested key.
router.post("/approvals/passkey", async (req: Request, res: Response) => {
  const s = await enrolmentSession(req, res, "approval.passkey.register");
  if (!s) return;
  const registration = parseRegistration(req.body);
  if (!registration) {
    res.status(400).json({ error: "A WebAuthn registration response is required (start with POST /approvals/passkey/options)." });
    return;
  }
  try {
    const cred = await finishRegistration(s.sub, registration);
    recordAudit({ ts: cred.createdAt, category: "request", action: "approval.passkey.register", actor: actorForAudit(req), write: true, result: "success", meta: { attestationFmt: cred.attestationFmt, attested: cred.attested === true } });
    // The first factor comes with the way back in: single-use recovery codes, returned ONCE here and never
    // retrievable again. A later passkey leaves the existing set alone.
    const recoveryCodes = (await recoveryCodesRemaining(s.sub)) === 0 ? await issueRecoveryCodes(s.sub) : undefined;
    // Registering proved possession of this key, so the session may go on to add another factor.
    // (Re-issued from the REAL session, never an impersonated view of it.)
    const real = getRealSession(req);
    if (real && real.sub === s.sub) setSession(res, { ...real, factorAt: Date.now() });
    res.status(201).json({ credentialId: cred.credentialId, createdAt: cred.createdAt, attested: cred.attested === true, ...(recoveryCodes ? { recoveryCodes } : {}) });
  } catch (err) { fail(res, err, req, "approval.passkey.register"); }
});

// GET /approvals/passkey — this user's registered passkeys (metadata only, never key material secrets).
router.get("/approvals/passkey", async (req: Request, res: Response) => {
  const s = getSession(req);
  if (!s?.sub) { res.status(401).json({ error: "authentication required" }); return; }
  res.json({ credentials: (await credentialsFor(s.sub)).map((c) => ({ credentialId: c.credentialId, createdAt: c.createdAt, attested: c.attested === true })) });
});

// ── Revocation (admin/PMO governance) ───────────────────────────────────────
// POST /approvals/passkey/revoke — revoke a NAMED user's passkeys (compromise, role change, suspension).
// Revocation is fail-SAFE (removes the ability to approve), so admin/PMO gating suffices — no chain needed.
// LANE 2: the action base runs the shell (authorize → validate → run → audit).
export const passkeyRevokeCommand: CommandDescriptor<{ sub: string }> = {
  name: "approval.passkey.revoke",
  method: "post",
  path: "/approvals/passkey/revoke",
  role: "pmo",
  parse: (req, res) => {
    const sub = str((req.body as Record<string, unknown>)?.["sub"], 256);
    if (!sub) { res.status(400).json({ error: "sub is required" }); return null; }
    return { sub };
  },
  run: async (_req, _res, { sub }) => { await revokeCredentials(sub); await clearRecoveryCodes(sub); return { ok: true, sub }; },
  audit: "approval.passkey.revoke",
  auditMeta: (_req, { sub }) => ({ target: sub }),
};
mountCommand(router, passkeyRevokeCommand);

// POST /approvals/passkey/revoke-all — revoke EVERYONE's passkeys (emergency reset). Heavily audited.
export const passkeyRevokeAllCommand: CommandDescriptor<Record<string, never>> = {
  name: "approval.passkey.revoke_all",
  method: "post",
  path: "/approvals/passkey/revoke-all",
  role: "pmo",
  parse: () => ({}),
  run: async () => { const revoked = await revokeAllCredentials(); return { ok: true, revoked }; },
  audit: "approval.passkey.revoke_all",
  auditMeta: (_req, _args, result) => ({ revoked: (result as { revoked: number }).revoked }),
};
mountCommand(router, passkeyRevokeAllCommand);

// ── Approver surface ─────────────────────────────────────────────────────────
// GET /approvals/inbox — proposals awaiting THIS caller's decision.
router.get("/approvals/inbox", async (req: Request, res: Response) => {
  const actor = actorFor(req);
  if (!actor) { res.status(401).json({ error: "authentication required" }); return; }
  res.json({ inbox: await inboxFor(actor) });
});

// POST /approvals/:id/challenge — issue a one-time challenge to sign the current stage.
router.post("/approvals/:id/challenge", async (req: Request, res: Response) => {
  const actor = actorFor(req);
  if (!actor) { res.status(401).json({ error: "authentication required" }); return; }
  const c = await challengeForStage(String(req.params["id"]), actor.sub);
  if (!c) { res.status(404).json({ error: "no pending stage for this proposal" }); return; }
  res.json(c);
});

// POST /approvals/:id/decision — submit a passkey-signed approve/reject. LANE 2: the action base runs the
// fixed shell (authorize → validate → run → audit → map errors); the passkey assertion + approver
// eligibility stay INSIDE submitDecision (the service), which is the command's irreducible core.
export const decisionCommand: CommandDescriptor<{ actor: Actor; signed: SignedDecision }> = {
  name: "approval.decide",
  method: "post",
  path: "/approvals/:id/decision",
  parse: (req, res) => {
    const actor = actorFor(req);
    if (!actor) { res.status(401).json({ error: "authentication required" }); return null; }
    const signed = parseSigned(req.body, true);
    if (!signed) { res.status(400).json({ error: "a signed decision (decision, credentialId, clientDataJSON, authenticatorData, signature) is required" }); return null; }
    return { actor, signed };
  },
  run: (req, _res, { actor, signed }) => submitDecision(String(req.params["id"]), actor, signed),
  audit: ({ signed }) => `approval.${signed.decision}`,
  auditMeta: (req, _args, result) => ({ proposalId: req.params["id"], status: (result as { status?: unknown }).status }),
  onError: (res, err, req, action) => fail(res, err, req, action),
};
mountCommand(router, decisionCommand);

// ── PMO escape hatches (pmo+ only) ───────────────────────────────────────────
// POST /approvals/:id/redirect — reassign the current stage's approvers. LANE 2 (action base). Needs a fresh
// step-up as well as PMO: reassigning who signs is as sensitive as signing, and a held session must not be
// able to do it (security audit AUTHZ-1). The limits on WHO a stage can go to live in `redirectStage`.
export const redirectCommand: CommandDescriptor<{ approvers: ApproverRef[]; by: string }> = {
  name: "approval.redirect",
  method: "post",
  path: "/approvals/:id/redirect",
  role: "pmo",
  gates: [requireStepUp],
  parse: (req, res) => {
    const actor = actorFor(req);
    if (!actor) { res.status(401).json({ error: "authentication required" }); return null; }
    const approvers = (req.body as Record<string, unknown>)?.["approvers"];
    if (!Array.isArray(approvers) || approvers.length === 0) { res.status(400).json({ error: "approvers[] is required" }); return null; }
    const parsed: ApproverRef[] = [];
    for (const a of approvers) {
      const o = a as Record<string, unknown>;
      if (o["kind"] === "role" && str(o["role"], 64)) parsed.push({ kind: "role", role: String(o["role"]) });
      else if (o["kind"] === "user" && str(o["sub"], 256)) parsed.push({ kind: "user", sub: String(o["sub"]) });
      else { res.status(400).json({ error: "each approver is {kind:'role',role} or {kind:'user',sub}" }); return null; }
    }
    return { approvers: parsed, by: actor.sub };
  },
  run: async (req, _res, { approvers, by }) => { await redirectProposal(String(req.params["id"]), approvers, by); return { ok: true }; },
  audit: "approval.redirect",
  auditMeta: (req, { approvers }) => ({ proposalId: req.params["id"], approvers: approvers.map((a) => (a.kind === "user" ? `user:${a.sub}` : `role:${a.role}`)) }),
  onError: (res, err, req, action) => fail(res, err, req, action),
};
mountCommand(router, redirectCommand);

// POST /approvals/:id/bypass/challenge — challenge for a PMO bypass signature.
router.post("/approvals/:id/bypass/challenge", requireRole("pmo"), async (req: Request, res: Response) => {
  const actor = actorFor(req);
  if (!actor) { res.status(401).json({ error: "authentication required" }); return; }
  const c = await challengeForBypass(String(req.params["id"]), actor.sub);
  if (!c) { res.status(404).json({ error: "no pending proposal to bypass" }); return; }
  res.json(c);
});

// POST /approvals/:id/bypass — force-approve the chain with a PMO passkey signature (never silent). LANE 2.
export const bypassCommand: CommandDescriptor<{ actor: Actor; signed: SignedDecision }> = {
  name: "approval.bypass",
  method: "post",
  path: "/approvals/:id/bypass",
  role: "pmo",
  parse: (req, res) => {
    const actor = actorFor(req);
    if (!actor) { res.status(401).json({ error: "authentication required" }); return null; }
    const signed = parseSigned(req.body, false);
    if (!signed) { res.status(400).json({ error: "a signed bypass (credentialId, clientDataJSON, authenticatorData, signature) is required" }); return null; }
    return { actor, signed };
  },
  run: async (req, _res, { actor, signed }) => { const r = await bypassProposal(String(req.params["id"]), actor, signed); return { status: "approved", ...r }; },
  audit: "approval.bypass",
  auditMeta: (req) => ({ proposalId: req.params["id"] }),
  onError: (res, err, req, action) => fail(res, err, req, action),
};
mountCommand(router, bypassCommand);

// ── AI responsibility acceptances (design §4.2) ──────────────────────────────
// The standing, passkey-signed human grant that lets an AI approve/run a SPECIFIC workflow version. A hard
// human-only act, gated to the workflow's SCOPE OWNER: PMO for an org workflow, a PM (manager) for a project
// one — selecting who takes responsibility is itself never agentic. The grant is content-hash-bound (any
// edit voids it) and voids on the signer's offboarding; recovery is the same scope owner re-signing.

/** Resolve the workflow + the role its scope requires, or respond (404/403) and return null. */
function workflowScopeGate(req: Request, res: Response, workflowId: string): boolean {
  const def = getSettings().workflows.find((w) => w.id === workflowId);
  if (!def) { res.status(404).json({ error: `unknown workflow "${workflowId}"` }); return false; }
  const need: Role = def.scope.kind === "org" ? "pmo" : "manager";
  if (!hasRole(req, need)) {
    res.status(403).json({ error: `accepting responsibility for a ${def.scope.kind} workflow is a ${need}+ (scope-owner) act` });
    return false;
  }
  return true;
}

// GET /approvals/workflow-acceptances — every stored acceptance with its LIVE active/void status. Gated at
// `pmo` (the scope-owner authority the sibling sign/revoke routes require for org workflows): the list spans
// ALL scopes incl. org, so a project `manager` must not enumerate org-workflow acceptance metadata (signer
// identity + which automations are AI-auto-approvable).
router.get("/approvals/workflow-acceptances", requireRole("pmo"), async (_req: Request, res: Response) => {
  res.json({ acceptances: await listAcceptances() });
});

// POST /approvals/workflow-acceptances/:workflowId/challenge — challenge to sign, bound to the CURRENT version.
router.post("/approvals/workflow-acceptances/:workflowId/challenge", async (req: Request, res: Response) => {
  const actor = actorFor(req);
  if (!actor) { res.status(401).json({ error: "authentication required" }); return; }
  const workflowId = String(req.params["workflowId"]);
  if (!workflowScopeGate(req, res, workflowId)) return;
  const c = await challengeForAcceptance(workflowId, actor.sub);
  if (!c) { res.status(404).json({ error: `unknown workflow "${workflowId}"` }); return; }
  res.json(c);
});

// POST /approvals/workflow-acceptances/:workflowId — record the passkey-signed acceptance (scope owner only).
router.post("/approvals/workflow-acceptances/:workflowId", async (req: Request, res: Response) => {
  const s = getSession(req);
  if (!s?.sub) { res.status(401).json({ error: "authentication required" }); return; }
  if (isAutonomousSub(s.sub)) { res.status(403).json({ error: "only a human may sign a responsibility acceptance" }); return; }
  const workflowId = String(req.params["workflowId"]);
  if (!workflowScopeGate(req, res, workflowId)) return;
  const signed = parseSigned(req.body, false);
  if (!signed) { res.status(400).json({ error: "a signed acceptance (credentialId, clientDataJSON, authenticatorData, signature) is required" }); return; }
  try {
    const acceptance = await acceptResponsibility(workflowId, { sub: s.sub, email: s.email }, signed);
    recordAudit({ ts: acceptance.acceptedAt, category: "request", action: "approval.acceptance.sign", actor: actorForAudit(req), write: true, result: "success", meta: { workflowId, workflowHash: acceptance.workflowHash } });
    res.status(201).json({ accepted: true, workflowId, workflowHash: acceptance.workflowHash, acceptedAt: acceptance.acceptedAt });
  } catch (err) { fail(res, err, req, "approval.acceptance.sign"); }
});

// DELETE /approvals/workflow-acceptances/:workflowId — revoke the grant (strengthens → immediate; scope owner).
router.delete("/approvals/workflow-acceptances/:workflowId", async (req: Request, res: Response) => {
  const workflowId = String(req.params["workflowId"]);
  if (!workflowScopeGate(req, res, workflowId)) return;
  revokeAcceptance(workflowId);
  recordRequestAudit(req, { category: "request", action: "approval.acceptance.revoke", write: true, result: "success", meta: { workflowId } });
  res.json({ ok: true, workflowId });
});

export default router;
