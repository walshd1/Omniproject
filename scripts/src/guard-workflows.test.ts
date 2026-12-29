import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { REPO_ROOT } from "./lib/repo-root";

/**
 * CI supply-chain invariants for `.github/workflows/*` (audit CI-1 / CI-2 / CI-3). These workflows hold
 * the registry push and the signing identity; three things must stay true of every one of them:
 *
 *   CI-1  every third-party action is pinned to a full commit SHA — a tag (`@v4`) can be moved by
 *         whoever controls the action's repository, and the moved code runs with our token;
 *   CI-2  every binary a job downloads is checked against a digest COMMITTED HERE — a checksum file
 *         fetched from the same release is replaced along with the asset it vouches for;
 *   CI-3  nothing a contributor or dispatcher can name (branch, tag, PR title, workflow input) is
 *         spliced into a shell script — it travels as an env var, i.e. as data.
 */
const DIR = path.join(REPO_ROOT, ".github/workflows");
const files = fs.readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f)).sort();

interface Step { name?: string; uses?: string; run?: string; env?: Record<string, unknown>; with?: Record<string, unknown> }
interface Workflow { jobs?: Record<string, { steps?: Step[]; uses?: string; container?: string | { image?: string }; services?: Record<string, { image?: string }> }> }
/** Every image a job runs IN or BESIDE (`container:` / `services:`), with where it is declared. */
const jobImages = files.flatMap((file) => {
  const wf = parse(fs.readFileSync(path.join(DIR, file), "utf8")) as Workflow;
  return Object.entries(wf.jobs ?? {}).flatMap(([job, j]) => [
    ...(j.container ? [{ at: `${file} › ${job} › container`, image: typeof j.container === "string" ? j.container : j.container.image ?? "" }] : []),
    ...Object.entries(j.services ?? {}).map(([name, svc]) => ({ at: `${file} › ${job} › services.${name}`, image: svc.image ?? "" })),
  ]);
});
const steps = files.flatMap((file) => {
  const wf = parse(fs.readFileSync(path.join(DIR, file), "utf8")) as Workflow;
  return Object.entries(wf.jobs ?? {}).flatMap(([job, j]) => (j.steps ?? []).map((step) => ({ file, job, step })));
});
const where = (s: { file: string; job: string; step: Step }) => `${s.file} › ${s.job} › ${s.step.name ?? s.step.uses ?? "(unnamed step)"}`;

test("the guard actually sees the workflows", () => {
  assert.ok(files.includes("ci.yml") && files.includes("release.yml"));
  assert.ok(steps.length > 50, `parsed ${steps.length} steps`);
});

test("CI-1: every action is pinned to a 40-hex commit SHA (local actions and docker digests aside)", () => {
  const unpinned = steps
    .filter((s) => typeof s.step.uses === "string")
    .filter((s) => !s.step.uses!.startsWith("./") && !/^docker:\/\/.+@sha256:[0-9a-f]{64}$/.test(s.step.uses!))
    .filter((s) => !/@[0-9a-f]{40}$/.test(s.step.uses!))
    .map((s) => `${where(s)} → ${s.step.uses}`);
  assert.deepEqual(unpinned, [], "pin these to a full commit SHA (keep the version as a trailing comment)");
});

test("CI-1: a pinned action carries its version as a comment, so a reviewer can read what the SHA is", () => {
  for (const file of files) {
    const lines = fs.readFileSync(path.join(DIR, file), "utf8").split("\n");
    const bare = lines.filter((l) => /uses:\s*[^.\s][^\s]*@[0-9a-f]{40}\s*$/.test(l));
    assert.deepEqual(bare, [], `${file}: add a "# vX.Y.Z" comment after the SHA`);
  }
});

test("CI-2: every *_SHA256 a step declares is a real 64-hex digest — never empty", () => {
  const pins = steps.flatMap((s) => Object.entries(s.step.env ?? {}).filter(([k]) => /_SHA256$/.test(k)).map(([k, v]) => ({ at: `${where(s)} [${k}]`, v: String(v ?? "") })));
  assert.ok(pins.length >= 3, `expected the trivy / gitleaks / kubeconform pins, found ${pins.length}`);
  for (const p of pins) assert.match(p.v, /^[0-9a-f]{64}$/, `${p.at} must be a committed sha256 digest`);
});

test("CI-2: a step that downloads a release asset with fetch-verified passes it a pinned digest", () => {
  const fetchers = steps.filter((s) => (s.step.run ?? "").includes("fetch-verified.sh"));
  assert.ok(fetchers.length >= 3);
  for (const s of fetchers) {
    assert.match(s.step.run!, /--sha256 "\$[A-Z0-9_]+_SHA256"/, `${where(s)} must pass --sha256 from a pinned env digest`);
  }
});

test("CI-3: no caller-controlled value is interpolated into a run: script", () => {
  // Everything here can be chosen by someone other than a maintainer editing the workflow file.
  const tainted = /\$\{\{[^}]*\b(github\.(head_ref|ref_name|ref|base_ref|actor|triggering_actor|event\.[\w.]+)|inputs\.[\w-]+)\b[^}]*\}\}/g;
  const hits = steps.flatMap((s) => [...(s.step.run ?? "").matchAll(tainted)].map((m) => `${where(s)} → ${m[0]}`));
  assert.deepEqual(hits, [], "move the value into the step's env: and reference it as \"$NAME\"");
});

test("CI-3: the values moved into env are quoted where the shell uses them", () => {
  for (const s of steps) {
    const names = Object.entries(s.step.env ?? {}).filter(([, v]) => /\$\{\{\s*(github\.(head_ref|ref_name)|inputs\.)/.test(String(v))).map(([k]) => k);
    for (const name of names) {
      const run = s.step.run ?? "";
      // Every use must sit inside double quotes: an odd number of `"` precedes it — counted from the
      // innermost `$(` it sits in, since a command substitution opens a fresh quoting context.
      for (const line of run.split("\n")) {
        for (const m of line.matchAll(new RegExp(`\\$\\{?${name}\\b`, "g"))) {
          const before = line.slice(0, m.index);
          const quotesBefore = (before.slice(before.lastIndexOf("$(") + 1).match(/"/g) ?? []).length;
          assert.equal(quotesBefore % 2, 1, `${where(s)}: $${name} is used unquoted in: ${line.trim()}`);
        }
      }
    }
  }
});

test("CI-4: a job container or service image is pinned by digest, not only by tag", () => {
  assert.ok(jobImages.length >= 1, "the guard sees at least the taint-scan container");
  const loose = jobImages.filter((i) => !/@sha256:[0-9a-f]{64}$/.test(i.image)).map((i) => `${i.at} → ${i.image}`);
  assert.deepEqual(loose, [], "append @sha256:<digest> (keep the tag for readability)");
});

test("CI-4: an off-lockfile npm install names exact versions and runs no install scripts", () => {
  // `npm ci` installs from a committed lockfile and is fine. `npm i <pkg>` / `npm install <pkg>` resolves
  // at run time: a range or a bare name runs whatever was published last, with the job's permissions.
  const installs = steps.flatMap((s) => [...(s.step.run ?? "").matchAll(/\bnpm (?:i|install)\b([^\n&|;)]*)/g)].map((m) => ({ s, args: m[1]!.trim().split(/\s+/).filter(Boolean) })));
  assert.ok(installs.length >= 2, "the guard sees the throwaway installs");
  for (const { s, args } of installs) {
    const pkgs = args.filter((a) => !a.startsWith("-") && !a.startsWith(">") && !/^\d?>/.test(a));
    if (pkgs.length === 0) continue; // a lockfile install of the current directory
    assert.ok(args.includes("--ignore-scripts"), `${where(s)}: add --ignore-scripts`);
    for (const p of pkgs) assert.match(p, /^(@[\w.-]+\/)?[\w.-]+@\d+\.\d+\.\d+$/, `${where(s)}: pin ${p} to an exact version`);
  }
});

test("CI-4: pnpm is one exact version on every branch — in every workflow and in the Dockerfile", () => {
  // pnpm runs with the repository checked out and decides what is installed. `latest`, a range, or an
  // expression that picks a version by branch is code nobody reviewed, running in CI the day it ships.
  const setups = steps.filter((s) => typeof s.step.uses === "string" && s.step.uses.startsWith("pnpm/action-setup@"));
  assert.ok(setups.length >= 10, `the guard sees the pnpm installs (${setups.length})`);
  const versions = new Set<string>();
  for (const s of setups) {
    const version = String(s.step.with?.["version"] ?? "");
    assert.match(version, /^\d+\.\d+\.\d+$/, `${where(s)}: pin pnpm to an exact version (found "${version}")`);
    versions.add(version);
  }
  const dockerfile = fs.readFileSync(path.join(REPO_ROOT, "Dockerfile"), "utf8");
  const shipped = [...dockerfile.matchAll(/npm install -g pnpm@(\S+)/g)].map((m) => m[1]!);
  assert.ok(shipped.length >= 1, "the Dockerfile installs pnpm by version");
  for (const v of shipped) versions.add(v);
  assert.equal(versions.size, 1, `one pnpm version everywhere, found: ${[...versions].join(", ")}`);
});
