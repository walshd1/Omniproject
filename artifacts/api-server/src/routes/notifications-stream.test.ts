import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { Request } from "express";
import { streamSessionGuard, streamEndReason } from "../lib/stream-session";
import type { SseStream } from "../lib/sse";
import { createUser, __resetScim } from "../lib/scim";
import { getSession } from "./auth";
import { issueSequence, noteSession, revokeSession, sessionPublicId, __resetSessionRegistry } from "../lib/session-registry";
import { revokeUserSessions, userSessionsRevokedAt, __resetKeyRegistry } from "../lib/key-registry";

/**
 * The keepAlive onTick doubles as a live-revocation check: a stream whose session has ended, or whose
 * principal is deprovisioned mid-connection, is torn down at once rather than outliving it until the
 * client reconnects. (The ping + the once-guarded unsubscribe-on-close are the shared keepAlive helper's
 * job — covered in lib/sse.test.ts; here we test the guard.)
 */
afterEach(() => {
  delete process.env["SCIM_TOKEN"];
  __resetScim();
  __resetSessionRegistry();
  __resetKeyRegistry();
});

/** A session-bearing request (legacy plaintext cookie path is accepted by readSession). */
function reqWithSession(session: object): Request {
  return { signedCookies: { omni_session: JSON.stringify(session) }, headers: {}, get: () => undefined } as unknown as Request;
}

/** A fake SseStream that records the events the guard emits. */
function fakeStream(): { stream: SseStream; sent: { event: string; data: unknown }[] } {
  const sent: { event: string; data: unknown }[] = [];
  const stream = { send: (event: string, data: unknown) => sent.push({ event, data }), comment: () => {}, close: () => {} };
  return { stream, sent };
}

test("a still-active principal is not revoked and emits nothing (keepAlive writes the ping)", () => {
  const { stream, sent } = fakeStream();
  const tick = streamSessionGuard(reqWithSession({ sub: "u1", email: "live@x.io", accessToken: "t" }), stream);
  assert.equal(tick(), false);
  assert.equal(sent.length, 0);
});

test("a deprovisioned principal is revoked with a `revoked` event", () => {
  process.env["SCIM_TOKEN"] = "scim-secret-strong-012345";
  const { stream, sent } = fakeStream();
  const tick = streamSessionGuard(reqWithSession({ sub: "u9", email: "gone@x.io", accessToken: "t" }), stream);
  assert.equal(tick(), false, "still active when the stream opens");
  createUser({ userName: "gone@x.io", active: false });
  assert.equal(tick(), true);
  assert.deepEqual(sent, [{ event: "revoked", data: { reason: "deprovisioned" } }]);
});

test("a SCIM-known but still-active principal is not revoked", () => {
  process.env["SCIM_TOKEN"] = "scim-secret-strong-012345";
  createUser({ userName: "ok@x.io", active: true });
  const { stream, sent } = fakeStream();
  assert.equal(streamSessionGuard(reqWithSession({ sub: "u2", email: "ok@x.io", accessToken: "t" }), stream)(), false);
  assert.equal(sent.length, 0);
});

test("an unauthenticated stream (no session) is never treated as ended", () => {
  process.env["SCIM_TOKEN"] = "scim-secret-strong-012345";
  const { stream } = fakeStream();
  assert.equal(streamSessionGuard({ signedCookies: {}, headers: {}, get: () => undefined } as unknown as Request, stream)(), false);
  assert.equal(streamEndReason(null, null), null);
});

// ── Security audit AUTHN-6 ──────────────────────────────────────────────────────────────────────

test("AUTHN-6: a stream ends when its session signs out", () => {
  const session = { sub: "u3", email: "u3@x.io", accessToken: "t", salt: "salt-u3-aaaaaaaaaaaaaaaa", iat: Date.now(), seq: 1 };
  const { stream, sent } = fakeStream();
  const tick = streamSessionGuard(reqWithSession(session), stream);
  assert.equal(tick(), false);
  noteSession("u3", session.salt, Date.now(), {});
  assert.equal(revokeSession("u3", sessionPublicId(session.salt)), true); // what POST /auth/logout does
  assert.equal(tick(), true);
  assert.deepEqual(sent, [{ event: "revoked", data: { reason: "signed-out" } }]);
});

test("AUTHN-6: a stream ends when every session of its user is revoked, or the session passes its absolute lifetime", () => {
  const session = { sub: "u4", email: "u4@x.io", accessToken: "t", salt: "salt-u4-aaaaaaaaaaaaaaaa", iat: Date.now() - 1000, seq: 1 };
  const a = fakeStream();
  const tick = streamSessionGuard(reqWithSession(session), a.stream);
  assert.equal(tick(), false);
  revokeUserSessions("u4");
  assert.equal(tick(), true);
  assert.equal(streamEndReason(session as never, session as never, Date.now() + 400 * 24 * 3600_000), "signed-out", "long past any absolute lifetime");
});

test("AUTHN-6: the tick never puts the connect-time cookie back through the reader — an active user is not signed out everywhere", () => {
  const salt = "salt-u5-aaaaaaaaaaaaaaaa";
  const first = issueSequence(salt, Date.now());
  const connectTime = { sub: "u5", email: "u5@x.io", accessToken: "t", salt, iat: Date.now(), seq: first };
  const req = reqWithSession(connectTime);
  const { stream, sent } = fakeStream();
  const tick = streamSessionGuard(req, stream);
  // The browser keeps working: its cookie is re-sealed many times, far past the replay grace.
  for (let i = 0; i < 40; i++) issueSequence(salt, Date.now());
  for (let i = 0; i < 5; i++) assert.equal(tick(), false, "the stream stays up");
  assert.equal(sent.length, 0);
  assert.equal(userSessionsRevokedAt("u5"), 0, "and the user's sessions were not revoked");
  // The control: presenting that stale cookie as a REQUEST is a replay, and is still caught.
  assert.equal(getSession(req), null);
  assert.ok(userSessionsRevokedAt("u5") > 0, "a real replay still burns the session family");
});
