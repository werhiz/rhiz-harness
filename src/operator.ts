import {
  acceptanceReadiness,
  attemptsWithoutCandidate,
  candidateUnproduced,
  isBlockingReviewSeverity,
  isTerminalWorkState,
  projectBoard,
  type BoardProjection,
  type ReadinessBlocker,
  type TerminalWorkState,
} from "./board.js";
import type { EventLedger } from "./ledger.js";
import type { RefinerBridge } from "./refiner-bridge.js";
import { countHumanInterventions, deriveWorkRecord, type RefinerAnalysis } from "./refiner.js";
import { computeRouterEvidenceFromEvents, type RouterEvidence } from "./router.js";
import {
  ActorRefSchema,
  WorkCorrectionSchema,
  type WorkCorrection,
  parseHarnessEvent,
  type ActorRef,
  type EvidenceRef,
  type HarnessEvent,
  type ObservedUsage,
  type RefinerProposal,
  type WorkState,
} from "./schemas.js";

/**
 * The operator loop: start, status, resume, review, accept.
 *
 * These are the human verbs over one Work item. None of them is a second
 * owner of any fact. Status is a projection of the Board; review and accept
 * append the same typed events every other caller appends, and every write is
 * projected in memory first, so an event the Board would refuse is never
 * written to an append-only Ledger in the first place.
 *
 * Acceptance is where learning starts. The Refiner consumes closed Work and
 * `ready` is not closed, so until this module existed a verified run that a
 * person accepted produced no outcome analysis at all, and the Router, which
 * credits only independently verified accepted attempts, never saw the
 * acceptance because nothing recorded one.
 */

export type OperatorNextAction = "resume" | "review" | "accept" | "none";

export interface OperatorWorkMetrics {
  /** The organizational outcome, or `open` while the Work is not terminal. */
  outcome: TerminalWorkState | "open";
  attempts: number;
  failedAttempts: number;
  /** Attempts after the first. Each one is a repair the Harness paid for. */
  repairAttempts: number;
  /** A failed attempt or failed verification that the Work later got past. */
  recovered: boolean;
  /** Accepted after one attempt with nothing failed. The opposite of `recovered`, never both. */
  firstAttemptSuccess: boolean;
  /** Router estimates recorded at selection time. An estimate, never a bill. */
  estimatedCostUsd: number;
  /** Spend a provider reported, summed. Null when no provider reported any; null is not zero. */
  observedCostUsd: number | null;
  /** How many provider reports carried a cost, which is how many the sum covers. */
  observedCostReports: number;
  /** How many attempts or reviews carried any provider-reported usage, tokens-only included. */
  observedUsageReports: number;
  contextTokens: number;
  /** Human decisions beyond stating the Work and accepting it. See HUMAN_INTERVENTION_EVENT_TYPES. */
  humanInterventions: number;
  /** Every human decision: stating the Work, each intervention, and the acceptance itself. */
  humanDecisions: number;
  /** Start of the stream to its last event, in milliseconds. */
  elapsedMs: number;
}

export interface OperatorWorkStatus {
  workId: string;
  streamId: string;
  state: WorkState;
  contractRevision: number;
  objective: string | null;
  attempts: { total: number; finished: number; failed: number; active: number; budget: number | null };
  verification: { latest: "pass" | "fail" | null; count: number; recoveryAvailable?: true };
  review: { latest: "pass" | "fail" | null; count: number; required: boolean };
  readiness: { ready: boolean; reasons: readonly string[] };
  violations: number;
  /**
   * What verification proved, read from the Board's integration head proof:
   * the base the Work started from and the exact head verified. Null when the
   * Work has no integration proof. Callers name this, never a side file.
   */
  verifiedTarget: { base: string; head: string; ref: string } | null;
  nextAction: OperatorNextAction;
  nextActionReason: string;
  metrics: OperatorWorkMetrics;
}

export interface OperatorDigest {
  works: number;
  accepted: number;
  rejected: number;
  cancelled: number;
  open: number;
  readyToAccept: number;
  recovered: number;
  repairAttempts: number;
  firstAttemptSuccesses: number;
  estimatedCostUsd: number;
  observedCostUsd: number | null;
  worksWithObservedCost: number;
  humanInterventions: number;
  humanDecisions: number;
  /** The North Star: human interventions per accepted outcome. Null before the first one. */
  interventionsPerAcceptedOutcome: number | null;
  /** All human decisions, the two judgment calls included, per accepted outcome. */
  decisionsPerAcceptedOutcome: number | null;
}

export class OperatorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OperatorError";
  }
}

function single(events: readonly HarnessEvent[]): { workId: string; streamId: string } {
  const first = events[0];
  if (first === undefined) throw new OperatorError("Work stream is empty");
  for (const event of events) {
    if (event.workId !== first.workId || event.streamId !== first.streamId) {
      throw new OperatorError(`stream ${first.streamId} mixes Work ${first.workId} with ${event.workId}`);
    }
  }
  return { workId: first.workId, streamId: first.streamId };
}

function elapsed(events: readonly HarnessEvent[]): number {
  if (events.length === 0) return 0;
  const times = events.map((event) => Date.parse(event.occurredAt)).filter(Number.isFinite);
  if (times.length === 0) return 0;
  return Math.max(0, Math.max(...times) - Math.min(...times));
}

function latestStatus(items: readonly { status: "pass" | "fail"; contractRevision: number }[], revision: number) {
  const current = items.filter((item) => item.contractRevision === revision);
  return current.length === 0 ? null : current[current.length - 1]!.status;
}

const ATTEMPT_ACCOUNT_LIMIT = 600;

/**
 * The newest attempt's own account of why it produced no candidate, when the
 * Board says none exists. A worker that could not do the Work usually says
 * exactly why (missing Context, a refused tool); that sentence is the one an
 * operator needs before spending another attempt, so it travels with the
 * next action instead of a reason about authorship.
 */
function noCandidateAccount(events: readonly HarnessEvent[], board: BoardProjection): string | undefined {
  if (candidateUnproduced(board) === null) return undefined;
  const empty = new Set(attemptsWithoutCandidate(board));
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.attemptId === undefined) continue;
    if (event.type === "attempt.failed") {
      return `attempt ${event.attemptId} failed: ${event.payload.reason}`.slice(0, ATTEMPT_ACCOUNT_LIMIT);
    }
    if (event.type === "attempt.finished" && empty.has(event.attemptId)) {
      return `attempt ${event.attemptId} finished without a Guard-allowed write, so it produced no candidate; the worker reported: ${event.payload.resultSummary}`
        .slice(0, ATTEMPT_ACCOUNT_LIMIT);
    }
  }
  return undefined;
}

export function summarizeOperatorWork(events: readonly HarnessEvent[]): OperatorWorkStatus {
  const { workId, streamId } = single(events);
  const board = projectBoard(events);
  const attempts = Object.values(board.attempts);
  const finished = attempts.filter((attempt) => attempt.state === "finished").length;
  const failed = attempts.filter((attempt) => attempt.state === "failed").length;
  const active = attempts.length - finished - failed;
  const budget = board.contract?.workerPolicy.maxAttempts ?? null;
  const readiness = acceptanceReadiness(board);
  const reviewRequired = board.contract?.verificationPolicy.reviewRequired ?? false;
  const outcome: OperatorWorkMetrics["outcome"] = isTerminalWorkState(board.state) ? board.state : "open";
  const record = deriveWorkRecord(events);
  const metrics: OperatorWorkMetrics = {
    outcome,
    attempts: attempts.length,
    failedAttempts: failed,
    repairAttempts: Math.max(0, attempts.length - 1),
    // The Refiner's own derivation, so status and learning cannot disagree.
    recovered: record.recovered,
    firstAttemptSuccess: record.firstAttemptSuccess,
    estimatedCostUsd: record.estimatedCostUsd,
    observedCostUsd: record.observedCostUsd,
    observedCostReports: record.observedCostReports,
    observedUsageReports: record.observedUsageReports,
    contextTokens: events.reduce(
      (total, event) => total + (event.type === "context.pack-selected" ? event.payload.totalTokens : 0),
      0,
    ),
    humanInterventions: countHumanInterventions(events),
    humanDecisions: countHumanInterventions(events) + events.filter((event) => event.actor.kind === "human"
      && (event.type === "work.created" || event.type === "work.accepted")).length,
    elapsedMs: elapsed(events),
  };
  const recoveryAvailable = events.some(event =>
    event.type === "verification.started" && event.payload.verificationId === board.activeVerification?.id &&
    event.evidence.some(ref => ref.kind === "receipt" && ref.id === "verification-recovery:v1"));
  const { nextAction, nextActionReason } = nextActionFor(
    board, readiness.ready, readiness.blockers, active, budget, readiness.verificationEventId,
    noCandidateAccount(events, board), recoveryAvailable,
  );
  return {
    workId,
    streamId,
    state: board.state,
    contractRevision: board.contractRevision,
    objective: board.contract?.objective ?? null,
    attempts: { total: attempts.length, finished, failed, active, budget },
    verification: { latest: latestStatus(board.verifications, board.contractRevision), count: board.verifications.length, ...(recoveryAvailable ? { recoveryAvailable: true as const } : {}) },
    review: { latest: latestStatus(board.reviews, board.contractRevision), count: board.reviews.length, required: reviewRequired },
    readiness: { ready: readiness.ready, reasons: readiness.reasons },
    violations: board.violations.length,
    verifiedTarget: board.integration?.headProof
      ? { base: board.integration.configuration.head, head: board.integration.headProof.head, ref: board.integration.configuration.ref }
      : null,
    nextAction,
    nextActionReason,
    metrics,
  };
}

function nextActionFor(
  board: BoardProjection,
  ready: boolean,
  blockers: readonly ReadinessBlocker[],
  active: number,
  budget: number | null,
  verificationEventId: string | undefined,
  noCandidate?: string,
  recoverableVerification = false,
): { nextAction: OperatorNextAction; nextActionReason: string } {
  if (isTerminalWorkState(board.state)) {
    return { nextAction: "none", nextActionReason: `Work is ${board.state}` };
  }
  if (ready) return { nextAction: "accept", nextActionReason: "independently verified and ready for acceptance" };
  const blocked = (code: ReadinessBlocker["code"]) => blockers.some((blocker) => blocker.code === code);
  if (blocked("review-failed")) {
    return { nextAction: "review", nextActionReason: "the latest independent review failed; obtain a passing independent review, or amend or reject the Work" };
  }
  // A required review is missing even before execution or verification.
  // Only the Board's qualifying verification can make review the next step;
  // otherwise the CLI refuses both review (no target) and resume (wrong action).
  // An attestation-only verification waits on the same independent passing review.
  const reviewMissing = blocked("review-missing") || blocked("attestation-needs-review");
  if (reviewMissing && verificationEventId !== undefined && active === 0 && !board.activeVerification) {
    return { nextAction: "review", nextActionReason: "verified, waiting on an independent review" };
  }
  if (active > 0) return { nextAction: "resume", nextActionReason: `${active} attempt(s) have no terminal event` };
  if (recoverableVerification) return { nextAction: "resume", nextActionReason: "resume independent verification of the preserved candidate" };
  const spent = Object.keys(board.attempts).length;
  if (budget !== null && spent >= budget) {
    return {
      nextAction: "none",
      nextActionReason: `attempt budget ${budget} is spent; amend or reject the Work${noCandidate === undefined ? "" : ` (${noCandidate})`}`,
    };
  }
  return { nextAction: "resume", nextActionReason: noCandidate ?? blockers[0]?.reason ?? `Work is ${board.state}` };
}

export function summarizeOperatorWorks(statuses: readonly OperatorWorkStatus[]): OperatorDigest {
  const count = (outcome: OperatorWorkMetrics["outcome"]) => statuses.filter((item) => item.metrics.outcome === outcome).length;
  const accepted = count("accepted");
  const reporting = statuses.filter((item) => item.metrics.observedCostUsd !== null);
  const humanInterventions = statuses.reduce((total, item) => total + item.metrics.humanInterventions, 0);
  const humanDecisions = statuses.reduce((total, item) => total + item.metrics.humanDecisions, 0);
  return {
    works: statuses.length,
    accepted,
    rejected: count("rejected"),
    cancelled: count("cancelled"),
    open: count("open"),
    readyToAccept: statuses.filter((item) => item.nextAction === "accept").length,
    recovered: statuses.filter((item) => item.metrics.recovered).length,
    repairAttempts: statuses.reduce((total, item) => total + item.metrics.repairAttempts, 0),
    firstAttemptSuccesses: statuses.filter((item) => item.metrics.firstAttemptSuccess).length,
    estimatedCostUsd: statuses.reduce((total, item) => total + item.metrics.estimatedCostUsd, 0),
    worksWithObservedCost: reporting.length,
    observedCostUsd: reporting.length > 0
      ? statuses.reduce((total, item) => total + (item.metrics.observedCostUsd ?? 0), 0)
      : null,
    humanInterventions,
    humanDecisions,
    interventionsPerAcceptedOutcome: accepted === 0 ? null : humanInterventions / accepted,
    decisionsPerAcceptedOutcome: accepted === 0 ? null : humanDecisions / accepted,
  };
}

/**
 * The Board must admit an event before the Ledger may hold it. Projecting the
 * candidate first turns every refusal into an error raised before the
 * irreversible append rather than a violation discovered after it.
 */
async function appendAdmitted(ledger: EventLedger, events: readonly HarnessEvent[], candidates: readonly HarnessEvent[], beforeAppend?: () => void) {
  const before = projectBoard(events);
  let current = before;
  let history = [...events];
  for (const candidate of candidates) {
    history = [...history, candidate];
    const next = projectBoard(history);
    if (next.violations.length !== current.violations.length) {
      const refused = next.violations[next.violations.length - 1];
      throw new OperatorError(`the Board refuses ${candidate.type}: ${refused ? `${refused.code}: ${refused.detail}` : "unknown violation"}`);
    }
    current = next;
  }
  for (const candidate of candidates) {
    beforeAppend?.();
    await ledger.append(candidate);
  }
  return current;
}

interface OperatorWriteOptions {
  now?: () => string;
  idFactory?: () => string;
}

export interface OperatorReviewInput extends OperatorWriteOptions {
  ledger: EventLedger;
  streamId: string;
  reviewer: ActorRef;
  status: "pass" | "fail";
  summary: string;
  findings?: readonly { severity: "info" | "low" | "medium" | "high" | "critical"; summary: string }[];
  evidence?: readonly EvidenceRef[];
  /** What the reviewing provider reported spending. Omit when it reported nothing. */
  observedUsage?: ObservedUsage;
  /** Recheck time-sensitive admission after replay and before each durable review event. */
  beforeAppend?: () => void;
}

/** Record one complete, independent review lifecycle against the current contract revision. */
export async function recordOperatorReview(input: OperatorReviewInput): Promise<OperatorWorkStatus> {
  const reviewer = ActorRefSchema.parse(input.reviewer);
  const findings = input.findings ?? [];
  // Never truncate away the evidence that can defeat a pass.
  if (findings.length > 50) throw new OperatorError("review exceeds 50 findings; consolidate the findings before recording");
  const blocking = findings.some((finding) => isBlockingReviewSeverity(finding.severity));
  const status = blocking ? "fail" : input.status;
  const summary = blocking && input.status === "pass"
    ? `Reviewer declared pass with blocking findings: ${input.summary}`
    : input.summary;
  const events = await input.ledger.replay(input.streamId);
  const { workId } = single(events);
  const board = projectBoard(events);
  if (isTerminalWorkState(board.state)) {
    throw new OperatorError(`Work ${workId} is ${board.state}; a review can no longer change it`);
  }
  // A failed attempt is still continuable. An arbitrary library review must
  // not move it into reviewing without the proof the CLI already requires.
  if (board.integration
    ? board.integration.headProof === null
    : latestStatus(board.verifications, board.contractRevision) !== "pass") {
    throw new OperatorError(`Work ${workId} has no verified current candidate to review`);
  }
  if (Object.values(board.attempts).some((attempt) => attempt.executionProvenance.some((actor) => actor.id === reviewer.id))) {
    throw new OperatorError(`reviewer ${reviewer.id} executed this Work and cannot review it independently`);
  }
  const now = input.now ?? (() => new Date().toISOString());
  const idFactory = input.idFactory ?? (() => globalThis.crypto.randomUUID());
  const reviewId = `review:${idFactory()}`;
  const contractRevision = board.contractRevision;
  const base = { schemaVersion: 1, streamId: input.streamId, workId, actor: reviewer };
  const at = () => {
    const timestamp = now();
    return { occurredAt: timestamp, recordedAt: timestamp };
  };
  // A review is several appends. If a previous run by this reviewer died
  // between them, its lifecycle is still open and would block every later
  // decision. Close it as a failed, interrupted review: the record keeps
  // that it happened, and only a fresh complete review can pass.
  const interrupted: HarnessEvent[] = [];
  const active = board.activeReview;
  if (active) {
    if (active.actor.id !== reviewer.id) {
      throw new OperatorError(`review ${active.id} by ${active.actor.id} is still open; only that reviewer can close it`);
    }
    interrupted.push(parseHarnessEvent({
      ...base,
      ...at(),
      id: `event:review:${idFactory()}`,
      type: "review.result",
      evidence: [],
      payload: {
        reviewId: active.id,
        contractRevision: active.contractRevision,
        status: "fail",
        summary: "review interrupted: the previous run ended without recording a result",
      },
    }));
  }
  const candidates: HarnessEvent[] = [
    ...interrupted,
    parseHarnessEvent({ ...base, ...at(), id: `event:review:${idFactory()}`, type: "review.started", evidence: [], payload: { reviewId, contractRevision } }),
    ...findings.map((finding) => parseHarnessEvent({
      ...base,
      ...at(),
      id: `event:review:${idFactory()}`,
      type: "review.finding",
      evidence: [],
      payload: { reviewId, severity: finding.severity, summary: finding.summary.slice(0, 2000) },
    })),
    parseHarnessEvent({
      ...base,
      ...at(),
      id: `event:review:${idFactory()}`,
      type: "review.result",
      evidence: [...(input.evidence ?? [])],
      payload: {
        reviewId,
        contractRevision,
        status,
        summary: summary.slice(0, 2000),
        ...(input.observedUsage ? { observedUsage: input.observedUsage } : {}),
      },
    }),
  ];
  await appendAdmitted(input.ledger, events, candidates, input.beforeAppend);
  return summarizeOperatorWork(await input.ledger.replay(input.streamId));
}

export interface OperatorAcceptInput extends OperatorWriteOptions {
  ledger: EventLedger;
  streamId: string;
  actor: ActorRef;
  reason: string;
  evidence?: readonly EvidenceRef[];
  /**
   * Proves the verified artifact still exists and is unchanged. Called after
   * the Board says ready and before anything is written; throwing refuses the
   * acceptance. Acceptance of a target nobody re-checked is a label.
   */
  confirmTarget?: (board: BoardProjection) => Promise<void>;
  /** Learning. When supplied, the accepted stream is handed to the Refiner. */
  refiner?: RefinerBridge;
}

export interface OperatorAcceptResult {
  status: OperatorWorkStatus;
  acceptanceEventId: string;
  learning: {
    analysis: RefinerAnalysis | null;
    proposals: readonly RefinerProposal[];
    /** What the Router now credits from this Work, derived from the canonical stream. */
    routerEvidence: readonly RouterEvidence[];
  };
}

export async function acceptOperatorWork(input: OperatorAcceptInput): Promise<OperatorAcceptResult> {
  const actor = ActorRefSchema.parse(input.actor);
  if (actor.kind !== "human") throw new OperatorError(`actor ${actor.id} lacks human acceptance authority`);
  const reason = input.reason.trim();
  if (reason.length === 0 || reason.length > 2000) throw new OperatorError("acceptance needs a reason of 1 to 2000 characters");
  const events = await input.ledger.replay(input.streamId);
  const { workId } = single(events);
  const board = projectBoard(events);
  const readiness = acceptanceReadiness(board);
  if (!readiness.ready) throw new OperatorError(`Work ${workId} is not ready for acceptance: ${readiness.reasons.join("; ")}`);
  if (input.confirmTarget) await input.confirmTarget(board);
  const now = input.now ?? (() => new Date().toISOString());
  const idFactory = input.idFactory ?? (() => globalThis.crypto.randomUUID());
  const timestamp = now();
  const acceptance = parseHarnessEvent({
    id: `event:acceptance:${idFactory()}`,
    type: "work.accepted",
    schemaVersion: 1,
    streamId: input.streamId,
    workId,
    actor,
    occurredAt: timestamp,
    recordedAt: timestamp,
    evidence: [...(input.evidence ?? [])],
    payload: { reason, contractRevision: board.contractRevision },
  });
  const after = await appendAdmitted(input.ledger, events, [acceptance]);
  if (after.state !== "accepted") throw new OperatorError(`acceptance left Work ${workId} ${after.state}`);
  const accepted = await input.ledger.replay(input.streamId);
  const learned = input.refiner ? await input.refiner.consume({ workId, events: accepted }) : null;
  const closed = learned === null ? accepted : await input.ledger.replay(input.streamId);
  return {
    status: summarizeOperatorWork(closed),
    acceptanceEventId: acceptance.id,
    learning: {
      analysis: learned?.analysis ?? null,
      proposals: learned?.proposals ?? [],
      routerEvidence: computeRouterEvidenceFromEvents(closed),
    },
  };
}


export interface OperatorRejectInput extends OperatorWriteOptions {
  ledger: EventLedger;
  streamId: string;
  actor: ActorRef;
  reason: string;
  correction: WorkCorrection;
  evidence: readonly EvidenceRef[];
  refiner?: RefinerBridge;
}

/** Record the actual human correction before Harvest, preserving it if Harvest fails. */
export async function rejectOperatorWork(input: OperatorRejectInput) {
  const actor = ActorRefSchema.parse(input.actor);
  if (actor.kind !== "human") throw new OperatorError("rejection requires a human decision");
  const correction = WorkCorrectionSchema.parse(input.correction);
  const events = await input.ledger.replay(input.streamId);
  const { workId } = single(events);
  const board = projectBoard(events);
  if (board.violations.length || !board.contract) throw new OperatorError("invalid Work history");
  if (isTerminalWorkState(board.state)) throw new OperatorError("Work is already closed");
  if (board.activeReview || board.activeVerification || Object.values(board.attempts).some((a) => a.state === "running" || a.state === "blocked")) {
    throw new OperatorError("close active execution and proof lifecycles before rejection");
  }
  if (!input.evidence.length) throw new OperatorError("correction requires artifact or observation evidence");
  const criteria = new Set(board.contract.acceptanceCriteria.map((c) => c.id));
  if (new Set(correction.criterionIds).size !== correction.criterionIds.length || correction.criterionIds.some((id) => !criteria.has(id))) {
    throw new OperatorError("correction must name distinct criteria in the current Work contract");
  }
  const timestamp = (input.now ?? (() => new Date().toISOString()))();
  const correlationId = events.find((event) => event.type === "work.created")?.correlationId;
  const rejection = parseHarnessEvent({
    id: `event:rejection:${(input.idFactory ?? (() => globalThis.crypto.randomUUID()))()}`,
    type: "work.rejected", schemaVersion: 1, streamId: input.streamId, workId, actor,
    occurredAt: timestamp, recordedAt: timestamp, evidence: [...input.evidence],
    ...(correlationId === undefined ? {} : { correlationId }),
    payload: { reason: input.reason, contractRevision: board.contractRevision, correction },
  });
  await appendAdmitted(input.ledger, events, [rejection]);
  const closed = await input.ledger.replay(input.streamId);
  const learning = input.refiner ? await input.refiner.consume({ workId, events: closed }) : null;
  return { rejectionEventId: rejection.id, status: summarizeOperatorWork(await input.ledger.replay(input.streamId)), learning };
}

/**
 * Recovery for an attempt whose process ended without a terminal event.
 *
 * Process death is an Observation, not an outcome, so the orphan is closed as
 * a recoverable failure by a service actor, which keeps the budget honest and
 * lets the next attempt continue the same Work. A verification orphaned the
 * same way is closed by a `verification.abandoned` Observation, never by a
 * synthesized verdict, so it can neither pass nor fail the Work.
 */
export async function closeOrphanedAttempts(input: OperatorWriteOptions & {
  ledger: EventLedger;
  streamId: string;
  actor?: ActorRef;
  reason?: string;
  /** Abandon a verification its original verifier could still resume. */
  abandonRecoverableVerification?: boolean;
}): Promise<readonly string[]> {
  const events = await input.ledger.replay(input.streamId);
  const { workId } = single(events);
  const board = projectBoard(events);
  // An interrupted verifier is never given a synthesized verdict: the resume
  // service cannot write verification.result under the verifier's identity.
  // It records process death as a typed Observation that clears the active
  // verification without counting as one, so acceptance still requires a fresh,
  // complete independent verification.
  const now = input.now ?? (() => new Date().toISOString());
  const idFactory = input.idFactory ?? (() => globalThis.crypto.randomUUID());
  const actor = ActorRefSchema.parse(input.actor ?? { id: "service:operator-resume", kind: "service" });
  const reason = (input.reason ?? "operator resume: the verification's process ended without a result").slice(0, 2000);
  const candidates: HarnessEvent[] = [];
  const active = board.activeVerification;
  if (active !== null) {
    const started = events.find((item) => item.type === "verification.started" && item.payload.verificationId === active.id);
    const recoverable = started?.evidence.some((ref) => ref.kind === "receipt" && ref.id === "verification-recovery:v1") ?? false;
    if (recoverable && input.abandonRecoverableVerification !== true) {
      throw new OperatorError(
        "Cannot resume: an independent verification is recoverable by its original verifier. " +
        "Resume that verification, or pass abandonRecoverableVerification to record its abandonment.",
      );
    }
    const timestamp = now();
    candidates.push(parseHarnessEvent({
      id: `event:resume:${idFactory()}`,
      type: "verification.abandoned",
      schemaVersion: 1,
      streamId: input.streamId,
      workId,
      actor,
      occurredAt: timestamp,
      recordedAt: timestamp,
      evidence: [],
      payload: { verificationId: active.id, contractRevision: active.contractRevision, reason },
    }));
  }
  const orphaned = Object.values(board.attempts).filter((attempt) => attempt.state === "running" || attempt.state === "blocked");
  if (orphaned.length === 0 && candidates.length === 0) return [];
  candidates.push(...orphaned.map((attempt) => {
    const timestamp = now();
    return parseHarnessEvent({
      id: `event:resume:${idFactory()}`,
      type: "attempt.failed",
      schemaVersion: 1,
      streamId: input.streamId,
      workId,
      taskId: attempt.taskId,
      attemptId: attempt.id,
      actor,
      occurredAt: timestamp,
      recordedAt: timestamp,
      evidence: [],
      payload: {
        reason: (input.reason ?? "operator resume: the attempt's process ended without a terminal event").slice(0, 2000),
        recoverable: true,
      },
    });
  }));
  await appendAdmitted(input.ledger, events, candidates);
  return orphaned.map((attempt) => attempt.id);
}
