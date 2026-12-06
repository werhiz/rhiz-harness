import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { DurableEventLedger } from "../adapters/local/durable-ledger.js";
import { event, successfulExecution, work } from "./helpers.js";
import type { HarnessEvent } from "../src/schemas.js";

const cli = fileURLToPath(new URL("../../scripts/agent-handoff.mjs", import.meta.url));

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "rhiz-agent-handoff-"));
  execFileSync("git", ["init", "--quiet", root]);
  const directory = (name: string) => join(root, ".git", "rhiz-harness", "ledgers", name);
  async function append(name: string, events: readonly HarnessEvent[]) {
    const ledger = await DurableEventLedger.open({ directory: directory(name), ledgerId: "ledger:" + name });
    try { for (const item of events) await ledger.append(item); }
    finally { await ledger.close(); }
  }
  function invoke(...args: string[]) {
    const result = spawnSync(process.execPath, [cli, "--repo", root, ...args], { encoding: "utf8" });
    assert.ok(result.stdout, result.stderr);
    return { code: result.status, data: JSON.parse(result.stdout) };
  }
  return { root, append, invoke, directory };
}

function created(id: string, dependencies: string[] = []) {
  return event("work.created", { contract: work({ id, dependencies }), revision: 1 }, { workId: id, streamId: "stream:" + id });
}

test("handoff is deterministic, read-only, portable across workers, and exposes dependency impact", async () => {
  const f = fixture();
  try {
    const initial = successfulExecution().slice(0, 4);
    await f.append("one", initial);
    await f.append("two", [created("work:2", ["work:1"])]);
    await f.append("three", [created("work:3", ["work:2", "work:missing"])]);
    const bytes = readFileSync(join(f.directory("one"), "events.jsonl"));
    const inventory = f.invoke();
    assert.equal(inventory.code, 0);
    assert.equal(inventory.data.complete, true);
    assert.equal(inventory.data.advisoryOnly, true);
    assert.equal(inventory.data.works.length, 3);
    assert.equal(inventory.data.snapshot, f.invoke().data.snapshot);
    const nested = join(f.root, "src", "nested");
    mkdirSync(nested, { recursive: true });
    const fromNested = spawnSync(process.execPath, [cli, "--repo", nested], { encoding: "utf8" });
    assert.equal(fromNested.status, 0, fromNested.stderr);
    assert.equal(JSON.parse(fromNested.stdout).snapshot, inventory.data.snapshot);
    const one = f.invoke("--work", "work:1");
    assert.equal(one.code, 0);
    assert.equal(one.data.snapshot, inventory.data.snapshot);
    assert.equal(one.data.works[0].activeAttempts[0].workerId, "agent:worker");
    assert.equal(one.data.works[0].activeAttempts[0].leaseExpiresAt, "2099-01-01T00:00:00.000Z");
    assert.equal(one.data.works[0].lastEventId, initial.at(-1)!.id);
    assert.equal(one.data.works[0].acceptanceCriteria[0].id, "criterion:tests");
    assert.deepEqual(one.data.works[0].writeScope, work().writeScope);
    assert.equal(one.data.works[0].tasks[0].assignedWorkerId, "agent:worker");
    assert.deepEqual(f.invoke("--affected-by", "work:1").data.works.map((item: { workId: string }) => item.workId), ["work:2", "work:3"]);
    const three = f.invoke("--work", "work:3").data.works[0];
    assert.deepEqual(three.dependencies.find((item: { workId: string }) => item.workId === "work:missing"), { workId: "work:missing", state: "unknown" });
    assert.deepEqual(readFileSync(join(f.directory("one"), "events.jsonl")), bytes);
    assert.equal(f.invoke("--work", "work:").code, 1, "must not guess a Work from a prefix");
    assert.equal(f.invoke("--expect-snapshot", inventory.data.snapshot).code, 0);

    await f.append("two", [event("work.amended", { changes: { objective: "Corrected requirement" }, revision: 2, reason: "Correction" }, { workId: "work:2", streamId: "stream:work:2" })]);
    const changed = f.invoke("--work", "work:2", "--expect-snapshot", inventory.data.snapshot);
    assert.equal(changed.code, 3);
    assert.equal(changed.data.stale, true);
    assert.equal(changed.data.works[0].contractRevision, 2);
    assert.equal(changed.data.works[0].objective, "Corrected requirement");
    assert.notEqual(changed.data.snapshot, inventory.data.snapshot);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("ambiguous and corrupt Ledgers refuse a complete handoff rather than implying missing Work", async () => {
  const f = fixture();
  try {
    await f.append("first", [created("work:1")]);
    await f.append("duplicate", [created("work:1")]);
    await f.append("dependent", [created("work:2", ["work:1"])]);
    await f.append("corrupt", [created("work:3")]);
    writeFileSync(join(f.directory("corrupt"), "events.jsonl"), "corrupt\n");
    const result = f.invoke();
    assert.equal(result.code, 2);
    assert.equal(result.data.complete, false);
    assert.equal(result.data.snapshot, null);
    assert.ok(result.data.problems.some((item: { kind: string }) => item.kind === "duplicate-work"));
    assert.ok(result.data.problems.some((item: { kind: string }) => item.kind === "unreadable-ledger"));
    assert.deepEqual(result.data.works.map((item: { workId: string }) => item.workId), ["work:2"]);
    assert.deepEqual(result.data.works[0].dependencies, [{ workId: "work:1", state: "ambiguous" }]);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("dependency cycles terminate and never report the root as its own dependent", async () => {
  const f = fixture();
  try {
    await f.append("one", [created("work:1", ["work:2"])]);
    await f.append("two", [created("work:2", ["work:1"])]);
    const result = f.invoke("--affected-by", "work:1");
    assert.equal(result.code, 0);
    assert.deepEqual(result.data.works.map((item: { workId: string }) => item.workId), ["work:2"]);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("inherited Git selectors cannot hide changes in the requested repository", async () => {
  const target = fixture();
  const other = fixture();
  try {
    const snapshot = target.invoke().data.snapshot;
    await target.append("target", [created("work:target")]);
    const nested = join(target.root, "nested");
    mkdirSync(nested);
    for (const selector of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE"]) {
      const env = { ...process.env, [selector]: selector === "GIT_WORK_TREE" ? other.root : join(other.root, ".git") };
      const result = spawnSync(process.execPath, [cli, "--repo", nested, "--expect-snapshot", snapshot], { env, encoding: "utf8" });
      assert.equal(result.status, 3, selector + ": " + result.stderr);
      const handoff = JSON.parse(result.stdout);
      assert.equal(handoff.stale, true);
      assert.deepEqual(handoff.works.map((item: { workId: string }) => item.workId), ["work:target"]);
    }
  } finally {
    rmSync(other.root, { recursive: true, force: true });
    rmSync(target.root, { recursive: true, force: true });
  }
});
