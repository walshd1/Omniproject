/**
 * Security audit F2 — a portal GUEST must not reach the MCP endpoint.
 *
 * MCP is mounted before the viewer floor (so read-only API tokens can use it) and self-authorises. Its
 * tools read through the broker seam without the portal's per-project curation, so a guest session that
 * reached it read data the portal would never show.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

process.env["SESSION_SECRET"] = "test-session-secret-do-not-use-in-prod";
process.env["NODE_ENV"] = "production";
process.env["RATE_LIMIT_DISABLED"] = "true";
process.env["GUEST_PORTAL_ENABLED"] = "true";
process.env["SECURITY_STRICT"] = "off";
process.env["PUBLIC_URL"] = "https://portal.example";

const { mintGuestToken } = await import("../lib/magic-link");
const { default: app } = await import("../app");
const { updateSettings } = await import("../lib/settings");

let server: ReturnType<typeof app.listen>;
let base = "";
before(async () => {
  server = app.listen(0);
  await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  updateSettings({ capabilityStates: { mcp: { state: "public" } } }); // the admin has turned MCP on
});
after(() => { server?.close(); });

test("a guest session is refused at POST /api/mcp, for listing and for calling tools", async () => {
  const token = mintGuestToken("client@x.io", { projectId: "proj-001", tier: "read" }, Date.now());
  const v = await fetch(`${base}/api/auth/magic/verify?token=${encodeURIComponent(token)}&returnTo=/portal`, { redirect: "manual" });
  const guest = v.headers.getSetCookie().map((c) => c.split(";")[0]!).find((c) => c.startsWith("omni_session="));
  assert.ok(guest, "the guest link signs in");
  const me = await (await fetch(`${base}/api/auth/me`, { headers: { cookie: guest } })).json() as { role?: string };
  assert.equal(me.role, "guest");

  const rpc = async (body: unknown) => {
    const r = await fetch(`${base}/api/mcp`, { method: "POST", headers: { cookie: guest, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() as { error?: { code?: number }; result?: unknown } };
  };
  for (const body of [
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "omniproject_list_issues", arguments: { projectId: "proj-001" } } },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "omniproject_list_issues", arguments: { projectId: "proj-002" } } },
  ]) {
    const r = await rpc(body);
    assert.equal(r.status, 403);
    assert.equal(r.body.error?.code, -32003);
    assert.equal(r.body.result, undefined);
  }
});
