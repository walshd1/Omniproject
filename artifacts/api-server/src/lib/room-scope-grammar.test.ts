import { test } from "node:test";
import assert from "node:assert/strict";
import { isWellFormedRoomId } from "./room-scope";
import { addComment, listComments, getComment, deleteComment } from "./comments";
import { addAttachment, listAttachments, getAttachment } from "./attachments-meta";

/**
 * Security audit F1 — room ids are concatenated into store keys and listed by prefix, so a truncated id
 * (`issue`, `doc`, `issue:<projectId>`) used to read every room of that kind, across projects.
 */

test("a room of a structured kind must have its full shape", () => {
  for (const ok of ["issue:p1:i1", "project:p1", "doc:user~u~d1", "doc:project~p1~d1", "board:b1", "sidecar-client", "lobby", "team:alpha"]) {
    assert.equal(isWellFormedRoomId(ok), true, ok);
  }
  for (const bad of ["issue", "doc", "board", "project", "issue:", "issue:p1", "issue:p1:", "issue::i1", "issue:p1:i1:extra", "project:p1:x", "doc:", "doc:a:b", "team:", ":x", "", " issue:p1:i1"]) {
    assert.equal(isWellFormedRoomId(bad), false, JSON.stringify(bad));
  }
});

const author = { sub: "u1", label: "U" };

test("listing a prefix of a room id returns nothing from the real rooms", async () => {
  const a = await addComment("issue:p-secret:i1", author, "confidential", Date.now());
  await addComment("issue:p-other:i9", author, "also confidential", Date.now());
  assert.equal((await listComments("issue:p-secret:i1")).length, 1);
  for (const prefix of ["issue", "issue:p-secret", "issue:p-other"]) {
    assert.deepEqual(await listComments(prefix), [], `listComments(${prefix})`);
  }
  // A crafted comment id cannot reach across rooms either.
  assert.equal(await getComment("issue", `p-secret:i1:${a.id}`), null);
  assert.equal(await deleteComment("issue:p-secret", `i1:${a.id}`), null);
  assert.equal((await listComments("issue:p-secret:i1")).length, 1, "still there");
});

test("attachments: the same for pointers and download lookups", async () => {
  const input = { filename: "plan.pdf", contentType: "application/pdf", size: 10, sha256: "a".repeat(64), storageKey: "b".repeat(32) };
  const att = await addAttachment("doc:project~p-secret~d1", input, author, Date.now());
  assert.equal((await listAttachments("doc:project~p-secret~d1")).length, 1);
  assert.deepEqual(await listAttachments("doc"), []);
  assert.equal(await getAttachment("doc", `project~p-secret~d1:${att.id}`), null);
  assert.ok(await getAttachment("doc:project~p-secret~d1", att.id));
});
