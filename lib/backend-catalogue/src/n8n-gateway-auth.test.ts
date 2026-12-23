import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { BACKENDS } from "./backend-catalogue";
import { generateWorkflow } from "./workflow-generator";
import {
  withGatewayAuth, gatewayAuthJs, sealReplyJs, type WrappableWorkflow,
  GATEWAY_AUTH_NODE, AUTHENTIC_NODE, REJECT_NODE, SEAL_REPLY_NODE,
  VERIFY_PROBE_NODE, VERIFY_ACK_NODE, VERIFY_RESPOND_NODE, VERIFY_PROBE_EXPR,
} from "./n8n-gateway-auth";

/**
 * Audit WEBHOOK-1 — the WIRING half. (That the check itself is cryptographically right is proven against
 * the real gateway in artifacts/api-server/src/broker/n8n-gateway-auth.test.ts.) Here: whatever workflow
 * goes in, nothing behind its webhook is reachable except through the authentication gate.
 */
type Wf = WrappableWorkflow;
const WEBHOOK = "n8n-nodes-base.webhook";
const RESPOND = "n8n-nodes-base.respondToWebhook";

/** Every node reachable from `start`, optionally refusing to cross one named edge (`from` → output `out`). */
function reachable(wf: Wf, start: string, cut?: { from: string; out: number }): Set<string> {
  const seen = new Set<string>([start]);
  const queue = [start];
  while (queue.length) {
    const from = queue.shift()!;
    (wf.connections[from]?.main ?? []).forEach((edges, out) => {
      if (cut && cut.from === from && cut.out === out) return;
      for (const e of edges) if (!seen.has(e.node)) { seen.add(e.node); queue.push(e.node); }
    });
  }
  return seen;
}
/** The invariant, for any wrapped workflow. */
function assertGated(wf: Wf, label: string): void {
  const names = new Set(wf.nodes.map((n) => n.name));
  for (const [from, c] of Object.entries(wf.connections)) {
    assert.ok(names.has(from), `${label}: connection from unknown node "${from}"`);
    for (const out of c.main) for (const e of out) assert.ok(names.has(e.node), `${label}: connection to unknown node "${e.node}"`);
  }
  assert.equal(new Set(wf.nodes.map((n) => n.id)).size, wf.nodes.length, `${label}: node ids are unique`);
  const webhooks = wf.nodes.filter((n) => n.type === WEBHOOK);
  assert.ok(webhooks.length > 0, `${label}: has a webhook`);
  for (const hook of webhooks) {
    // The webhook feeds exactly one thing: the authentication node.
    const first = wf.connections[hook.name]!.main;
    assert.equal(first.length, 1);
    assert.equal(first[0]!.length, 1);
    const auth = wf.nodes.find((n) => n.name === first[0]![0]!.node)!;
    assert.equal(auth.parameters["jsCode"], gatewayAuthJs(), `${label}: carries the CURRENT authentication source`);
    const gate = wf.connections[auth.name]!.main[0]![0]!.node;
    assert.ok(gate.startsWith(AUTHENTIC_NODE));
    // With the gate's TRUE branch cut, all that is left is the refusal — no backend node, no data path.
    const withoutPass = reachable(wf, hook.name, { from: gate, out: 0 });
    const reject = wf.connections[gate]!.main[1]![0]!.node;
    assert.deepEqual([...withoutPass].sort(), [hook.name, auth.name, gate, reject].sort(), `${label}: an unauthenticated request reaches only the 401`);
    const rejectNode = wf.nodes.find((n) => n.name === reject)!;
    assert.equal(rejectNode.type, RESPOND);
    assert.equal((rejectNode.parameters["options"] as { responseCode: number }).responseCode, 401);
    assert.equal(wf.connections[reject], undefined, `${label}: the refusal is terminal`);

    // The gate lets a verify probe through UNSIGNED, so the authentic branch must lead to exactly one
    // node: an IF on the gate's own `probe` flag. With that IF's "not a probe" branch cut, what is left
    // is a no-op acknowledgement and its reply — no HTTP request, no vendor node, nothing that acts.
    const onward = wf.connections[gate]!.main[0]!;
    assert.equal(onward.length, 1, `${label}: the authentic branch feeds exactly one node`);
    const probeIf = wf.nodes.find((n) => n.name === onward[0]!.node)!;
    assert.equal(probeIf.type, "n8n-nodes-base.if", `${label}: …the verify-probe check`);
    assert.ok(probeIf.name.startsWith(VERIFY_PROBE_NODE), `${label}: …the verify-probe check, by name`);
    const conditions = (probeIf.parameters["conditions"] as { conditions: Array<{ leftValue: string; rightValue: unknown; operator: { operation: string } }> }).conditions;
    assert.equal(conditions.length, 1);
    assert.equal(conditions[0]!.leftValue, VERIFY_PROBE_EXPR, `${label}: it branches on the gate's own decision`);
    assert.equal(conditions[0]!.operator.operation, "true");
    const probeOnly = [...reachable(wf, probeIf.name, { from: probeIf.name, out: 1 })].filter((n) => n !== probeIf.name);
    assert.ok(probeOnly.length >= 2, `${label}: a probe is answered`);
    const harmless = new Set(["n8n-nodes-base.code", RESPOND]);
    for (const name of probeOnly) {
      const node = wf.nodes.find((n) => n.name === name)!;
      assert.ok(harmless.has(node.type), `${label}: a verify probe reaches "${name}" (${node.type}) — it must reach only code + respond nodes`);
      if (node.type === "n8n-nodes-base.code" && !node.name.startsWith(SEAL_REPLY_NODE)) {
        assert.doesNotMatch(String(node.parameters["jsCode"]), /\bfetch\b|httpRequest|\$http|helpers\./, `${label}: "${name}" makes no outbound call`);
      }
    }
    assert.ok(probeOnly.some((n) => wf.nodes.find((x) => x.name === n)!.type === RESPOND), `${label}: …and the acknowledgement is sent`);
  }
  // Every reply (other than the refusal) leaves through a seal.
  for (const respond of wf.nodes.filter((n) => n.type === RESPOND && !n.name.startsWith(REJECT_NODE))) {
    const feeders = Object.entries(wf.connections).filter(([, c]) => c.main.some((out) => out.some((e) => e.node === respond.name))).map(([from]) => from);
    assert.equal(feeders.length, 1, `${label}: "${respond.name}" has a single feeder`);
    const seal = wf.nodes.find((n) => n.name === feeders[0])!;
    assert.ok(seal.name.startsWith(SEAL_REPLY_NODE));
    assert.equal(seal.parameters["jsCode"], sealReplyJs());
  }
  // Nothing reads the RAW (still-sealed) webhook item by name any more.
  for (const hook of webhooks) assert.ok(!JSON.stringify(wf.nodes).includes(`$('${hook.name}')`), `${label}: no lookup of the raw webhook item`);
}

test("every backend in the catalogue generates a workflow whose webhook serves only authenticated requests", () => {
  assert.ok(BACKENDS.length > 20);
  for (const backend of BACKENDS) {
    assertGated(generateWorkflow(backend, {}), backend.id);
    assertGated(generateWorkflow(backend, { readOnly: true }), `${backend.id} (read-only)`);
  }
});

test("every blueprint shipped in the repository is gated (generated examples and hand-maintained alike)", () => {
  const dir = path.resolve(import.meta.dirname, "../../../artifacts/n8n-blueprints");
  const files = [
    ...fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => path.join(dir, f)),
    ...fs.readdirSync(path.join(dir, "generated")).filter((f) => f.endsWith(".json")).map((f) => path.join(dir, "generated", f)),
  ];
  assert.ok(files.length >= 10, `found ${files.length} blueprints`);
  for (const file of files) assertGated(JSON.parse(fs.readFileSync(file, "utf8")) as Wf, path.basename(file));
});

test("every shipped Webhook node has a webhookId, so n8n serves it at /webhook/<path> however it is imported", () => {
  // Without a webhookId n8n registers /webhook/<workflowId>/<node name>/<path>. The editor adds one on a
  // UI import; `n8n import:workflow` and the REST API do not — found by importing into a real n8n.
  const dir = path.resolve(import.meta.dirname, "../../../artifacts/n8n-blueprints");
  const files = [
    ...fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => path.join(dir, f)),
    ...fs.readdirSync(path.join(dir, "generated")).filter((f) => f.endsWith(".json")).map((f) => path.join(dir, "generated", f)),
  ];
  const idOf = (wf: Wf, label: string): string => {
    const hooks = wf.nodes.filter((n) => n.type === WEBHOOK);
    assert.ok(hooks.length > 0, `${label}: has a Webhook trigger`);
    for (const hook of hooks) assert.match(String(hook.webhookId ?? ""), /^[\w-]{3,}$/, `${label}: "${hook.name}" has a webhookId`);
    return String(hooks[0]!.webhookId);
  };
  for (const file of files) idOf(JSON.parse(fs.readFileSync(file, "utf8")) as Wf, path.basename(file));
  const ids = BACKENDS.map((b) => idOf(generateWorkflow(b, {}), b.id));
  assert.equal(new Set(ids).size, ids.length, "one distinct webhookId per backend");
  assert.equal(idOf(generateWorkflow(BACKENDS[0]!, { readOnly: true }), "read-only"), ids[0], "stable for a backend: re-importing replaces, never duplicates, the route");
});

/** A hand-built workflow in n8n's export shape: two responders, raw-webhook lookups in both quote styles. */
function handBuilt(): Wf {
  const node = (name: string, type: string, parameters: Record<string, unknown> = {}, position: [number, number] = [0, 0]) =>
    ({ parameters, id: `id-${name}`, name, type, typeVersion: 1, position });
  return {
    nodes: [
      node("Webhook", WEBHOOK, { httpMethod: "POST", path: "omniproject" }, [100, 200]),
      node("Is read?", "n8n-nodes-base.if", { conditions: { conditions: [{ leftValue: "={{ $json.body.action }}", rightValue: "list" }] } }),
      node("Read", "n8n-nodes-base.httpRequest", { url: "={{ $env.BASE }}/items/{{ $('Webhook').first().json.body.payload.id }}" }),
      node("Shape", "n8n-nodes-base.code", { jsCode: 'const a = $("Webhook").first().json.body.action;\nreturn [{ json: { success: true, data: a } }];' }),
      node("Respond A", RESPOND, { respondWith: "firstIncomingItem" }, [900, 200]),
      node("Nope", "n8n-nodes-base.code", { jsCode: "return [{ json: { success: false } }];" }),
      node("Respond B", RESPOND, { respondWith: "firstIncomingItem" }, [900, 500]),
    ],
    connections: {
      "Webhook": { main: [[{ node: "Is read?", type: "main", index: 0 }]] },
      "Is read?": { main: [[{ node: "Read", type: "main", index: 0 }], [{ node: "Nope", type: "main", index: 0 }]] },
      "Read": { main: [[{ node: "Shape", type: "main", index: 0 }]] },
      "Shape": { main: [[{ node: "Respond A", type: "main", index: 0 }]] },
      "Nope": { main: [[{ node: "Respond B", type: "main", index: 0 }]] },
    },
  };
}
const ids = () => { let n = 0; return () => `new-${n++}`; };

test("wrapping a hand-built workflow gates it, seals each responder, and redirects raw-webhook lookups", () => {
  const original = handBuilt();
  const snapshot = JSON.stringify(original);
  const wf = withGatewayAuth(original, ids());
  assert.equal(JSON.stringify(original), snapshot, "the input workflow is not mutated");
  assertGated(wf, "hand-built");

  // A hand-built workflow has no verify short-circuit of its own, so it is given one: the gate leads to
  // `Verify probe?`, whose "no" branch is the workflow's own first node and whose "yes" branch is a no-op.
  assert.deepEqual(wf.connections[AUTHENTIC_NODE]!.main[0], [{ node: VERIFY_PROBE_NODE, type: "main", index: 0 }]);
  assert.deepEqual(wf.connections[VERIFY_PROBE_NODE]!.main, [
    [{ node: VERIFY_ACK_NODE, type: "main", index: 0 }],
    [{ node: "Is read?", type: "main", index: 0 }],
  ], "the workflow's own first node now hangs off the probe check's 'no' branch");
  // Three responders (the workflow's two + the verify acknowledgement) ⇒ three seals, one each.
  assert.deepEqual(wf.connections[SEAL_REPLY_NODE], { main: [[{ node: "Respond A", type: "main", index: 0 }]] });
  assert.deepEqual(wf.connections[`${SEAL_REPLY_NODE} 2`], { main: [[{ node: "Respond B", type: "main", index: 0 }]] });
  assert.deepEqual(wf.connections[`${SEAL_REPLY_NODE} 3`], { main: [[{ node: VERIFY_RESPOND_NODE, type: "main", index: 0 }]] });
  assert.deepEqual(wf.connections[VERIFY_ACK_NODE], { main: [[{ node: `${SEAL_REPLY_NODE} 3`, type: "main", index: 0 }]] });
  assert.deepEqual(wf.connections["Shape"], { main: [[{ node: SEAL_REPLY_NODE, type: "main", index: 0 }]] });
  // Lookups in an expression and in code, single- and double-quoted, now read the OPENED envelope.
  const param = (name: string, key: string) => wf.nodes.find((n) => n.name === name)!.parameters[key] as string;
  assert.equal(param("Read", "url"), `={{ $env.BASE }}/items/{{ $('${GATEWAY_AUTH_NODE}').first().json.body.payload.id }}`);
  assert.match(param("Shape", "jsCode"), /^const a = \$\('Gateway auth'\)\.first\(\)\.json\.body\.action;/);
  // `$json.body…` needs no rewrite: the gate hands on the same { headers, body } shape.
  assert.match(JSON.stringify(wf.nodes.find((n) => n.name === "Is read?")!.parameters), /\$json\.body\.action/);
});

test("wrapping is idempotent: a second pass adds nothing and only refreshes the check's source", () => {
  const once = withGatewayAuth(handBuilt(), ids());
  const mint = ids();
  let minted = 0;
  const twice = withGatewayAuth(once, () => { minted++; return mint(); });
  assert.equal(minted, 0);
  assert.deepEqual(twice, once);

  // A stale copy of the check (an older release's source) is brought up to date in place.
  const stale: Wf = { ...once, nodes: once.nodes.map((n) => (n.name === GATEWAY_AUTH_NODE || n.name === SEAL_REPLY_NODE ? { ...n, parameters: { jsCode: "return [];" } } : n)) };
  const refreshed = withGatewayAuth(stale, ids());
  assert.deepEqual(refreshed, once);
});

test("a workflow wrapped by an earlier release (no verify short-circuit) gains one on the next pass", () => {
  // Reconstruct the previous shape: gate → the workflow's own first node, no probe check.
  const current = withGatewayAuth(handBuilt(), ids());
  const added = new Set([VERIFY_PROBE_NODE, VERIFY_ACK_NODE, VERIFY_RESPOND_NODE, `${SEAL_REPLY_NODE} 3`]);
  const connections = Object.fromEntries(Object.entries(current.connections).filter(([from]) => !added.has(from)));
  connections[AUTHENTIC_NODE] = { main: [current.connections[VERIFY_PROBE_NODE]!.main[1]!, current.connections[AUTHENTIC_NODE]!.main[1]!] };
  const older: Wf = { nodes: current.nodes.filter((n) => !added.has(n.name)), connections };
  assert.throws(() => assertGated(older, "older"), /authentic branch|verify-probe/, "the older shape is exactly what the invariant rejects");

  let n = 0;
  const upgraded = withGatewayAuth(older, () => `upgrade-${n++}`);
  assertGated(upgraded, "upgraded");
  assert.deepEqual(upgraded.connections[VERIFY_PROBE_NODE]!.main[1], [{ node: "Is read?", type: "main", index: 0 }]);
  assert.deepEqual(withGatewayAuth(upgraded, ids()), upgraded, "and is stable from then on");
});

test("a hand-built node already called 'Verify ACK' elsewhere does not collide with the gate's", () => {
  const wf = handBuilt();
  wf.nodes.push({ parameters: { jsCode: "return [];" }, id: "id-x", name: VERIFY_ACK_NODE, type: "n8n-nodes-base.code", typeVersion: 2, position: [0, 900] });
  const wrapped = withGatewayAuth(wf, ids());
  assert.equal(new Set(wrapped.nodes.map((n) => n.name)).size, wrapped.nodes.length, "node names stay unique");
  assertGated(wrapped, "name clash");
});

test("a workflow with no webhook (e.g. a scheduled job) is left exactly as it is", () => {
  const scheduled: Wf = {
    nodes: [{ parameters: {}, id: "s1", name: "Every hour", type: "n8n-nodes-base.scheduleTrigger", typeVersion: 1, position: [0, 0] }],
    connections: {},
  };
  assert.deepEqual(withGatewayAuth(scheduled, ids()), scheduled);
});

test("the check never writes key material into the data n8n stores for an execution", () => {
  // n8n persists each node's OUTPUT items. The sources must only ever emit the opened envelope, the
  // verdict, or ciphertext — never the key, a derived key, or the raw PSK.
  for (const js of [gatewayAuthJs(), sealReplyJs()]) {
    const emitted = [...js.matchAll(/json:\s*\{[^\n]*\}/g)].map((m) => m[0]).join("\n");
    assert.ok(emitted.length > 0);
    assert.doesNotMatch(emitted, /\b(psk|master|key|aesKey|prk)\b/, "no key-bearing identifier appears in an emitted item");
  }
});

test("the check fails closed: no path returns success without an opened seal or the explicit dev opt-out", () => {
  const js = gatewayAuthJs();
  // Exactly two ways to report ok:true — the dev opt-out (guarded by the ABSENCE of a key) and `pass()`.
  assert.equal([...js.matchAll(/ok:\s*true/g)].length, 2);
  assert.match(js, /if \(!psk\) \{[\s\S]*?allowUnsigned[\s\S]*?\n\}/, "the plaintext pass-through sits inside the no-key branch");
  assert.ok(js.indexOf("const pass =") > js.indexOf("opener.final()"), "pass() exists only after the seal has opened");
  assert.ok(js.indexOf("return pass({ sub") > js.indexOf("replayed request"), "a signed call passes only after signature, freshness and nonce");
});
