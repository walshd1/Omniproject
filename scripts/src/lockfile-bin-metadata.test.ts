import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { REPO_ROOT } from "./lib/repo-root";

// pnpm's frozen-lockfile installer relies on hasBin to link package executables.
// A regenerated lockfile once removed every hasBin flag while install still passed,
// breaking the build, tests, lint and Docker image (PR #1143).
test("lockfile retains executable metadata for CI and build tooling", () => {
  const lock = parse(fs.readFileSync(path.join(REPO_ROOT, "pnpm-lock.yaml"), "utf8")) as {
    packages: Record<string, { hasBin?: boolean }>;
  };
  const required = [
    "@playwright/test", "typescript", "vite", "vitest", "eslint",
    "c8", "tsx", "esbuild", "prettier", "orval",
  ];
  for (const name of required) {
    const matches = Object.entries(lock.packages).filter(([key]) => key.startsWith(name + "@"));
    assert.ok(matches.length > 0, `missing lockfile package: ${name}`);
    for (const [key, metadata] of matches) {
      assert.equal(metadata.hasBin, true, `${key} must retain hasBin: true for frozen installs`);
    }
  }
});
