import { test } from "node:test";
import assert from "node:assert/strict";
import pino from "pino";
import { LOG_REDACT_PATHS, SECRET_LOG_KEYS, REDACT_DEPTH } from "./logger";

/**
 * Log redaction coverage. The shared logger's paths are applied to a throwaway pino instance writing to
 * memory, so what is asserted is what pino actually emits — not what the path list looks like.
 */
function emit(obj: Record<string, unknown>): Record<string, unknown> {
  const lines: string[] = [];
  pino({ redact: LOG_REDACT_PATHS }, { write: (s: string) => { lines.push(s); } }).info(obj, "m");
  return JSON.parse(lines[0]!) as Record<string, unknown>;
}
const SECRET = "s3cr3t-value";

test("audit F3: a password nested in a request body is redacted (pino wildcards span one level only)", () => {
  const out = JSON.stringify(emit({ req: { body: { password: SECRET, userName: "ada" } } }));
  assert.ok(!out.includes(SECRET), "req.body.password must not reach the log");
  assert.ok(out.includes("ada"), "sibling fields stay readable");
});

test("every secret field is redacted at every supported depth", () => {
  for (const key of SECRET_LOG_KEYS) {
    for (let depth = 0; depth <= REDACT_DEPTH; depth++) {
      let obj: Record<string, unknown> = { [key]: SECRET, keep: "visible" };
      for (let i = 0; i < depth; i++) obj = { [`level${i}`]: obj };
      const out = JSON.stringify(emit(obj));
      assert.ok(!out.includes(SECRET), `${key} at depth ${depth} leaked`);
      assert.ok(out.includes("visible"), `${key} at depth ${depth}: sibling was lost`);
    }
  }
});

test("secrets inside an array element are redacted, and the session shapes that carry tokens are covered", () => {
  assert.ok(!JSON.stringify(emit({ users: [{ password: SECRET }] })).includes(SECRET));
  assert.ok(!JSON.stringify(emit({ payload: { userContext: { token: SECRET } } })).includes(SECRET));
  assert.ok(!JSON.stringify(emit({ session: { accessToken: SECRET, refreshToken: SECRET, idToken: SECRET } })).includes(SECRET));
});

test("auth and cookie headers are redacted", () => {
  const out = JSON.stringify(emit({
    req: { headers: { authorization: `Bearer ${SECRET}`, cookie: `omni_session=${SECRET}`, accept: "application/json" } },
    res: { headers: { "set-cookie": [`omni_session=${SECRET}`] } },
  }));
  assert.ok(!out.includes(SECRET));
  assert.ok(out.includes("application/json"));
});

test("redaction never invents fields on objects that don't carry a secret, and tolerates non-objects", () => {
  const out = emit({ req: { body: { name: "ok" } }, note: "plain", count: 3 });
  assert.deepEqual(out["req"], { body: { name: "ok" } });
  assert.equal(out["note"], "plain");
  assert.doesNotThrow(() => emit({ req: "a string, not an object", token: null }));
});

test("semi-public OAuth fields stay loggable (state / nonce are not redacted)", () => {
  const out = JSON.stringify(emit({ flow: { state: "st-123", nonce: "n-456" } }));
  assert.ok(out.includes("st-123") && out.includes("n-456"));
});
