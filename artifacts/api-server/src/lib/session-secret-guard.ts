import { devModeActive, productionSignals } from "./dev-mode-guard";
import { isProductionEnv } from "./node-env";

/**
 * The session-cookie signing secret's boot-time guard, factored out of app.ts so the
 * decision logic is pure and unit-testable (mirrors dev-mode-guard.ts's split of
 * evaluate/throw).
 *
 * A missing/default SESSION_SECRET signs every session with this PUBLIC, hardcoded
 * string — anyone who has read this (Apache-2.0) source can forge an AES-GCM-sealed,
 * correctly-HMAC-signed session cookie for ANY sub/email/role claim, with zero
 * interaction with the real IdP: no password, no MFA, no audit trail, no rate limit.
 * `NODE_ENV === "production"` alone is not a sufficient trigger for refusing that —
 * plenty of real deployments run with NODE_ENV unset, misspelled, or set to something
 * like "staging" while still pointing at a real IdP on a public hostname. So the label
 * check is the shared fail-safe `isProductionEnv` (mis-cased "Production" and unknown
 * labels like "staging" count as production), AND this also refuses whenever
 * `productionSignals` sees a real-looking deployment (real SSO, a licence, a public
 * hostname), regardless of the NODE_ENV string.
 */
export const DEV_SESSION_SECRET = "omniproject-dev-secret-change-in-production";

type Env = Record<string, string | undefined>;

export interface SessionSecretResult {
  /** The secret to use IF `ok` — callers must not use `secret` when `!ok`. */
  secret: string;
  /** Whether this environment looks like a production deployment. */
  looksProduction: boolean;
  /** The production signals found (empty if the NODE_ENV label already reads production —
   *  that alone is reason enough, no signal detail needed). */
  signals: string[];
  /** False when the environment looks like production but the secret is missing, a known default, or
   *  too short. */
  ok: boolean;
  /** Why `ok` is false: a missing/public value, or a real one that is under the length floor. */
  problem?: "weak" | "short";
}

/** Below this many characters a `SESSION_SECRET` is refused on a production-like deployment (and
 *  reported everywhere else). `openssl rand -hex 32`, the value every guide gives, is 64. */
export const SESSION_SECRET_MIN_LENGTH = 32;

/**
 * Is this secret under the length floor, with no override? A short secret can be guessed offline by
 * anyone holding one session cookie, so it is refused rather than reported (security audit SECRET-2).
 * `SESSION_SECRET_ALLOW_SHORT=true` is the explicit, temporary way past the refusal for a deployment
 * that is in the middle of replacing its secret — see the migration in `.env.example`
 * (`AT_REST_SECRET` keeps sealed data readable while `SESSION_SECRET` changes).
 */
export function sessionSecretTooShort(secret: string | undefined, env: Env): boolean {
  if (!secret || secret.length >= SESSION_SECRET_MIN_LENGTH) return false;
  return (env["SESSION_SECRET_ALLOW_SHORT"] ?? "").trim().toLowerCase() !== "true";
}

/** Evaluate the guard (pure). */
export function evaluateSessionSecret(env: Env): SessionSecretResult {
  const fromEnv = env["SESSION_SECRET"]?.trim();
  // The shared fail-safe label predicate (isProductionEnv): "production" in any casing, AND any
  // unknown label like "staging", read as production here — same definition as the dev-mode gate,
  // so the secret guard can never be laxer than the gates that assume it held.
  const isNodeProd = isProductionEnv(env);
  const signals = isNodeProd ? [] : productionSignals(env);
  const looksProduction = isNodeProd || signals.length > 0;
  const weak = !fromEnv || fromEnv === DEV_SESSION_SECRET || isKnownPlaceholderSecret(fromEnv);
  const short = !weak && sessionSecretTooShort(fromEnv, env);
  const problem = weak ? "weak" as const : short ? "short" as const : undefined;
  return { secret: fromEnv || DEV_SESSION_SECRET, looksProduction, signals, ok: !(looksProduction && problem), ...(looksProduction && problem ? { problem } : {}) };
}

/**
 * True for the publicly-known placeholder secrets that ship in the repo's example/compose files
 * (docker-compose.dev.yml's `dev-only-insecure-session-secret-change-me`, the load-test rig's
 * `loadtest-not-a-secret-change-me`, `.env.example`, …). The guard previously flagged only the one
 * `DEV_SESSION_SECRET` constant, so a deployment reusing a DIFFERENT committed default as its secret
 * passed the production check even though the value is in the public git history (security audit). A
 * secret carrying any of these giveaway markers is, by construction, not a real secret.
 */
export function isKnownPlaceholderSecret(secret: string): boolean {
  const v = secret.toLowerCase();
  return ["insecure", "change-me", "changeme", "change_me", "change-in-production", "not-a-secret", "notasecret", "placeholder", "dev-only", "loadtest", "example-secret"].some((m) => v.includes(m));
}

/**
 * Post-config-load re-check for NATIVE LOCAL ACCOUNTS.
 *
 * `evaluateSessionSecret` runs at import time (`app.ts`), which is BEFORE the artifact store — and thus the
 * native-local-user directory — is loaded (`index.ts` calls `loadConfigDir()` only after importing `app`). It
 * is therefore blind to a local admin that was bootstrapped AT RUNTIME while the env still read as "demo"
 * (`isDemoAuthFrom` only counts the *env* flag `LOCAL_USERS_ENABLED`, not the live directory). But an active
 * local account IS a real password login, and it implies a sealed secret store — so the public default secret
 * would let anyone who read this open-source build forge an admin session AND, because the at-rest master-key
 * ladder falls through to `SESSION_SECRET` (`crypto-keys.masterSecret`), derive the vault/config key too. The
 * boot path calls this once the directory is loaded, passing `localUsersActive()`; it refuses to serve under a
 * missing/default secret. (`LOCAL_USERS_ENABLED`-declared and SSO deployments are already caught at import time
 * by `productionSignals`; this closes only the "accounts exist without the env declaration" window.)
 */
export function assertSessionSecretForLocalPrincipals(hasLocalPrincipals: boolean, env: Env = process.env): void {
  if (!hasLocalPrincipals) return;
  const fromEnv = env["SESSION_SECRET"]?.trim();
  // The same notion of "not a real secret" as the import-time guard. This check used to compare against
  // the one built-in default only, so a deployment with local accounts and a DIFFERENT committed
  // placeholder (the dev or load-test compose value) passed it (security audit SECRET-2). A declared
  // development instance keeps its convenience default.
  const weak = !fromEnv || fromEnv === DEV_SESSION_SECRET || (isKnownPlaceholderSecret(fromEnv) && !devModeActive(env));
  if (!weak && sessionSecretTooShort(fromEnv, env) && !devModeActive(env)) throw new Error(SHORT_SECRET_MESSAGE(fromEnv!.length));
  if (!weak) return;
  throw new Error(
    "SESSION_SECRET must be set to a strong, non-default value: this instance has native local accounts " +
      "(a real password login) backed by a sealed secret store, so the PUBLIC default secret would let anyone " +
      "who read this open-source build forge an admin session and derive the at-rest master key. Generate one " +
      "(e.g. `openssl rand -hex 32`), set SESSION_SECRET, and restart.",
  );
}

/** The refusal for a real but short secret: what is wrong, and the way through that keeps sealed data. */
const SHORT_SECRET_MESSAGE = (length: number): string =>
  `SESSION_SECRET is ${length} characters; at least ${SESSION_SECRET_MIN_LENGTH} are required. It signs and seals every session, and ` +
  "anyone holding one session cookie can try to guess a short secret offline. To replace it without losing sealed data: set " +
  "AT_REST_SECRET to the CURRENT value (stored secrets stay readable), set AUDIT_KEY and PROVENANCE_KEY to it too unless they are " +
  "already set (earlier audit seals and provenance keep verifying), then set SESSION_SECRET to a new value from `openssl rand -hex 32` " +
  "and restart — everyone is signed out once. To boot unchanged while you arrange that, set SESSION_SECRET_ALLOW_SHORT=true.";

/** Boot hook: evaluate the guard and throw (refuse to boot) when it fails. */
export function resolveSessionSecret(env: Env = process.env): string {
  const r = evaluateSessionSecret(env);
  if (!r.ok && r.problem === "short") {
    throw new Error(
      SHORT_SECRET_MESSAGE(r.secret.length) +
        (r.signals.length > 0 ? ` (This looks like a production deployment: ${r.signals.join("; ")}.)` : ""),
    );
  }
  if (!r.ok) {
    throw new Error(
      "SESSION_SECRET must be set to a strong, non-default value" +
        (r.signals.length > 0 ? ` — this looks like a production deployment (${r.signals.join("; ")})` : " in production") +
        " (the gateway refuses to boot otherwise so sessions can't be signed with a public key).",
    );
  }
  return r.secret;
}
