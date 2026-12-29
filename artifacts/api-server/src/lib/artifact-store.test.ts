import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env["SESSION_SECRET"] = "test-session-secret-do-not-use-in-prod"; // lets sealConfig derive a key

let dir: string;
let store: typeof import("./artifact-store");

interface Board { id: string; name: string }

before(async () => { store = await import("./artifact-store"); });
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "artifact-store-"));
  process.env["OMNI_CONFIG_DIR"] = dir;
});
after(() => { delete process.env["OMNI_CONFIG_DIR"]; });

test("put → get → list → delete round-trips within a scope", () => {
  const scope = { kind: "org" as const };
  store.putArtifact<Board>("whiteboard", scope, { id: "a", name: "Alpha" });
  store.putArtifact<Board>("whiteboard", scope, { id: "b", name: "Beta" });
  assert.equal(store.getArtifact<Board>("whiteboard", scope, "a")?.name, "Alpha");
  assert.deepEqual(store.listArtifacts<Board>("whiteboard", scope).map((x) => x.id).sort(), ["a", "b"]);
  // Upsert replaces in place.
  store.putArtifact<Board>("whiteboard", scope, { id: "a", name: "Alpha2" });
  assert.equal(store.getArtifact<Board>("whiteboard", scope, "a")?.name, "Alpha2");
  assert.equal(store.deleteArtifact("whiteboard", scope, "a"), true);
  assert.equal(store.getArtifact<Board>("whiteboard", scope, "a"), null);
  assert.equal(store.deleteArtifact("whiteboard", scope, "a"), false); // already gone
});

test("scopes are isolated: two users never see each other's area", () => {
  store.putArtifact<Board>("whiteboard", { kind: "user", sub: "alice" }, { id: "x", name: "Alice private" });
  store.putArtifact<Board>("whiteboard", { kind: "user", sub: "bob" }, { id: "y", name: "Bob private" });
  assert.deepEqual(store.listArtifacts<Board>("whiteboard", { kind: "user", sub: "alice" }).map((b) => b.id), ["x"]);
  assert.deepEqual(store.listArtifacts<Board>("whiteboard", { kind: "user", sub: "bob" }).map((b) => b.id), ["y"]);
  // project scope is separate again
  store.putArtifact<Board>("whiteboard", { kind: "project", projectId: "proj-001" }, { id: "p", name: "Proj" });
  assert.deepEqual(store.listArtifacts<Board>("whiteboard", { kind: "project", projectId: "proj-001" }).map((b) => b.id), ["p"]);
  assert.deepEqual(store.listArtifacts<Board>("whiteboard", { kind: "org" }), []);
});

test("collections are SEALED at rest (not plaintext on disk)", () => {
  store.putArtifact<Board>("whiteboard", { kind: "org" }, { id: "s", name: "Secret name" });
  const file = path.join(dir, "artifacts", "whiteboard", "org.json");
  const onDisk = fs.readFileSync(file, "utf8");
  assert.ok(!onDisk.includes("Secret name"), "the plaintext name must not appear on disk");
  assert.match(onDisk, /^c[12]\./, "the file is an AES-256-GCM sealed config token");
});

test("the store is disabled (empty, no throw) when no OMNI_CONFIG_DIR is set", () => {
  delete process.env["OMNI_CONFIG_DIR"];
  assert.equal(store.artifactStoreEnabled(), false);
  assert.deepEqual(store.listArtifacts<Board>("whiteboard", { kind: "org" }), []);
  store.putArtifact<Board>("whiteboard", { kind: "org" }, { id: "z", name: "N" }); // no-op, no throw
  assert.equal(store.getArtifact<Board>("whiteboard", { kind: "org" }, "z"), null);
});

test("F5: ids that differ only in a special character never share a file", () => {
  const victim = { kind: "user" as const, sub: "jo_smith@corp.io" };
  const lookalike = { kind: "user" as const, sub: "jo+smith@corp.io" };
  store.putArtifact<Board>("whiteboard", victim, { id: "v", name: "Victim private" });
  assert.deepEqual(store.listArtifacts<Board>("whiteboard", lookalike), [], "the look-alike account sees nothing");
  store.putArtifact<Board>("whiteboard", lookalike, { id: "l", name: "Lookalike" });
  assert.deepEqual(store.listArtifacts<Board>("whiteboard", victim).map((b) => b.id), ["v"], "and cannot overwrite it");
  // Same for projects, and for two ids that are BOTH altered.
  store.putArtifact<Board>("whiteboard", { kind: "project", projectId: "a/b" }, { id: "1", name: "slash" });
  store.putArtifact<Board>("whiteboard", { kind: "project", projectId: "a:b" }, { id: "2", name: "colon" });
  assert.deepEqual(store.listArtifacts<Board>("whiteboard", { kind: "project", projectId: "a_b" }), []);
  assert.deepEqual(store.listArtifacts<Board>("whiteboard", { kind: "project", projectId: "a/b" }).map((b) => b.id), ["1"]);
  assert.deepEqual(store.listArtifacts<Board>("whiteboard", { kind: "project", projectId: "a:b" }).map((b) => b.id), ["2"]);
  // An id made of filename-safe characters keeps its plain name (no file moves on upgrade).
  const names = fs.readdirSync(path.join(dir, "artifacts", "whiteboard")).sort();
  assert.ok(names.includes("user-jo_smith@corp.io.json"));
  assert.equal(names.filter((n) => n.includes("~")).length, 3);
  // A very long id is not truncated into its neighbour's file either.
  const long = "x".repeat(260);
  store.putArtifact<Board>("whiteboard", { kind: "user", sub: long + "A" }, { id: "la", name: "A" });
  assert.deepEqual(store.listArtifacts<Board>("whiteboard", { kind: "user", sub: long + "B" }), []);
});

test("F5: a portfolio sweep recovers the REAL scope of a hashed-name collection and can write back to it", () => {
  const scope = { kind: "user" as const, sub: "auth0|64f0c0ffee" };
  store.putArtifact<Board>("whiteboard", scope, { id: "a", name: "A" });
  store.putArtifact<Board>("whiteboard", { kind: "user", sub: "plain" }, { id: "p", name: "P" });
  const all = store.listAllArtifactCollections<Board>("whiteboard");
  assert.deepEqual(all.map((c) => c.scope).sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))), [{ kind: "user", sub: "auth0|64f0c0ffee" }, { kind: "user", sub: "plain" }]);
  const found = all.find((c) => c.scope.kind === "user" && c.scope.sub === scope.sub)!;
  store.putArtifact<Board>("whiteboard", found.scope, { id: "a", name: "A2" });
  assert.equal(store.getArtifact<Board>("whiteboard", scope, "a")?.name, "A2");
  // A hashed-name file moved under another name is not accepted as that other scope's collection.
  const typeDir = path.join(dir, "artifacts", "whiteboard");
  const hashed = fs.readdirSync(typeDir).find((n) => n.includes("~"))!;
  fs.copyFileSync(path.join(typeDir, hashed), path.join(typeDir, "user-someone~0123456789abcdef.json"));
  assert.equal(store.listAllArtifactCollections<Board>("whiteboard").length, 2);
});
