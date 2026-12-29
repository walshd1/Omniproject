import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveTrustProxy } from "./trust-proxy";

test("defaults to OFF (false) — unset, 0, false, off", () => {
  assert.equal(resolveTrustProxy(undefined), false);
  assert.equal(resolveTrustProxy(""), false);
  assert.equal(resolveTrustProxy("0"), false);
  assert.equal(resolveTrustProxy("false"), false);
  assert.equal(resolveTrustProxy("off"), false);
});

test("a bare truthy value trusts exactly ONE hop, not Express's unbounded true", () => {
  assert.equal(resolveTrustProxy("1"), 1);
  assert.equal(resolveTrustProxy("true"), 1);
  assert.equal(resolveTrustProxy("on"), 1);
  assert.equal(resolveTrustProxy("yes"), 1);
});

test("an explicit integer is honoured as a hop count", () => {
  assert.equal(resolveTrustProxy("2"), 2);
  assert.equal(resolveTrustProxy("5"), 5);
});

test("unrecognised values fail closed (don't silently trust)", () => {
  assert.equal(resolveTrustProxy("maybe"), false);
  assert.equal(resolveTrustProxy("-1"), false);
  assert.equal(resolveTrustProxy("1.5"), false);
});

test("PROXY-2: a source port in X-Forwarded-For is stripped, bare addresses are untouched", async () => {
  const { stripForwardedPort, normaliseForwardedFor } = await import("./trust-proxy");
  assert.equal(stripForwardedPort("203.0.113.9:50123"), "203.0.113.9");
  assert.equal(stripForwardedPort(" 203.0.113.9 "), "203.0.113.9");
  assert.equal(stripForwardedPort("[2001:db8::1]:443"), "2001:db8::1");
  assert.equal(stripForwardedPort("[2001:db8::1]"), "2001:db8::1");
  assert.equal(stripForwardedPort("2001:db8::1"), "2001:db8::1", "a bare IPv6 address is not mistaken for ip:port");
  assert.equal(stripForwardedPort("::ffff:203.0.113.9"), "::ffff:203.0.113.9");
  assert.equal(stripForwardedPort("unknown"), "unknown");

  const run = (xff: unknown): unknown => {
    const req = { headers: { "x-forwarded-for": xff } as Record<string, unknown> };
    let called = 0;
    normaliseForwardedFor(req, null, () => { called += 1; });
    assert.equal(called, 1);
    return req.headers["x-forwarded-for"];
  };
  assert.equal(run("198.51.100.7:1111, 203.0.113.9:50123"), "198.51.100.7, 203.0.113.9");
  assert.equal(run("198.51.100.7, 203.0.113.9"), "198.51.100.7, 203.0.113.9");
  assert.equal(run(undefined), undefined);
});

test("PROXY-2: behind a proxy that writes <ip>:<port>, one client is one address whatever its source port", async () => {
  const express = (await import("express")).default;
  const { normaliseForwardedFor } = await import("./trust-proxy");
  const app = express();
  app.set("trust proxy", 1);
  app.use(normaliseForwardedFor);
  app.get("/ip", (req, res) => { res.json({ ip: req.ip }); });
  const server = app.listen(0);
  await new Promise<void>((r) => server.once("listening", () => r()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const seen = new Set<string>();
    for (const port of [50001, 50002, 50003]) {
      const r = await fetch(`${base}/ip`, { headers: { "x-forwarded-for": `203.0.113.9:${port}` } });
      seen.add(((await r.json()) as { ip: string }).ip);
    }
    assert.deepEqual([...seen], ["203.0.113.9"]);
  } finally { server.close(); }
});
