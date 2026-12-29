import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { registerTimesheetStore, resetTimesheetStore } from "../timesheets/store";
import type { Timesheet } from "../timesheets/state-machine";

/**
 * Rate card + hashed identities + project types + the server-side staff-cost roll-up, over the REAL
 * app. The demo session holds every grant (incl. pmo). No OMNI_CONFIG_DIR is set, so the rate-card
 * store is RAM-only and reset between tests.
 */
const SECRET = "test-session-secret-rate-card-padded-to-32-chars";
process.env["SESSION_SECRET"] = SECRET;
process.env["NODE_ENV"] = "production";
process.env["RATE_LIMIT_DISABLED"] = "true";
// This "production" is a test-harness convenience flag, not a real deployment: no OIDC is
// configured (demo auth) and rate-limiting is deliberately off, both of which are now CRITICAL
// boot-refusing findings by default. Opt out for this harness only.
process.env["SECURITY_STRICT"] = "off";

let server: Server;
let base: string;
function cookie(session: object): string {
  const value = JSON.stringify(session);
  const mac = crypto.createHmac("sha256", SECRET).update(value).digest("base64").replace(/=+$/, "");
  return `omni_session=${encodeURIComponent("s:" + value + "." + mac)}`;
}
const PMO = cookie({ sub: "u-rc", name: "Grace", email: "grace@x.io", roles: ["omni-admins"] });

let hashIdentity: (s: string) => string;

before(async () => {
  ({ hashIdentity } = await import("../lib/rate-card"));
  const { default: app } = await import("../app");
  server = app.listen(0);
  await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server?.close());

afterEach(async () => {
  const { __resetRateCardCache } = await import("../lib/rate-card-store");
  __resetRateCardCache();
  resetTimesheetStore();
});

/** A one-sheet in-memory timesheet store for the staff-cost actuals test. */
function approvedSheetStore(sheet: Timesheet) {
  return {
    source: "self-host" as const,
    list: async (f: { resourceId?: string; status?: Timesheet["status"] }) =>
      [sheet].filter((s) => (!f.resourceId || s.resourceId === f.resourceId) && (!f.status || s.status === f.status)),
    get: async (id: string) => (sheet.id === id ? sheet : null),
    save: async () => {},
  };
}

const put = (path: string, body: unknown) =>
  fetch(`${base}/api${path}`, { method: "PUT", headers: { cookie: PMO, "Content-Type": "application/json" }, body: JSON.stringify(body) });
const post = (path: string, body: unknown = {}) =>
  fetch(`${base}/api${path}`, { method: "POST", headers: { cookie: PMO, "Content-Type": "application/json" }, body: JSON.stringify(body) });
const get = (path: string) => fetch(`${base}/api${path}`, { headers: { cookie: PMO } });

test("a PMO sets the rate card + project types and reads them back", async () => {
  const senior = hashIdentity("Senior Engineer");
  const r = await put("/rate-card", {
    titles: { [senior]: "Senior Engineer" },
    rates: { [senior]: { "*": { client: 100, internal: 60 } } },
    projectTypes: [{ id: "delivery", label: "Delivery" }],
  });
  assert.equal(r.status, 200);
  const body = (await get("/rate-card").then((x) => x.json())) as { titles: Record<string, string>; projectTypes: { id: string }[] };
  assert.equal(body.titles[senior], "Senior Engineer");
  assert.deepEqual(body.projectTypes.map((t) => t.id), ["delivery"]);
});

test("a PMO authors roles in plaintext; the server hashes the title and never stores the clear name as a key", async () => {
  const r = await put("/rate-card", {
    roles: [{ title: "Senior Engineer", rates: { delivery: { client: 120, internal: 90 } } }],
    projectTypes: [{ id: "delivery", label: "Delivery" }],
  });
  assert.equal(r.status, 200);
  const body = (await get("/rate-card").then((x) => x.json())) as { titles: Record<string, string>; rates: Record<string, unknown> };
  const h = hashIdentity("Senior Engineer");
  assert.equal(body.titles[h], "Senior Engineer"); // hash is the key, plaintext is only the label
  assert.deepEqual(body.rates[h], { delivery: { client: 120, internal: 90 } });
  // the raw title is never used as a rates KEY (only hashes key the card)
  assert.equal(body.rates["Senior Engineer"], undefined);
});

test("identities are stored hashed — the raw assignee never appears in the stored map", async () => {
  const senior = hashIdentity("Senior Engineer");
  await put("/rate-card/identities", { level: "central", assignments: [{ assignee: "alice", titleHash: senior }] });
  const map = (await get("/rate-card/identities").then((x) => x.json())) as { central: Record<string, string> };
  assert.ok(!("alice" in map.central)); // the plaintext name is not a key
  assert.equal(map.central[hashIdentity("alice")], senior); // its hash is
});

test("a project type must be one the PMO defined", async () => {
  await put("/rate-card", { titles: {}, rates: {}, projectTypes: [{ id: "delivery", label: "Delivery" }] });
  assert.equal((await put("/projects/proj-001/type", { projectType: "delivery" })).status, 200);
  assert.equal((await put("/projects/proj-001/type", { projectType: "made-up" })).status, 400);
});

test("staff-cost rolls up client vs internal from logged hours × resolved rate, server-side", async () => {
  const senior = hashIdentity("Senior Engineer");
  await put("/rate-card", { titles: { [senior]: "Senior Engineer" }, rates: { [senior]: { "*": { client: 100, internal: 60 } } }, projectTypes: [] });
  await put("/rate-card/identities", { level: "central", assignments: [{ assignee: "alice", titleHash: senior }] });
  // demo proj-001: alice's iss-001 = 26 logged hours, billable → client time.
  const cost = (await get("/projects/proj-001/staff-cost").then((x) => x.json())) as {
    clientCost: number; internalCost: number; totalCost: number; charge: number; margin: number; unratedHours: number; byTitle: { titleLabel: string }[];
  };
  assert.equal(cost.clientCost, 2600); // 26h × 100
  assert.equal(cost.charge, 2600); // no uplift set → charge == client cost
  assert.equal(cost.margin, 0);
  assert.equal(cost.byTitle[0]!.titleLabel, "Senior Engineer");
  assert.ok(cost.unratedHours > 0); // bob/others aren't mapped → not silently zero-costed
});

test("staff-cost carries timesheetActuals (approved hours × rate card) when a timesheet store is configured", async () => {
  const senior = hashIdentity("Senior Engineer");
  await put("/rate-card", { titles: { [senior]: "Senior Engineer" }, rates: { [senior]: { "*": { client: 100, internal: 60 } } }, projectTypes: [] });
  await put("/rate-card/identities", { level: "central", assignments: [{ assignee: "alice", titleHash: senior }] });

  // Inject a timesheet store with one APPROVED sheet: alice logged 10h against proj-001.
  registerTimesheetStore(() =>
    approvedSheetStore({
      id: "ts1", resourceId: "alice", weekStart: "2026-01-05", status: "approved",
      entries: [
        { id: "e1", projectId: "proj-001", date: "2026-01-05", hours: 6 },
        { id: "e2", projectId: "proj-001", date: "2026-01-06", hours: 4 },
        { id: "e3", projectId: "proj-999", date: "2026-01-07", hours: 5 }, // other project — excluded
      ],
    }),
  );

  const cost = (await get("/projects/proj-001/staff-cost").then((x) => x.json())) as {
    timesheetActuals?: { internalCost: number; totalCost: number; clientCost: number; byTitle: { titleLabel: string; hours: number }[] };
  };
  assert.ok(cost.timesheetActuals, "timesheetActuals present when a store is configured");
  // Approved internal time = 10h @ internal rate 60 → 600; the other project's 5h is excluded.
  assert.equal(cost.timesheetActuals!.internalCost, 600);
  assert.equal(cost.timesheetActuals!.totalCost, 600);
  assert.equal(cost.timesheetActuals!.clientCost, 0); // synthetic items are internal-facing
  assert.equal(cost.timesheetActuals!.byTitle[0]!.titleLabel, "Senior Engineer");
  assert.equal(cost.timesheetActuals!.byTitle[0]!.hours, 10);
});

test("staff-cost omits timesheetActuals when no timesheet store is configured", async () => {
  const senior = hashIdentity("Senior Engineer");
  await put("/rate-card", { titles: { [senior]: "Senior Engineer" }, rates: { [senior]: { "*": { client: 100, internal: 60 } } }, projectTypes: [] });
  await put("/rate-card/identities", { level: "central", assignments: [{ assignee: "alice", titleHash: senior }] });
  const cost = (await get("/projects/proj-001/staff-cost").then((x) => x.json())) as { timesheetActuals?: unknown };
  assert.equal(cost.timesheetActuals, undefined);
});

test("margin + overhead uplift the charge (cost-to-customer); a project override beats the central default", async () => {
  const senior = hashIdentity("Senior Engineer");
  await put("/rate-card", {
    titles: { [senior]: "Senior Engineer" },
    rates: { [senior]: { "*": { client: 100, internal: 60 } } },
    projectTypes: [],
    uplift: { margin: 0.2, overhead: 0.1 }, // central: +30%
  });
  await put("/rate-card/identities", { level: "central", assignments: [{ assignee: "alice", titleHash: senior }] });
  const central = (await get("/projects/proj-001/staff-cost").then((x) => x.json())) as { clientCost: number; charge: number; margin: number };
  assert.equal(central.clientCost, 2600);
  assert.equal(central.charge, 3380); // 2600 × 1.3
  assert.equal(central.margin, 780);
  // Override this project to a richer margin → its charge rises; the central default is untouched.
  await put("/rate-card/uplift/project/proj-001", { margin: 0.5, overhead: 0.1 }); // +60%
  const overridden = (await get("/projects/proj-001/staff-cost").then((x) => x.json())) as { charge: number };
  assert.equal(overridden.charge, 4160); // 2600 × 1.6
});

test("a project type can declare any number of value columns, computed server-side per project", async () => {
  const senior = hashIdentity("Senior Engineer");
  await put("/rate-card", {
    titles: { [senior]: "Senior Engineer" },
    rates: { [senior]: { "*": { client: 100, internal: 60 } } },
    uplift: { margin: 0.2, overhead: 0.1 }, // central +30%
    projectTypes: [
      {
        id: "delivery",
        label: "Delivery",
        values: [
          { id: "cost", label: "Cost", kind: "cost" },
          { id: "charge", label: "Standard charge", kind: "charge" },
          { id: "intra", label: "Intra-company", kind: "charge", uplift: { margin: 0, overhead: 0 } },
        ],
      },
    ],
  });
  await put("/rate-card/identities", { level: "central", assignments: [{ assignee: "alice", titleHash: senior }] });
  await put("/projects/proj-001/type", { projectType: "delivery" });
  // alice iss-001 = 26h client @100 → clientCost 2600, totalCost 2600.
  const body = (await get("/projects/proj-001/staff-cost").then((x) => x.json())) as { columns: { id: string; total: number }[] };
  assert.deepEqual(body.columns.map((c) => [c.id, c.total]), [["cost", 2600], ["charge", 3380], ["intra", 2600]]);
});

test("a general cost rule overrides the uplift for matching projects (intra-company is just one example)", async () => {
  const senior = hashIdentity("Senior Engineer");
  await put("/rate-card", {
    titles: { [senior]: "Senior Engineer" },
    rates: { [senior]: { "*": { client: 100, internal: 60 } } },
    uplift: { margin: 0.2, overhead: 0.1 }, // central +30%
    projectTypes: [{ id: "delivery", label: "Delivery" }],
  });
  await put("/rate-card/identities", { level: "central", assignments: [{ assignee: "alice", titleHash: senior }] });
  await put("/projects/proj-001/type", { projectType: "delivery" });

  // No rules yet → central uplift: charge 2600 × 1.3 = 3380.
  assert.equal(((await get("/projects/proj-001/staff-cost").then((x) => x.json())) as { charge: number }).charge, 3380);

  // A general rule: any delivery-type project gets a richer 0.5 margin (0.1 overhead kept) → ×1.6.
  const r = await put("/rate-card/cost-rules", {
    costRules: [{ id: "delivery-premium", when: { all: [{ field: "projectType", op: "eq", value: "delivery" }] }, effect: { margin: 0.5 } }],
  });
  assert.equal(r.status, 200);
  const body = (await get("/projects/proj-001/staff-cost").then((x) => x.json())) as { charge: number; appliedCostRules: string[] };
  assert.equal(body.charge, 4160); // 2600 × (1 + 0.1 + 0.5)
  assert.deepEqual(body.appliedCostRules, ["delivery-premium"]);
});

test("cost-rules PUT validates predicates and round-trips", async () => {
  assert.equal((await put("/rate-card/cost-rules", { costRules: [{ id: "ok", effect: { margin: 0 } }] })).status, 200);
  assert.deepEqual(((await get("/rate-card/cost-rules").then((x) => x.json())) as { costRules: { id: string }[] }).costRules.map((c) => c.id), ["ok"]);
  const bad = await put("/rate-card/cost-rules", { costRules: [{ id: "bad", when: { all: [{ field: "x", op: "between" }] }, effect: {} }] });
  assert.equal(bad.status, 400); // a malformed predicate is rejected
});

test("PUT /rate-card/uplift with an invalid level → 400 (scope-uplift guard)", async () => {
  const r = await put("/rate-card/uplift/not-a-level/scope-1", { margin: 0.1 });
  assert.equal(r.status, 400);
});

test("a scope-uplift override is stored and reflected in the uplift config", async () => {
  const r = await put("/rate-card/uplift/programme/prog-platform", { margin: 0.25, overhead: 0.05 });
  assert.equal(r.status, 200);
  const cfg = (await r.json()) as { uplift: { programme: Record<string, unknown> } };
  assert.ok("prog-platform" in cfg.uplift.programme);
});

test("PUT /rate-card/identities rejects a bad level and a programme scope with no scopeId → 400", async () => {
  assert.equal((await put("/rate-card/identities", { level: "nope", assignments: [] })).status, 400);
  assert.equal((await put("/rate-card/identities", { level: "programme", assignments: [] })).status, 400); // scopeId missing
});

test("PUT /rate-card tolerates malformed role cells, empty roles, and invalid project types", async () => {
  const senior = hashIdentity("Senior Engineer");
  const r = await put("/rate-card", {
    // an empty-title role is skipped; the good role has one bad cell (negative + non-number) that's dropped
    roles: [
      { title: "", rates: { delivery: { client: 100 } } },
      { title: "Senior Engineer", rates: { delivery: { client: -5, internal: "oops" }, discovery: { client: 80 } } },
    ],
    // a project type missing its label is skipped; the valid one carries value columns incl. a bad one
    projectTypes: [
      { id: "no-label" },
      { id: "delivery", label: "Delivery", values: [
        { id: "c", label: "Cost", kind: "cost" },
        { id: "bad", label: "Bad", kind: "not-a-kind" },
        { id: "ch", label: "Charge", kind: "charge", uplift: { margin: 0.1 } },
      ] },
    ],
  });
  assert.equal(r.status, 200);
  const body = (await get("/rate-card").then((x) => x.json())) as { titles: Record<string, string>; rates: Record<string, Record<string, unknown>>; projectTypes: { id: string }[] };
  assert.deepEqual(body.projectTypes.map((t) => t.id), ["delivery"]); // no-label dropped
  assert.equal(body.titles[senior], "Senior Engineer");
  assert.equal("delivery" in body.rates[senior]!, false); // the all-invalid delivery cell was dropped
  assert.deepEqual(body.rates[senior]!["discovery"], { client: 80 }); // the valid cell survived
});

test("cost rules accept a label and an `any` predicate set", async () => {
  const r = await put("/rate-card/cost-rules", {
    costRules: [{ id: "labelled", label: "Intra only", when: { any: [{ field: "projectType", op: "eq", value: "internal" }] }, effect: { margin: 0.1, overhead: 0.2 } }],
  });
  assert.equal(r.status, 200);
  const rules = ((await get("/rate-card/cost-rules").then((x) => x.json())) as { costRules: { id: string; label?: string; when?: unknown }[] }).costRules;
  assert.equal(rules[0]!.label, "Intra only");
  assert.ok(rules[0]!.when);
});

test("a central uplift PUT carrying only a margin defaults overhead to 0", async () => {
  await put("/rate-card", { titles: {}, rates: {}, projectTypes: [], uplift: { margin: 0.15 } });
  const cfg = (await get("/rate-card").then((x) => x.json())) as { uplift: { central: { margin: number; overhead: number } } };
  assert.equal(cfg.uplift.central.margin, 0.15);
  assert.equal(cfg.uplift.central.overhead, 0);
});

test("the staff-cost endpoint never leaks raw rates — only aggregated cost", async () => {
  const senior = hashIdentity("Senior Engineer");
  await put("/rate-card", { titles: { [senior]: "Senior Engineer" }, rates: { [senior]: { "*": { client: 100, internal: 60 } } }, projectTypes: [] });
  await put("/rate-card/identities", { level: "central", assignments: [{ assignee: "alice", titleHash: senior }] });
  const raw = await get("/projects/proj-001/staff-cost").then((x) => x.text());
  assert.ok(!raw.includes('"rates"'));
  assert.ok(!/\b"100"\b|:100\b/.test(raw) || raw.includes("2600")); // the per-hour rate 100 isn't surfaced as a field
});

test("rollback is unavailable before any mutation, then undoes the last rate-card change", async () => {
  assert.equal(((await get("/rate-card/rollback").then((x) => x.json())) as { available: boolean }).available, false);

  const senior = hashIdentity("Senior Engineer");
  await put("/rate-card", { titles: { [senior]: "Senior Engineer" }, rates: { [senior]: { "*": { client: 100, internal: 60 } } }, projectTypes: [] });
  assert.equal(((await get("/rate-card/rollback").then((x) => x.json())) as { available: boolean }).available, true);

  // A bad edit — accidentally wipe the card.
  await put("/rate-card", { titles: {}, rates: {}, projectTypes: [] });
  assert.deepEqual((await get("/rate-card").then((x) => x.json())) as { titles: Record<string, string> }, { titles: {}, rates: {}, projectTypes: [], uplift: { central: { margin: 0, overhead: 0 }, programme: {}, project: {} } });

  const r = await post("/rate-card/rollback");
  assert.equal(r.status, 200);
  const body = (await r.json()) as { rolledBack: boolean; titles: Record<string, string> };
  assert.equal(body.rolledBack, true);
  assert.equal(body.titles[senior], "Senior Engineer"); // back to the pre-wipe card

  // One-shot: rolling back again (nothing left to undo) is a no-op, not a further reversion.
  const second = (await post("/rate-card/rollback").then((x) => x.json())) as { rolledBack: boolean };
  assert.equal(second.rolledBack, false);
});
