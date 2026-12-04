import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { DurableEventLedger } from "../adapters/local/durable-ledger.js";
import { benchRun, event } from "./helpers.js";

const SCRIPT = resolve(process.cwd(), "scripts/factory.mjs");

function factory(args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
}

test("observe reads a real Ledger and run receipts, and leaves the Ledger byte-identical", async () => {
  const root = mkdtempSync(join(tmpdir(), "rhiz-factory-cli-"));
  try {
    const ledgerDir = join(root, "ledger");
    const ledger = await DurableEventLedger.open({ directory: ledgerDir });
    for (const workId of ["work:a", "work:b", "work:c"]) {
      await ledger.append(event("context.pack-selected", {
        packId: `pack:${workId}`,
        digest: `sha256:${workId}`,
        taskClass: "ship",
        strategy: "balanced",
        totalTokens: 900,
        fragmentCount: 1,
        markers: ["docs/ARCHITECTURE.md"],
      }, { workId, streamId: `stream:${workId}` }));
    }
    await ledger.close();
    const before = readFileSync(join(ledgerDir, "events.jsonl"));

    // One receipt in the runner's shape, one bare run.
    writeFileSync(join(root, "receipt.json"), JSON.stringify({ benchmarkRun: benchRun({ workId: "work:a" }) }));
    writeFileSync(join(root, "run.json"), JSON.stringify(benchRun({ benchmarkCaseId: "case:2", workId: "work:b", verified: false })));

    const result = factory(["observe", "--ledger", ledgerDir, "--runs", join(root, "receipt.json"), "--runs", join(root, "run.json"), "--json"]);
    assert.equal(result.status, 0, result.stderr);
    const observation = JSON.parse(result.stdout);
    assert.equal(observation.schema, "rhiz-harness-factory-observation/v1");
    assert.equal(observation.window.eventCount, 3);
    assert.equal(observation.northStar.runs, 2);
    assert.equal(observation.northStar.verifiedOutcomes, 1);
    const repeated = observation.findings.find((finding: { kind: string }) => finding.kind === "repeated-context");
    assert.ok(repeated);
    assert.deepEqual(repeated.replay.benchmarkCaseIds, ["case:1", "case:2"]);

    assert.deepEqual(readFileSync(join(ledgerDir, "events.jsonl")), before);

    const text = factory(["observe", "--ledger", ledgerDir]);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /\[repeated-context\] Context docs\/ARCHITECTURE\.md was selected for 3 separate Works/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("replay exits nonzero when the result may not be claimed", () => {
  const root = mkdtempSync(join(tmpdir(), "rhiz-factory-cli-"));
  try {
    const experiment = {
      schema: "rhiz-harness-replay-experiment/v1",
      id: "replay:cli",
      hypothesis: "model-b verifies this case",
      benchmarkCaseIds: ["case:1"],
      permittedDifferences: ["model"],
      candidateControls: { model: "model-b" },
      trialsPerArm: 2,
    };
    const pair = {
      baseline: benchRun({ variantId: "baseline", verified: false }),
      candidate: benchRun({ variantId: "candidate", model: "model-b", attemptIds: ["attempt:2"] }),
    };
    writeFileSync(join(root, "experiment.json"), JSON.stringify(experiment));

    writeFileSync(join(root, "one.json"), JSON.stringify([pair]));
    const short = factory(["replay", "--experiment", join(root, "experiment.json"), "--pairs", join(root, "one.json")]);
    assert.equal(short.status, 1);
    assert.match(short.stdout, /insufficient-evidence/);

    const second = {
      baseline: benchRun({ variantId: "baseline", verified: false, attemptIds: ["attempt:3"] }),
      candidate: benchRun({ variantId: "candidate", model: "model-b", attemptIds: ["attempt:4"] }),
    };
    writeFileSync(join(root, "repeated.json"), JSON.stringify([pair, pair]));
    const repeated = factory(["replay", "--experiment", join(root, "experiment.json"), "--pairs", join(root, "repeated.json")]);
    assert.equal(repeated.status, 1);
    assert.match(repeated.stdout, /invalid/);

    writeFileSync(join(root, "two.json"), JSON.stringify([pair, second]));
    const enough = factory(["replay", "--experiment", join(root, "experiment.json"), "--pairs", join(root, "two.json")]);
    assert.equal(enough.status, 0, enough.stderr);
    assert.match(enough.stdout, /Replay replay:cli: improved \(descriptive\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("require-improvement accepts only a positive replay verdict and leaves reporting unchanged", () => {
  const root = mkdtempSync(join(tmpdir(), "rhiz-factory-improvement-"));
  try {
    const experiment = {
      schema: "rhiz-harness-replay-experiment/v1",
      id: "replay:strict",
      hypothesis: "the candidate improves verified completion",
      benchmarkCaseIds: ["case:1"],
      permittedDifferences: ["model"],
      candidateControls: { model: "model-b" },
      trialsPerArm: 1,
    };
    const spec = join(root, "experiment.json");
    const pairs = join(root, "pairs.json");
    writeFileSync(spec, JSON.stringify(experiment));
    const args = ["replay", "--experiment", spec, "--pairs", pairs, "--json"];
    for (const [baseline, candidate, expected] of [
      [false, true, "improved"],
      [true, true, "no-difference"],
      [true, false, "regressed"],
    ] as const) {
      writeFileSync(pairs, JSON.stringify([{
        baseline: benchRun({ variantId: "baseline", verified: baseline }),
        candidate: benchRun({ variantId: "candidate", model: "model-b", verified: candidate }),
      }]));
      const report = factory(args);
      assert.equal(report.status, 0, report.stderr);
      const gated = factory([...args, "--require-improvement"]);
      assert.equal(gated.status, expected === "improved" ? 0 : 1, gated.stderr);
      assert.equal(JSON.parse(gated.stdout).verdict, expected);
      assert.deepEqual(JSON.parse(gated.stdout), JSON.parse(report.stdout));
      if (expected !== "improved") assert.match(gated.stderr, /Improvement is unproven/);
    }
    writeFileSync(pairs, "[]");
    const missing = factory([...args, "--require-improvement"]);
    assert.equal(missing.status, 1);
    assert.equal(JSON.parse(missing.stdout).verdict, "insufficient-evidence");
    writeFileSync(pairs, JSON.stringify([{
      baseline: benchRun({ variantId: "baseline", verified: false, attemptIds: ["attempt:duplicate"] }),
      candidate: benchRun({ variantId: "candidate", model: "model-b", attemptIds: ["attempt:duplicate"] }),
    }]));
    const invalid = factory([...args, "--require-improvement"]);
    assert.equal(invalid.status, 1);
    assert.equal(JSON.parse(invalid.stdout).verdict, "invalid");
    const wrongCommand = factory(["observe", "--require-improvement"]);
    assert.equal(wrongCommand.status, 2);
    assert.match(wrongCommand.stderr, /unknown argument/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("no command prints usage and exits 2", () => {
  const result = factory([]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /factory:observe/);
});

test("observe refuses a Ledger path that does not exist and creates nothing there", () => {
  const root = mkdtempSync(join(tmpdir(), "rhiz-factory-cli-"));
  try {
    const missing = join(root, "no-such-ledger");
    const result = factory(["observe", "--ledger", missing]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /no Ledger/);
    assert.equal(existsSync(missing), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("observe leaves no lock, snapshot directory, or other file behind in the Ledger directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "rhiz-factory-cli-"));
  try {
    const ledgerDir = join(root, "ledger");
    const ledger = await DurableEventLedger.open({ directory: ledgerDir });
    await ledger.close();
    rmSync(join(ledgerDir, "snapshots"), { recursive: true, force: true });
    const before = readdirSync(ledgerDir).sort();
    const result = factory(["observe", "--ledger", ledgerDir]);
    // An empty Ledger is refused, and refusing it still writes nothing.
    assert.equal(result.status, 2);
    assert.match(result.stderr, /holds no events/);
    assert.deepEqual(readdirSync(ledgerDir).sort(), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("observe reports a damaged Ledger and an empty runs directory instead of crashing or reporting nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "rhiz-factory-cli-"));
  try {
    const ledgerDir = join(root, "ledger");
    const ledger = await DurableEventLedger.open({ directory: ledgerDir });
    await ledger.append(event("attempt.failed", { reason: "crashed", recoverable: true }, { taskId: "t", attemptId: "a" }));
    await ledger.close();
    const file = join(ledgerDir, "events.jsonl");
    writeFileSync(file, readFileSync(file, "utf8") + "{\"torn\":");
    const damaged = factory(["observe", "--ledger", ledgerDir]);
    assert.equal(damaged.status, 2);
    assert.match(damaged.stderr, /failed verification/);
    assert.doesNotMatch(damaged.stderr, /\n\s+at /);

    const emptyRuns = join(root, "runs");
    mkdirSync(emptyRuns);
    const empty = factory(["observe", "--runs", emptyRuns]);
    assert.equal(empty.status, 2);
    assert.match(empty.stderr, /no benchmark run files/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("observe refuses runs inputs that hold no runs, and conflicting evidence, with a message", () => {
  const root = mkdtempSync(join(tmpdir(), "rhiz-factory-cli-"));
  try {
    writeFileSync(join(root, "empty.json"), "[]");
    const empty = factory(["observe", "--runs", join(root, "empty.json")]);
    assert.equal(empty.status, 2);
    assert.match(empty.stderr, /contains no benchmark runs/);

    writeFileSync(join(root, "conflict.json"), JSON.stringify([
      benchRun({ attemptIds: ["x"] }),
      benchRun({ attemptIds: ["x"], endedAt: "2026-09-01T00:11:00.000Z" }),
    ]));
    const conflict = factory(["observe", "--runs", join(root, "conflict.json")]);
    assert.equal(conflict.status, 2);
    assert.match(conflict.stderr, /claim attempt x/);
    assert.doesNotMatch(conflict.stderr, /\n\s+at /);

    writeFileSync(join(root, "experiment.json"), "{}");
    writeFileSync(join(root, "pairs.json"), "not json");
    const malformed = factory(["replay", "--experiment", join(root, "experiment.json"), "--pairs", join(root, "pairs.json")]);
    assert.equal(malformed.status, 2);
    assert.doesNotMatch(malformed.stderr, /\n\s+at /);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a bare or misspelled flag is refused instead of silently dropping evidence", () => {
  const root = mkdtempSync(join(tmpdir(), "rhiz-factory-cli-"));
  try {
    writeFileSync(join(root, "runs.json"), JSON.stringify([benchRun()]));
    writeFileSync(join(root, "empty.json"), "[]");
    for (const args of [
      ["observe", "--runs", join(root, "runs.json"), "--ledger"],
      ["observe", "--runs", join(root, "runs.json"), "--ledgr", "/nonexistent"],
      ["observe", "--runs", join(root, "runs.json"), "stray"],
      ["observe", "--runs", join(root, "runs.json"), "--runs", join(root, "empty.json")],
    ]) {
      const result = factory(args);
      assert.equal(result.status, 2, args.join(" "));
      assert.doesNotMatch(result.stdout, /Observed/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("factory refuses empty and whitespace-only input paths before filesystem access", () => {
  for (const [command, flag] of [
    ["observe", "--runs"],
    ["observe", "--ledger"],
    ["replay", "--experiment"],
    ["replay", "--pairs"],
  ] as const) {
    for (const value of ["", "   "]) {
      const result = factory([command, flag, value]);
      assert.equal(result.status, 2, `${command} ${flag} ${JSON.stringify(value)}`);
      assert.match(result.stderr, /needs a non-empty value/);
      assert.doesNotMatch(result.stderr, /\n\s+at /);
      assert.equal(result.stdout, "");
    }
  }
});

test("runs directory reports skipped files and empty JSON members", () => {
  const root = mkdtempSync(join(tmpdir(), "rhiz-factory-input-proof-"));
  try {
    writeFileSync(join(root, "valid.json"), JSON.stringify(benchRun()));
    writeFileSync(join(root, "receipt.jsonl"), JSON.stringify(benchRun()));
    const ignored = factory(["observe", "--runs", root]);
    assert.equal(ignored.status, 2);
    assert.match(ignored.stderr, /unsupported benchmark run entries/);
    assert.match(ignored.stderr, /receipt\.jsonl/);
    assert.equal(ignored.stdout, "");

    rmSync(join(root, "receipt.jsonl"));
    writeFileSync(join(root, "empty.json"), "[]");
    const missing = factory(["observe", "--runs", root]);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /empty\.json contains no benchmark runs/);
    assert.equal(missing.stdout, "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
