import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, renameSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DurableEventLedger, readDurableLedgerEvents } from "../adapters/local/durable-ledger.js";

import { cli, git, fixture, cliRun, json, planFor } from "./operator-cli-fixture.js";

test("invalid operator arguments are diagnosed before accessing the repository", () => {
  const dir = mkdtempSync(join(tmpdir(), "rhiz-operator-args-"));
  try {
    const cases = [
      { args: ["status", "--verify", "plan.json"], message: /status does not accept --verify/ },
      { args: ["start", "--verfy", "plan.json"], message: /start does not accept --verfy/ },
      { args: ["route", "work:ignored"], message: /route: unexpected argument work:ignored/ },
      { args: ["accept", "--reason", "first", "--reason", "second"], message: /accept received --reason twice/ },
    ];
    for (const { args, message } of cases) {
      const result = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: "utf8" });
      assert.equal(result.status, 1);
      assert.match(result.stderr, message);
      assert.doesNotMatch(result.stderr, /not a git repository/);
    }
    git(dir, ["init", "-q"]);
    const legacy = spawnSync(process.execPath, [cli, "status", "-legacy"], { cwd: dir, encoding: "utf8" });
    assert.equal(legacy.status, 1);
    assert.match(legacy.stderr, /no Work matches -legacy/i);
    const help = spawnSync(process.execPath, [cli, "start", "--help"], { cwd: dir, encoding: "utf8" });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /--contract/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("operator finishes an interrupted independent verification without another worker or command", async () => {
  const f = fixture();
  const workId = "work:interrupted-verification";
  const files = f.writeWork(workId, true);
  const plan = planFor(workId);
  // Leave the ordinary verifier running long enough to interrupt the runner at
  // a durable event, regardless of checkout or worker startup time.
  for (const check of plan.checks) check.config.args[1] += ";setTimeout(() => {}, 1200)";
  writeFileSync(files.verify, JSON.stringify(plan));
  const directory = join(f.repo, ".git", "rhiz-harness", "ledgers", "work-interrupted-verification");
  const child = spawn(process.execPath, [cli, "start", "--contract", files.contract, "--verify", files.verify, "--repo", f.repo, "--json"], {
    env: { ...process.env, RHIZ_CODEX_COMMAND: f.codex, TMPDIR: f.root }, stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", data => { stdout += data; });
  child.stderr.on("data", data => { stderr += data; });
  const ended = new Promise<number | null>((resolve, reject) => { child.once("close", resolve); child.once("error", reject); });
  try {
    const deadline = Date.now() + 45000;
    let interrupted = false;
    while (Date.now() < deadline && child.exitCode === null) {
      if ((await readDurableLedgerEvents(directory)).some(event => event.type === "verification.started")) {
        const lock = JSON.parse(readFileSync(join(directory, "events.jsonl.lock"), "utf8"));
        process.kill(lock.pid, "SIGKILL");
        interrupted = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    assert.ok(interrupted, stderr);
    assert.equal(await ended, 0, stderr);
    const { status, receipt } = JSON.parse(stdout);
    assert.equal(status.state, "reviewing");
    assert.equal(status.attempts.total, 1);
    assert.equal(receipt.verification.status, "pass");
    assert.equal(receipt.verification.checks.length, 2);
    const events = await readDurableLedgerEvents(directory);
    assert.equal(events.filter(e => e.type === "verification.started").length, 1);
    assert.equal(events.filter(e => e.type === "verification.result").length, 1);
    assert.equal(events.filter(e => e.type === "attempt.started").length, 1);
    assert.equal(receipt.candidate.head, git(f.repo, ["rev-parse", receipt.candidate.rescueRef]));
  } finally {
    if (child.exitCode === null) child.kill();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("operator CLI: start, status, review, accept, and the Router learns from the accepted Work", () => {
  const f = fixture();
  try {
    const firstId = "work:operator-one";
    const first = f.writeWork(firstId, true);

    // 1. start runs the Work to a verified candidate that needs review.
    const started = cliRun(f, ["start", "--contract", first.contract, "--verify", first.verify, "--json"]);
    assert.equal(started.status, 0, `start failed:\n${started.stderr}`);
    const startedJson = json(started);
    assert.equal(startedJson.status.state, "reviewing");
    assert.equal(startedJson.status.nextAction, "review");
    assert.equal(startedJson.receipt.composition.routerEvidence.works, 0);

    // 2. status reads the Ledger.
    const status = json(cliRun(f, ["status", "--json"]));
    assert.equal(status.schema, "rhiz/operator-status/v1");
    assert.equal(status.works.length, 1);
    assert.equal(status.works[0].workId, firstId);
    assert.deepEqual(status.unreadable, []);

    // 3. a failing review exits 1 and does not unlock acceptance.
    const failing = cliRun(f, ["review", firstId, "--reviewer-command", f.reviewer("review-fail.sh", "fail"), "--json"]);
    assert.equal(failing.status, 1, failing.stderr);
    assert.equal(json(failing).review.verdict.status, "fail");
    assert.notEqual(json(failing).status.nextAction, "accept");

    // 5. accept before any qualifying review, and with no reason, writes nothing.
    const noReason = cliRun(f, ["accept", firstId]);
    assert.notEqual(noReason.status, 0);
    assert.match(noReason.stderr, /--reason/);
    const afterNoReason = json(cliRun(f, ["status", firstId, "--json"]));
    assert.notEqual(afterNoReason.works[0].state, "accepted");
    assert.equal(afterNoReason.works[0].nextAction, "review");

    // 3. a passing review on the current revision qualifies.
    const passing = cliRun(f, ["review", firstId, "--reviewer-command", f.reviewer("review-pass.sh", "pass"), "--json"]);
    assert.equal(passing.status, 0, passing.stderr);
    const passJson = json(passing);
    assert.equal(passJson.review.verdict.status, "pass");
    assert.equal(passJson.status.nextAction, "accept");
    assert.equal(json(cliRun(f, ["status", firstId, "--json"])).works[0].nextAction, "accept");

    // 4. accept hands the outcome to the Refiner and credits the worker in Router evidence.
    const noReasonAgain = cliRun(f, ["accept", firstId]);
    assert.notEqual(noReasonAgain.status, 0);
    const accepted = cliRun(f, ["accept", firstId, "--reason", "verified", "--json"]);
    assert.equal(accepted.status, 0, `accept failed:\n${accepted.stderr}`);
    const acceptedJson = json(accepted);
    assert.equal(acceptedJson.status.state, "accepted");
    assert.equal(acceptedJson.learning.analysis.outcome, "accepted");
    assert.ok(acceptedJson.learning.routerEvidence.length >= 1);
    const credited = acceptedJson.learning.routerEvidence[0];
    assert.equal(credited.successCount, 1);
    assert.match(credited.workerId, /codex/i);

    // 6. a second Work in the same repository sees the first Work's accepted Ledger.
    const second = f.writeWork("work:operator-two", false);
    const catalog = join(f.root, "workers.json");
    writeFileSync(catalog, JSON.stringify([{ workerId: credited.workerId, role: "shipper", model: "test",
      displayName: "Test worker", supportedWorkTypes: ["SHIP"], maxContextTokens: 8000, costPer1kTokensUsd: 0.01, avgLatencyMs: 1 }]));
    const preview = cliRun(f, ["route", "--contract", second.contract, "--workers", catalog, "--json"]);
    assert.equal(preview.status, 0, preview.stderr);
    assert.equal(json(preview).selected.evidence.outcomeCosts.acceptedWorks, 1);
    assert.equal(json(cliRun(f, ["status", "--json"])).works.length, 1);

    const startedTwo = cliRun(f, ["start", "--contract", second.contract, "--verify", second.verify, "--json"]);
    assert.equal(startedTwo.status, 0, `second start failed:\n${startedTwo.stderr}`);
    const twoJson = json(startedTwo);
    assert.equal(twoJson.status.state, "ready");
    assert.equal(twoJson.status.nextAction, "accept");
    assert.equal(twoJson.receipt.composition.routerEvidence.works, 1);
    assert.deepEqual(twoJson.receipt.composition.routerEvidence.unreadable, []);

    // The receipt on disk agrees with the --json output.
    const commonDir = git(f.repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const receiptPath = join(commonDir, "rhiz-harness", "operator", "work-operator-two", "receipt.json");
    assert.ok(existsSync(receiptPath), receiptPath);
    assert.equal(JSON.parse(readFileSync(receiptPath, "utf8")).composition.routerEvidence.works, 1);

    // Starting the same Work id again is refused.
    const again = cliRun(f, ["start", "--contract", first.contract, "--verify", first.verify, "--json"]);
    assert.notEqual(again.status, 0);
    assert.match(again.stderr, /already started/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("operator CLI: --help as the first argument prints usage and exits 0, as an installed binary is first run", () => {
  for (const args of [["--help"], ["-h"], ["help"], []]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
    assert.match(result.stdout, /Usage: rhiz-harness <command>/);
  }
});

const OPERATOR_COMMANDS = ["start", "route", "status", "resume", "review", "accept", "reject", "harvest"];

test("operator CLI: each command's help lists exactly the options its parser accepts", () => {
  const dir = mkdtempSync(join(tmpdir(), "rhiz-operator-help-"));
  try {
    for (const command of OPERATOR_COMMANDS) {
      const bogus = spawnSync(process.execPath, [cli, command, "--bogus-option", "x"], { cwd: dir, encoding: "utf8" });
      assert.equal(bogus.status, 1, bogus.stderr);
      const accepted = /Available options: (.+)$/m.exec(bogus.stderr)?.[1];
      assert.ok(accepted, bogus.stderr);
      const parsed = accepted.split(", ").map((item) => item.replace(/^--/, "")).sort();
      const help = spawnSync(process.execPath, [cli, command, "--help"], { cwd: dir, encoding: "utf8" });
      assert.equal(help.status, 0, help.stderr);
      const listed = [...new Set([...help.stdout.matchAll(/--([a-z][a-z-]*)/g)].map((match) => match[1]))].sort();
      assert.deepEqual(listed, parsed, `${command} --help must list every option it accepts`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("operator CLI: help names --correlation-id and --governed-convergence-envelope", () => {
  const dir = mkdtempSync(join(tmpdir(), "rhiz-operator-help-start-"));
  try {
    for (const args of [["start", "--help"], ["--help"]]) {
      const help = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: "utf8" });
      assert.equal(help.status, 0, help.stderr);
      assert.match(help.stdout, /--correlation-id/, args.join(" "));
      assert.match(help.stdout, /--governed-convergence-envelope/, args.join(" "));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("operator CLI refuses contradictory reviewer settings before opening any repository", () => {
  const missingRepo = join(tmpdir(), `rhiz-missing-repo-${process.pid}-${Date.now()}`);
  const commandPath = "/no/such/place/reviewer-secret-path.sh";
  const cases = [
    { args: ["review", "--reviewer", "claude", "--reviewer-command", commandPath] },
    { args: ["review", "--reviewer", "command"] },
  ];
  for (const { args } of cases) {
    const result = spawnSync(process.execPath, [cli, ...args, "--repo", missingRepo], { encoding: "utf8" });
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stderr.includes("--reviewer"), result.stderr);
    assert.ok(result.stderr.includes("--reviewer-command"), result.stderr);
    assert.doesNotMatch(result.stderr, /reviewer-secret-path/, "the supplied command path must not be echoed");
    assert.doesNotMatch(result.stderr, /not a git repository|ENOENT/, "the repository must not be opened");
  }
});

test("operator CLI refuses a missing required option before opening any repository", () => {
  const missingRepo = join(tmpdir(), `rhiz-missing-repo-${process.pid}-${Date.now()}`);
  const cases = [
    { args: ["start", "--verify", "plan.json"], message: /start needs --contract/ },
    { args: ["accept"], message: /accept needs --reason/ },
    { args: ["harvest"], message: /harvest needs an exact Work id/ },
  ];
  for (const { args, message } of cases) {
    const result = spawnSync(process.execPath, [cli, ...args, "--repo", missingRepo], { encoding: "utf8" });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stderr, /not a git repository|ENOENT/, "the repository must not be opened");
  }
});

test("operator CLI binds a build before execution and retains a correction across Harvest retries", async () => {
  const f = fixture();
  try {
    const workId = "work:corrected";
    const work = f.writeWork(workId, false);
    const started = cliRun(f, ["start", "--contract", work.contract, "--verify", work.verify, "--correlation-id", "build:studio:1", "--json"]);
    assert.equal(started.status, 0, started.stderr);
    const correctionPath = join(f.root, "correction.json");
    writeFileSync(correctionPath, JSON.stringify({
      correction: { cause: "verification-gap", requestedRepair: "Check the actual arm content", criterionIds: ["criterion:tests"] },
      evidence: [{ id: "observation:wrong-arm", kind: "review", uri: "private://review/1" }],
    }));
    const rejected = cliRun(f, ["reject", workId, "--reason", "The technical check missed the wrong content", "--correction", correctionPath]);
    assert.equal(rejected.status, 0, rejected.stderr);
    assert.equal(json(rejected).status.state, "rejected");
    const directory = join(git(f.repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]), "rhiz-harness", "ledgers", "work-corrected");
    const before = await readDurableLedgerEvents(directory);
    assert.equal(before.find((e) => e.type === "work.created")?.correlationId, "build:studio:1");
    assert.equal(before.find((e) => e.type === "work.rejected")?.correlationId, "build:studio:1");
    const harvested = cliRun(f, ["harvest", workId]);
    assert.equal(harvested.status, 0, harvested.stderr);
    assert.deepEqual(await readDurableLedgerEvents(directory), before);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("operator CLI: review refuses a diff too large to read whole, and reports a refusal file it did not carry", () => {
  const f = fixture();
  try {
    const id = "work:operator-review-limits";
    const w = f.writeWork(id, true);
    const started = cliRun(f, ["start", "--contract", w.contract, "--verify", w.verify, "--json"]);
    assert.equal(started.status, 0, started.stderr);
    const commonDir = git(f.repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const ledgerDir = join(commonDir, "rhiz-harness", "ledgers", "work-operator-review-limits");
    const reviewerPath = f.reviewer("review-pass.sh", "pass");

    // A reviewer that saw only a prefix must not be able to pass the whole.
    const tooLarge = spawnSync(process.execPath, [cli, "review", id, "--reviewer-command", reviewerPath, "--repo", f.repo], {
      encoding: "utf8", env: { ...process.env, RHIZ_CODEX_COMMAND: f.codex, RHIZ_REVIEW_MAX_DIFF_BYTES: "5" },
    });
    assert.notEqual(tooLarge.status, 0);
    assert.match(tooLarge.stderr, /over the 5 byte limit/);
    assert.equal(json(cliRun(f, ["status", id, "--json"])).works[0].review.count, 0, "nothing was recorded");

    // A damaged refusal file is reported to the person and in the receipt, never silently dropped.
    mkdirSync(join(ledgerDir, "verifier-refusals"), { recursive: true });
    writeFileSync(join(ledgerDir, "verifier-refusals", "junk.json"), "{not json");
    const reviewed = cliRun(f, ["review", id, "--reviewer-command", reviewerPath, "--json"]);
    assert.equal(reviewed.status, 0, reviewed.stderr);
    const out = json(reviewed);
    assert.equal(out.review.refusalsRejected.length, 1);
    assert.match(out.review.refusalsRejected[0].reason, /unreadable/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});




test("operator CLI refuses a provider pass contradicted by critical findings", () => {
  const f = fixture();
  try {
    const id = "work:operator-severe-review";
    const w = f.writeWork(id, true);
    const started = cliRun(f, ["start", "--contract", w.contract, "--verify", w.verify, "--json"]);
    assert.equal(started.status, 0, started.stderr);
    const path = f.reviewer("contradictory-review.sh", "pass");
    const malformed = JSON.stringify({ status: "pass", summary: "looks good", findings: [{ severity: "critical" }] });
    writeFileSync(path, `#!/bin/sh\ncat >/dev/null\nprintf '%s' '${malformed}'\n`);
    chmodSync(path, 0o755);
    const rejected = cliRun(f, ["review", id, "--reviewer-command", path, "--json"]);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /malformed findings/);
    assert.equal(json(cliRun(f, ["status", id, "--json"])).works[0].review.count, 0);
    const verdict = JSON.stringify({
      status: "pass", summary: "looks good",
      findings: [{ severity: "critical", summary: "src/arm.txt:1 silently loses data" }],
    });
    writeFileSync(path, `#!/bin/sh\ncat >/dev/null\nprintf '%s' '${verdict}'\n`);
    chmodSync(path, 0o755);
    const reviewed = cliRun(f, ["review", id, "--reviewer-command", path, "--json"]);
    assert.equal(reviewed.status, 1, reviewed.stderr);
    const result = json(reviewed);
    assert.equal(result.review.verdict.status, "fail");
    assert.match(result.review.verdict.summary, /declared pass with blocking findings/);
    assert.equal(result.review.verdict.findings[0].severity, "critical");
    assert.notEqual(result.status.nextAction, "accept");
    assert.equal(json(cliRun(f, ["status", id, "--json"])).works[0].review.latest, "fail");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("resume replaces only an unbound local verification after acquiring the writer lease", async () => {
  const f = fixture();
  const workId = "work:legacy-verifier";
  const files = f.writeWork(workId, true);
  const contract = JSON.parse(readFileSync(files.contract, "utf8"));
  contract.workerPolicy.maxAttempts = 2;
  writeFileSync(files.contract, JSON.stringify(contract));
  const directory = join(f.repo, ".git", "rhiz-harness", "ledgers", "work-legacy-verifier");
  try {
    const run = cliRun(f, ["start", "--contract", files.contract, "--verify", files.verify, "--json"]);
    assert.equal(run.status, 0, run.stderr);
    // Seed a separate historical stream whose local verifier ended before
    // candidate packet bindings existed. Leave the reference Ledger intact.
    const events = await readDurableLedgerEvents(directory);
    // Work integration occurs only after Verify. The disposable bare remote
    // must likewise reflect the pre-integration state.
    const remote = join(f.root, "remote.git");
    const ref = "refs/rhiz/work/work-legacy-verifier/candidate";
    git(remote, ["update-ref", "-d", ref, git(remote, ["rev-parse", ref])]);
    const reference = join(f.root, "reference");
    renameSync(directory, reference);
    async function seedHistoricalStream(changeIdentity: boolean) {
      const ledger = await DurableEventLedger.open({ directory, ledgerId: "ledger:" + workId });
      try {
        copyFileSync(join(reference, "execution-provider.json"), join(directory, "execution-provider.json"));
        for (const event of events) {
          if (event.type === "verification.started") {
            const identity = event.evidence[0]!;
            await ledger.append({ ...event, evidence: [changeIdentity
              ? { ...identity, id: "artifact-identity:other" } : identity] });
            break;
          }
          await ledger.append(event);
        }
      } finally { await ledger.close(); }
    }
    await seedHistoricalStream(true);
    const badIdentity = await readDurableLedgerEvents(directory);
    const changed = cliRun(f, ["resume", workId, "--json"]);
    assert.notEqual(changed.status, 0);
    assert.match(changed.stderr, /no durable recovery binding/);
    assert.deepEqual(await readDurableLedgerEvents(directory), badIdentity);
    renameSync(directory, join(f.root, "bad-identity"));
    await seedHistoricalStream(false);
    const ledger = await DurableEventLedger.open({ directory, ledgerId: "ledger:" + workId });
    try {
      const busy = cliRun(f, ["resume", workId, "--json"]);
      assert.notEqual(busy.status, 0);
      assert.match(busy.stderr, /already open|writer lease|locked/i);
    } finally { await ledger.close(); }
    const packet = join(directory, "verification-recovery.json");
    copyFileSync(join(reference, "verification-recovery.json"), packet);
    const before = await readDurableLedgerEvents(directory);
    const mismatch = cliRun(f, ["resume", workId, "--json"]);
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.stderr, /unexpected recovery packet/);
    assert.deepEqual(await readDurableLedgerEvents(directory), before);
    rmSync(packet);
    const retry = cliRun(f, ["resume", workId, "--json"]);
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(json(retry).status.state, "reviewing");
    const resumed = await readDurableLedgerEvents(directory);
    const starts = resumed.filter(e => e.type === "verification.started");
    const abandoned = resumed.filter(e => e.type === "verification.abandoned");
    const results = resumed.filter(e => e.type === "verification.result");
    assert.equal(resumed.filter(e => e.type === "attempt.started").length, 2);
    assert.equal(starts.length, 2);
    assert.equal(abandoned.length, 1);
    assert.equal(results.length, 1);
    assert.equal(abandoned[0]!.payload.verificationId, starts[0]!.payload.verificationId);
    assert.notEqual(starts[1]!.payload.verificationId, starts[0]!.payload.verificationId);
    assert.equal(results[0]!.payload.verificationId, starts[1]!.payload.verificationId);
    assert.equal(results[0]!.payload.status, "pass");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
