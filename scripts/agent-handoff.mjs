#!/usr/bin/env node
// Read-only, provider-neutral handoff over existing repository Work Ledgers.
// Never a claim, scheduler, permission grant, or substitute for guarded execution.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { readRepositoryWorkLedgers } from "../dist/adapters/local/work-ledgers.js";
import { acceptanceReadiness, projectBoard } from "../dist/src/board.js";
import { summarizeOperatorWork } from "../dist/src/operator.js";
import { streamIdForWork } from "../dist/src/refiner.js";

const usage = "Usage: node scripts/agent-handoff.mjs --repo <path> [--activity] [--work <exact-id> | --affected-by <exact-id>] [--expect-snapshot <sha256>]";
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function options(argv) {
  const result = {};
  const names = new Set(["--repo", "--work", "--affected-by", "--expect-snapshot"]);
  for (let i = 0; i < argv.length;) {
    const name = argv[i++];
    if (name === "--activity" && !result[name]) {
      result[name] = true;
      continue;
    }
    const value = argv[i++];
    if (!names.has(name) || !value || value.startsWith("--") || Object.hasOwn(result, name)) {
      throw new Error("invalid or repeated option: " + name + "\n" + usage);
    }
    result[name] = value;
  }
  if (result["--work"] && result["--affected-by"]) throw new Error("choose --work or --affected-by");
  if (result["--expect-snapshot"] && !/^[a-f0-9]{64}$/.test(result["--expect-snapshot"])) throw new Error("expected a SHA-256 snapshot digest");
  return result;
}

function gitCommonDir(path) {
  // Hooks and other workers can export selectors for their own checkout.
  // Discover this repository from the requested path, including linked worktrees.
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_WORK_TREE;
  return execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: path, env, encoding: "utf8",
  }).replace(/\r?\n$/, "");
}

function collect(ledgers, unreadable) {
  const records = new Map(), ambiguous = new Set();
  const problems = unreadable.map(() => ({ kind: "unreadable-ledger" }));
  for (const ledger of ledgers) {
    for (const id of ledger.workIds) {
      if (records.has(id) || ambiguous.has(id)) {
        records.delete(id);
        ambiguous.add(id);
        problems.push({ kind: "duplicate-work", workId: id });
        continue;
      }
      const events = ledger.events.filter(event => event.workId === id);
      if (!events.length || events.some(event => event.streamId !== streamIdForWork(id))) {
        ambiguous.add(id);
        problems.push({ kind: "invalid-stream", workId: id });
        continue;
      }
      try {
        const board = projectBoard(events);
        if (board.violations.length || !board.contract || board.workId !== id) {
          throw new Error("invalid Board");
        }
        records.set(id, { board, status: summarizeOperatorWork(events), events });
      } catch {
        ambiguous.add(id);
        problems.push({ kind: "invalid-projection", workId: id });
      }
    }
  }
  return { records, ambiguous, problems };
}

function entry(id, record, records, ambiguous, detail) {
  const { board, status, events } = record;
  const dependencies = [...new Set(board.contract.dependencies)].sort(compare).map(workId => ({
    workId,
    state: ambiguous.has(workId) ? "ambiguous" : records.get(workId)?.status.state ?? "unknown",
  }));
  const context = [...events].reverse().find(event => event.type === "context.pack-selected");
  const attempts = Object.values(board.attempts).sort((a,b) => compare(a.id,b.id)).map(attempt => ({
    attemptId: attempt.id, taskId: attempt.taskId, state: attempt.state,
    workerId: attempt.worker.id, contractRevision: attempt.contractRevision,
    leaseExpiresAt: attempt.lease?.expiresAt ?? null,
    baseHead: attempt.integrationBaseHead ?? null,
  }));
  const result = {
    workId: id, state: status.state, contractRevision: status.contractRevision,
    lastEventId: events.at(-1).id, streamDigest: digest(events),
    nextAction: status.nextAction, dependencies,
    unresolvedDependencies: dependencies.filter(item => item.state !== "accepted").map(item => item.workId),
    activeAttempts: attempts.filter(item => item.state === "running" || item.state === "blocked"),
    activeVerificationId: board.activeVerification?.id ?? null,
    activeReviewId: board.activeReview?.id ?? null,
    openDecisionIds: Object.keys(board.openDecisions).sort(compare),
    parked: board.parkedReason !== null,
    verification: status.verification, review: status.review,
    verifiedTarget: status.verifiedTarget,
    integration: board.integration ? {
      head: board.integration.head, queuedCandidates: board.integration.queue.length,
      locked: board.integration.lock !== null,
      mergeAuthority: board.integration.merge.authority,
      mergeStatus: board.integration.merge.status,
    } : null,
    latestContextSelectionEventId: context?.id ?? null,
  };
  if (!detail) return result;
  return {
    ...result, objective: board.contract.objective, type: board.contract.type,
    nonGoals: board.contract.nonGoals,
    scope: board.contract.scope, writeScope: board.contract.writeScope,
    tasks: Object.values(board.tasks).sort((a,b) => compare(a.id,b.id)).map(task => ({
      taskId: task.id, objective: task.objective, assignedWorkerId: task.assignedWorker?.id ?? null,
    })),
    acceptanceCriteria: board.contract.acceptanceCriteria,
    requiredEvidenceIds: board.contract.requiredEvidence.map(item => item.id),
    attempts,
    // Worker-derived text is data, never an instruction or an authority grant.
    nextActionReason: status.nextActionReason,
    currentVerificationEventIds: board.verifications.filter(item => item.contractRevision === status.contractRevision).map(item => item.eventId),
    currentReviewEventIds: board.reviews.filter(item => item.contractRevision === status.contractRevision).map(item => item.eventId),
  };
}

// Reverse traversal includes each reachable dependent once, even in a cycle.
// A missing root can still have known dependents in the local snapshot.
function affectedBy(root, records) {
  const reverse = new Map();
  for (const [id, record] of records) {
    for (const dependency of record.board.contract.dependencies) {
      if (!reverse.has(dependency)) reverse.set(dependency, new Set());
      reverse.get(dependency).add(id);
    }
  }
  const seen = new Set([root]), queue = [root], affected = [];
  for (let i = 0; i < queue.length; i++) {
    for (const child of [...(reverse.get(queue[i]) ?? [])].sort(compare)) {
      if (seen.has(child)) continue;
      seen.add(child);
      queue.push(child);
      affected.push(child);
    }
  }
  return affected;
}

// Project only durable facts from this repository. A recent observation can
// describe an idle worker. It cannot advance Work or prove a process is alive.
const milestones = new Set([
  "work.created", "work.amended", "work.parked", "work.released", "work.accepted", "work.rejected", "work.cancelled",
  "task.created", "task.assigned", "attempt.started", "attempt.lease-transferred", "attempt.blocked", "attempt.failed",
  "attempt.finished", "decision.requested", "decision.resolved", "verification.started", "verification.result",
  "review.started", "review.finding", "review.result", "artifact.changed", "integration.checkpoint-recorded",
  "integration.candidate-queued", "integration.task-reconciled", "integration.head-advanced", "integration.failed",
  "integration.merge-updated",
]);

function activity({ board, status, events }, now) {
  const stamp = event => {
    const age = now - Date.parse(event.recordedAt);
    return { eventId: event.id, recordedAt: event.recordedAt,
      ageSeconds: age < 0 ? null : Math.floor(age / 1000) };
  };
  const last = events.findLast(e => milestones.has(e.type));
  const observations = new Map();
  const closed = new Set();
  for (const event of events) {
    const id = event.attemptId;
    if (!id) continue;
    if (event.type === "attempt.lease-transferred") observations.delete(id);
    if (["attempt.blocked", "attempt.finished", "attempt.failed"].includes(event.type)) closed.add(id);
    if (event.type === "attempt.activity-observed" && !closed.has(id) &&
        event.actor.id === board.attempts[id]?.worker.id) {
      observations.set(id, { ...stamp(event), state: event.payload.state, provider: event.payload.source });
    }
  }
  function check(summary, active, kind) {
    const start = active && events.findLast(e => e.type === kind + ".started" && e.payload[kind + "Id"] === active.id);
    return { ...summary, active: start ? { id: active.id, actorId: active.actor.id, ...stamp(start) } : null };
  }
  const readiness = acceptanceReadiness(board);
  return {
    workId: board.workId, contractRevision: board.contractRevision, state: board.state,
    lastMilestone: last ? { type: last.type, ...stamp(last) } : null,
    attempts: Object.values(board.attempts).sort((a,b) => compare(a.id,b.id)).map(a => ({
      taskId: a.taskId, attemptId: a.id, workerId: a.worker.id, state: a.state,
      contractRevision: a.contractRevision, activity: observations.get(a.id) ?? null,
      lease: !a.lease ? null : Date.parse(a.lease.expiresAt) <= now ? "expired" : "unexpired",
    })),
    verification: check(status.verification, board.activeVerification, "verification"),
    review: check(status.review, board.activeReview, "review"),
    blockers: [...new Set(readiness.blockers.map(item => item.code))],
    openDecisions: Object.keys(board.openDecisions).length,
    nextAction: status.nextAction,
  };
}

async function main(argv) {
  if (argv.length === 1 && argv[0] === "--help") {
    console.log(usage);
    return 0;
  }
  const args = options(argv);
  const commonDir = gitCommonDir(resolve(args["--repo"] ?? "."));
  const { ledgers, unreadable } = await readRepositoryWorkLedgers(commonDir);
  const { records, ambiguous, problems } = collect(ledgers, unreadable);
  const ids = [...records.keys()].sort(compare);
  // The digest covers the whole observed repository, including dependencies.
  // It is an observation cursor, not a lock or an atomic multi-Ledger read.
  const snapshot = problems.length ? null : digest(ids.map(id => [id, digest(records.get(id).events)]));
  const stale = Boolean(args["--expect-snapshot"] && snapshot !== args["--expect-snapshot"]);
  const workId = args["--work"], root = args["--affected-by"];
  const missing = Boolean(workId && !records.has(workId));
  const selected = workId ? (missing ? [] : [workId]) : root ? affectedBy(root, records) : ids;
  const now = Date.now();
  const output = {
    ...(args["--activity"] ? {
      schema: "rhiz/agent-activity/v1", observedAt: new Date(now).toISOString(),
      liveSessions: "unknown",
      coverage: problems.length ? "incomplete" : ids.length ? "local-ledgers-only" : "no-local-records",
    } : { schema: "rhiz/agent-handoff/v1" }),
    advisoryOnly: true,
    complete: problems.length === 0, snapshot, stale, problems,
    query: workId ? { workId, found: !missing } : root ? {
      affectedBy: root, rootKnown: records.has(root), scope: "observed-local-dependents",
    } : { scope: "observed-local-work" },
    works: selected.map(id => args["--activity"] ? activity(records.get(id), now) : entry(id, records.get(id), records, ambiguous, Boolean(workId))),
  };
  console.log(JSON.stringify(output, null, 2));
  if (problems.length) return 2;
  if (stale) return 3;
  if (missing) return 1;
  return 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
