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
  /** False when the environment looks like production but the secret is missing/default. */
  ok: boolean;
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
  return { secret: fromEnv || DEV_SESSION_SECRET, looksProduction, signals, ok: !(looksProduction && weak) };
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
  if (!weak) return;
  throw new Error(
    "SESSION_SECRET must be set to a strong, non-default value: this instance has native local accounts " +
      "(a real password login) backed by a sealed secret store, so the PUBLIC default secret would let anyone " +
      "who read this open-source build forge an admin session and derive the at-rest master key. Generate one " +
      "(e.g. `openssl rand -hex 32`), set SESSION_SECRET, and restart.",
  );
}

/** Below this many characters a `SESSION_SECRET` is reported by the security self-check. `openssl rand
 *  -hex 32`, the value every guide gives, is 64. */
export const SESSION_SECRET_MIN_LENGTH = 32;

/** Boot hook: evaluate the guard and throw (refuse to boot) when it fails. */
export function resolveSessionSecret(env: Env = process.env): string {
  const r = evaluateSessionSecret(env);
  if (!r.ok) {
    throw new Error(
      "SESSION_SECRET must be set to a strong, non-default value" +
        (r.signals.length > 0 ? ` — this looks like a production deployment (${r.signals.join("; ")})` : " in production") +
        " (the gateway refuses to boot otherwise so sessions can't be signed with a public key).",
    );
  }
  return r.secret;
}
