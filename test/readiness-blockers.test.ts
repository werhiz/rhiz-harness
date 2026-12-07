import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  acceptanceReadiness,
  acceptanceReadinessFor,
  CONTINUABLE_WORK_STATES,
  isContinuableWorkState,
  isTerminalWorkState,
  projectBoard,
  READINESS_BLOCKER_CODES,
  TERMINAL_WORK_STATES,
  type AcceptanceReadiness,
  type BoardProjection,
  type ReadinessBlockerCode,
} from "../src/board.js";
import { summarizeOperatorWork } from "../src/operator.js";
import type { HarnessEvent } from "../src/schemas.js";
import {
  event,
  human,
  ingestedExecution,
  passingVerificationSequence,
  reviewer,
  successfulExecution,
  verificationStart,
  verifier,
  work,
  worker,
} from "./helpers.js";

// The Board is the one owner of why a Work is not ready. Every sentence it
// writes must carry exactly one typed code, so no reader has to parse prose.

function reviewedContract(maxAttempts = 3) {
  const contract = work();
  return work({
    workerPolicy: { ...contract.workerPolicy, maxAttempts },
    verificationPolicy: { ...contract.verificationPolicy, reviewRequired: true },
  });
}

function review(status: "pass" | "fail", reviewId = "review:1"): HarnessEvent[] {
  return [
    event("review.started", { reviewId, contractRevision: 1 }, { actor: reviewer }),
    event("review.result", { reviewId, contractRevision: 1, status, summary: `review ${status}` }, { actor: reviewer }),
  ];
}

function attestationOnly(): HarnessEvent[] {
  const contract = work({
    acceptanceCriteria: [{ id: "criterion:behavior", description: "A design call", required: true }],
    requiredEvidence: [],
    verificationPolicy: {
      required: true,
      independentActor: true,
      reviewRequired: false,
      falsifiabilityExemptions: [{
        criterionId: "criterion:behavior",
        reason: "human-judgment",
        justification: "acceptance here is a design call",
        authorizedBy: human,
      }],
    },
  });
  return [
    ...successfulExecution(contract),
    verificationStart(),
    event("verification.result", {
      verificationId: "verification:1",
      contractRevision: 1,
      status: "pass",
      criterionResults: [{
        criterionId: "criterion:behavior",
        status: "pass",
        evidence: [{ id: "proof:design", kind: "test", digest: "sha256:def" }],
      }],
      evidenceSatisfaction: [],
      falsifiability: {
        provenCriteria: [],
        exemptedCriteria: [{ criterionId: "criterion:behavior", reason: "human-judgment", authorizedBy: human }],
      },
    }, { actor: verifier }),
  ];
}

function withoutFinish(events: readonly HarnessEvent[]): HarnessEvent[] {
  return events.filter((item) => item.type !== "attempt.finished");
}

function assertAligned(readiness: AcceptanceReadiness): readonly ReadinessBlockerCode[] {
  assert.equal(readiness.blockers.length, readiness.reasons.length, "one blocker per reason");
  assert.deepEqual(readiness.blockers.map((blocker) => blocker.reason), readiness.reasons, "same text, same order");
  assert.equal(readiness.ready, readiness.blockers.length === 0);
  for (const blocker of readiness.blockers) assert.ok(READINESS_BLOCKER_CODES.includes(blocker.code), blocker.code);
  return readiness.blockers.map((blocker) => blocker.code);
}

function codesOf(board: BoardProjection): readonly ReadinessBlockerCode[] {
  return assertAligned(acceptanceReadiness(board));
}

const verified = (): BoardProjection => projectBoard([...successfulExecution(), ...passingVerificationSequence()]);

const cases: { name: string; board: () => BoardProjection; codes: ReadinessBlockerCode[] }[] = [
  { name: "no contract", board: () => projectBoard([]), codes: ["contract-unavailable"] },
  { name: "ready", board: verified, codes: [] },
  { name: "unverified", board: () => projectBoard(successfulExecution()), codes: ["verification-missing"] },
  {
    name: "integration without head proof",
    board: () => {
      const board = verified();
      return { ...board, integration: { headProof: null, checkpoints: {} } as unknown as BoardProjection["integration"] };
    },
    codes: ["integration-head-verification-missing"],
  },
  {
    name: "finished without a guarded write",
    board: () => projectBoard(successfulExecution().filter((item) => item.type !== "guard.evaluated")),
    codes: ["candidate-unproduced", "verification-missing"],
  },
  {
    name: "claimed candidate without a guarded write",
    board: () => projectBoard([...ingestedExecution(), ...passingVerificationSequence()]),
    codes: ["authorship-unproven"],
  },
  {
    name: "criteria and evidence the verification never covered",
    board: () => {
      const board = verified();
      const contract = board.contract!;
      return {
        ...board,
        contract: {
          ...contract,
          acceptanceCriteria: [...contract.acceptanceCriteria, { id: "criterion:extra", description: "Extra", required: true }],
          requiredEvidence: [
            ...contract.requiredEvidence,
            { id: "evidence:extra", description: "Extra", acceptedKinds: ["test"], required: true },
          ],
        },
      };
    },
    codes: ["criterion-unproven", "evidence-unsatisfied"],
  },
  { name: "attestation without review", board: () => projectBoard(attestationOnly()), codes: ["attestation-needs-review"] },
  {
    name: "failed review",
    board: () => projectBoard([...successfulExecution(), ...passingVerificationSequence(), ...review("fail")]),
    codes: ["review-failed"],
  },
  {
    name: "failed required review",
    board: () => projectBoard([...successfulExecution(reviewedContract()), ...passingVerificationSequence(), ...review("fail")]),
    codes: ["review-failed", "review-missing"],
  },
  {
    name: "required review missing",
    board: () => projectBoard([...successfulExecution(reviewedContract()), ...passingVerificationSequence()]),
    codes: ["review-missing"],
  },
  {
    name: "open decision",
    board: () => projectBoard([
      ...successfulExecution(),
      ...passingVerificationSequence(),
      event("decision.requested", { decisionId: "decision:1", question: "Proceed?", choices: [] }),
    ]),
    codes: ["decisions-open"],
  },
  { name: "parked", board: () => ({ ...verified(), parkedReason: "waiting for a ruling" }), codes: ["parked"] },
  {
    name: "attempt still running",
    board: () => projectBoard(withoutFinish(successfulExecution())),
    codes: ["authorship-unproven", "verification-missing", "attempt-active"],
  },
  {
    name: "verification running",
    board: () => projectBoard([...successfulExecution(), verificationStart()]),
    codes: ["verification-missing", "verification-active"],
  },
  {
    name: "review running",
    board: () => projectBoard([
      ...successfulExecution(),
      ...passingVerificationSequence(),
      event("review.started", { reviewId: "review:live", contractRevision: 1 }, { actor: reviewer }),
    ]),
    codes: ["review-active"],
  },
];

for (const item of cases) {
  test(`readiness blockers mirror reasons: ${item.name}`, () => {
    assert.deepEqual(codesOf(item.board()), item.codes);
  });
}

test("every blocker code is produced by at least one board above, and the list is closed", () => {
  const seen = new Set(cases.flatMap((item) => codesOf(item.board())));
  seen.add("self-acceptance");
  assert.deepEqual([...READINESS_BLOCKER_CODES].sort(), [...seen].sort());
  assert.equal(new Set(READINESS_BLOCKER_CODES).size, READINESS_BLOCKER_CODES.length);
});

test("an execution actor accepting its own work is a typed blocker, last, with the same text", () => {
  const board = verified();
  const own = acceptanceReadinessFor(board, worker);
  assert.equal(own.ready, false);
  assert.deepEqual(assertAligned(own), ["self-acceptance"]);
  assert.equal(own.reasons.at(-1), "an execution actor cannot accept its own work");
  const independent = acceptanceReadinessFor(board, human);
  assert.equal(independent.ready, true);
  assert.deepEqual(assertAligned(independent), []);

  const accepted = projectBoard([
    ...successfulExecution(),
    ...passingVerificationSequence(),
    event("work.accepted", { reason: "self", contractRevision: 1 }, { actor: worker }),
  ]);
  assert.equal(accepted.state, "ready");
  assert.equal(accepted.violations.at(-1)?.code, "acceptance-preconditions-not-met");
  assert.equal(accepted.violations.at(-1)?.detail, "an execution actor cannot accept its own work");
});

test("terminal and continuable Work states have one owner", () => {
  assert.deepEqual([...TERMINAL_WORK_STATES], ["accepted", "rejected", "cancelled"]);
  assert.deepEqual([...CONTINUABLE_WORK_STATES], ["proposed", "verifying", "unverifiable", "failed"]);
  for (const state of ["accepted", "rejected", "cancelled"] as const) assert.equal(isTerminalWorkState(state), true);
  for (const state of ["failed", "ready", "proposed", "parked"] as const) assert.equal(isTerminalWorkState(state), false);
  for (const state of ["proposed", "verifying", "unverifiable", "failed"] as const) assert.equal(isContinuableWorkState(state), true);
  for (const state of ["accepted", "ready", "running", "reviewing"] as const) assert.equal(isContinuableWorkState(state), false);
});

function nextOf(events: readonly HarnessEvent[]) {
  const status = summarizeOperatorWork(events);
  assert.equal(status.violations, 0);
  return { nextAction: status.nextAction, nextActionReason: status.nextActionReason };
}

test("nextAction: a failed independent review", () => {
  assert.deepEqual(nextOf([...successfulExecution(), ...passingVerificationSequence(), ...review("fail")]), {
    nextAction: "review",
    nextActionReason: "the latest independent review failed; obtain a passing independent review, or amend or reject the Work",
  });
});

test("nextAction: a required review missing after verification", () => {
  assert.deepEqual(nextOf([...successfulExecution(reviewedContract()), ...passingVerificationSequence()]), {
    nextAction: "review",
    nextActionReason: "verified, waiting on an independent review",
  });
});

test("nextAction: an attestation waits on an independent review", () => {
  assert.deepEqual(nextOf(attestationOnly()), {
    nextAction: "review",
    nextActionReason: "verified, waiting on an independent review",
  });
});

test("nextAction: an active attempt", () => {
  assert.deepEqual(nextOf(withoutFinish(successfulExecution())), {
    nextAction: "resume",
    nextActionReason: "1 attempt(s) have no terminal event",
  });
});

test("nextAction: a spent attempt budget", () => {
  const contract = work();
  assert.deepEqual(nextOf(successfulExecution(work({ workerPolicy: { ...contract.workerPolicy, maxAttempts: 1 } }))), {
    nextAction: "none",
    nextActionReason: "attempt budget 1 is spent; amend or reject the Work",
  });
});

test("nextAction: unverified Work resumes with the Board's first reason", () => {
  assert.deepEqual(nextOf(successfulExecution()), {
    nextAction: "resume",
    nextActionReason: "required passing verification for the current contract revision is missing",
  });
});

test("nextAction: ready", () => {
  assert.deepEqual(nextOf([...successfulExecution(), ...passingVerificationSequence()]), {
    nextAction: "accept",
    nextActionReason: "independently verified and ready for acceptance",
  });
});

test("operator and follow-through decide from blocker codes and Board state sets, never from sentences", () => {
  const root = new URL("../../", import.meta.url);
  for (const file of ["src/operator.ts", "src/follow-through.ts"]) {
    const source = readFileSync(new URL(file, root), "utf8");
    assert.doesNotMatch(source, /reason\.includes\(/, `${file} matches readiness sentences`);
    assert.doesNotMatch(source, /\.includes\(\s*["'`]independent/, `${file} matches readiness sentences`);
    assert.doesNotMatch(
      source,
      /["']accepted["'][^;{}]{0,120}["']rejected["'][^;{}]{0,120}["']cancelled["']/,
      `${file} re-declares the terminal Work states`,
    );
    assert.doesNotMatch(
      source,
      /["']proposed["'][^;{}]{0,120}["']verifying["'][^;{}]{0,120}["']unverifiable["']/,
      `${file} re-declares the continuable Work states`,
    );
  }
  const crew = readFileSync(new URL("src/crew.ts", root), "utf8");
  assert.doesNotMatch(
    crew,
    /["']proposed["'][^;{}]{0,120}["']verifying["'][^;{}]{0,120}["']unverifiable["']/,
    "src/crew.ts re-declares the continuable Work states",
  );
});
