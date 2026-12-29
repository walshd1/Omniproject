import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { sealAuditEvent, verifyAuditChain, auditAnchor, verifyAuditAnchor, auditKeyBoundaries, exportAuditChain, importAuditChain, __resetAuditChain, type SealedAuditEvent } from "./audit-chain";
import { chainLinkHash } from "./hmac-chain";
import { canonical } from "./provenance";
import { derivedKey, revokeKey, restoreKeys, currentVersion, isActive, __resetKeyRegistry } from "./key-registry";
import type { AuditEvent } from "./audit";

/**
 * Tamper-evident audit chain: hash-chained + keyed, so removing/reordering/altering any
 * event is detectable.
 */
afterEach(() => { __resetAuditChain(); __resetKeyRegistry(); });

const ev = (action: string): AuditEvent => ({ ts: "2026-06-28T00:00:00Z", category: "admin", action, write: true });

test("a freshly sealed run verifies and advances seq + links each event", () => {
  const a = sealAuditEvent(ev("a"));
  const b = sealAuditEvent(ev("b"));
  const c = sealAuditEvent(ev("c"));
  assert.deepEqual([a.seal.seq, b.seal.seq, c.seal.seq], [1, 2, 3]);
  assert.equal(b.seal.prevHash, a.seal.hash); // chained
  assert.equal(c.seal.prevHash, b.seal.hash);
  assert.deepEqual(verifyAuditChain([a, b, c]), { ok: true, count: 3, brokenAt: null });
});

test("the anchor tracks the tip", () => {
  sealAuditEvent(ev("a"));
  const b = sealAuditEvent(ev("b"));
  const anchor = auditAnchor();
  assert.equal(anchor.seq, 2);
  assert.equal(anchor.lastHash, b.seal.hash);
});

test("without Ed25519 signing configured the anchor is unsigned and verify is false", () => {
  sealAuditEvent(ev("a"));
  const anchor = auditAnchor();
  assert.equal(anchor.signature, undefined);
  assert.equal(anchor.signatureAlgorithm, undefined);
  // An unsigned anchor can't be attributed to the gateway — verify must refuse it.
  assert.equal(verifyAuditAnchor(anchor, "-----BEGIN PUBLIC KEY-----\nx\n-----END PUBLIC KEY-----"), false);
});

test("altering an event's content is detected (hash mismatch)", () => {
  const a = sealAuditEvent(ev("a"));
  const b = sealAuditEvent(ev("b"));
  const tampered: SealedAuditEvent = { ...b, action: "b-altered" }; // same seal, changed body
  const v = verifyAuditChain([a, tampered]);
  assert.equal(v.ok, false);
  assert.equal(v.brokenAt, 1);
  assert.match(v.reason!, /altered/);
});

test("removing a middle event is detected (prevHash mismatch)", () => {
  const a = sealAuditEvent(ev("a"));
  sealAuditEvent(ev("b")); // dropped from the slice
  const c = sealAuditEvent(ev("c"));
  const v = verifyAuditChain([a, c]);
  assert.equal(v.ok, false);
  assert.equal(v.brokenAt, 1);
  assert.match(v.reason!, /seq|removed|reordered/); // gap detected (seq jump or prevHash break)
});

test("reordering events is detected", () => {
  const a = sealAuditEvent(ev("a"));
  const b = sealAuditEvent(ev("b"));
  const v = verifyAuditChain([b, a]);
  assert.equal(v.ok, false);
});

test("a slice can be verified from a known anchor (expectedFirstPrev)", () => {
  sealAuditEvent(ev("a"));
  const anchorAfterA = auditAnchor().lastHash;
  const b = sealAuditEvent(ev("b"));
  const c = sealAuditEvent(ev("c"));
  assert.deepEqual(verifyAuditChain([b, c], anchorAfterA), { ok: true, count: 2, brokenAt: null });
  // Wrong anchor → fails at the first link.
  assert.equal(verifyAuditChain([b, c], "deadbeef").ok, false);
});

// ── Security audit AUDITKEY-1: a retired audit key is useless to whoever holds a leaked copy ─────────
test("AUDITKEY-1: a link sealed under an older key version than the one before it is refused", () => {
  __resetAuditChain();
  __resetKeyRegistry();
  const a = sealAuditEvent(ev("a"));
  revokeKey("audit", { by: "admin", reason: "leak" }); // v1 retired, v2 current
  const b = sealAuditEvent(ev("b"));
  assert.equal(b.seal.kv, 2);
  assert.deepEqual(verifyAuditChain([a, b]), { ok: true, count: 2, brokenAt: null });

  // The holder of the leaked v1 key appends a link after the real tip. Its MAC is right; its key is retired.
  const forgedBare = ev("forged");
  const forged: SealedAuditEvent = { ...forgedBare, seal: { seq: 3, prevHash: b.seal.hash, hash: chainLinkHash(derivedKey("audit", 1), 3, b.seal.hash, canonical(forgedBare)), kv: 1 } };
  const verdict = verifyAuditChain([a, b, forged]);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.brokenAt, 2);
  assert.match(verdict.reason ?? "", /backwards/);
});

test("AUDITKEY-1: a slice made only of links forged under the retired key is refused by the recorded boundary", () => {
  __resetAuditChain();
  __resetKeyRegistry();
  sealAuditEvent(ev("a"));
  revokeKey("audit", { by: "admin", reason: "leak" });
  const b = sealAuditEvent(ev("b")); // seq 2 — the first link under v2
  assert.deepEqual(auditKeyBoundaries(), { "2": 2 });

  const bare = ev("forged");
  const forged: SealedAuditEvent = { ...bare, seal: { seq: 3, prevHash: b.seal.hash, hash: chainLinkHash(derivedKey("audit", 1), 3, b.seal.hash, canonical(bare)), kv: 1 } };
  // On its own there is no earlier link to compare versions with — the boundary is what catches it.
  const verdict = verifyAuditChain([forged], b.seal.hash);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason ?? "", /already been retired/);
  // Without the deployment's record (an offline check with no boundaries) it would have verified.
  assert.equal(verifyAuditChain([forged], b.seal.hash, {}).ok, true);
});

test("AUDITKEY-1: the chain head carries the key version, so a restart cannot go back to a retired key", () => {
  __resetAuditChain();
  __resetKeyRegistry();
  sealAuditEvent(ev("a"));
  revokeKey("audit", { by: "admin", reason: "leak" });
  sealAuditEvent(ev("b"));
  const backup = exportAuditChain();
  assert.equal(backup.kv, 2);

  // A restart that lost the key registry (no SECURITY_STATE_FILE) but kept the chain.
  __resetAuditChain();
  __resetKeyRegistry();
  assert.equal(currentVersion("audit"), 1);
  assert.deepEqual(importAuditChain(backup), { applied: true });
  assert.equal(currentVersion("audit"), 2);
  assert.equal(isActive("audit", 1), false);
  assert.equal(sealAuditEvent(ev("c")).seal.kv, 2);
  assert.deepEqual(auditKeyBoundaries(), { "2": 2 });
});

test("AUDITKEY-1: a stale key registry restored over a newer chain cannot pull the sealing key back", () => {
  __resetAuditChain();
  __resetKeyRegistry();
  sealAuditEvent(ev("a"));
  revokeKey("audit", { by: "admin", reason: "leak" });
  const b = sealAuditEvent(ev("b"));
  // An older security-state snapshot (taken before the revocation) is applied over the live registry.
  restoreKeys({ keys: { audit: { version: 1, revoked: [], rotatedAt: null, lastActor: null, lastReason: null } }, userRevokedAt: {} });
  assert.equal(currentVersion("audit"), 1);
  const c = sealAuditEvent(ev("c"));
  assert.equal(c.seal.kv, 2, "the head's version wins");
  assert.deepEqual(verifyAuditChain([b, c], b.seal.prevHash), { ok: true, count: 2, brokenAt: null });
});
