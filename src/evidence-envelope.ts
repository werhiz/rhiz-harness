import { z } from "zod";
import { ActorRefSchema, TimestampSchema } from "./schemas.js";
import { DigestScopeSchema } from "./workspace-digest.js";

/**
 * Why this module exists.
 *
 * Each proof produced about a candidate (a review verdict, a verification
 * receipt, and a consuming product's own proofs such as a launch proof or a
 * delivery receipt) binds itself to that candidate in its own way. This
 * envelope is the one shape that names the
 * candidate, the criterion, the conditions and the producer, and keeps the
 * proof's own record as an opaque `body`. The envelope never interprets the
 * body. Admissibility is answered only from the envelope's named fields, so a
 * reader cannot be talked into a pass by prose inside the body.
 */

export const EVIDENCE_ENVELOPE_SCHEMA_VERSION = 1;

const id = z.string().trim().min(1).max(200);
const boundedText = z.string().trim().min(1).max(300);
const proofKey = z.string().regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/).max(100);

export const EvidenceCandidateSchema = z.object({
  /** The commit (or other head identity) the proof was produced against. Required: a proof with no candidate binds nothing. */
  head: boundedText,
  /** The tree or content digest, when the producer computed one. */
  digest: boundedText.optional(),
  /** What `digest` covers. Required when `digest` is present, forbidden without it. */
  digestScope: DigestScopeSchema.optional(),
  /** The base the candidate was integrated onto, when the proof depends on it. */
  base: boundedText.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.digest !== undefined && value.digestScope === undefined) {
    ctx.addIssue({ code: "custom", path: ["digestScope"], message: "a digest must declare the scope it covers" });
  }
  if (value.digest === undefined && value.digestScope !== undefined) {
    ctx.addIssue({ code: "custom", path: ["digest"], message: "a digest scope without a digest describes nothing" });
  }
});
export type EvidenceCandidate = z.infer<typeof EvidenceCandidateSchema>;

export const EvidenceCoverageSchema = z.object({
  unit: z.enum(["bytes", "files", "steps"]),
  examined: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
}).strict().superRefine((value, ctx) => {
  if (value.examined > value.total) {
    ctx.addIssue({ code: "custom", path: ["examined"], message: "examined cannot exceed total" });
  }
});
export type EvidenceCoverage = z.infer<typeof EvidenceCoverageSchema>;

export const EvidenceEnvelopeSchema = z.object({
  schemaVersion: z.literal(EVIDENCE_ENVELOPE_SCHEMA_VERSION),
  /** The proof kind, namespaced by its producer, e.g. "rhiz.review" or "rhiz.launch-proof". */
  kind: proofKey,
  candidate: EvidenceCandidateSchema,
  criterion: z.object({
    id,
    status: z.enum(["pass", "fail", "not-evaluated"]),
  }).strict(),
  /** The conditions the proof ran under (route, origin, viewport, environment digest). */
  conditions: z.record(proofKey, z.string().trim().min(1).max(2048))
    .refine((value) => Object.keys(value).length <= 50, { message: "at most 50 conditions" })
    .default({}),
  producer: ActorRefSchema,
  producedAt: TimestampSchema,
  /** How much of the candidate the producer examined. Absent means not recorded; it never means all of it. */
  coverage: EvidenceCoverageSchema.optional(),
  /** The proof's own record, unchanged. The envelope never interprets it. */
  body: z.unknown(),
}).strict();
export type EvidenceEnvelope = z.infer<typeof EvidenceEnvelopeSchema>;

export const EVIDENCE_INADMISSIBLE_CODES = [
  "head-mismatch",
  "digest-mismatch",
  "digest-missing",
  "base-mismatch",
  "criterion-mismatch",
  "criterion-not-passing",
  "condition-mismatch",
  "condition-missing",
  "coverage-missing",
  "coverage-partial",
] as const;
export type EvidenceInadmissibleCode = (typeof EVIDENCE_INADMISSIBLE_CODES)[number];

export interface EvidenceQuestion {
  head: string;
  criterionId: string;
  /** When given, the envelope must carry this exact digest (missing -> "digest-missing", different -> "digest-mismatch"). */
  digest?: string;
  /** When given, the envelope must carry this exact base (missing or different -> "base-mismatch"). */
  base?: string;
  /** Every listed condition must be present with the same value (absent -> "condition-missing", different -> "condition-mismatch"). Extra envelope conditions are ignored. */
  conditions?: Readonly<Record<string, string>>;
  /** When true, coverage must be recorded and examined === total (absent -> "coverage-missing", less -> "coverage-partial"). */
  requireFullCoverage?: boolean;
}

export interface EvidenceAdmissibility {
  admissible: boolean;
  /** Every failed rule, in the order of EVIDENCE_INADMISSIBLE_CODES; empty when admissible. One entry per failed condition key. */
  refusals: Array<{ code: EvidenceInadmissibleCode; detail: string }>;
}

const DETAIL_VALUE_LIMIT = 80;

function shown(value: string | undefined): string {
  if (value === undefined) return "(absent)";
  return `"${value.slice(0, DETAIL_VALUE_LIMIT)}"`;
}

/**
 * Pure. Never throws on a parsed envelope. Compares exact strings; no prefix
 * matching of heads. `detail` names only the question and the envelope's
 * named fields, never `body`.
 */
export function evidenceAdmissibility(envelope: EvidenceEnvelope, question: EvidenceQuestion): EvidenceAdmissibility {
  const refusals: EvidenceAdmissibility["refusals"] = [];
  const { candidate, criterion } = envelope;

  if (candidate.head !== question.head) {
    refusals.push({ code: "head-mismatch", detail: `expected head ${shown(question.head)}, found ${shown(candidate.head)}` });
  }

  if (question.digest !== undefined) {
    if (candidate.digest === undefined) {
      refusals.push({ code: "digest-missing", detail: `expected digest ${shown(question.digest)}, envelope records none` });
    } else if (candidate.digest !== question.digest) {
      refusals.push({ code: "digest-mismatch", detail: `expected digest ${shown(question.digest)}, found ${shown(candidate.digest)}` });
    }
  }

  if (question.base !== undefined && candidate.base !== question.base) {
    refusals.push({ code: "base-mismatch", detail: `expected base ${shown(question.base)}, found ${shown(candidate.base)}` });
  }

  if (criterion.id !== question.criterionId) {
    refusals.push({ code: "criterion-mismatch", detail: `expected criterion ${shown(question.criterionId)}, found ${shown(criterion.id)}` });
  }

  if (criterion.status !== "pass") {
    refusals.push({ code: "criterion-not-passing", detail: `criterion ${shown(criterion.id)} is ${criterion.status}, not pass` });
  }

  for (const [key, expected] of Object.entries(question.conditions ?? {})) {
    const found = Object.hasOwn(envelope.conditions, key) ? envelope.conditions[key] : undefined;
    if (found === undefined) {
      refusals.push({ code: "condition-missing", detail: `condition ${shown(key)} expected ${shown(expected)}, envelope records none` });
    } else if (found !== expected) {
      refusals.push({ code: "condition-mismatch", detail: `condition ${shown(key)} expected ${shown(expected)}, found ${shown(found)}` });
    }
  }

  if (question.requireFullCoverage === true) {
    const coverage = envelope.coverage;
    if (coverage === undefined) {
      refusals.push({ code: "coverage-missing", detail: "full coverage required, envelope records no coverage" });
    } else if (coverage.examined < coverage.total) {
      refusals.push({ code: "coverage-partial", detail: `full coverage required, examined ${coverage.examined} of ${coverage.total} ${coverage.unit}` });
    }
  }

  // Stable sort: rules are appended in a fixed order, but condition keys are
  // appended per key, so mismatch and missing can interleave. The contract is
  // the code order, not the iteration order.
  refusals.sort((a, b) => EVIDENCE_INADMISSIBLE_CODES.indexOf(a.code) - EVIDENCE_INADMISSIBLE_CODES.indexOf(b.code));

  return { admissible: refusals.length === 0, refusals };
}
