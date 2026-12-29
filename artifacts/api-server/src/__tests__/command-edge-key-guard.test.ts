/**
 * Security audit BRK-8 — outside dev mode, nothing reaches a real broker without BROKER_PSK. The typed
 * routes were behind that guard; the generic command edge has its own broker instance and was not, so with
 * the key unset a command left unsealed with the user's bearer token in a header.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

const hits: http.IncomingHttpHeaders[] = [];
const upstream = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => { hits.push(req.headers); res.writeHead(200, { "content-type": "application/json" }).end('{"success":true,"data":[]}'); });
});
await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));

process.env["NODE_ENV"] = "production";
process.env["SECURITY_STRICT"] = "off";
process.env["SESSION_SECRET"] = "a-strong-random-production-secret-3f9c1b7e5d2a4c68";
process.env["CSRF_DISABLED"] = "true";
process.env["BROKER_URL"] = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/webhook/omniproject`;
delete process.env["BROKER_PSK"]; // the operator forgot it
delete process.env["OMNI_DEV_MODE"];

const { startHarness, adminCookie } = await import("./_harness");
let h: Awaited<ReturnType<typeof startHarness>>;
before(async () => { h = await startHarness(); });
after(() => { h?.close(); upstream.close(); });

test("with no broker key, neither a typed read nor a generic command leaves the gateway", async () => {
  const cookie = adminCookie({ accessToken: "USER-IDP-ACCESS-TOKEN" });
  const typed = await h.req("/projects", { cookie });
  assert.equal(typed.status, 401);
  const command = await h.req("/broker/command", { method: "POST", cookie, body: { action: "update_issue", payload: { projectId: "p1", issueId: "i1", title: "x" } } });
  assert.equal(command.status, 401);
  assert.match(JSON.stringify(await command.json()), /BROKER_PSK/);
  assert.equal(hits.length, 0, "nothing reached the broker, so no bearer token left in a header");
});
