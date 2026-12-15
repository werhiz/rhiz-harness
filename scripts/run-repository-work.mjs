#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { dirname, join, resolve } from "node:path";

import { CodexAppServerHost } from "../dist/adapters/codex/app-server.js";
import { CliWorkerConfigSchema, CliLocalInference } from "../dist/adapters/local/cli-inference.js";
import { LocalWorkerConfigSchema, OllamaLocalInference, LocalModelWorkerProvider, LocalModelHost } from "../dist/adapters/local/model-worker.js";
import { createDefaultSandboxLauncher } from "../dist/adapters/local/sandbox.js";
import { aggregateAttemptUsage, createRepositoryBenchmarkRun, repositoryRunContext } from "../dist/src/benchmark.js";
import {
  assertGovernedExecutionRootIdentity,
  candidatePathScopesFromResources,
  GitWorkIntegrationExecutor,
  GitWorktreeWorkspaceProvider,
  harnessGitRefSegment,
  initializeWorkIntegrationRef,
  preserveCandidateRemotely,
  remoteRefHead,
  validateGovernedConvergencePolicy,
} from "../dist/adapters/git/index.js";
import { DurableEventLedger } from "../dist/adapters/local/durable-ledger.js";
import { readRepositoryWorkEvents } from "../dist/adapters/local/work-ledgers.js";
import {
  buildVerifierRefusal,
  readVerifierRefusals,
  refusalAsAttachments,
  writeVerifierRefusal,
} from "../dist/adapters/local/verifier-refusals.js";
import { LocalCommandVerifierProvider } from "../dist/adapters/local/command-verifier.js";
import { projectBoard } from "../dist/src/board.js";
import { closeOrphanedAttempts } from "../dist/src/operator.js";
import { streamIdForWork } from "../dist/src/refiner.js";
import { ContextBridge } from "../dist/src/context-bridge.js";
import { CrewSupervisor, parseCrewPlan } from "../dist/src/crew.js";
import {
  IntegrationController,
  PROVISIONAL_INTEGRATION_HORIZON,
} from "../dist/src/integration.js";
import { parseHarnessEvent, parseWorkContract } from "../dist/src/schemas.js";
import { RefinerBridge } from "../dist/src/refiner-bridge.js";
import {
  defaultRouterWorkerDescriptor,
  RouterBridge,
} from "../dist/src/router-bridge.js";
import { InMemoryRouterWorkerRegistry } from "../dist/src/router.js";
import {
  parseVerificationPlan,
  VerificationEngine,
  VerifierCatalog,
} from "../dist/src/verify.js";
import { describeWorkerProvider, WorkerCatalog } from "../dist/src/workers.js";

const MAX_BUFFER = 64 * 1024 * 1024;

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
  }).trim();
}

function usage() {
  return [
    "Usage:",
    "  npm run work:repository -- --repo <path> --contract <work.json> --verify <plan.json> [--prepare <prepare.json>] [--base <rev>] [--ledger <dir>] [--output <receipt.json>] [--resume true] [--correlation-id <build ref>] [--benchmark-case <id>] [--benchmark-variant <id>]",
    "",
    "--resume true continues the same Work in its existing Ledger: an attempt",
    "whose process ended without a terminal event is closed as a recoverable",
    "failure, and the remaining attempt budget is spent. Terminal or verified",
    "Work is refused; there is nothing left to execute.",
    "",
    "The durable event Ledger is preserved under the repository's Git metadata",
    "by default. --ledger supplies an explicit base directory; benchmark runs",
    "receive isolated subdirectories beneath that base.",
    "",
    "prepare.json is optional trusted operator setup:",
    '  {"command":"pnpm","args":["install","--frozen-lockfile","--ignore-scripts"]}',
    "It runs inside the isolated worktree before baseline identity is pinned and",
    "may materialize ignored dependencies only; source edits or HEAD movement fail.",
    "",
    "The target Work must be SHIP work. workerPolicy.maxAttempts is the repair",
    "budget: after a failed independent verification the runner spends another",
    "attempt and hands the worker the verifier's own refusal as untrusted data.",
    "It never hands the worker a candidate.",
    "",
    "The runner uses the",
    "real Codex App Server HostAdapter, isolated Git worktrees, contract-bound",
    "Guard, independent local-command verification, durable Ledger evidence, and",
    "Harness-owned remote refs, and serialized Work-ref convergence. It never",
    "merges a PR, deploys, publishes, or accepts the Work.",
  ].join("\n");
}

function parseArgs(argv) {
  const values = {};
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i];
    if (value === "--help" || value === "-h") return { help: true };
    if (!value?.startsWith("--")) throw new Error(`unexpected argument ${value}`);
    const key = value.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) throw new Error(`missing value for ${value}`);
    values[key] = next;
    i += 1;
  }
  return values;
}

function validatePreparation(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("prepare config must be an object");
  }
  const keys = Object.keys(value).sort();
  if (keys.some((key) => key !== "args" && key !== "command")) {
    throw new Error("prepare config accepts only command and args");
  }
  if (typeof value.command !== "string" || value.command.trim().length === 0) {
    throw new Error("prepare command must be a non-empty string");
  }
  if (!Array.isArray(value.args) || value.args.some((arg) => typeof arg !== "string")) {
    throw new Error("prepare args must be an array of strings");
  }
  return { command: value.command, args: value.args };
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  process.stdout.write(`${usage()}\n`);
  process.exit(0);
}
if (process.env.RHIZ_LOCAL_ONLY === "1" && !args["local-config"]) {
  throw new Error("Studio local-only policy refuses cloud/subscription execution without explicit escalation authorization; supply a pinned local config");
}
const benchmarkCaseId = args["benchmark-case"] ?? null;
const benchmarkVariantId = args["benchmark-variant"] ?? null;
const benchmarkStartedAt = new Date().toISOString();
const benchmarkRunId = benchmarkCaseId === null ? null : globalThis.crypto.randomUUID();
let benchmarkHarnessVersion;
let benchmarkFailureRecorded = false;
let earlyLedger = null;
let earlyWorkspaceProvider = null;
let earlyHost = null;
let earlyVerifierProvider = null;
let resolvedRepositoryRoot = null;
let resolvedBaseRevision = null;
let resolvedWorkId = null;
let resolvedTaskIdentity;
let resolvedPreparationIdentity;
// Unknown until the Work contract is parsed; an early failure omits it rather
// than recording a strategy the run never used.
let recordedContextStrategy;
// Set only after the replay packet and exposure digest pass validation.
let capabilityExposureDigest;

async function emitEarlyBenchmarkFailure(error) {
  if (benchmarkCaseId === null) return;
  const endedAt = new Date().toISOString();
  const benchmarkRun = createRepositoryBenchmarkRun({
    benchmarkCaseId,
    taskIdentity: resolvedTaskIdentity,
    preparationIdentity: resolvedPreparationIdentity,
    variantId: benchmarkVariantId ?? undefined,
    capabilityExposureDigest,
    workId: resolvedWorkId ?? undefined,
    baseIdentity: resolvedBaseRevision ?? undefined,
    attemptIds: [],
    harnessVersion: benchmarkHarnessVersion,
    contextStrategy: recordedContextStrategy,
    startedAt: benchmarkStartedAt,
    endedAt,
    outcome:
      /interrupt|abort|cancel|signal/i.test(
        error instanceof Error ? error.message : String(error),
      )
        ? "interrupted"
        : "failed",
    verified: false,
    repairRequired: false,
    evidenceRefs: [],
  });
  const receipt = {
    schema: "rhiz/repository-work-run/v1",
    generatedAt: endedAt,
    outcome: "initialization-error",
    repositoryRoot: resolvedRepositoryRoot,
    workId: resolvedWorkId,
    baseRevision: resolvedBaseRevision,
    error: {
      name: error instanceof Error ? error.name : "Error",
      message: error instanceof Error ? error.message : String(error),
    },
    benchmarkRun,
  };
  const rendered = `${JSON.stringify(receipt, null, 2)}\n`;
  if (args.output) {
    const output = resolve(args.output);
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, rendered, "utf8");
  }
  process.stdout.write(rendered);
}

try {
for (const required of ["repo", "contract", "verify"]) {
  if (!args[required]) throw new Error(`${usage()}\n\nMissing --${required}`);
}
if (benchmarkVariantId !== null && benchmarkCaseId === null) {
  throw new Error("--benchmark-variant requires --benchmark-case");
}
const harnessPackage = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
);
benchmarkHarnessVersion = harnessPackage.version;

const repositoryRoot = git(resolve(args.repo), ["rev-parse", "--show-toplevel"]);
resolvedRepositoryRoot = repositoryRoot;
const remoteName = args.remote ?? "origin";
const baseRevision = git(repositoryRoot, ["rev-parse", `${args.base ?? "HEAD"}^{commit}`]);
resolvedBaseRevision = baseRevision;
const work = parseWorkContract(JSON.parse(await readFile(resolve(args.contract), "utf8")));
resolvedWorkId = work.id;
recordedContextStrategy = work.context.strategy;
const governedEnvelopeFilename = args["governed-convergence-envelope"];
if (work.id.startsWith("work:horizon-convergence-") && !governedEnvelopeFilename) throw new Error("fixed Horizon convergence Work requires its persisted governed policy envelope");
if (governedEnvelopeFilename && !work.id.startsWith("work:horizon-convergence-")) throw new Error("governed convergence policy is unavailable to generic Work");
const governedPolicy = governedEnvelopeFilename
  ? validateGovernedConvergencePolicy({ repositoryRoot, baseRevision, contract: work, envelopeFilename: resolve(governedEnvelopeFilename) })
  : undefined;
const verificationPlan = parseVerificationPlan(
  JSON.parse(await readFile(resolve(args.verify), "utf8")),
);
resolvedTaskIdentity = `sha256:${createHash("sha256").update(JSON.stringify({ work, verificationPlan })).digest("hex")}`;
const preparation = args.prepare
  ? validatePreparation(JSON.parse(await readFile(resolve(args.prepare), "utf8")))
  : null;
resolvedPreparationIdentity = preparation === null
  ? null
  : `sha256:${createHash("sha256").update(JSON.stringify(preparation)).digest("hex")}`;
if (work.type !== "SHIP") throw new Error("repository runner v0 accepts SHIP Work only");
if (verificationPlan.workId !== work.id || verificationPlan.contractRevision !== 1) {
  throw new Error("verification plan must target this Work at contract revision 1");
}

// Protocol replay packets are adapter inputs, never portable kernel authority.
let benchmarkExposure = null;
if (args["benchmark-replay-packet"]) {
  const packet = JSON.parse(await readFile(resolve(args["benchmark-replay-packet"]), "utf8"));
  if (packet.schema !== "rhiz-factory-replay-packet/v1" ||
      packet.measurement?.benchmarkCaseId !== benchmarkCaseId ||
      packet.measurement?.benchmarkVariantId !== benchmarkVariantId ||
      packet.repository?.baseSha !== baseRevision) {
    throw new Error("benchmark replay packet case, variant, or base mismatch");
  }
  benchmarkExposure = packet.task?.capabilityExposure ?? null;
  const parsedExposureDigest = packet.measurement?.capabilityExposureDigest;
  if (benchmarkExposure) {
    if (typeof benchmarkExposure.content !== "string" || !benchmarkExposure.content.trim() ||
        createHash("sha256").update(benchmarkExposure.content).digest("hex") !== parsedExposureDigest ||
        benchmarkExposure.sha256 !== parsedExposureDigest) {
      throw new Error("benchmark replay capability exposure digest mismatch");
    }
  } else if (parsedExposureDigest !== null) {
    throw new Error("benchmark baseline requires explicit null capability exposure");
  }
  capabilityExposureDigest = parsedExposureDigest;
} else if (benchmarkCaseId !== null) {
  // This runner can attest that no replay exposure was injected.
  capabilityExposureDigest = null;
}

const actor = work.createdBy;
if (actor.kind !== "human") {
  throw new Error("repository runner requires Work created by a human audit actor");
}
const verifierActor = {
  id: `verifier:repository-work:${work.id}`.slice(0, 200),
  kind: "verifier",
  displayName: "Repository Work Verifier",
};

const runRoot = await mkdtemp(join(tmpdir(), "rhiz-repository-work-"));
const worktreeRoot = join(runRoot, "worktrees");
// The Ledger is the durable authority for what happened, including failures.
// Keep the default outside ephemeral scratch worktrees, under Git metadata so
// it neither changes the candidate tree nor disappears when this process ends.
const gitCommonDir = resolve(repositoryRoot, git(repositoryRoot, ["rev-parse", "--git-common-dir"]));
const ledgerBaseRoot = args.ledger
  ? resolve(args.ledger)
  : join(gitCommonDir, "rhiz-harness", "ledgers", harnessGitRefSegment(work.id));
// A/B variants and repeated trials share the same Work contract, but each
// execution needs a fresh durable stream so the prior arm never owns this run.
const ledgerRoot = benchmarkRunId === null
  ? ledgerBaseRoot
  : join(ledgerBaseRoot, "benchmark-runs", benchmarkRunId);
await mkdir(ledgerRoot, { recursive: true });
await mkdir(worktreeRoot, { recursive: true });

let ledger = await DurableEventLedger.open({
  directory: ledgerRoot,
  ledgerId: benchmarkRunId === null
    ? `ledger:${work.id}`.slice(0, 200)
    : `ledger:${benchmarkRunId}`,
});
earlyLedger = ledger;
const workspaceProvider = new GitWorktreeWorkspaceProvider({
  repositoryRoot,
  worktreeRoot,
  ...(governedPolicy ? { governedConvergencePolicy: governedPolicy } : {}),
  prepareWorkspace:
    preparation === null
      ? undefined
      : (executionRoot) => {
          execFileSync(preparation.command, preparation.args, {
            cwd: executionRoot,
            stdio: "inherit",
            env: process.env,
            maxBuffer: MAX_BUFFER,
          });
        },
});
earlyWorkspaceProvider = workspaceProvider;
// Studio-local configuration registers no paid provider, including subscription
// workers. An unavailable local route fails through existing Crew/Ledger paths.
const localConfig = args["local-config"]
  ? LocalWorkerConfigSchema.or(CliWorkerConfigSchema).parse(JSON.parse(await readFile(resolve(args["local-config"]), "utf8")))
  : null;
const executionBindingPath = join(ledgerRoot, "execution-provider.json");
const digestPacket = bytes => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const executionIdentity = { workId: work.id, baseRevision, remoteName, task: resolvedTaskIdentity,
  preparation: resolvedPreparationIdentity, policy: governedPolicy ? digestPacket(governedPolicy.envelopeBytes) : null };
const providerIdentity = { provider: localConfig ? "local-model" : "codex", config: localConfig };
const legacyBinding = JSON.stringify({ schema: "rhiz/execution-provider/v1", ...providerIdentity });
const executionBinding = JSON.stringify({ schema: "rhiz/execution-provider/v2", ...providerIdentity, identity: executionIdentity });
let previousBinding;
try { previousBinding = await readFile(executionBindingPath, "utf8"); }
catch (error) { if (error?.code !== "ENOENT") throw error; }
if (args.resume === "true") {
  if (previousBinding === legacyBinding) {
    // Existing Work predates the plan pin. Do not rewrite history or claim
    // that these old inputs were bound at creation. Preserve the old route
    // check and the independently bound active-verification recovery check.
    process.stderr.write("Legacy execution binding: original plan identity unavailable; active verification still requires its exact Ledger-bound recovery packet.\n");
  } else if (previousBinding !== executionBinding) {
    throw new Error("resume requires the exact persisted provider/configuration and Work execution plan; no fallback or changed decisions");
  }
} else if (previousBinding !== undefined && previousBinding !== executionBinding) {
  throw new Error("Work provider/configuration and execution plan are immutable; use governed new Work for a new route or plan");
} else if (previousBinding === undefined) {
  await writeFile(executionBindingPath, executionBinding, { mode: 0o600, flag: "wx", flush: true });
}
const host = localConfig
  ? new LocalModelHost(new LocalModelWorkerProvider(localConfig.backend === "llama-cli" ? new CliLocalInference(localConfig) : new OllamaLocalInference(localConfig), createDefaultSandboxLauncher(), localConfig.permittedPaths))
  : new CodexAppServerHost({
  stdio: { command: process.env.RHIZ_CODEX_COMMAND || "codex" },
});
earlyHost = host;
const workers = new WorkerCatalog();
workers.registerHost(host);
const routerRegistry = new InMemoryRouterWorkerRegistry();
for (const provider of workers.list()) {
  const descriptor = await describeWorkerProvider(provider);
  routerRegistry.register(
    defaultRouterWorkerDescriptor(provider.id, {
      adapter: descriptor.adapter,
      product: descriptor.product,
      supportedWorkTypes: ["SCOUT", "SHIP", "REVIEW"],
      writeAccess: descriptor.writeAccess,
    }),
  );
}
// Accepted outcomes from this repository's other Work are what the Router
// learns from. Each Work owns its own Ledger, so without this source the
// Router would only ever see the stream it is about to create.
const routerEvidenceSources = { works: 0, unreadable: [] };
const router = new RouterBridge({
  registry: routerRegistry,
  ledger,
  evidenceEvents: async () => {
    const prior = await readRepositoryWorkEvents(gitCommonDir, { excludeDirectories: [ledgerRoot] });
    routerEvidenceSources.works = new Set(prior.events.map((event) => event.workId)).size;
    routerEvidenceSources.unreadable = prior.unreadable;
    for (const item of prior.unreadable) {
      process.stderr.write(`router evidence: Ledger ${item.directory} is unreadable and was not counted: ${item.error}\n`);
    }
    return prior.events;
  },
});

const contextFiles = {};
for (const resource of work.context.resources) {
  if (resource.kind !== "file") continue;
  const match = /^repo:\/\/[^/]+\/(.+)$/.exec(resource.uri);
  if (match === null) continue;
  const relativePath = match[1];
  const absolutePath = resolve(repositoryRoot, relativePath);
  if (!absolutePath.startsWith(`${repositoryRoot}/`)) {
    throw new Error(`context resource escapes repository root: ${resource.uri}`);
  }
  if (governedPolicy && relativePath === `.context/horizon-convergence/${work.id.slice(-40)}.json`) {
    contextFiles[relativePath] = new TextDecoder("utf-8", { fatal: true }).decode(governedPolicy.manifestBytes);
  } else contextFiles[relativePath] = await readFile(absolutePath, "utf8");
}
const runContext = repositoryRunContext({
  work,
  files: contextFiles,
  exposure: benchmarkExposure
    ? { content: benchmarkExposure.content, sha256: capabilityExposureDigest }
    : null,
});
work.context.resources.splice(0, work.context.resources.length, ...runContext.resources);
const context = new ContextBridge({
  ledger,
  config: runContext.config,
  source: {
    files: runContext.files,
    symbols: [],
    history: [],
    rules: [],
    architectureDocs: [],
    skills: [],
  },
});
const refiner = new RefinerBridge({ ledger });
const verifierProvider = new LocalCommandVerifierProvider({
  id: "verifier:local-command",
  displayName: "Independent Repository Command Verifier",
});
earlyVerifierProvider = verifierProvider;

let run;
let candidate;
let verification;
let candidateRef;
let checkpoint;
let persistedBoard;
let ledgerHeadDigest;

/**
 * A failed verification becomes evidence the next attempt may READ.
 *
 * The verifier's own words are the only honest description of what was
 * refused, and they are untrusted bytes: they travel in the tainted
 * attachment channel so a provider renders them as data. Nothing here is
 * allowed to reach the objective, and nothing here tells the worker what to
 * write. A repair attempt that cannot work out the fix from the refusal is a
 * failed attempt, not a licence to hand it the answer.
 *
 * The refusal is written durably (see adapters/local/verifier-refusals.ts)
 * before the next attempt starts, so a process that dies between attempts
 * leaves the verifier's words behind for --resume to carry.
 */
async function recordRefusal(attemptNumber, verificationResult, attemptId) {
  const refusal = buildVerifierRefusal({
    workId: work.id,
    attemptNumber,
    attemptId,
    verificationId: verificationResult.verificationId,
    verificationResultEventId: verificationResult.verificationResultEventId,
    checks: verificationResult.checks,
  });
  await writeVerifierRefusal(ledgerRoot, refusal);
  return refusal;
}

function benchmarkRunFor({
  outcome,
  verified,
  resultIdentity,
  evidenceRefs,
}) {
  if (benchmarkCaseId === null) return null;
  const workerProviderId = mission?.workerProviderId ?? undefined;
  const runtime = mission?.workerResult?.runtime;
  const attemptIds = attempts.map((attempt) => attempt.attemptId);
  if (mission?.attemptId && !attemptIds.includes(mission.attemptId)) {
    attemptIds.push(mission.attemptId);
  }
  return createRepositoryBenchmarkRun({
    benchmarkCaseId,
    taskIdentity: resolvedTaskIdentity,
    preparationIdentity: resolvedPreparationIdentity,
    variantId: benchmarkVariantId ?? undefined,
    capabilityExposureDigest,
    workId: work.id,
    attemptIds,
    attemptRuntimeControls: attemptRuntimeControls.filter((attempt) => attemptIds.includes(attempt.attemptId)),
    baseIdentity: baseRevision,
    resultIdentity,
    hostId: host.id,
    workerProviderId,
    harnessVersion: benchmarkHarnessVersion,
    model: runtime?.model,
    effortLevel: runtime?.effortLevel,
    contextStrategy: recordedContextStrategy,
    verificationPolicyId: verificationPlan.id,
    startedAt: benchmarkStartedAt,
    endedAt: new Date().toISOString(),
    outcome,
    verified,
    repairRequired: attemptIds.length > 1,
    usage: aggregateAttemptUsage(attemptIds, attemptUsage),
    evidenceRefs,
  });
}

function benchmarkOutcomeForError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return /interrupt|abort|cancel|signal/i.test(message) ? "interrupted" : "failed";
}

async function emitReceipt(receipt) {
  const rendered = `${JSON.stringify(receipt, null, 2)}\n`;
  if (args.output) {
    const output = resolve(args.output);
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, rendered, "utf8");
  }
  process.stdout.write(rendered);
}

const verifierCatalog = new VerifierCatalog(verifierProvider);
// The Work contract's own attempt budget. Crew runs exactly one attempt per
// mission, so the repair loop lives here, where the verifier's verdict is
// known. A budget of 1 keeps the previous one-shot behaviour exactly.
const attemptBudget = work.workerPolicy.maxAttempts;
const attempts = [];
const attemptRuntimeControls = [];
const attemptUsage = new Map();
let priorAttemptEvidence = [];
let mission;
let workspace;

// Resume continues the Work this Ledger already holds. The Ledger, not this
// process, says how many attempts were spent and whether any is still open.
const resuming = args.resume === "true";
if (args.resume !== undefined && args.resume !== "true") throw new Error("--resume accepts only true");
if (resuming && benchmarkCaseId !== null) throw new Error("--resume cannot be combined with a benchmark run");
let firstAttemptNumber = 1;
let recovery;
const packetPath = join(ledgerRoot, "verification-recovery.json");
let closedOrphanedAttemptIds = [];
// What a resumed run carried forward from earlier attempts, for the receipt.
let carriedRefusals = null;
if (resuming) {
  const streamId = streamIdForWork(work.id);
  const existingEvents = await ledger.replay(streamId);
  const existing = projectBoard(existingEvents);
  const originalCorrelationId = existingEvents.find((event) => event.type === "work.created")?.correlationId;
  if (args["correlation-id"] !== undefined && args["correlation-id"] !== originalCorrelationId) {
    throw new Error("--resume cannot change the original build correlation");
  }
  // Preserve linkage on direct CLI resumes as well as operator-managed ones.
  if (originalCorrelationId !== undefined) args["correlation-id"] = originalCorrelationId;
  if (!existing.contract) throw new Error(`--resume found no Work ${work.id} in ${ledgerRoot}`);
  if (JSON.stringify(existing.contract) !== JSON.stringify(work)) {
    throw new Error("--resume requires the exact contract the Work was opened with; amend the Work instead");
  }
  if (["accepted", "rejected", "cancelled"].includes(existing.state)) {
    throw new Error(`Work ${work.id} is ${existing.state}; there is nothing to resume`);
  }
  if (existing.state === "ready" || existing.state === "reviewing") {
    throw new Error(`Work ${work.id} is verified and ${existing.state}; review or accept it rather than resuming`);
  }
  const spent = Object.keys(existing.attempts).length;
  // DurableEventLedger.open holds the exclusive writer lease through Verify.
  // Only the local verifier's old, identity-only start can be abandoned.
  // Any partial or changed packet binding must still fail closed.
  const active = existing.activeVerification;
  const starts = active ? existingEvents.filter(e => e.type === "verification.started" &&
    e.payload.verificationId === active.id) : [];
  const started = starts[0];
  if (active) {
    assert.ok(starts.length === 1 && !existing.violations.length &&
      started.actor.kind === verifierActor.kind && started.actor.id === verifierActor.id &&
      started.payload.contractRevision === existing.contractRevision,
      "active verification has no unique matching local verifier");
  }
  const observed = started && existingEvents[existingEvents.indexOf(started) - 1];
  const legacy = observed?.type === "artifact.observed" && observed.actor.id === verifierActor.id &&
    observed.actor.kind === verifierActor.kind && isDeepStrictEqual(started.evidence, observed.evidence) &&
    started.evidence.length === 1 && started.evidence[0].digest === observed.payload.digest &&
    started.evidence[0].uri === observed.payload.artifact.uri &&
    started.evidence[0].kind === "artifact-identity" &&
    started.evidence[0].id.startsWith("artifact-identity:") && !!started.evidence[0].digest;
  if (active && !legacy) {
    const digest = started.evidence.find(e => e.kind === "receipt" && e.id === "verification-recovery:v1")?.digest;
    assert.ok(digest, "active verification has no durable recovery binding");
    const bytes = await readFile(packetPath);
    assert.equal(digestPacket(bytes), digest, "verification recovery packet changed");
    const packet = JSON.parse(bytes);
    assert.deepEqual(packet.identity, executionIdentity, "verification inputs changed");
    assert.equal(packet.attemptNumber, spent);
    assert.equal(packet.mission.streamId, streamId);
    assert.ok(existing.attempts[packet.mission.attemptId], "recovery attempt missing from Ledger");
    assert.equal(remoteRefHead(repositoryRoot, remoteName, packet.candidate.remoteRef), packet.candidate.head, "remote candidate changed");
    recovery = { packet, digest, eventId: started.id };
    firstAttemptNumber = spent;
  } else {
    if (legacy) {
      if (spent >= attemptBudget) throw new Error(`Work ${work.id} has spent its attempt budget of ${attemptBudget}`);
      const unexpectedPacket = await lstat(packetPath).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      assert.ok(!unexpectedPacket, "unbound verification has an unexpected recovery packet");
    }
    closedOrphanedAttemptIds = await closeOrphanedAttempts({
      ledger, streamId, actor: { id: "service:repository-runner-resume", kind: "service" },
    });
    if (spent >= attemptBudget) throw new Error(`Work ${work.id} has spent its attempt budget of ${attemptBudget}`);
    firstAttemptNumber = spent + 1;
  }
  // Earlier attempts were refused by the verifier before this process
  // existed. Their words come back from the durable refusal records, bound to
  // the Ledger's own failing verification events, so the repair attempt is
  // not blind. Anything absent or damaged is reported, never reconstructed.
  const reading = await readVerifierRefusals({
    ledgerDirectory: ledgerRoot,
    workId: work.id,
    events: await ledger.replay(streamId),
  });
  priorAttemptEvidence = refusalAsAttachments(reading.refusals, work.id).slice(-20);
  carriedRefusals = {
    verificationResultEventIds: reading.refusals.map((refusal) => refusal.verificationResultEventId),
    attachmentCount: priorAttemptEvidence.length,
    missing: reading.missing,
    rejected: reading.rejected,
  };
}

try {
  repositoryRun: {
  for (let attemptNumber = firstAttemptNumber; attemptNumber <= attemptBudget; attemptNumber += 1) {
    let resumeStartedEventId;
    let recoveryPacketDigest;
    if (recovery) {
      ({ candidate, mission } = recovery.packet);
      resumeStartedEventId = recovery.eventId;
      recoveryPacketDigest = recovery.digest;
      recovery = null;
      workspace = await workspaceProvider.acquire({ crewId: "crew:verification-recovery", work, baseRevision, mode: "isolated-write" });
      git(workspace.executionRoot, ["-c", "core.hooksPath=/dev/null", "checkout", "--detach", candidate.head]);
    } else {
      run = await new CrewSupervisor({
        plan: parseCrewPlan({
          id: `crew:${work.id}:attempt-${attemptNumber}`.slice(0, 200),
          objective: work.objective,
          baseRevision,
          maxParallel: 1,
          missions: [
            {
              work,
              workspace: { strategy: "fresh", mode: "isolated-write" },
              requiredCapabilities: ["guardedToolMediation"],
              allowDangerousWorker: false,
              // The Work is opened once, by the first attempt. Every later
              // attempt joins that same open Work rather than declaring a
              // second one.
              continuesWork: resuming || attemptNumber > 1,
              priorAttemptEvidence,
            },
          ],
        }),
        ledger,
        workerCatalog: workers,
        workspaceProvider,
        router,
        context,
        refiner,
        actor,
        ...(args["correlation-id"] === undefined ? {} : { correlationId: args["correlation-id"] }),
      }).run();

      mission = run.receipt.missions[0];
      assert.ok(mission, "Crew returned no mission receipt");
      if (mission.attemptId) {
        attemptUsage.set(mission.attemptId, mission.workerResult?.observedUsage);
        attemptRuntimeControls.push({
          attemptId: mission.attemptId,
          workerProviderId: mission.workerProviderId ?? undefined,
          model: mission.workerResult?.runtime?.model,
          effortLevel: mission.workerResult?.runtime?.effortLevel,
        });
      }
      // Crew already recorded this attempt as failed, including a worker that
      // finished without producing a candidate. The Ledger holds that outcome
      // and the operator routes it from there; repeating the same attempt blind
      // would only spend the budget, so the run ends on its receipt.
      if (mission.status === "failed" && mission.attemptId && mission.streamId) {
        const failureEvents = await ledger.replay(mission.streamId);
        const failed = failureEvents.find(
          (event) => event.type === "attempt.failed" && event.attemptId === mission.attemptId,
        );
        if (failed) {
          attempts.push({
            attemptNumber,
            attemptId: mission.attemptId,
            candidateHead: null,
            verificationStatus: null,
            failedCheckIds: [],
            failure: failed.payload.reason,
          });
          persistedBoard = projectBoard(failureEvents);
          ledgerHeadDigest = (await ledger.integrity()).headDigest;
          await emitReceipt({
            schema: "rhiz/repository-work-run/v1",
            generatedAt: new Date().toISOString(),
            outcome: "attempt-failed",
            repositoryRoot,
            workId: work.id,
            baseRevision,
            remoteName,
            preparation: preparation === null ? null : { command: preparation.command, args: preparation.args },
            workerProviderId: mission.workerProviderId ?? null,
            attempts,
            attemptBudget,
            resume: resuming ? { firstAttemptNumber, closedOrphanedAttemptIds, carriedRefusals } : null,
            ledgerRoot,
            candidate: null,
            verification: null,
            board: {
              state: persistedBoard.state,
              violationCount: persistedBoard.violations.length,
              accepted: false,
              integration: persistedBoard.integration,
            },
            checkpoint: null,
            ledgerHeadDigest,
            ...(benchmarkCaseId === null
              ? {}
              : {
                  benchmarkRun: benchmarkRunFor({
                    outcome: "failed",
                    verified: false,
                    evidenceRefs: [failed.id],
                  }),
                }),
          });
          process.exitCode = 1;
          break repositoryRun;
        }
      }
      assert.equal(
        mission.status,
        "execution-finished",
        mission.error ?? "repository Work did not finish execution",
      );
      assert.equal(mission.projectionViolationCount, 0, "Crew produced Board violations");
      assert.deepEqual(mission.changeViolations, [], "worker exceeded Work write scope");
      assert.ok(mission.streamId && mission.taskId && mission.attemptId && mission.workspace);

      workspace = run.workspaces.find(
        (item) => item.workspaceId === mission.workspace.workspaceId,
      );
      assert.ok(workspace, "Crew did not retain the SHIP workspace for verification");
      const preCommitSnapshot = await workspaceProvider.snapshot(workspace);
      candidate = preserveCandidateRemotely({
        repositoryRoot,
        remoteName,
        executionRoot: workspace.executionRoot,
        expectedBaseRevision: baseRevision,
        workId: work.id,
        attemptId: mission.attemptId,
        snapshot: preCommitSnapshot,
        allowed: candidatePathScopesFromResources(work.writeScope),
      });
    }
    if (governedPolicy) {
      const policyTreeEntry = git(repositoryRoot, ["ls-tree", "-z", candidate.head, "--", governedPolicy.path]).split("\0").filter(Boolean);
      if (governedPolicy.mode === "overlay") {
        if (!governedPolicy.source || policyTreeEntry.length !== 1 || policyTreeEntry[0] !== `100755 blob ${governedPolicy.source.blob}\t${governedPolicy.path}`) throw new Error("candidate does not preserve the original source hook identity");
        if (candidate.changedPaths.includes(governedPolicy.path)) throw new Error("runtime policy overlay entered authored candidate scope");
      } else if (policyTreeEntry.length !== 0) throw new Error("hook-free convergence candidate introduced a Horizon hook");
    }

    const committedSnapshot = await workspaceProvider.snapshot(workspace);
    assert.equal(committedSnapshot.head, candidate.head);
    assert.deepEqual(committedSnapshot.changedPaths, candidate.changedPaths);

    if (!resumeStartedEventId && benchmarkCaseId === null) {
      const bytes = JSON.stringify({
        identity: executionIdentity, attemptNumber, candidate,
        mission: { streamId: mission.streamId, taskId: mission.taskId, attemptId: mission.attemptId,
          workerProviderId: mission.workerProviderId, workspace: { workspaceId: mission.workspace.workspaceId },
          workspaceBefore: { digest: mission.workspaceBefore?.digest },
          workspaceAfter: { digest: mission.workspaceAfter?.digest } },
      });
      const tempPacket = packetPath + "." + globalThis.crypto.randomUUID();
      await writeFile(tempPacket, bytes, { mode: 0o600, flag: "wx", flush: true });
      await rename(tempPacket, packetPath);
      recoveryPacketDigest = digestPacket(bytes);
    }

    verification = await new VerificationEngine({
      ledger,
      workspaceProvider,
      verifierCatalog,
      verifier: verifierActor,
    }).verify({
      streamId: mission.streamId,
      work,
      contractRevision: 1,
      workspace,
      expectedSnapshot: committedSnapshot,
      recoveryPacketDigest,
      resumeStartedEventId,
      plan: verificationPlan,
    });
    assert.equal(verification.target.head, candidate.head);
    assert.equal(verification.projectionViolationCount, 0);
    if (governedPolicy) {
      assertGovernedExecutionRootIdentity(mission.workspaceAfter?.digest, verification.target.digest);
      if (JSON.stringify(candidate.changedPaths) !== JSON.stringify([`tools/horizon-convergence-artifacts/${work.id.slice(-40)}/artifact.json`])) throw new Error("governed convergence candidate contains paths beyond its exact artifact");
    }

    attempts.push({
      attemptNumber,
      attemptId: mission.attemptId,
      candidateHead: candidate.head,
      verificationStatus: verification.status,
      failedCheckIds: verification.checks
        .filter((check) => check.status !== "pass")
        .map((check) => check.checkId),
    });

    if (verification.status === "pass") break;
    const refusal = await recordRefusal(attemptNumber, verification, mission.attemptId);
    // Every refusal so far, not only the latest: a resumed run and an
    // uninterrupted run hand the next attempt the same history.
    priorAttemptEvidence = [
      ...priorAttemptEvidence.filter((item) => !item.id.includes(`:attempt-${attemptNumber}:`)),
      ...refusalAsAttachments([refusal], work.id),
    ].slice(-20);
  }

  if (verification.status !== "pass") {
    const rejectedAt = new Date().toISOString();
    await ledger.append(parseHarnessEvent({
      id: `event:repository-runner:${globalThis.crypto.randomUUID()}`,
      schemaVersion: 1,
      type: "work.rejected",
      streamId: mission.streamId,
      workId: work.id,
      actor,
      occurredAt: rejectedAt,
      recordedAt: rejectedAt,
      evidence: verification.checks.flatMap((check) => check.evidence),
      payload: {
        reason: `independent verification failed on every one of ${attempts.length} attempt(s)`,
        contractRevision: 1,
      },
    }));
    const rejectionEvents = await ledger.replay(mission.streamId);
    const refinement = await refiner.consume({ workId: work.id, events: rejectionEvents });
    const events = await ledger.replay(mission.streamId);
    persistedBoard = projectBoard(events);
    assert.equal(persistedBoard.state, "rejected");
    assert.equal(persistedBoard.violations.length, 0);

    await ledger.close();
    ledger = null;
    const reopened = await DurableEventLedger.open({
      directory: ledgerRoot,
      ledgerId: `ledger:${work.id}`.slice(0, 200),
    });
    try {
      const replayed = projectBoard(await reopened.replay(mission.streamId));
      assert.equal(replayed.state, "rejected");
      ledgerHeadDigest = (await reopened.integrity()).headDigest;
    } finally {
      await reopened.close();
    }

    await emitReceipt({
      schema: "rhiz/repository-work-run/v1",
      generatedAt: new Date().toISOString(),
      outcome: "verification-exhausted",
      repositoryRoot,
      workId: work.id,
      baseRevision,
      remoteName,
      preparation: preparation === null ? null : { command: preparation.command, args: preparation.args },
      workerProviderId: mission.workerProviderId ?? null,
      attempts,
      attemptBudget,
      resume: resuming ? { firstAttemptNumber, closedOrphanedAttemptIds, carriedRefusals } : null,
      ledgerRoot,
      composition: {
        routerDecisionEventIds: events.filter((event) => event.type === "router.decision-made").map((event) => event.id),
        contextPackEventIds: events.filter((event) => event.type === "context.pack-selected").map((event) => event.id),
        refiner: refinement.analysis,
        refinerProposalEventIds: events.filter((event) => event.type === "refiner.proposed").map((event) => event.id),
      },
      candidate: {
        head: candidate.head,
        tree: candidate.tree,
        rescueRef: candidate.rescueRef,
        remoteRef: candidate.remoteRef,
        remoteStatus: candidate.remoteStatus,
        verifiedRef: null,
        changedPaths: candidate.changedPaths,
      },
      verification: {
        id: verification.verificationId,
        resultEventId: verification.verificationResultEventId,
        status: verification.status,
        falsifiability: verification.falsifiability,
        checks: verification.checks.map((check) => ({
          id: check.checkId,
          status: check.status,
          summary: check.summary,
          evidence: check.evidence,
        })),
      },
      board: {
        state: persistedBoard.state,
        violationCount: persistedBoard.violations.length,
        accepted: false,
        integration: persistedBoard.integration,
      },
      checkpoint: null,
      ledgerHeadDigest,
      ...(benchmarkCaseId === null
        ? {}
        : {
            benchmarkRun: benchmarkRunFor({
              outcome: "rejected",
              verified: false,
              resultIdentity: candidate?.head,
              evidenceRefs: verification?.verificationResultEventId
                ? [verification.verificationResultEventId]
                : [],
            }),
          }),
    });
    process.exitCode = 1;
    break repositoryRun;
  }

  // Comparable benchmark arms deliberately share Work id and base, so each
  // execution integrates into its own run-scoped ref. Normal Work keeps the
  // one Work-scoped ref.
  candidateRef = benchmarkRunId === null
    ? `refs/rhiz/work/${harnessGitRefSegment(work.id)}/candidate`
    : `refs/rhiz/work/${harnessGitRefSegment(work.id)}/benchmark-runs/${harnessGitRefSegment(benchmarkRunId)}/candidate`;
  initializeWorkIntegrationRef({
    repositoryRoot,
    remoteName,
    ref: candidateRef,
    head: baseRevision,
  });

  const integration = await IntegrationController.initialize({
    ledger,
    actor: { id: "service:repository-work-runner", kind: "service" },
    workId: work.id,
    configuration: {
      ref: candidateRef,
      head: baseRevision,
      horizonPolicyId: PROVISIONAL_INTEGRATION_HORIZON.id,
      provisionalHorizon: true,
    },
  });
  await integration.recordCheckpoint({
    taskId: mission.taskId,
    attemptId: mission.attemptId,
    checkpoint: {
      id: `checkpoint:${work.id}`.slice(0, 200),
      class: "integration-candidate",
      parentIntegrationHead: baseRevision,
      // The checkpoint belongs to the authoring attempt. Its verification
      // result separately identifies the workspace where checks ran.
      workspaceId: mission.workspace.workspaceId,
      changedResources: candidate.changedPaths.map((path) => ({
        kind: "path",
        resource: path,
      })),
      head: candidate.head,
      tree: candidate.tree,
      proofState: "passed",
      proofHead: candidate.head,
      verificationEventId: verification.verificationResultEventId,
      remoteRef: candidate.remoteRef,
      remoteStatus: candidate.remoteStatus,
    },
  });
  await integration.integrateNext(new GitWorkIntegrationExecutor({
    repositoryRoot,
    remoteName,
    worktreeRoot: join(runRoot, "integration-worktrees"),
    prove: async ({ targetHead }) => ({
      status: "passed",
      proofHead: targetHead,
      verificationEventId: verification.verificationResultEventId,
      evidence: verification.checks.flatMap((check) => check.evidence),
    }),
  }));
  await integration.authorizeCleanup({
    attemptId: mission.attemptId,
    checkpointId: `checkpoint:${work.id}`.slice(0, 200),
    disposition: "integrated",
  });
  checkpoint = integration.board.integration?.checkpoints[`checkpoint:${work.id}`]?.checkpoint;
  assert.ok(checkpoint, "Integration Controller did not retain the verified checkpoint");

  const events = await ledger.replay(mission.streamId);
  persistedBoard = projectBoard(events);
  // A verified candidate whose Work requires independent review waits in
  // "reviewing" until a passing review is recorded; otherwise it is "ready".
  const verifiedState = work.verificationPolicy.reviewRequired ? "reviewing" : "ready";
  assert.equal(persistedBoard.state, verifiedState);
  assert.equal(persistedBoard.violations.length, 0);

  const sourceRefHead = git(repositoryRoot, ["rev-parse", candidateRef]);
  assert.equal(sourceRefHead, candidate.head, "candidate ref is not durable in the target repository");

  await ledger.close();
  ledger = null;
  const reopened = await DurableEventLedger.open({
    directory: ledgerRoot,
    ledgerId: `ledger:${work.id}`.slice(0, 200),
  });
  try {
    const replayed = projectBoard(await reopened.replay(mission.streamId));
    assert.equal(replayed.state, verifiedState);
    assert.equal(
      replayed.integration?.checkpoints[`checkpoint:${work.id}`]?.checkpoint.head,
      candidate.head,
    );
    ledgerHeadDigest = (await reopened.integrity()).headDigest;
  } finally {
    await reopened.close();
  }

  const receipt = {
    schema: "rhiz/repository-work-run/v1",
    generatedAt: new Date().toISOString(),
    repositoryRoot,
    workId: work.id,
    baseRevision,
    remoteName,
    preparation:
      preparation === null
        ? null
        : { command: preparation.command, args: preparation.args },
    workerProviderId: mission.workerProviderId ?? null,
    ...(governedPolicy ? { governedConvergencePolicy: {
      mode: governedPolicy.mode,
      sourceHead: governedPolicy.sourceHead,
      sourcePolicyBlob: governedPolicy.source?.blob ?? null,
      sourcePolicySha256: governedPolicy.source?.sha256 ?? null,
      acceptedPolicyHead: governedPolicy.acceptedHead,
      runtimePolicyBlob: governedPolicy.accepted?.blob ?? null,
      runtimePolicySha256: governedPolicy.accepted?.sha256 ?? null,
      manifestDigest: governedPolicy.manifestDigest,
      packetDigest: governedPolicy.packetDigest,
      baselineExecutionRootDigest: mission.workspaceBefore?.digest ?? null,
      workerExecutionRootDigest: mission.workspaceAfter?.digest ?? null,
      verifierExecutionRootDigest: verification.target?.digest ?? null,
    } } : {}),
    // Every attempt this Work cost, in order, with the candidate each one
    // authored and what the independent verifier said about it. A run that
    // converged on the second attempt says so here rather than presenting
    // only the attempt that happened to pass.
    attempts,
    attemptBudget,
    resume: resuming ? { firstAttemptNumber, closedOrphanedAttemptIds, carriedRefusals } : null,
    // Durable replay location. The default lives under Git metadata; an
    // explicit --ledger selects the base for isolated benchmark run directories.
    ledgerRoot,
    composition: {
      routerDecisionEventIds: events
        .filter((event) => event.type === "router.decision-made")
        .map((event) => event.id),
      contextPackEventIds: events
        .filter((event) => event.type === "context.pack-selected")
        .map((event) => event.id),
      // Refiner consumes closed Work. `ready` is explicitly not closed, so
      // this successful run has no outcome analysis until acceptance.
      refiner: null,
      routerEvidence: routerEvidenceSources,
      refinerProposalEventIds: events
        .filter((event) => event.type === "refiner.proposed")
        .map((event) => event.id),
    },
    candidate: {
      head: candidate.head,
      tree: candidate.tree,
      rescueRef: candidate.rescueRef,
      remoteRef: candidate.remoteRef,
      remoteStatus: candidate.remoteStatus,
      verifiedRef: candidateRef,
      changedPaths: candidate.changedPaths,
    },
    verification: {
      id: verification.verificationId,
      resultEventId: verification.verificationResultEventId,
      status: verification.status,
      falsifiability: verification.falsifiability,
      checks: verification.checks.map((check) => ({
        id: check.checkId,
        status: check.status,
        summary: check.summary,
        evidence: check.evidence,
      })),
    },
    board: {
      state: persistedBoard.state,
      violationCount: persistedBoard.violations.length,
      accepted: false,
      integration: persistedBoard.integration,
    },
    checkpoint,
    ledgerHeadDigest,
    ...(benchmarkCaseId === null
      ? {}
      : {
          benchmarkRun: benchmarkRunFor({
            outcome: "verified",
            verified: true,
            resultIdentity: candidate.head,
            evidenceRefs: [verification.verificationResultEventId],
          }),
        }),
  };
  await emitReceipt(receipt);
  }
} catch (error) {
  if (benchmarkCaseId !== null) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const failureEvents = mission?.streamId && ledger
      ? (await ledger.replay(mission.streamId).catch(() => []))
          .filter((event) => event.type === "attempt.failed" && event.attemptId === mission.attemptId)
          .map((event) => event.id)
      : [];
    const evidenceRefs = [
      ...(verification?.verificationResultEventId ? [verification.verificationResultEventId] : []),
      ...failureEvents.slice(-1),
    ];
    const benchmarkRun = benchmarkRunFor({
      outcome: benchmarkOutcomeForError(error),
      verified: verification?.status === "pass",
      resultIdentity: candidate?.head,
      evidenceRefs,
    });
    await emitReceipt({
      schema: "rhiz/repository-work-run/v1",
      generatedAt: new Date().toISOString(),
      outcome: "runner-error",
      repositoryRoot,
      workId: work.id,
      baseRevision,
      remoteName,
      preparation:
        preparation === null
          ? null
          : { command: preparation.command, args: preparation.args },
      workerProviderId: mission?.workerProviderId ?? null,
      attempts,
      attemptBudget,
      ledgerRoot,
      candidate:
        candidate === undefined
          ? null
          : {
              head: candidate.head,
              tree: candidate.tree,
              rescueRef: candidate.rescueRef,
              remoteRef: candidate.remoteRef,
              remoteStatus: candidate.remoteStatus,
              verifiedRef: candidateRef ?? null,
              changedPaths: candidate.changedPaths,
            },
      verification:
        verification === undefined
          ? null
          : {
              id: verification.verificationId,
              resultEventId: verification.verificationResultEventId,
              status: verification.status,
              falsifiability: verification.falsifiability,
              checks: verification.checks.map((check) => ({
                id: check.checkId,
                status: check.status,
                summary: check.summary,
                evidence: check.evidence,
              })),
            },
      board:
        persistedBoard === undefined
          ? null
          : {
              state: persistedBoard.state,
              violationCount: persistedBoard.violations.length,
              accepted: false,
              integration: persistedBoard.integration,
            },
      checkpoint: checkpoint ?? null,
      ledgerHeadDigest: ledgerHeadDigest ?? null,
      error: {
        name: error instanceof Error ? error.name : "Error",
        message: errorMessage,
      },
      benchmarkRun,
    });
    benchmarkFailureRecorded = true;
  }
  throw error;
} finally {
  if (run) await run.close().catch(() => undefined);
  if (ledger) await ledger.close().catch(() => undefined);
  await verifierProvider.close().catch(() => undefined);
  await host.close().catch(() => undefined);
  await workspaceProvider.close().catch(() => undefined);
  // Scratch worktrees go; the Ledger stays in its durable location.
  await rm(runRoot, { recursive: true, force: true });
}
} catch (error) {
  if (!benchmarkFailureRecorded) {
    await emitEarlyBenchmarkFailure(error);
    await earlyVerifierProvider?.close?.().catch(() => undefined);
    await earlyHost?.close?.().catch(() => undefined);
    await earlyWorkspaceProvider?.close?.().catch(() => undefined);
    await earlyLedger?.close?.().catch(() => undefined);
  }
  throw error;
}
