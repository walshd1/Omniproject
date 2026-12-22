/**
 * Enrolment re-authentication (client). Adding a sign-in factor — a passkey or an authenticator app — needs a
 * RECENT proof of identity, not just a signed-in tab: otherwise whoever holds the session could enrol their
 * own factor and step up with it. The gateway answers a stale attempt with `403 { code: "reauth_required",
 * method }`; this module turns that into a typed error the settings panels catch to show the right prompt.
 *
 *  - `password`: an in-app (local) account — re-enter the password via `reauthWithPassword`.
 *  - `step_up`:  any other sign-in — go back through the provider (see lib/step-up `stepUp`).
 *
 * Signing in counts as fresh for a few minutes, so first-time enrolment right after login never prompts.
 */
export type ReauthMethod = "password" | "step_up";

export class ReauthRequiredError extends Error {
  readonly method: ReauthMethod;
  constructor(method: ReauthMethod) {
    super("Confirm it's you before adding a sign-in factor.");
    this.name = "ReauthRequiredError";
    this.method = method;
  }
}

/** The typed error for a parsed gateway error body, or null when the body isn't the enrolment gate's. */
export function reauthErrorFrom(body: { code?: string; method?: string } | null | undefined): ReauthRequiredError | null {
  if (body?.code !== "reauth_required") return null;
  return new ReauthRequiredError(body.method === "password" ? "password" : "step_up");
}

/** If `res` is the enrolment gate's 403, the typed error to throw; otherwise null (the body is left readable). */
export async function reauthDemand(res: Response): Promise<ReauthRequiredError | null> {
  if (res.status !== 403) return null;
  try { return reauthErrorFrom((await res.clone().json()) as { code?: string; method?: string }); }
  catch { return null; }
}

/** Re-check the signed-in local account's password. Resolves on success; throws with the server's message. */
export async function reauthWithPassword(password: string): Promise<void> {
  const res = await fetch("/api/auth/local/reauth", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  });
  if (res.ok) return;
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  throw new Error(body.error ?? "Could not confirm your password.");
}
