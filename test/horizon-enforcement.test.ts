/**
 * The falsifying tests for the horizon guards in `scripts/guard-manifest.json`.
 *
 * Each test here must go red when its declared enforcement is deleted from a
 * disposable derivative, and green in an unmutated control. Kept in its own
 * small file because every guard costs a full build and test run.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { assertHorizonAllowsWrite, decideHorizon, decideDeliveryHorizon, DELIVERY_HORIZON_LIMITS, type DeliveryHorizonObservation } from "../src/horizon.js";
import type { IntegrationHorizonBaseline } from "../src/horizon.js";
import { IntegrationHorizonExceededError, type IntegrationHorizonSignals } from "../src/integration.js";

const clean: IntegrationHorizonSignals = {
  commitsAhead: 0,
  commitsBehind: 0,
  elapsedMsSinceConvergence: 0,
  divergenceAgeMs: 0,
  diffLines: 0,
  binaryFilesChanged: 0,
  upstreamState: "pushed",
  overlappingResourceClaims: 0,
  integrationHeadMoved: false,
  proofInvalidationRisk: false,
};

// Falsifies: integration/horizon-blocks-write-work
test("work cannot advance past a tripped horizon", () => {
  const tripped = decideHorizon({ ...clean, commitsAhead: 196, commitsBehind: 321 });
  assert.equal(tripped.kind, "tripped");

  assert.throws(
    () => assertHorizonAllowsWrite(tripped),
    IntegrationHorizonExceededError,
    "a tripped horizon must refuse further write work",
  );
});

// Falsifies: integration/durability-is-never-grandfathered
test("a baseline never legalizes bytes that exist on one machine", () => {
  // Generous enough to forgive every volume signal many times over.
  const generous: IntegrationHorizonBaseline = {
    commitsAhead: 10_000,
    commitsBehind: 10_000,
    elapsedMs: 10_000 * 60 * 60 * 1000,
    diffLines: 10_000,
  };

  for (const upstreamState of ["no-upstream", "ahead-of-remote", "upstream-gone"] as const) {
    const decision = decideHorizon({ ...clean, upstreamState }, generous);
    assert.equal(
      decision.kind,
      "tripped",
      `${upstreamState} must trip even inside a generous baseline`,
    );
    assert.throws(
      () => assertHorizonAllowsWrite(decision),
      IntegrationHorizonExceededError,
      `${upstreamState} must refuse further write work`,
    );
  }
});

// Falsifies: integration/review-forgives-only-size
test("review never forgives private history or integration divergence", () => {
  const review = { anchorDiffLines: 10_000 };
  const decision = decideHorizon({ ...clean, diffLines: 1_000, commitsAhead: 196, commitsBehind: 321 }, undefined, review);
  assert.equal(decision.kind, "tripped");
  assert.throws(() => assertHorizonAllowsWrite(decision), IntegrationHorizonExceededError);
});

// Falsifies: integration/review-growth-is-bounded
test("a change under review cannot grow without bound", () => {
  const decision = decideHorizon({ ...clean, diffLines: 50_000 }, undefined, { anchorDiffLines: 1_000 });
  assert.equal(decision.kind, "tripped");
  assert.throws(() => assertHorizonAllowsWrite(decision), IntegrationHorizonExceededError);
});

// Falsifies: integration/review-age-is-bounded
test("review never forgives 48h divergence age, even with a generous size anchor", () => {
  const decision = decideHorizon({ ...clean, diffLines: 1_000, divergenceAgeMs: 48 * 60 * 60 * 1000 }, undefined, { anchorDiffLines: 10_000 });
  assert.equal(decision.kind, "tripped");
  assert.throws(() => assertHorizonAllowsWrite(decision), IntegrationHorizonExceededError);
});

const clock = 1_000_000_000;
const delivered: DeliveryHorizonObservation = {
  observedAtMs: clock, mainHealth: "green", release: "current",
  openChanges: 0, readyChanges: 0, oldestOpenAgeMs: 0,
};

test("delivery horizon drains ready and unreleased work before new implementation", () => {
  const route = (patch: Partial<DeliveryHorizonObservation>) => decideDeliveryHorizon({ ...delivered, ...patch }, clock).action;
  assert.equal(route({}), "build");
  assert.equal(route({ release: "due" }), "release");
  assert.equal(route({ release: "failed" }), "repair");
  assert.equal(route({ mainHealth: "red", release: "due" }), "repair");
  assert.equal(route({ release: "in-progress" }), "hold");
  assert.equal(route({ mainHealth: "unknown" }), "hold");
  assert.equal(route({ release: "unknown" }), "hold");
  assert.equal(route({ openChanges: 1, readyChanges: 1 }), "integrate");
  assert.equal(route({ openChanges: DELIVERY_HORIZON_LIMITS.maxOpenChanges }), "integrate");
  assert.equal(route({ openChanges: 1, oldestOpenAgeMs: DELIVERY_HORIZON_LIMITS.maxOpenAgeMs }), "integrate");
  assert.equal(route({ openChanges: DELIVERY_HORIZON_LIMITS.maxOpenChanges - 1, oldestOpenAgeMs: DELIVERY_HORIZON_LIMITS.maxOpenAgeMs - 1 }), "build");
  assert.equal(route({ release: "due", openChanges: 3, readyChanges: 1 }), "release");
});

test("stale, incomplete or inconsistent observations never admit new implementation", () => {
  for (const observation of [
    null, { ...delivered, observedAtMs: clock + 1 },
    { ...delivered, observedAtMs: clock - DELIVERY_HORIZON_LIMITS.maxObservationAgeMs },
    { ...delivered, openChanges: -1 }, { ...delivered, openChanges: Number.NaN },
    { ...delivered, readyChanges: 1 }, { ...delivered, oldestOpenAgeMs: 1 },
    { ...delivered, mainHealth: "maybe" } as unknown as DeliveryHorizonObservation,
    { ...delivered, release: undefined } as unknown as DeliveryHorizonObservation,
  ]) assert.equal(decideDeliveryHorizon(observation, clock).action, "hold");
});
