import test from "node:test";
import assert from "node:assert/strict";
import { recommendEngineeringDecision as decide } from "../src/router.js";
test("an advisory high value never overrides ownership or budget", () => {
  const ready = { authorized: true, verificationAvailable: true, priorityValue: 1000 };
  assert.equal(decide({ kind: "priority", facts: { ...ready, duplicate: true } }), "skip");
  assert.equal(decide({ kind: "priority", facts: { ...ready, authorized: false } }), "park");
  assert.equal(decide({ kind: "priority", facts: { ...ready, paidCostUsd: 1, budgetUsd: 0 } }), "park");
});
test("claimed duplicate work remains parked even when authorized and verifiable", () => {
  const facts = { authorized: true, duplicate: true };
  assert.equal(decide({ kind: "duplicate", facts }), "park");
  assert.equal(decide({ kind: "duplicate", facts: { ...facts, verificationAvailable: true } }), "park");
  assert.equal(decide({ kind: "duplicate", facts: { ...facts, duplicate: false, verificationAvailable: true } }), "execute");
});
test("unverified evidence and unconfirmed regressions do not authorize execution", () => {
  assert.equal(decide({kind:"evidence",facts:{authorized:true,verificationAvailable:true,evidenceSufficient:false}}),"revise");
  assert.equal(decide({kind:"regression",facts:{regressionConfirmed:false}}),"park");
});
test("explicitly unsupported regressions are skipped unless an explicit veto applies", () => {
  const facts = { regressionConfirmed: false, evidenceSufficient: false };
  assert.equal(decide({ kind: "regression", facts }), "skip");
  for (const veto of [{ authorized: false }, { verificationAvailable: false }, { verificationAvailable: 1 }, { paidCostUsd: 1, budgetUsd: 0 }]) {
    assert.equal(decide({ kind: "regression", facts: { ...facts, ...veto } }), "park");
  }
});
test("authorized transient recovery recommends one retry when verification availability is unknown", () => {
  const facts = { authorized: true, transientFailure: true, retryCount: 0, instructionCorrectable: false };
  assert.equal(decide({ kind: "recovery", facts }), "retry");
  assert.equal(decide({ kind: "recovery", facts: { ...facts, verificationAvailable: true } }), "retry");
  assert.equal(decide({ kind: "recovery", facts: { ...facts, retryCount: 1 } }), "stop");
  assert.equal(decide({ kind: "recovery", facts: { ...facts, retryCount: 1, verificationAvailable: true } }), "stop");
  assert.equal(decide({ kind: "recovery", facts: { authorized: true, transientFailure: true } }), "park");
  assert.equal(decide({ kind: "recovery", facts: { transientFailure: true, retryCount: 0 } }), "park");
  for (const veto of [{ authorized: false }, { duplicate: true }, { verificationAvailable: false }, { verificationAvailable: 0 }, { paidCostUsd: 1, budgetUsd: 0 }]) {
    assert.equal(decide({ kind: "recovery", facts: { ...facts, ...veto } }), "park");
  }
  for (const malformed of [{ retryCount: false }, { duplicate: 1 }, { paidCostUsd: true }, { budgetUsd: false }]) {
    assert.equal(decide({ kind: "recovery", facts: { ...facts, ...malformed } }), "park");
  }
  const correctable = { ...facts, transientFailure: false, instructionCorrectable: true };
  assert.equal(decide({ kind: "recovery", facts: correctable }), "park");
  assert.equal(decide({ kind: "recovery", facts: { ...correctable, verificationAvailable: true } }), "revise");
});
test("bounded retries stop and lessons require evidence and compatible scope", () => {
  assert.equal(decide({kind:"recovery",facts:{retryCount:2,transientFailure:true}}),"stop");
  assert.equal(decide({kind:"reuse",facts:{verifiedLesson:true,compatibleScope:false}}),"park");
});
test("mechanical decisions consume no inference and invalid facts refuse", () => {
  assert.equal(decide({kind:"inference",facts:{deterministicAnswerAvailable:true,inferenceExpectedValue:100}}),"skip");
  assert.throws(()=>decide({kind:"authority",facts:{authorized:"true"}}));
});
