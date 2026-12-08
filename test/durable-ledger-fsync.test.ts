import assert from "node:assert/strict";
import { constants } from "node:fs";
import fs, { appendFile, readFile, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { spawn } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { DurableEventLedger, readDurableLedgerEvents } from "../adapters/local/durable-ledger.js";
import { GitCandidateIdentityProbe } from "../adapters/git/candidate-identity.js";
import { requireProven, runDisposableProof, TempDirectoryDerivativeFactory } from "../src/disposable.js";
import { nativeReviewCandidate } from "./fixtures/native-review.js";
import { event, work } from "./helpers.js";

type Fault = "open" | "sync" | "close" | "sync-and-close";

// All failure injection is scoped to a disposable derivative, never candidate
// source or operator data. Actual FileHandles and all non-target IO stay real.
async function withDirectoryFault<T>(path: string, fault: Fault, action: () => Promise<T>, code = "EIO", ordinal = 1): Promise<T> {
  const original = fs.open;
  let injected = false;
  let barriers = 0;
  const error = Object.assign(new Error(`injected directory ${fault}`), { code });
  const closeError = Object.assign(new Error("injected directory close"), { code: "EIO" });
  fs.open = (async (...args: Parameters<typeof fs.open>) => {
    if (args[0] !== path || args[1] !== constants.O_RDONLY || injected || ++barriers !== ordinal) return original(...args);
    injected = true;
    if (fault === "open") throw error;
    const handle = await original(...args);
    const close = handle.close.bind(handle);
    if (fault === "sync" || fault === "sync-and-close") handle.sync = async () => { throw error; };
    if (fault === "close" || fault === "sync-and-close") handle.close = async () => { await close(); throw closeError; };
    return handle;
  }) as typeof fs.open;
  syncBuiltinESMExports();
  try {
    const result = await action();
    assert(injected, "the actual directory barrier was exercised");
    return result;
  } finally {
    fs.open = original;
    syncBuiltinESMExports();
  }
}

async function disposable(proof: (root: string) => Promise<void>): Promise<void> {
  const candidate = await nativeReviewCandidate({ "marker.txt": "Ledger IO fault fixture\n" });
  try {
    requireProven(await runDisposableProof({
      candidateRoot: candidate,
      probe: new GitCandidateIdentityProbe(),
      factory: new TempDirectoryDerivativeFactory(),
      proof: (derivative) => proof(derivative.root),
    }));
  } finally { await rm(candidate, { recursive: true, force: true }); }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof AggregateError
    ? error.errors.some((item: unknown) => hasCode(item, code))
    : error !== null && typeof error === "object" && "code" in error && error.code === code;
}

test("directory publication rejects open, sync, close and unsupported barriers and releases its own lock", async () => {
  await disposable(async (root) => {
    for (const [fault, code] of [["open", "EIO"], ["sync", "ENOSPC"], ["close", "EIO"], ["sync", "ENOTSUP"], ["sync-and-close", "ENOSPC"]] as const) {
      const directory = join(root, `${fault}-${code}`);
      await withDirectoryFault(directory, fault, async () => {
        await assert.rejects(DurableEventLedger.open({ directory }), (error: unknown) => {
          assert(hasCode(error, code));
          if (fault === "sync-and-close") {
            assert(error instanceof AggregateError);
            assert.equal(error.errors.length, 2, "sync and close failures both survive");
          }
          return true;
        });
      }, code, 2);
      const reopened = await DurableEventLedger.open({ directory });
      await reopened.close();
    }
  });
});

test("new Ledger file creation refuses an unsynced directory entry before returning a writer", async () => {
  await disposable(async (root) => {
    const directory = join(root, "live");
    await withDirectoryFault(directory, "sync", async () => {
      await assert.rejects(DurableEventLedger.open({ directory }), (error: unknown) => hasCode(error, "EIO"));
    }, "EIO", 3);
    assert.equal(await readFile(join(directory, "events.jsonl"), "utf8"), "");
    const ledger = await DurableEventLedger.open({ directory });
    try {
      const created = event("work.created", { contract: work(), revision: 1 });
      await ledger.append(created);
      assert.deepEqual(await readDurableLedgerEvents(directory), [created]);
    } finally { await ledger.close(); }
  });
});

test("new Ledger file fsync failure returns no writer and leaves existing records untouched", async () => {
  await disposable(async (root) => {
    const directory = join(root, "live"), file = join(directory, "events.jsonl");
    const original = fs.open;
    let injected = false;
    fs.open = (async (...args: Parameters<typeof fs.open>) => {
      const handle = await original(...args);
      if (args[0] === file && args[1] === "wx") {
        handle.sync = async () => { injected = true; throw Object.assign(new Error("injected new file sync"), { code: "EIO" }); };
      }
      return handle;
    }) as typeof fs.open;
    syncBuiltinESMExports();
    try { await assert.rejects(DurableEventLedger.open({ directory }), (error: unknown) => hasCode(error, "EIO")); }
    finally { fs.open = original; syncBuiltinESMExports(); }
    assert(injected);
    assert.equal(await readFile(file, "utf8"), "");
    const ledger = await DurableEventLedger.open({ directory });
    await ledger.close();
  });
});

test("failed snapshot and archive directory barriers publish no success and preserve committed history", async () => {
  await disposable(async (root) => {
    const directory = join(root, "live"), archive = join(root, "archive");
    const created = event("work.created", { contract: work(), revision: 1 });
    const ledger = await DurableEventLedger.open({ directory });
    try {
      const receipt = await ledger.appendWithReceipt(created);
      const committed = await readFile(ledger.filePath, "utf8");
      await withDirectoryFault(ledger.snapshotsDirectory, "sync", async () => {
        await assert.rejects(ledger.saveSnapshot(created.streamId, { progress: "committed" }), (error: unknown) => hasCode(error, "EIO"));
      });
      assert.equal(await readFile(ledger.filePath, "utf8"), committed);
      assert.equal((await ledger.loadSnapshot(created.streamId))?.throughDigest, receipt.digest,
        "an uncertain durability barrier must not roll back a completed rename");
      await withDirectoryFault(archive, "sync", async () => {
        await assert.rejects(ledger.exportArchive(archive), (error: unknown) => hasCode(error, "EIO"));
      }, "EIO", 2);
      assert.equal(await readFile(ledger.filePath, "utf8"), committed);
      assert.deepEqual(await readDurableLedgerEvents(archive), [created]);
      assert.equal(JSON.parse(await readFile(join(archive, "audit-receipt.json"), "utf8")).headDigest, receipt.digest);
      assert.deepEqual(await ledger.replay(created.streamId), [created]);
      await ledger.append(event("task.created", { objective: "continue" }, { taskId: "task:after-failed-export" }));
    } finally { await ledger.close(); }
    const reopened = await DurableEventLedger.open({ directory });
    try { assert.equal((await reopened.replay(created.streamId)).length, 2); } finally { await reopened.close(); }
  });
});

test("lock release surfaces its directory failure without discarding acknowledged appends", async () => {
  await disposable(async (root) => {
    const directory = join(root, "live");
    const ledger = await DurableEventLedger.open({ directory });
    const created = event("work.created", { contract: work(), revision: 1 });
    await ledger.append(created);
    await withDirectoryFault(directory, "sync", async () => {
      await assert.rejects(ledger.close(), (error: unknown) => hasCode(error, "EIO"));
    });
    const reopened = await DurableEventLedger.open({ directory });
    try { assert.deepEqual(await reopened.replay(created.streamId), [created]); } finally { await reopened.close(); }
  });
});

test("torn-tail repair refuses a failed directory barrier and retains the entire committed prefix", async () => {
  await disposable(async (root) => {
    const directory = join(root, "live");
    const created = event("work.created", { contract: work(), revision: 1 });
    const ledger = await DurableEventLedger.open({ directory });
    await ledger.append(created);
    await ledger.close();
    const file = join(directory, "events.jsonl"), committed = await readFile(file, "utf8");
    await appendFile(file, "{partial");
    // Ancestor publication, lock acquisition, then the repaired file entry.
    await withDirectoryFault(directory, "sync", async () => {
      await assert.rejects(DurableEventLedger.open({ directory }), (error: unknown) => hasCode(error, "EIO"));
    }, "EIO", 3);
    assert.equal(await readFile(file, "utf8"), committed);
    const reopened = await DurableEventLedger.open({ directory });
    try { assert.deepEqual(await reopened.replay(created.streamId), [created]); } finally { await reopened.close(); }
  });
});

test("fresh Ledger and archive refuse failed ancestor publication, including retry after mkdir", async () => {
  await disposable(async (root) => {
    const directory = join(root, "new-parent", "live");
    for (let attempt = 0; attempt < 2; attempt++) {
      await withDirectoryFault(root, "sync", async () => {
        await assert.rejects(DurableEventLedger.open({ directory }), (error: unknown) => hasCode(error, "EIO"));
      });
    }
    const ledger = await DurableEventLedger.open({ directory });
    try {
      await ledger.append(event("work.created", { contract: work(), revision: 1 }));
      for (let attempt = 0; attempt < 2; attempt++) {
        await withDirectoryFault(root, "sync", async () => {
          await assert.rejects(ledger.exportArchive(join(root, "archive-parent", "archive")), (error: unknown) => hasCode(error, "EIO"));
        });
      }
    } finally { await ledger.close(); }
  });
});

test("failed lock write or file fsync releases only the inode this attempt created", async () => {
  await disposable(async (root) => {
    for (const fault of ["writeFile", "sync"] as const) {
      for (const replace of [false, true]) {
        const directory = join(root, `${fault}-${replace}`), lock = join(directory, "events.jsonl.lock");
        const original = fs.open;
        let injected = false;
        fs.open = (async (...args: Parameters<typeof fs.open>) => {
          const handle = await original(...args);
          if (args[0] === lock && args[1] === "wx" && !injected) {
            handle[fault] = async () => {
              injected = true;
              if (replace) {
                await rm(lock);
                await fs.writeFile(lock, "foreign lock", { flag: "wx" });
              }
              throw Object.assign(new Error(`injected lock ${fault}`), { code: "EIO" });
            };
          }
          return handle;
        }) as typeof fs.open;
        syncBuiltinESMExports();
        try { await assert.rejects(DurableEventLedger.open({ directory }), (error: unknown) => hasCode(error, "EIO")); }
        finally { fs.open = original; syncBuiltinESMExports(); }
        assert(injected);
        if (replace) {
          assert.equal(await readFile(lock, "utf8"), "foreign lock");
          await rm(lock);
        } else {
          await assert.rejects(readFile(lock), { code: "ENOENT" });
        }
        const reopened = await DurableEventLedger.open({ directory });
        await reopened.close();
      }
    }
  });
});

test("failed snapshot and archive file barriers remove owned temporary artifacts", async () => {
  await disposable(async (root) => {
    const directory = join(root, "live"), archive = join(root, "archive");
    const ledger = await DurableEventLedger.open({ directory });
    const created = event("work.created", { contract: work(), revision: 1 });
    await ledger.append(created);
    const original = fs.open;
    fs.open = (async (...args: Parameters<typeof fs.open>) => {
      const handle = await original(...args);
      if (String(args[0]).endsWith(".tmp")) {
        handle.sync = async () => { throw Object.assign(new Error("injected temporary file sync"), { code: "EIO" }); };
      }
      return handle;
    }) as typeof fs.open;
    syncBuiltinESMExports();
    try {
      await assert.rejects(ledger.saveSnapshot(created.streamId, { safe: true }), (error: unknown) => hasCode(error, "EIO"));
      await assert.rejects(ledger.exportArchive(archive), (error: unknown) => hasCode(error, "EIO"));
      assert.deepEqual((await fs.readdir(ledger.snapshotsDirectory)).filter((name) => name.endsWith(".tmp")), []);
      assert.deepEqual((await fs.readdir(archive)).filter((name) => name.endsWith(".tmp")), []);
      assert.deepEqual(await ledger.replay(created.streamId), [created]);
    } finally { fs.open = original; syncBuiltinESMExports(); await ledger.close(); }
  });
});

test("a poisoned append cannot publish an archive receipt", async () => {
  await disposable(async (root) => {
    const directory = join(root, "live"), archive = join(root, "archive");
    const original = fs.open;
    fs.open = (async (...args: Parameters<typeof fs.open>) => {
      const handle = await original(...args);
      if (args[0] === join(directory, "events.jsonl") && args[1] === "a") {
        handle.sync = async () => { throw Object.assign(new Error("injected append sync"), { code: "EIO" }); };
      }
      return handle;
    }) as typeof fs.open;
    syncBuiltinESMExports();
    let ledger: DurableEventLedger | undefined;
    try {
      ledger = await DurableEventLedger.open({ directory });
      await assert.rejects(ledger.append(event("work.created", { contract: work(), revision: 1 })), /ledger append failed.*injected append sync/);
      await assert.rejects(ledger.exportArchive(archive), /poisoned/);
      await assert.rejects(readFile(join(archive, "audit-receipt.json")), { code: "ENOENT" });
    } finally { fs.open = original; syncBuiltinESMExports(); await ledger?.close(); }
  });
});


test("a failed lock identity read closes its descriptor and cleans only a proven owned lock", async () => {
  await disposable(async (root) => {
    for (const persistent of [false, true]) {
      const directory = join(root, persistent ? "persistent-stat" : "transient-stat");
      const lock = join(directory, "events.jsonl.lock");
      const original = fs.open;
      let closed = false, stats = 0;
      fs.open = (async (...args: Parameters<typeof fs.open>) => {
        const handle = await original(...args);
        if (args[0] === lock && args[1] === "wx") {
          const stat = handle.stat.bind(handle), close = handle.close.bind(handle);
          handle.stat = (async () => {
            stats++;
            if (persistent || stats === 1) throw Object.assign(new Error("injected lock identity read"), { code: "EIO" });
            return stat();
          }) as typeof handle.stat;
          handle.close = async () => { await close(); closed = true; };
        }
        return handle;
      }) as typeof fs.open;
      syncBuiltinESMExports();
      try { await assert.rejects(DurableEventLedger.open({ directory }), (error: unknown) => hasCode(error, "EIO")); }
      finally { fs.open = original; syncBuiltinESMExports(); }
      assert(closed, "an identity failure must not leak the opened descriptor");
      if (persistent) {
        assert.equal(await readFile(lock, "utf8"), "", "unproven ownership must never authorize unlink");
        await rm(lock); // disposable fixture owns this path
      } else await assert.rejects(readFile(lock), { code: "ENOENT" });
      const reopened = await DurableEventLedger.open({ directory });
      await reopened.close();
    }
  });
});

test("competing stale-owner recovery never admits two live Ledger writers", async () => {
  await disposable(async (root) => {
    const directory = join(root, "recovery-race"), lock = join(directory, "events.jsonl.lock");
    await fs.mkdir(directory);
    await fs.writeFile(lock, JSON.stringify({ schema: "rhiz/ledger-lock/v1", token: "dead-owner", pid: 2147483647, createdAt: new Date().toISOString(), ledgerPath: join(directory, "events.jsonl") }));
    const originalRead = fs.readFile, originalRemove = fs.rm, originalOpen = fs.open;
    let reads = 0, removes = 0, releaseReaders!: () => void, newOwner!: () => void;
    const readers = new Promise<void>((resolve) => { releaseReaders = resolve; });
    const acquired = new Promise<void>((resolve) => { newOwner = resolve; });
    fs.readFile = (async (...args: Parameters<typeof fs.readFile>) => {
      const content = await originalRead(...args);
      if (args[0] === lock && String(content).includes("dead-owner")) {
        if (++reads === 2) releaseReaders();
        await readers;
      }
      return content;
    }) as typeof fs.readFile;
    fs.rm = (async (...args: Parameters<typeof fs.rm>) => {
      if (args[0] === lock && ++removes === 2) await acquired;
      return originalRemove(...args);
    }) as typeof fs.rm;
    fs.open = (async (...args: Parameters<typeof fs.open>) => {
      const handle = await originalOpen(...args);
      if (args[0] === lock && args[1] === "wx") newOwner();
      return handle;
    }) as typeof fs.open;
    syncBuiltinESMExports();
    const open = () => DurableEventLedger.open({ directory }).catch((error: unknown) => { releaseReaders(); throw error; });
    let results: PromiseSettledResult<DurableEventLedger>[] = [];
    try {
      results = await Promise.allSettled([open(), open()]);
      assert.equal(results.filter((result) => result.status === "fulfilled").length, 1, "only one opener can own stale recovery and remain the writer");
    } finally {
      fs.readFile = originalRead; fs.rm = originalRemove; fs.open = originalOpen;
      syncBuiltinESMExports();
      for (const result of results) if (result.status === "fulfilled") await result.value.close().catch(() => undefined);
    }
    const reopened = await DurableEventLedger.open({ directory });
    await reopened.close();
  });
});

test("snapshot publication retains Ledger ownership until its IO settles", async () => {
  await disposable(async (root) => {
    const directory = join(root, "snapshot-close");
    const ledger = await DurableEventLedger.open({ directory });
    const created = event("work.created", { contract: work(), revision: 1 });
    await ledger.append(created);
    const original = fs.writeFile;
    let entered!: () => void, resume!: () => void;
    const writing = new Promise<void>((resolve) => { entered = resolve; });
    const released = new Promise<void>((resolve) => { resume = resolve; });
    fs.writeFile = (async (...args: Parameters<typeof fs.writeFile>) => {
      if (String(args[0]).endsWith(".tmp")) { entered(); await released; }
      return original(...args);
    }) as typeof fs.writeFile;
    syncBuiltinESMExports();
    let snapshot: Promise<unknown> | undefined, closing: Promise<void> | undefined;
    try {
      snapshot = ledger.saveSnapshot(created.streamId, { safe: true });
      await writing;
      closing = ledger.close();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await assert.rejects(DurableEventLedger.open({ directory }), /already open/);
      resume(); await snapshot; await closing;
    } finally {
      resume(); fs.writeFile = original; syncBuiltinESMExports();
      await Promise.allSettled([snapshot, closing]); await ledger.close();
    }
    const reopened = await DurableEventLedger.open({ directory });
    await reopened.close();
  });
});

test("a later failed append cannot poison a snapshot while it is publishing", async () => {
  await disposable(async (root) => {
    const directory = join(root, "snapshot-append"), originalOpen = fs.open, originalWrite = fs.writeFile;
    let failAppend = false, appendSyncCalled = false, entered!: () => void, resume!: () => void;
    const writing = new Promise<void>((resolve) => { entered = resolve; });
    const released = new Promise<void>((resolve) => { resume = resolve; });
    fs.open = (async (...args: Parameters<typeof fs.open>) => {
      const handle = await originalOpen(...args);
      if (args[0] === join(directory, "events.jsonl") && args[1] === "a") {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          if (failAppend) { appendSyncCalled = true; throw new Error("injected queued append sync"); }
          return sync();
        };
      }
      return handle;
    }) as typeof fs.open;
    fs.writeFile = (async (...args: Parameters<typeof fs.writeFile>) => {
      if (String(args[0]).endsWith(".tmp")) { entered(); await released; }
      return originalWrite(...args);
    }) as typeof fs.writeFile;
    syncBuiltinESMExports();
    let ledger: DurableEventLedger | undefined;
    let snapshot: Promise<unknown> | undefined, appended: Promise<void> | undefined;
    try {
      ledger = await DurableEventLedger.open({ directory });
      const created = event("work.created", { contract: work(), revision: 1 });
      await ledger.append(created);
      snapshot = ledger.saveSnapshot(created.streamId, { safe: true });
      await writing; failAppend = true;
      appended = ledger.append(event("task.created", { objective: "queued append" }, { taskId: "task:queued" }));
      void appended.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(appendSyncCalled, false, "append IO cannot overtake snapshot publication");
      resume(); await snapshot;
      await assert.rejects(appended, /injected queued append sync/);
      await assert.rejects(ledger.saveSnapshot(created.streamId, {}), /poisoned/);
    } finally {
      resume(); fs.open = originalOpen; fs.writeFile = originalWrite; syncBuiltinESMExports();
      await Promise.allSettled([snapshot, appended]); await ledger?.close();
    }
  });
});

test("kernel writer lease refuses a contender without ownership metadata", { timeout: 30000 }, async () => {
  await disposable(async (root) => {
    const directory = join(root, "kernel-lease-only");
    const lock = join(directory, "events.jsonl.lock");
    await fs.mkdir(directory);
    // Hold only the native lease in another process. The JSON owner marker
    // must not be able to mask a missing kernel guard in the negative control.
    const native = import.meta.resolve("fs-native-extensions");
    const owner = `import { open } from "node:fs/promises";
import { tryLock } from ${JSON.stringify(native)};
const lease = await open(process.argv[1], "a+");
if (!tryLock(lease.fd)) throw new Error("fixture could not acquire writer lease");
process.stdin.once("end", async () => { await lease.close(); });
process.stdout.write("READY\\n");
process.stdin.resume();`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", owner, `${lock}.lease`], {
      cwd: root, stdio: ["pipe", "pipe", "pipe"],
    });
    let errors = "";
    child.stderr.on("data", (chunk: Buffer) => { errors += chunk.toString(); });
    const exited = new Promise<void>((resolve) => { child.once("close", () => resolve()); });
    try {
      await new Promise<void>((resolve, reject) => {
        let output = "";
        child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); if (output.includes("READY\n")) resolve(); });
        child.once("error", reject);
        child.once("close", () => reject(new Error(`lease owner exited before readiness: ${errors}`)));
      });
      await assert.rejects(readFile(lock), { code: "ENOENT" });
      await assert.rejects(async () => {
        const unexpected = await DurableEventLedger.open({ directory });
        await unexpected.close();
      }, {
        name: "LedgerLockedError",
        message: "ledger is already open: writer lease held",
      });
      await assert.rejects(readFile(lock), { code: "ENOENT" });
      child.kill("SIGKILL");
      await exited;
      const recovered = await DurableEventLedger.open({ directory });
      try { assert.equal((await recovered.integrity()).recoveredStaleLock, false); }
      finally { await recovered.close(); }
    } finally { child.kill("SIGKILL"); await exited; }
  });
});

test("kernel writer custody survives contenders and releases after actual owner process death", { timeout: 15000 }, async () => {
  await disposable(async (root) => {
    const directory = join(root, "process-owner");
    const module = new URL("../adapters/local/durable-ledger.js", import.meta.url).href;
    const child = spawn(process.execPath, ["--input-type=module", "-e", `import { DurableEventLedger } from ${JSON.stringify(module)}; const ledger = await DurableEventLedger.open({directory:process.argv[1]}); process.stdin.once("end", async () => { await ledger.close(); }); process.stdout.write('READY\\n'); process.stdin.resume();`, directory], { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
    let errors = "";
    child.stderr.on("data", (chunk: Buffer) => { errors += chunk.toString(); });
    const exited = new Promise<void>((resolve) => { child.once("exit", () => resolve()); });
    try {
      await new Promise<void>((resolve, reject) => {
        let output = "";
        child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); if (output.includes("READY\n")) resolve(); });
        child.once("error", reject);
        child.once("exit", () => reject(new Error(`owner exited before readiness: ${errors}`)));
      });
      await assert.rejects(DurableEventLedger.open({ directory }), {
        name: "LedgerLockedError",
        message: "ledger is already open: writer lease held",
      });
      child.kill("SIGKILL"); await exited;
      const recovered = await DurableEventLedger.open({ directory });
      try { assert.equal((await recovered.integrity()).recoveredStaleLock, true); }
      finally { await recovered.close(); }
    } finally { child.kill("SIGKILL"); await exited; }
  });
});
