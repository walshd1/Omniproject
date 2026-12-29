import { Router, type Response, type Request } from "express";
import { requireRole, roleFromClaims } from "../lib/rbac";
import { mountCommand, type CommandDescriptor } from "../lib/action-base";
import { getSession, getRealSession, setSession } from "./auth";
import { enrolmentReauthDenial } from "../lib/step-up";
import { revokeUserSessions } from "../lib/key-registry";
import {
  listUsers, getUserView, createUser, updateUser, deleteUser, userDirectoryEnabled, UserDirectoryError,
  type CreateUserInput,
} from "../lib/user-directory";
import { setPassword, removePassword, credentialsEnabled, assertPasswordPolicy } from "../lib/user-credentials";
import { localPasswordsAllowed } from "../lib/auth-config";

/**
 * NATIVE USER MANAGEMENT (admin) — create/manage in-app users + assign their groups (which map to roles the
 * same way IdP claims do), so a deployment can run WITHOUT an external IdP. Passwords are set here but stored in
 * the SEPARATELY-KEYED credential store (never returned). Admin-gated; OIDC/SAML/SCIM keep working alongside.
 *
 *  - GET    /api/users                     list users (no secrets; hasPassword is presence-only)
 *  - POST   /api/users                     create a user (+ optional initial password)
 *  - PATCH  /api/users/:id                 update profile / groups / active
 *  - POST   /api/users/:id/password        set or replace a user's password
 *  - DELETE /api/users/:id/password        clear a user's password (they can't sign in until a new one is set)
 *  - DELETE /api/users/:id                 delete a user (+ their credential)
 *
 * EVERY WRITE NEEDS A RECENT PROOF OF IDENTITY, not just an admin session. This plane mints sign-in credentials:
 * whoever can create an admin account, or set a password, can then sign in with it — a fresh login — and enrol
 * their own passkey. So a stolen admin cookie alone must not be able to write here (audit AUTHZ-3); the gate
 * is the same one that guards second-factor enrolment (lib/step-up `reauthFresh`: a fresh step-up, a password
 * re-check, or a login inside the window), and the SPA answers it with the same "confirm it's you" prompt.
 *
 * THE LAST ADMIN CANNOT BE REMOVED. Deactivating, deleting or demoting the only active admin would leave a
 * deployment nobody can administer; it is refused (audit AUTHZ-4). And a user whose account is deactivated,
 * deleted or re-passworded is signed out everywhere at once (audit AUTHN-5).
 *
 * LANE 2 — every write is admin + audit-on-success, the action-base shell. Each is a mountCommand descriptor:
 * requireRole(admin) → parse (the availability guard + validation/404) → ruleset → run → audit → respond.
 * The availability 404 + password-policy 400 + "no such user" 404 all live in `parse`; the two writes whose
 * "not found" is only known AFTER the mutation attempt (update / delete) throw UserNotFoundError from `run`
 * and map to 404 via `onError` — so a not-found records NO success audit, exactly as the hand-written 404
 * returns did. `category:"request"` (the action-base default) + `auditMeta{sub}` keep the audit byte-identical.
 */
const router = Router();

/** 404 the whole plane when the roster/credential store isn't configured, OR when a stronger SSO tier has
 *  disabled in-app users (downgrade prevention) — the recovery break-glass is the only way back. */
function ensureAvailable(res: Response): boolean {
  if (userDirectoryEnabled() && credentialsEnabled() && localPasswordsAllowed()) return true;
  res.status(404).json({ error: "In-app user management is not available on this deployment (no encrypted store, or disabled by a configured identity provider)." });
  return false;
}

/** Refuse a write from a session that has not proven its identity recently (see the header). 403 with the
 *  `reauth_required` body the SPA's ReauthPrompt understands. */
function ensureFresh(req: Request, res: Response): boolean {
  const session = getSession(req);
  if (!session) { res.status(401).json({ error: "authentication required" }); return false; }
  const denial = enrolmentReauthDenial(session, Date.now(), "changing sign-in accounts");
  if (!denial) return true;
  res.status(403).json(denial);
  return false;
}

/** Does this account, signed in, administer the deployment? (Its groups map to `admin` — the same resolution
 *  a session gets, with the strong-auth question set aside: this is about who COULD administer.) */
const isAdminAccount = (u: { groups: string[]; active: boolean }): boolean =>
  u.active && roleFromClaims(u.groups, { isDemo: false, strongAuth: true }) === "admin";

/**
 * Would applying `after` to user `id` leave the deployment with no active admin account? `after` is the
 * account's next state, or null for a delete. False when the account isn't an admin today (nothing is lost).
 */
function wouldRemoveLastAdmin(id: string, after: { groups: string[]; active: boolean } | null): boolean {
  const users = listUsers();
  const target = users.find((u) => u.id === id);
  if (!target || !isAdminAccount(target)) return false;
  if (after && isAdminAccount(after)) return false;
  return !users.some((u) => u.id !== id && isAdminAccount(u));
}
const LAST_ADMIN = "This is the only active admin account. Make another account an admin first.";

/** Sign a user out everywhere after a change to their account. When the caller changed their OWN account,
 *  their current session is re-issued so they are not thrown out of the page they are working in. */
function signOutEverywhere(req: Request, res: Response, id: string): void {
  const me = getRealSession(req); // read BEFORE revoking — afterwards the caller's own cookie no longer reads
  revokeUserSessions(id);
  if (!me || me.sub !== id) return;
  // A NEW session, not a re-seal of the old one: revocation is by issue time, so the per-session stamps
  // (`iat`, `salt`, `seq`, `smono`) are dropped and minted afresh. Every other copy of the old cookie stays dead.
  const { iat: _iat, seen: _seen, salt: _salt, seq: _seq, smono: _smono, ...identity } = me;
  setSession(res, identity);
}

/** The `:id` path param as a plain string. */
const pid = (req: Request): string => String(req.params["id"] ?? "");

/** Raised inside a command's `run` when the target user doesn't exist — mapped to 404 by `onError`, so no
 *  success audit fires (unlike a `run` that returns normally). Mirrors the old `if (!updated) 404` returns. */
class UserNotFoundError extends Error {}

router.get("/users", requireRole("admin"), (_req, res) => {
  if (!ensureAvailable(res)) return;
  res.json({ users: listUsers() });
});

// POST /api/users — create a user (+ optional initial password).
export const userCreateCommand: CommandDescriptor<{ body: CreateUserInput; password: string | null }> = {
  name: "users.create",
  method: "post",
  path: "/users",
  role: "admin",
  parse: (req, res) => {
    if (!ensureAvailable(res) || !ensureFresh(req, res)) return null;
    const b = (req.body ?? {}) as CreateUserInput & { password?: unknown };
    // A password, when supplied, must clear the policy BEFORE the user is created — so a rejected password
    // never leaves a half-created passwordless user behind. (parse runs before run, so this fails first.)
    const password = b.password !== undefined && b.password !== null && b.password !== "" ? b.password : null;
    if (password !== null) {
      try {
        assertPasswordPolicy(password);
      } catch (e) {
        res.status(400).json({ error: e instanceof Error ? e.message : "invalid password" });
        return null;
      }
    }
    return { body: { userName: b.userName, displayName: b.displayName, email: b.email, groups: b.groups, active: b.active }, password };
  },
  run: async (req, _res, { body, password }) => {
    const now = new Date().toISOString();
    const actor = getSession(req)?.sub ?? null;
    const user = createUser(body, actor, now);
    if (password !== null) setPassword(user.id, password);
    return { user: getUserView(user.id) };
  },
  status: 201,
  audit: "users.create",
  auditMeta: (_req, _args, result) => ({ sub: (result as { user?: { id?: string } }).user?.id }),
  onError: (res, err) => {
    const msg = err instanceof Error ? err.message : "could not create the user";
    res.status(err instanceof UserDirectoryError || msg.includes("password") ? 400 : 500).json({ error: msg });
  },
};
mountCommand(router, userCreateCommand);

// PATCH /api/users/:id — update profile / groups / active.
export const userUpdateCommand: CommandDescriptor<{ id: string; body: Record<string, unknown> }> = {
  name: "users.update",
  method: "patch",
  path: "/users/:id",
  role: "admin",
  parse: (req, res) => {
    if (!ensureAvailable(res) || !ensureFresh(req, res)) return null;
    const id = pid(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const current = getUserView(id);
    if (current) {
      const groups = Array.isArray(body["groups"]) ? (body["groups"] as unknown[]).filter((g): g is string => typeof g === "string") : current.groups;
      const active = body["active"] === undefined ? current.active : Boolean(body["active"]);
      if (wouldRemoveLastAdmin(id, { groups, active })) { res.status(409).json({ error: LAST_ADMIN, code: "last_admin" }); return null; }
    }
    return { id, body };
  },
  run: async (req, res, { id, body }) => {
    const before = getUserView(id);
    const updated = updateUser(id, body, new Date().toISOString());
    if (!updated) throw new UserNotFoundError();
    // Deactivation, or any change to what the account may do, takes effect on its live sessions now —
    // a session carries its roles from login, so without this a demoted or disabled user keeps them.
    const groupsChanged = !!before && (before.groups.length !== updated.groups.length || before.groups.some((g, i) => g !== updated.groups[i]));
    if (before && (before.active !== updated.active || groupsChanged)) {
      if (updated.active) signOutEverywhere(req, res, id); else revokeUserSessions(id);
    }
    return { user: updated };
  },
  audit: "users.update",
  auditMeta: (_req, { id }) => ({ sub: id }),
  onError: (res, err) => {
    if (err instanceof UserNotFoundError) { res.status(404).json({ error: "No such user." }); return; }
    res.status(err instanceof UserDirectoryError ? 400 : 500).json({ error: err instanceof Error ? err.message : "could not update the user" });
  },
};
mountCommand(router, userUpdateCommand);

// POST /api/users/:id/password — set or replace a user's password.
export const userPasswordSetCommand: CommandDescriptor<{ id: string; password: string }> = {
  name: "users.password.set",
  method: "post",
  path: "/users/:id/password",
  role: "admin",
  parse: (req, res) => {
    if (!ensureAvailable(res) || !ensureFresh(req, res)) return null;
    const id = pid(req);
    if (!getUserView(id)) { res.status(404).json({ error: "No such user." }); return null; }
    const password = (req.body as { password?: unknown } | undefined)?.password;
    try {
      assertPasswordPolicy(password);
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : "invalid password" });
      return null;
    }
    return { id, password };
  },
  run: async (req, res, { id, password }) => { setPassword(id, password); signOutEverywhere(req, res, id); return { ok: true }; },
  audit: "users.password.set",
  auditMeta: (_req, { id }) => ({ sub: id }),
};
mountCommand(router, userPasswordSetCommand);

// DELETE /api/users/:id/password — clear a user's password.
export const userPasswordClearCommand: CommandDescriptor<{ id: string }> = {
  name: "users.password.clear",
  method: "delete",
  path: "/users/:id/password",
  role: "admin",
  parse: (req, res) => {
    if (!ensureAvailable(res) || !ensureFresh(req, res)) return null;
    const id = pid(req);
    if (!getUserView(id)) { res.status(404).json({ error: "No such user." }); return null; }
    return { id };
  },
  run: async (req, res, { id }) => { removePassword(id); signOutEverywhere(req, res, id); return { ok: true }; },
  audit: "users.password.clear",
  auditMeta: (_req, { id }) => ({ sub: id }),
};
mountCommand(router, userPasswordClearCommand);

// DELETE /api/users/:id — delete a user (+ their credential).
export const userDeleteCommand: CommandDescriptor<{ id: string }> = {
  name: "users.delete",
  method: "delete",
  path: "/users/:id",
  role: "admin",
  parse: (req, res) => {
    if (!ensureAvailable(res) || !ensureFresh(req, res)) return null;
    const id = pid(req);
    if (wouldRemoveLastAdmin(id, null)) { res.status(409).json({ error: LAST_ADMIN, code: "last_admin" }); return null; }
    return { id };
  },
  run: async (_req, _res, { id }) => {
    if (!deleteUser(id)) throw new UserNotFoundError();
    revokeUserSessions(id); // a deleted account's sessions end with it
    return { ok: true };
  },
  audit: "users.delete",
  auditMeta: (_req, { id }) => ({ sub: id }),
  onError: (res, err) => { if (err instanceof UserNotFoundError) { res.status(404).json({ error: "No such user." }); return; } throw err; },
};
mountCommand(router, userDeleteCommand);

export default router;
