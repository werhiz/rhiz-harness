import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { human } from "./helpers.js";
import { readDurableLedgerEvents } from "../adapters/local/durable-ledger.js";

import { cli, git, contractFor, planFor, fixture, cliRun, json } from "./operator-cli-fixture.js";

test("operator CLI: ordered review ranges reject missing, repeated, reordered and altered UTF-8 bytes", async () => {
  const { assertReviewPartCoverage } = await import(new URL(cli, "file:").href);
  const body = { label: "original:a.ts", blob: "a".repeat(40), digest: "b".repeat(64), content: "café🌿done" };
  const first = { ...body, start: 0, end: Buffer.byteLength("café"), content: "café" };
  const second = { ...body, start: first.end, end: Buffer.byteLength(body.content), content: "🌿done" };
  const plan = [{ ranges: [first] }, { ranges: [second] }];
  assert.doesNotThrow(() => assertReviewPartCoverage([body], plan));
  for (const ranges of [[first], [first, first, second], [first, second, second], [second, first], [first, { ...second, start: second.start + 1 }], [first, { ...second, content: "🌾done" }], [first, { ...second, blob: "c".repeat(40) }]]) {
    assert.throws(() => assertReviewPartCoverage([body], [{ ranges }]), /coverage differs/);
  }
});

test("operator CLI: complete source comparisons round-trip Unicode, CRLF, absent files and final newlines", async () => {
  const { sourceComparison, assertSourceComparison } = await import(new URL(cli, "file:").href);
  const bodies = [
    { label: "original:a.ts", path: "a.ts", content: "\ufeffcafé🌿\r\nfirst\r\nlast" },
    { label: "accepted-main:a.ts", path: "a.ts", content: "\ufeffcafé🌿\r\nsecond\r\nlast\r\n" },
    { label: "projected:a.ts", path: "a.ts", content: "\ufeffcafé🌿\r\nfirst\r\nsecond\r\nlast" },
    { label: "merge-base:a.ts", path: "a.ts", absent: true },
  ];
  const encoded = sourceComparison(bodies);
  assert.doesNotThrow(() => assertSourceComparison(encoded, bodies));
  for (const mutate of [
    (value: { bodies: Array<{ recipe?: unknown }> }) => { value.bodies.pop(); },
    (value: { bodies: Array<{ recipe?: unknown }> }) => { value.bodies.reverse(); },
    (value: { bodies: Array<{ recipe?: unknown }> }) => { assert(value.bodies[0]); value.bodies[0].recipe = [{ insert: "wrong bytes" }]; },
    (value: { bodies: Array<{ recipe?: unknown }> }) => { assert(value.bodies[0]); value.bodies[0].recipe = [{ copyBaseLines: [-1, 2] }]; },
    (value: { bodies: Array<{ recipe?: unknown }> }) => { assert(value.bodies[0]); value.bodies[0].recipe = [{ copyBaseLines: [0, 99999] }]; },
    (value: { bodies: Array<{ recipe?: unknown }> }) => { assert(value.bodies[0]); value.bodies[0].recipe = [{ insert: "", ignored: true }]; },
    (value: { bodies: Array<{ recipe?: unknown }> }) => { assert(value.bodies[3]); value.bodies[3].recipe = []; },
  ]) {
    const changed = structuredClone(encoded); mutate(changed);
    assert.throws(() => assertSourceComparison(changed, bodies), /comparison|absent source/);
  }
});

test("operator CLI: large three-way files stay comparison-complete inside the existing provider ceiling", async () => {
  const { reviewPartPlan, assertReviewPartCoverage } = await import(new URL(cli, "file:").href);
  const bodies: Record<string, unknown>[] = [{ label: "packet", path: "artifact.json", content: "{\"scope\":[\"a.ts\",\"b.ts\"]}" }];
  for (const path of ["a.ts", "b.ts"]) {
    const base = Array.from({ length: 1900 }, (_, i) => `const row${i} = '${path} ${"source ".repeat(9)}';\n`).join("");
    for (const [label, content] of [["original", base], ["accepted-main", `// accepted feature\n${base}`], ["projected", `// accepted feature\n${base}// repair\n`]]) {
      bodies.push({ label: `${label}:${path}`, path, blob: "a".repeat(40), digest: "b".repeat(64), content });
    }
  }
  const material = { text: JSON.stringify(bodies), bodies, integration: bodies[0], partContext: bodies[0], evidence: { digest: "c".repeat(64) } };
  const plan = reviewPartPlan({ objective: "Preserve both source legs and judge the repair", acceptanceCriteria: [], nonGoals: [] }, "", [], material);
  assert.equal(plan.length, 2);
  assert.doesNotThrow(() => assertReviewPartCoverage(bodies, plan));
  for (const part of plan) {
    assert(Buffer.byteLength(part.prompt) <= 200_000);
    assert.match(part.prompt, /COMPARISON-COMPLETE PART REVIEW/);
    for (const path of ["a.ts", "b.ts"]) {
      const source = part.ranges.filter((range: { path: string }) => range.path === path);
      if (source.length) {
        assert.equal(source.length, 3);
        assert(source.every((range: { start: number; end: number; content: string }) => range.start === 0 && range.end === Buffer.byteLength(range.content)));
        for (const label of ["original", "accepted-main", "projected"]) assert(part.prompt.includes(`${label}:${path}`));
      }
    }
  }
});


test("operator CLI: a changed consumer and provider stay together across the greedy boundary", async () => {
  const { reviewPartPlan, assertReviewPartCoverage } = await import(new URL(cli, "file:").href);
  const packet = { label: "packet", path: "artifact.json", content: "{}" };
  const bodies: Array<{ label: string; path: string; content: string; blob?: string; digest?: string }> = [packet];
  for (const [path, count] of [["independent.mts", 1700], ["consumer.mts", 20], ["provider.mts", 1700]] as const) {
    const base = Array.from({ length: count }, (_, i) => `const row${i} = '${path} ${"source ".repeat(9)}';\n`).join("");
    for (const label of ["original", "accepted-main", "projected"]) {
      const reference = path === "consumer.mts" && label === "accepted-main" ? 'import { helper } from "./provider.mjs";\n' : "";
      const content = reference + base;
      bodies.push({ label: `${label}:${path}`, path, content, blob: createHash("sha1").update(content).digest("hex"), digest: createHash("sha256").update(content).digest("hex") });
    }
  }
  const material = { text: JSON.stringify(bodies), bodies, integration: packet, partContext: packet, evidence: { digest: "c".repeat(64) } };
  const plan = reviewPartPlan({ objective: "Preserve changed source and its dependency", acceptanceCriteria: [], nonGoals: [] }, "", [], material);
  assert.doesNotThrow(() => assertReviewPartCoverage(bodies, plan));
  const consumer = plan.find((part: { ranges: Array<{ path: string }> }) => part.ranges.some(range => range.path === "consumer.mts"));
  assert(consumer);
  assert.equal(consumer.ranges.filter((range: { path: string }) => range.path === "provider.mts").length, 3,
    "all provider versions must accompany the consumer, including a reference present only in accepted-main");
  assert(plan.every((part: { prompt: string }) => Buffer.byteLength(part.prompt) <= 200_000));
});

test("operator CLI: literal-reference groups retain backward, transitive and index-module dependencies in order", async () => {
  const { literalReferenceGroups } = await import(new URL(cli, "file:").href);
  const unit = (path: string, content: string) => ({ ranges: [{ label: `accepted-main:${path}`, path, content }] });
  const independent = unit("independent.mts", "");
  const provider = unit("lib/provider/index.mts", "");
  const bridge = unit("tools/bridge.mts", 'import "../lib/provider";');
  const consumer = unit("tools/consumer.mts", 'import "./bridge.mjs";');
  assert.deepEqual(literalReferenceGroups([independent, provider, bridge, consumer]), [[independent], [provider, bridge, consumer]]);
});

test("operator CLI: an oversized dependency group falls back without claiming a complete comparison", async () => {
  const { reviewPartPlan, assertReviewPartCoverage } = await import(new URL(cli, "file:").href);
  const packet = { label: "packet", path: "artifact.json", content: "{}" };
  const bodies: Array<{ label: string; path: string; content: string }> = [packet];
  for (const path of ["consumer.mts", "provider.mts"]) {
    const base = Array.from({ length: 1900 }, (_, i) => `const row${i} = '${path} ${"source ".repeat(9)}';\n`).join("");
    for (const label of ["original", "accepted-main", "projected"]) bodies.push({
      label: `${label}:${path}`, path,
      content: (path === "consumer.mts" ? 'import "./provider.mjs";\n' : "") + base,
    });
  }
  const material = { text: JSON.stringify(bodies), bodies, integration: packet, partContext: packet, evidence: { digest: "c".repeat(64) } };
  const plan = reviewPartPlan({ objective: "Judge the whole dependency", acceptanceCriteria: [], nonGoals: [] }, "", [], material);
  assert.doesNotThrow(() => assertReviewPartCoverage(bodies, plan));
  assert(plan.every((part: { prompt: string }) => Buffer.byteLength(part.prompt) <= 200_000));
  assert.equal(plan.some((part: { prompt: string }) => part.prompt.includes("COMPARISON-COMPLETE PART REVIEW")), false);
});
