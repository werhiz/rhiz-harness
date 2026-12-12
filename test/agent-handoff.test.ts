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

test("activity separates observation, last milestone, independent checks and missing coverage", async () => {
  const f = fixture();
  try {
    const empty = f.invoke("--activity");
    assert.equal(empty.code, 0);
    assert.equal(empty.data.coverage, "no-local-records");
    assert.equal(empty.data.liveSessions, "unknown");
    const events = successfulExecution().slice(0, 5);
    await f.append("one", events);
    const baseline = f.invoke();
    const observed = f.invoke("--activity", "--expect-snapshot", baseline.data.snapshot);
    assert.equal(observed.code, 0);
    assert.equal(observed.data.snapshot, baseline.data.snapshot);
    assert.equal(observed.data.coverage, "local-ledgers-only");
    const item = observed.data.works[0];
    assert.equal(item.lastMilestone.type, "attempt.started");
    assert.equal(item.lastMilestone.eventId, events[3]!.id);
    assert.equal(item.attempts[0].activity.state, "working");
    assert.equal(item.attempts[0].activity.recordedAt, events[4]!.recordedAt);
    assert.equal(item.attempts[0].activity.provider, "agent:worker");
    assert.equal(item.attempts[0].lease, "unexpired");
    assert.ok(item.blockers.includes("verification-missing"));
    assert.equal(JSON.stringify(observed.data).includes("worker edited"), false);
    assert.equal(JSON.stringify(observed.data).includes(work().objective), false);
    assert.equal(f.invoke().data.snapshot, baseline.data.snapshot);
    assert.equal(spawnSync(process.execPath, [cli, "--repo", f.root, "--activity", "--activity"]).status, 1);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("a transferred or blocked Attempt cannot look healthy from another worker's heartbeat", async () => {
  const f = fixture();
  try {
    const refs = { taskId: "task:1", attemptId: "attempt:1" };
    const other = { id: "agent:next", kind: "agent" as const };
    await f.append("one", [
      ...successfulExecution().slice(0, 5),
      event("attempt.lease-transferred", {
        fromLeaseId: "lease:1", worker: other, reason: "handoff",
        lease: { id: "lease:2", workspaceId: "workspace:2", resourceClaims: [{ kind: "path", resource: "src" }],
          acquiredAt: "2026-08-20T04:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z" },
      }, refs),
      event("attempt.blocked", {reason: "sensitive blocker"}, { ...refs, actor: other }),
      event("attempt.activity-observed", {state: "working", detail: "late", source: "new", authority: "observation"}, { ...refs, actor: other }),
    ]);
    const result = f.invoke("--activity");
    assert.equal(result.code, 0);
    const row = result.data.works[0];
    assert.equal(row.attempts[0].workerId, other.id);
    assert.equal(row.attempts[0].state, "blocked");
    assert.equal(row.attempts[0].activity, null);
    assert.equal(row.lastMilestone.type, "attempt.blocked");
    assert.equal(JSON.stringify(row).includes("sensitive blocker"), false);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("activity reports incomplete data and a pending verifier without asserting process liveness", async () => {
  const f = fixture();
  try {
    await f.append("one", [...successfulExecution(),
      event("verification.started", { verificationId: "verification:1", contractRevision: 1 },
        {actor: { id: "agent:verifier", kind: "verifier" }}),
    ]);
    await f.append("bad", [created("work:2")]);
    writeFileSync(join(f.directory("bad"), "events.jsonl"), "invalid committed record\n");
    const result = f.invoke("--activity");
    assert.equal(result.code, 2);
    assert.equal(result.data.coverage, "incomplete");
    const current = result.data.works[0];
    assert.equal(current.verification.active.actorId, "agent:verifier");
    assert.equal(current.verification.latest, null);
    assert.equal(current.attempts[0].state, "finished");
    assert.equal(current.lastMilestone.type, "verification.started");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("independent worker timestamps remain separate even when one worker clock is ahead", async () => {
  const f = fixture();
  try {
    const events = successfulExecution().slice(0, 5);
    await f.append("one", events);
    const second = events.map(e => ({
      ...e, workId: "work:2", streamId: "stream:work:2",
      ...(e.type === "work.created" ? {payload: {contract: work({ id: "work:2" }), revision: 1}} : {}),
      ...(e.type === "attempt.activity-observed" ? {
        recordedAt: "2099-01-01T00:00:00.000Z",
        payload: {...e.payload, state: "waiting", source: "worker:second"},
      } : {}),
    } as HarnessEvent));
    await f.append("two", second);
    const {data,code} = f.invoke("--activity");
    assert.equal(code, 0);
    const [one,two] = data.works;
    assert.equal(one.attempts[0].activity.state, "working");
    assert.equal(two.attempts[0].activity.state, "waiting");
    assert.equal(two.attempts[0].activity.ageSeconds, null);
    assert.equal(two.lastMilestone.type, "attempt.started");
    assert.equal(f.invoke("--work", "work:2", "--activity").data.works.length, 1);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
