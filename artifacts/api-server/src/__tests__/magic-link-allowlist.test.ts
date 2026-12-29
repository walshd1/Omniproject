/**
 * Security audit AUTHN-7 — magic-link sign-in admitted any mailbox at the default role. With
 * MAGIC_LINK_ALLOWED set, a mailbox off the list is sent nothing (and told nothing), and a link minted for
 * one is refused at verify.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "magic-allow-"));
process.env["OMNI_CONFIG_DIR"] = DIR;
process.env["SESSION_SECRET"] ??= "integration-harness-secret-for-tests-only";
process.env["CSRF_DISABLED"] = "true";
process.env["MAGIC_LINK_ENABLED"] = "true";
process.env["MAGIC_LINK_ALLOWED"] = "example.org";
process.env["NODE_ENV"] = "development";
process.env["PUBLIC_URL"] = "http://localhost:3000"; // the link is built from it once a real sign-in method is on
process.env["OMNI_DEV_MODE_ACK_INSECURE"] = "1"; // dev mode beside a real sign-in method is refused without this
process.env["OMNI_DEV_MODE"] = "1"; // dev mode returns the link in the response, so no mail relay is needed

const { startHarness } = await import("./_harness");
const { mintMagicToken } = await import("../lib/magic-link");
let h: Awaited<ReturnType<typeof startHarness>>;
before(async () => { h = await startHarness(); });
after(() => { h?.close(); fs.rmSync(DIR, { recursive: true, force: true }); });

const request = async (email: string) => {
  const r = await h.req("/auth/magic/request", { method: "POST", body: { email } });
  return { status: r.status, body: (await r.json()) as { ok?: boolean; devLink?: string } };
};

test("a listed mailbox is sent a link; an unlisted one gets the same answer and no link", async () => {
  const listed = await request("ada@example.org");
  assert.equal(listed.status, 200);
  assert.ok(listed.body.devLink, "a link was minted for the listed mailbox");
  const outsider = await request("mallory@attacker.test");
  assert.equal(outsider.status, 200, "same status: the reply does not reveal the list");
  assert.equal(outsider.body.ok, true);
  assert.equal(outsider.body.devLink, undefined, "no link was minted");
});

test("a link minted for a mailbox that is not on the list is refused at verify; a listed one signs in", async () => {
  const stale = mintMagicToken("mallory@attacker.test", Date.now()); // e.g. minted before the list was set
  const refused = await fetch(`${h.base}/api/auth/magic/verify?token=${encodeURIComponent(stale)}`, { redirect: "manual" });
  assert.equal(refused.status, 403);
  assert.equal(refused.headers.getSetCookie().some((c) => c.startsWith("omni_session=")), false);
  const good = mintMagicToken("ada@example.org", Date.now());
  const ok = await fetch(`${h.base}/api/auth/magic/verify?token=${encodeURIComponent(good)}`, { redirect: "manual" });
  assert.equal(ok.status, 302);
  assert.equal(ok.headers.getSetCookie().some((c) => c.startsWith("omni_session=")), true);
});

test("with no list nobody is admitted; `*` is open sign-up, asked for by name", async () => {
  const saved = process.env["MAGIC_LINK_ALLOWED"];
  try {
    delete process.env["MAGIC_LINK_ALLOWED"];
    const none = await request("ada@example.org");
    assert.equal(none.status, 200, "same answer as ever: the reply says nothing about the list");
    assert.equal(none.body.devLink, undefined, "no list ⇒ no link, even for a mailbox that used to be listed");
    const minted = mintMagicToken("ada@example.org", Date.now());
    const refused = await fetch(`${h.base}/api/auth/magic/verify?token=${encodeURIComponent(minted)}`, { redirect: "manual" });
    assert.equal(refused.status, 403);

    process.env["MAGIC_LINK_ALLOWED"] = "*";
    const anyone = await request("stranger@elsewhere.test");
    assert.ok(anyone.body.devLink, "`*` admits any mailbox");
  } finally {
    if (saved === undefined) delete process.env["MAGIC_LINK_ALLOWED"]; else process.env["MAGIC_LINK_ALLOWED"] = saved;
  }
});
