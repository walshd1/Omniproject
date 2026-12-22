/**
 * The shared pino logger — one configured instance for the whole gateway (level
 * from LOG_LEVEL, pretty in dev, JSON in prod). Import this rather than calling
 * console.* so every line is structured and redaction/levels apply uniformly.
 */
import pino from "pino";
import { isProductionEnv } from "./node-env";

const isProduction = isProductionEnv(process.env);

/**
 * Field names that only ever hold a credential. A log object carrying one of these is redacted wherever
 * the field sits, down to {@link REDACT_DEPTH} levels of nesting.
 *  - token / accessToken / idToken / refreshToken: OIDC tokens (user-context blocks, the session object —
 *    refresh tokens outlive access tokens, so never surface one).
 *  - verifier / codeVerifier: the PKCE secret an OAuth2/OIDC login is built on. (`state`/`nonce` are
 *    semi-public and deliberately left loggable for debuggability.)
 *  - password / currentPassword / newPassword: must never reach a log line.
 */
export const SECRET_LOG_KEYS = [
  "token", "accessToken", "idToken", "refreshToken",
  "verifier", "codeVerifier",
  "password", "currentPassword", "newPassword",
] as const;

/** How deep a secret field is redacted: 0 = top level … 3 = `a.b.c.<key>`. A pino wildcard spans exactly
 *  ONE level, so `*.password` alone misses `req.body.password` (audit F3) — each depth needs its own path.
 *  Three levels covers a request body (`req.body.x`), a nested payload (`payload.userContext.token`) and
 *  one level of slack; an array index counts as a level. */
export const REDACT_DEPTH = 3;

/** Every redaction path the logger applies. Exported so a test can pin the coverage. */
export const LOG_REDACT_PATHS: string[] = [
  "req.headers.authorization",
  "req.headers.cookie",
  "res.headers['set-cookie']",
  ...SECRET_LOG_KEYS.flatMap((key) =>
    Array.from({ length: REDACT_DEPTH + 1 }, (_, depth) => [...Array<string>(depth).fill("*"), key].join("."))),
];

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  redact: LOG_REDACT_PATHS,
  ...(isProduction
    ? {}
    : {
        transport: {
          target: "pino-pretty",
          options: { colorize: true },
        },
      }),
});
