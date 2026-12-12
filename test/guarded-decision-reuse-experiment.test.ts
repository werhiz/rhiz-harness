// Experimental proof for #65. No production caller or new authority.
// Inspired by Jiang et al., HarnessMM, arXiv:2610.32813v2. No upstream code copied.
// The trusted host owns the current binding, pinned graph digest and receipts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { z } from "zod";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().min(1).max(200);
const bindingSchema = z.object({
  workId: id, attemptId: id, revision: z.number().int().positive(),
  candidate: hash, authority: hash, epoch: id,
}).strict();
const actionSchema = z.object({
  // Deliberately restricted experiment; no arbitrary shell, publish or acceptance.
  tool: z.enum(["build", "test", "inspect"]),
  args: z.array(z.string().max(1000)).max(16),
}).strict();
const graphSchema = z.object({
  binding: bindingSchema,
  nodes: z.array(z.object({
    id, callback: id, action: actionSchema, after: z.array(id).max(32),
  }).strict()).min(1).max(32),
}).strict().superRefine((graph, ctx) => {
  const earlier = new Set<string>();
  for (const [i, node] of graph.nodes.entries()) {
    if (earlier.has(node.id) || new Set(node.after).size !== node.after.length ||
        node.after.some(dep => !earlier.has(dep))) {
      ctx.addIssue({ code: "custom", path: ["nodes", i], message: "duplicate or noncausal graph edge" });
    }
    earlier.add(node.id);
  }
});
const receiptSchema = z.object({
  graph: hash, node: id, action: hash, binding: hash,
  status: z.enum(["started", "pass", "fail"]),
}).strict();
type Graph = z.infer<typeof graphSchema>;
type Node = Graph["nodes"][number];
type Action = z.infer<typeof actionSchema>;
type Binding = z.infer<typeof bindingSchema>;
type Receipt = z.infer<typeof receiptSchema>;
type Selection = { kind: "reuse"; node: Node } | { kind: "slow"; reason: string } | { kind: "reconcile"; reason: string };

function receipt(graph: Graph, node: Node, status: Receipt["status"]): Receipt {
  return { graph: digest(graph), node: node.id, action: digest(node.action), binding: digest(graph.binding), status };
}

function select(rawGraph: unknown, pinnedDigest: string, current: Binding, callback: string,
    rawReceipts: unknown): Selection {
  // A started-but-unconfirmed action must never be repeated or replaced by a
  // new actor decision. The real native host must reconcile it first.
  const parsedReceipts = z.array(receiptSchema).max(32).safeParse(rawReceipts);
  if (!parsedReceipts.success || parsedReceipts.data.some(r => r.status === "started"))
    return { kind: "reconcile", reason: "unconfirmed or invalid host receipt" };
  const parsedGraph = graphSchema.safeParse(rawGraph);
  if (!parsedGraph.success || digest(parsedGraph.data) !== pinnedDigest ||
      digest(parsedGraph.data.binding) !== digest(bindingSchema.parse(current)))
    return { kind: "slow", reason: "graph or current binding changed" };
  const graph = parsedGraph.data;
  const done = new Map<string, Receipt>();
  for (const r of parsedReceipts.data) {
    const node = graph.nodes.find(n => n.id === r.node);
    if (!node || done.has(r.node) || r.graph !== pinnedDigest ||
        r.action !== digest(node.action) || r.binding !== digest(current) ||
        node.after.some(dep => done.get(dep)?.status !== "pass"))
      return { kind: "reconcile", reason: "receipt identity or causal order invalid" };
    done.set(r.node, r);
  }
  if ([...done.values()].some(r => r.status === "fail"))
    return { kind: "slow", reason: "new failure requires a decision" };
  if (graph.nodes.some(n => n.callback === callback && done.has(n.id)))
    return { kind: "reconcile", reason: "native callback identity already consumed" };
  const eligible = graph.nodes.filter(n => n.callback === callback && !done.has(n.id) &&
    n.after.every(dep => done.get(dep)?.status === "pass"));
  return eligible.length === 1 && eligible[0]
    ? { kind: "reuse", node: eligible[0] }
    : { kind: "slow", reason: "no unique resolved continuation" };
}

// Synchronous fake native boundary: the same dispatch would ordinarily be
// selected by the slow callback. The host checks authority immediately before
// dispatch. Real integration must hold the native lease, persist the started
// receipt, dispatch through Guard and reconcile ambiguous effects durably.
function boundary(graph: Graph, pinned: string, current: Binding, callback: string,
    receipts: Receipt[], authorize: (action: Action) => boolean,
    nativeDispatch: (action: Action) => "pass" | "fail", slow: () => void) {
  const selected = select(graph, pinned, current, callback, receipts);
  if (selected.kind === "slow") { slow(); return "slow"; }
  if (selected.kind === "reconcile") return "reconcile";
  if (!authorize(selected.node.action)) return "denied";
  const started = receipt(graph, selected.node, "started");
  receipts.push(started);
  // A dispatch exception intentionally leaves the started receipt. No slow
  // callback is invoked, since its tool action could duplicate the effect.
  const status = nativeDispatch(selected.node.action);
  receipts[receipts.length - 1] = receipt(graph, selected.node, status);
  return "substituted";
}

function fixture() {
  const binding: Binding = { workId: "work:experiment", attemptId: "attempt:one",
    revision: 1, candidate: "a".repeat(64), authority: "b".repeat(64), epoch: "epoch:one" };
  const graph = graphSchema.parse({ binding, nodes: [
    { id: "build", callback: "after-write", action: { tool: "build", args: ["--frozen"] }, after: [] },
    { id: "test", callback: "after-build", action: { tool: "test", args: ["--unit"] }, after: ["build"] },
    { id: "inspect", callback: "after-test", action: { tool: "inspect", args: ["result"] }, after: ["test"] },
  ] });
  return { binding, graph, pinned: digest(graph) };
}

test("decision graph survives serialization and substitutes three callbacks in a fake native host", () => {
  const { binding, graph, pinned } = fixture();
  let savedGraph = graph;
  let receipts: Receipt[] = [];
  let slowCalls = 0;
  let guardChecks = 0;
  const dispatched: Action[] = [];
  for (const callback of ["after-write", "after-build", "after-test"]) {
    assert.equal(boundary(savedGraph, pinned, binding, callback, receipts, () => { guardChecks++; return true; },
      action => { dispatched.push(action); return "pass"; }, () => { slowCalls++; }), "substituted");
    savedGraph = graphSchema.parse(JSON.parse(JSON.stringify(savedGraph)));
    receipts = z.array(receiptSchema).parse(JSON.parse(JSON.stringify(receipts)));
  }
  assert.equal(slowCalls, 0);
  assert.equal(guardChecks, 3);
  assert.deepEqual(dispatched, graph.nodes.map(n => n.action));
  assert.equal(receipts.length, 3);
  assert.equal(select(savedGraph, pinned, binding, "after-test", receipts).kind, "reconcile");
});

test("missing dependencies, failed tools, new callback and ambiguous choices abstain", () => {
  const { binding, graph, pinned } = fixture();
  const first = graph.nodes[0]!;
  assert.equal(select(graph, pinned, binding, "after-build", []).kind, "slow");
  assert.equal(select(graph, pinned, binding, "after-build", [receipt(graph, first, "fail")]).kind, "slow");
  assert.equal(select(graph, pinned, binding, "novel", []).kind, "slow");
  const ambiguous = graphSchema.parse({ ...graph, nodes: [...graph.nodes,
    { id: "alternate", callback: "after-write", action: { tool: "inspect", args: [] }, after: [] }] });
  assert.equal(select(ambiguous, digest(ambiguous), binding, "after-write", []).kind, "slow");
  let slowCalls = 0;
  assert.equal(boundary(graph, pinned, binding, "novel", [], () => assert.fail("unexpected guard"),
    () => assert.fail("unexpected dispatch"), () => { slowCalls++; }), "slow");
  assert.equal(slowCalls, 1);
});

test("stale candidate, contract, authority, attempt or epoch invalidates the saved decision", () => {
  const { binding, graph, pinned } = fixture();
  for (const changed of [{ candidate: "c".repeat(64) }, { revision: 2 },
    { authority: "d".repeat(64) }, { attemptId: "attempt:two" }, { epoch: "epoch:two" }]) {
    assert.equal(select(graph, pinned, { ...binding, ...changed }, "after-write", []).kind, "slow");
  }
  const tampered = graphSchema.parse(JSON.parse(JSON.stringify(graph)));
  tampered.nodes[0]!.action.args.push("--different");
  assert.equal(select(tampered, pinned, binding, "after-write", []).kind, "slow");
});

test("foreign, forged, duplicate and causally impossible receipts cannot authorize dispatch", () => {
  const { binding, graph, pinned } = fixture();
  const first = receipt(graph, graph.nodes[0]!, "pass");
  const second = receipt(graph, graph.nodes[1]!, "pass");
  for (const receipts of [[{ ...first, action: "e".repeat(64) }], [first, first],
    [second], [{ ...first, graph: "f".repeat(64) }], [{ ...first, binding: "f".repeat(64) }]]) {
    assert.equal(select(graph, pinned, binding, "after-build", receipts).kind, "reconcile");
  }
  const cyclic = { ...graph, nodes: graph.nodes.map(n => n.id === "build" ? { ...n, after: ["test"] } : n) };
  assert.equal(select(cyclic, pinned, binding, "after-write", []).kind, "slow");
});

test("current native authority is required; interrupted dispatch is never retried by reuse or slow actor", () => {
  const { binding, graph, pinned } = fixture();
  const receipts: Receipt[] = [];
  assert.equal(boundary(graph, pinned, binding, "after-write", receipts, () => false,
    () => assert.fail("denied dispatch"), () => assert.fail("denial is not fallback")), "denied");
  assert.equal(receipts.length, 0);
  assert.throws(() => boundary(graph, pinned, binding, "after-write", receipts, () => true,
    () => { throw new Error("interrupted native tool"); }, () => assert.fail("not fallback")));
  assert.equal(receipts[0]?.status, "started");
  const restored = z.array(receiptSchema).parse(JSON.parse(JSON.stringify(receipts)));
  assert.equal(boundary(graph, pinned, binding, "after-write", restored, () => assert.fail("not authorized"),
    () => assert.fail("must not duplicate"), () => assert.fail("must not replan uncertain effect")), "reconcile");
});
