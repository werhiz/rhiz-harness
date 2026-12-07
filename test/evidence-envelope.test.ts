import assert from "node:assert/strict";
import test from "node:test";
import {
  EVIDENCE_ENVELOPE_SCHEMA_VERSION,
  EVIDENCE_INADMISSIBLE_CODES,
  EvidenceEnvelopeSchema,
  evidenceAdmissibility,
  type EvidenceEnvelope,
} from "../src/evidence-envelope.js";

const scope = {
  algorithm: "sha256" as const,
  strategy: "execution-root-content" as const,
  exclusions: [".git"],
  fileCount: 10,
  totalBytes: 100,
  symlinkCount: 0,
};

const MARKER = "MARKER-DO-NOT-LEAK-7731";

function envelope(overrides: Record<string, unknown> = {}): unknown {
  return {
    schemaVersion: 1,
    kind: "rhiz.review",
    candidate: {
      head: "abc1234def5678901234",
      digest: "sha256:aaaa",
      digestScope: scope,
      base: "main",
    },
    criterion: { id: "ac-1", status: "pass" },
    conditions: { route: "/", viewport: "1440x900" },
    producer: { id: "reviewer-1", kind: "agent" },
    producedAt: "2026-12-07T10:00:00.000Z",
    coverage: { unit: "files", examined: 10, total: 10 },
    body: { verdict: "APPROVE", note: MARKER },
    ...overrides,
  };
}

function parsed(overrides: Record<string, unknown> = {}): EvidenceEnvelope {
  return EvidenceEnvelopeSchema.parse(envelope(overrides));
}

const question = {
  head: "abc1234def5678901234",
  criterionId: "ac-1",
};

test("a valid envelope parses and defaults conditions to an empty record", () => {
  const withoutConditions = envelope();
  delete (withoutConditions as Record<string, unknown>).conditions;
  const result = EvidenceEnvelopeSchema.parse(withoutConditions);
  assert.equal(result.schemaVersion, EVIDENCE_ENVELOPE_SCHEMA_VERSION);
  assert.deepEqual(result.conditions, {});
  assert.equal(result.candidate.head, "abc1234def5678901234");
});

test("an unknown top-level key is rejected", () => {
  assert.equal(EvidenceEnvelopeSchema.safeParse(envelope({ extra: true })).success, false);
});

test("digest without digestScope is rejected", () => {
  const value = envelope({ candidate: { head: "abc", digest: "sha256:aaaa" } });
  assert.equal(EvidenceEnvelopeSchema.safeParse(value).success, false);
});

test("digestScope without digest is rejected", () => {
  const value = envelope({ candidate: { head: "abc", digestScope: scope } });
  assert.equal(EvidenceEnvelopeSchema.safeParse(value).success, false);
});

test("coverage with examined greater than total is rejected", () => {
  const value = envelope({ coverage: { unit: "files", examined: 11, total: 10 } });
  assert.equal(EvidenceEnvelopeSchema.safeParse(value).success, false);
});

test("a malformed kind is rejected", () => {
  assert.equal(EvidenceEnvelopeSchema.safeParse(envelope({ kind: "Rhiz Review" })).success, false);
  assert.equal(EvidenceEnvelopeSchema.safeParse(envelope({ kind: "rhiz..review" })).success, false);
});

test("an admissible envelope returns admissible with no refusals", () => {
  const result = evidenceAdmissibility(parsed(), {
    ...question,
    digest: "sha256:aaaa",
    base: "main",
    conditions: { viewport: "1440x900" },
    requireFullCoverage: true,
  });
  assert.deepEqual(result, { admissible: true, refusals: [] });
});

test("head-mismatch is refused for a different head", () => {
  const result = evidenceAdmissibility(parsed(), { ...question, head: "ffff1234567890" });
  assert.equal(result.admissible, false);
  assert.deepEqual(result.refusals.map((r) => r.code), ["head-mismatch"]);
});

test("a seven-character prefix of the head is head-mismatch", () => {
  const result = evidenceAdmissibility(parsed(), { ...question, head: "abc1234" });
  assert.deepEqual(result.refusals.map((r) => r.code), ["head-mismatch"]);
});

test("digest-missing is refused when the question names a digest the envelope lacks", () => {
  const value = parsed({ candidate: { head: "abc1234def5678901234" } });
  const result = evidenceAdmissibility(value, { ...question, digest: "sha256:aaaa" });
  assert.deepEqual(result.refusals.map((r) => r.code), ["digest-missing"]);
});

test("digest-mismatch is refused when the envelope digest differs", () => {
  const result = evidenceAdmissibility(parsed(), { ...question, digest: "sha256:bbbb" });
  assert.deepEqual(result.refusals.map((r) => r.code), ["digest-mismatch"]);
});

test("base-mismatch is refused when the base is missing or different", () => {
  const missing = evidenceAdmissibility(parsed({ candidate: { head: "abc1234def5678901234" } }), { ...question, base: "main" });
  assert.deepEqual(missing.refusals.map((r) => r.code), ["base-mismatch"]);
  const different = evidenceAdmissibility(parsed(), { ...question, base: "release" });
  assert.deepEqual(different.refusals.map((r) => r.code), ["base-mismatch"]);
});

test("criterion-mismatch is refused for a different criterion id", () => {
  const result = evidenceAdmissibility(parsed(), { ...question, criterionId: "ac-2" });
  assert.deepEqual(result.refusals.map((r) => r.code), ["criterion-mismatch"]);
});

test("criterion-not-passing is refused when the criterion did not pass", () => {
  const result = evidenceAdmissibility(parsed({ criterion: { id: "ac-1", status: "not-evaluated" } }), question);
  assert.deepEqual(result.refusals.map((r) => r.code), ["criterion-not-passing"]);
});

test("condition-mismatch is refused when a listed condition differs", () => {
  const result = evidenceAdmissibility(parsed(), { ...question, conditions: { viewport: "390x844" } });
  assert.deepEqual(result.refusals.map((r) => r.code), ["condition-mismatch"]);
});

test("condition-missing is refused when a listed condition is absent", () => {
  const result = evidenceAdmissibility(parsed(), { ...question, conditions: { origin: "https://rhiz.network" } });
  assert.deepEqual(result.refusals.map((r) => r.code), ["condition-missing"]);
});

test("extra envelope conditions beyond the question are ignored", () => {
  const result = evidenceAdmissibility(parsed(), { ...question, conditions: { route: "/" } });
  assert.deepEqual(result, { admissible: true, refusals: [] });
});

test("coverage-missing is refused when full coverage is required and not recorded", () => {
  const value = parsed({ coverage: undefined });
  const result = evidenceAdmissibility(value, { ...question, requireFullCoverage: true });
  assert.deepEqual(result.refusals.map((r) => r.code), ["coverage-missing"]);
});

test("coverage-partial is refused when examined is less than total", () => {
  const value = parsed({ coverage: { unit: "files", examined: 3, total: 10 } });
  const result = evidenceAdmissibility(value, { ...question, requireFullCoverage: true });
  assert.deepEqual(result.refusals.map((r) => r.code), ["coverage-partial"]);
});

test("several failures come back in EVIDENCE_INADMISSIBLE_CODES order", () => {
  const value = parsed({ criterion: { id: "ac-1", status: "fail" } });
  const result = evidenceAdmissibility(value, { ...question, head: "ffff1234567890", criterionId: "ac-9" });
  const codes = result.refusals.map((r) => r.code);
  assert.deepEqual(codes, ["head-mismatch", "criterion-mismatch", "criterion-not-passing"]);
  const order = codes.map((code) => EVIDENCE_INADMISSIBLE_CODES.indexOf(code));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
});

test("refusal detail never contains the body", () => {
  const value = parsed({ criterion: { id: "ac-1", status: "fail" } });
  const result = evidenceAdmissibility(value, { ...question, head: "ffff1234567890", criterionId: "ac-9", requireFullCoverage: true });
  assert.ok(result.refusals.length > 0);
  for (const refusal of result.refusals) {
    assert.equal(refusal.detail.includes(MARKER), false);
  }
});

test("the envelope survives JSON round trip unchanged", () => {
  const value = parsed();
  const roundTripped = EvidenceEnvelopeSchema.parse(JSON.parse(JSON.stringify(value)));
  assert.deepEqual(roundTripped, value);
});
