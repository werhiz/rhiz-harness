import assert from "node:assert/strict";
import test from "node:test";

import { InMemoryEventLedger } from "../src/ledger.js";
import { acceptanceReadiness, projectBoard } from "../src/board.js";
import { closeOrphanedAttempts, summarizeOperatorWork } from "../src/operator.js";
import type { HarnessEvent } from "../src/schemas.js";
import {
  event,
  passingVerification,
  passingVerificationSequence,
  successfulExecution,
  reviewer,
  verifier,
  verificationStart,
  work,
} from "./helpers.js";

function reviewedContract(maxAttempts = 3) {
  const contract = work();
  return work({
    workerPolicy: { ...contract.workerPolicy, maxAttempts },
    verificationPolicy: { ...contract.verificationPolicy, reviewRequired: true },
  });
}

function assertUnverifiedAction(events: readonly HarnessEvent[], action: "resume" | "none") {
  const status = summarizeOperatorWork(events);
  assert.equal(status.violations, 0);
  assert.equal(status.readiness.ready, false);
  assert.equal(status.nextAction, action);
  assert.doesNotMatch(status.nextActionReason, /^verified, waiting on an independent review/);
  return status;
}

test("review-required Work with no attempt must execute before it can be reviewed", () => {
  assertUnverifiedAction([event("work.created", { contract: reviewedContract(), revision: 1 })], "resume");
});

test("review-required execution without passing verification remains resumable", () => {
  assertUnverifiedAction(successfulExecution(reviewedContract()), "resume");
});

test("review-required Work with an orphaned attempt offers resume rather than impossible review", () => {
  const events = successfulExecution(reviewedContract()).filter((item) => item.type !== "attempt.finished");
  const status = assertUnverifiedAction(events, "resume");
  assert.equal(status.attempts.active, 1);
});

test("closing a review-required orphan preserves its recovery action", async () => {
  const ledger = new InMemoryEventLedger();
  for (const item of successfulExecution(reviewedContract()).filter((item) => item.type !== "attempt.finished")) {
    await ledger.append(item);
  }
  const closed = await closeOrphanedAttempts({ ledger, streamId: "stream:work:1" });
  assert.deepEqual(closed, ["attempt:1"]);
  const status = assertUnverifiedAction(await ledger.replay("stream:work:1"), "resume");
  assert.equal(status.attempts.failed, 1);
  assert.equal(status.attempts.active, 0);
});

test("a failed verification on review-required Work offers another bounded attempt", () => {
  const events = [
    ...successfulExecution(reviewedContract()),
    verificationStart(),
    event("verification.result", {
      verificationId: "verification:1",
      contractRevision: 1,
      status: "fail",
      criterionResults: [{ criterionId: "criterion:tests", status: "fail", evidence: [] }],
      evidenceSatisfaction: [],
      falsifiability: { provenCriteria: ["criterion:tests"], exemptedCriteria: [] },
    }, { actor: verifier }),
  ];
  const status = assertUnverifiedAction(events, "resume");
  assert.equal(status.verification.latest, "fail");
});

test("exhausted unverified Work reports its budget instead of requesting impossible review", () => {
  const status = assertUnverifiedAction(successfulExecution(reviewedContract(1)), "none");
  assert.match(status.nextActionReason, /attempt budget 1 is spent/);
});

test("qualifying verification still directs review-required Work to review", () => {
  const status = summarizeOperatorWork([
    ...successfulExecution(reviewedContract()),
    ...passingVerificationSequence(),
  ]);
  assert.equal(status.violations, 0);
  assert.equal(status.verification.latest, "pass");
  assert.equal(status.nextAction, "review");
  assert.equal(status.readiness.ready, false);
});

test("verified Work may be reviewed even after its execution budget is spent", () => {
  const status = summarizeOperatorWork([
    ...successfulExecution(reviewedContract(1)),
    ...passingVerificationSequence(),
  ]);
  assert.equal(status.violations, 0);
  assert.equal(status.attempts.total, status.attempts.budget);
  assert.equal(status.nextAction, "review");
});

const resumeService = { id: "service:operator-resume", kind: "service" } as const;

test("a process killed during verification is closed by an abandonment, never a forged verdict", async () => {
  const ledger = new InMemoryEventLedger();
  const original = [...successfulExecution(reviewedContract()), verificationStart()];
  for (const item of original) await ledger.append(item);
  assert.deepEqual(await closeOrphanedAttempts({ ledger, streamId: "stream:work:1" }), []);

  const after = await ledger.replay("stream:work:1");
  assert.deepEqual(after.slice(0, original.length), original);
  assert.equal(after.length, original.length + 1);
  const abandoned = after.at(-1)!;
  assert.equal(abandoned.type, "verification.abandoned");
  assert.equal(abandoned.actor.id, resumeService.id);
  assert.equal(after.filter((item) => item.type === "verification.result").length, 0);

  const board = projectBoard(after);
  assert.equal(board.violations.length, 0);
  assert.equal(board.activeVerification, null);
  assert.equal(board.verifications.length, 0);
  assert.equal(board.abandonedVerifications.length, 1);
  assert.equal(board.abandonedVerifications[0]?.verificationId, "verification:1");
  const status = summarizeOperatorWork(after);
  assert.equal(status.verification.count, 0);
  assert.equal(status.verification.latest, null);
  assert.equal(status.readiness.ready, false);

  // A fresh independent verification can start, complete, and then Work is acceptable.
  const fresh = passingVerificationSequence(verifier, 1, "verification:2");
  const verified = [...after, ...fresh];
  const verifiedBoard = projectBoard(verified);
  assert.equal(verifiedBoard.violations.length, 0);
  assert.equal(verifiedBoard.verifications.length, 1);
  assert.equal(acceptanceReadiness(verifiedBoard).ready, !reviewedContract().verificationPolicy.reviewRequired);
});

test("an abandoned verification never counts toward acceptance", async () => {
  const base = [...successfulExecution(work()), verificationStart()];
  const ledger = new InMemoryEventLedger();
  for (const item of base) await ledger.append(item);
  await closeOrphanedAttempts({ ledger, streamId: "stream:work:1" });
  const board = projectBoard([
    ...(await ledger.replay("stream:work:1")),
    event("work.accepted", { reason: "Premature after abandonment", contractRevision: 1 }),
  ]);
  assert.notEqual(board.state, "accepted");
  assert.equal(board.violations.at(-1)?.code, "acceptance-preconditions-not-met");

  const fresh = projectBoard([
    ...(await ledger.replay("stream:work:1")),
    ...passingVerificationSequence(verifier, 1, "verification:2"),
    event("work.accepted", { reason: "Fresh verification passed", contractRevision: 1 }),
  ]);
  assert.equal(fresh.state, "accepted");
  assert.equal(fresh.violations.length, 0);
});

test("a late result from the abandoned verifier is a violation", async () => {
  const ledger = new InMemoryEventLedger();
  for (const item of [...successfulExecution(work()), verificationStart()]) await ledger.append(item);
  await closeOrphanedAttempts({ ledger, streamId: "stream:work:1" });
  const board = projectBoard([...(await ledger.replay("stream:work:1")), passingVerification()]);
  assert.equal(board.violations.at(-1)?.code, "verification-not-active");
  assert.equal(board.verifications.length, 0);
});

test("abandoning a recheck retires earlier approvals and requires a fresh verification ID", () => {
  const prior = [
    ...successfulExecution(reviewedContract()), ...passingVerificationSequence(),
    event("review.started", { reviewId: "review:prior", contractRevision: 1 }, { actor: reviewer }),
    event("review.result", {
      reviewId: "review:prior", contractRevision: 1, status: "pass", summary: "original candidate",
    }, { actor: reviewer }),
  ];
  assert.equal(acceptanceReadiness(projectBoard(prior)).ready, true);
  const interrupted = verificationStart(verifier, 1, "verification:2");
  assert.equal(summarizeOperatorWork([...prior.slice(0, -2), interrupted]).nextAction, "resume");
  const abandoned = [...prior, interrupted, event("verification.abandoned", {
    verificationId: "verification:2", contractRevision: 1, reason: "interrupted",
  }, { actor: resumeService })];
  const state = assertUnverifiedAction(abandoned, "resume");
  assert.equal(state.state, "verifying");
  assert.equal(state.verification.count, 1, "keep the original result for history");
  const reused = projectBoard([...abandoned, verificationStart(verifier, 1, "verification:2")]);
  assert.equal(reused.activeVerification, null);
  assert.equal(reused.violations.at(-1)?.code, "verification-not-active");
  const fresh = verificationStart(verifier, 1, "verification:3");
  const late = projectBoard([...abandoned, fresh, passingVerification(verifier, 1, "verification:2")]);
  assert.equal(late.violations.at(-1)?.code, "verification-not-active");
  assert.equal(late.activeVerification?.id, "verification:3");
  const verified = [...abandoned, fresh, passingVerification(verifier, 1, "verification:3")];
  assert.equal(summarizeOperatorWork(verified).nextAction, "review");
  assert.equal(acceptanceReadiness(projectBoard(verified)).ready, false);
});

test("abandonment must match the active verification id and revision", () => {
  const base = [...successfulExecution(work()), verificationStart()];
  const wrongId = projectBoard([
    ...base,
    event("verification.abandoned", { verificationId: "verification:other", contractRevision: 1, reason: "x" }, { actor: resumeService }),
  ]);
  assert.equal(wrongId.violations.at(-1)?.code, "verification-not-active");
  assert.notEqual(wrongId.activeVerification, null);
  const wrongRevision = projectBoard([
    ...base,
    event("verification.abandoned", { verificationId: "verification:1", contractRevision: 2, reason: "x" }, { actor: resumeService }),
  ]);
  assert.equal(wrongRevision.violations.at(-1)?.code, "verification-not-active");
  assert.notEqual(wrongRevision.activeVerification, null);
  const noActive = projectBoard([
    ...successfulExecution(work()),
    event("verification.abandoned", { verificationId: "verification:1", contractRevision: 1, reason: "x" }, { actor: resumeService }),
  ]);
  assert.equal(noActive.violations.at(-1)?.code, "verification-not-active");
  const byVerifier = projectBoard([
    ...base,
    event("verification.abandoned", { verificationId: "verification:1", contractRevision: 1, reason: "x" }, { actor: verifier }),
  ]);
  assert.equal(byVerifier.violations.at(-1)?.code, "verification-not-active");
});

test("a verification its verifier can recover is not abandoned unless the caller says so", async () => {
  const ledger = new InMemoryEventLedger();
  const started = event("verification.started", { verificationId: "verification:1", contractRevision: 1 }, {
    actor: verifier,
    evidence: [{ kind: "receipt", id: "verification-recovery:v1", digest: `sha256:${"a".repeat(64)}` }],
  });
  for (const item of [...successfulExecution(work()), started]) await ledger.append(item);
  await assert.rejects(closeOrphanedAttempts({ ledger, streamId: "stream:work:1" }), /recoverable by its original verifier/);
  await closeOrphanedAttempts({ ledger, streamId: "stream:work:1", abandonRecoverableVerification: true });
  assert.equal(projectBoard(await ledger.replay("stream:work:1")).activeVerification, null);
});

test("a terminal verifier refusal may still resume without manufacturing a second result",async()=>{
  const ledger=new InMemoryEventLedger();
  const events=[
    ...successfulExecution(reviewedContract()),
    verificationStart(),
    event("verification.result",{
      verificationId:"verification:1",
      contractRevision:1,
      status:"fail",
      criterionResults:[{criterionId:"criterion:tests",status:"fail",evidence:[]}],
      evidenceSatisfaction:[],
      falsifiability:{provenCriteria:["criterion:tests"],exemptedCriteria:[]},
    },{actor:verifier}),
  ];
  for(const item of events)await ledger.append(item);
  assert.deepEqual(await closeOrphanedAttempts({ledger,streamId:"stream:work:1"}),[]);
});
