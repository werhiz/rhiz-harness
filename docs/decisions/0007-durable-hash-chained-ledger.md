# ADR 0007: Durable hash-chained Ledger and crash recovery

Status: accepted for Durable Ledger v1

## Context

The Kernel, Crew, and Verify layers already treat events as the canonical source of organizational truth, yet the only `EventLedger` implementation stores events in process memory. A worker or Harness crash therefore destroys the history required to reconstruct Board state, continue Work safely, audit verification, or compound lessons across runs.

Durability must preserve the portable `EventLedger` contract while keeping local filesystem mechanics outside `src/`.

## Decision

1. The portable core defines runtime-validated Ledger record, append receipt, integrity report, audit receipt, and snapshot contracts.
2. The local durable implementation stores one canonical JSON record per line in an append-only file.
3. Every record carries:
   - contiguous global sequence;
   - contiguous per-stream sequence;
   - append timestamp;
   - previous-record digest;
   - validated `HarnessEvent`;
   - SHA-256 digest over a canonical key-sorted representation.
4. The Ledger has exactly one live writer. The local adapter holds a kernel-backed exclusive descriptor lock on a permanent lease inode for the entire writer lifetime, including metadata recovery, snapshot publication and close. The lease inode is never unlinked. The existing metadata lock records token, PID, timestamp, and target path; it remains compatible with live older writers, which still refuse by PID.
5. A dead process leaves a recoverable stale lock. A live process or malformed lock fails closed.
6. Each append is serialized, written as one complete line, and synced before becoming visible in memory.
7. An append error poisons the open instance. The caller must reopen and revalidate from disk.
8. A final incomplete line is treated as a torn crash tail and may be truncated to the last complete newline. Malformed complete records, sequence gaps, duplicate events, broken links, or digest mismatches are never repaired automatically.
9. Snapshots are digest-addressed acceleration artifacts bound to an exact historical record. They never replace or delete the event log.
10. Archives copy the full append-only log and a machine-readable audit receipt. Destructive compaction is deferred until a history-preserving archive protocol is proven.
11. Reopen always validates the complete record chain before exposing events.

## Consequences

- Work and Board state survive process death.
- Replay order is storage order, independent of source timestamps.
- Tampering, complete-record corruption, and chain breaks fail closed.
- Crash-tail repair is narrow, observable, and included in integrity reports.
- Snapshots improve future projection startup while preserving complete history.
- The local adapter is replaceable by database, remote, or distributed Ledger providers without changing Work, Crew, Verify, or Board contracts.
- The local adapter consumes pinned Apache-2.0 `fs-native-extensions` through its public API for descriptor-scoped advisory locks (Darwin BSD locks, Linux OFD locks). Unsupported native platforms or filesystems refuse opening rather than falling back to pathname-only ownership. Before upgrading a shared Ledger directory, the release owner must quiesce every legacy opener, including paused stale-recovery attempts, and prevent legacy restarts. Mixed-version stale recovery is unsafe because legacy code never acquires the new lease and may already have read stale metadata before a new writer starts. A normal live legacy PID still refuses a new opener; that check does not establish upgrade safety. The dependency-adoption release must verify this quiescence before starting new writers.
- Snapshot publication joins the same queue as appends and archives; close waits for that queue before releasing either ownership lock.
- The local adapter requires filesystem support for file and directory `fsync`.
  Creation and retry sync the directory and every ancestor before exposing a
  writer or archive; unsupported barriers refuse the operation. This establishes
  the operating system's filesystem barrier, not a hardware power-loss guarantee
  beyond the platform's `fsync` contract (including Darwin's distinction from
  `F_FULLFSYNC`). A poisoned writer cannot publish a snapshot or archive receipt.

## Deferred

- multi-writer consensus;
- remote replication;
- encrypted records;
- key rotation and signatures;
- history-preserving segment compaction;
- snapshot-driven Board startup in the application layer;
- cross-host PID-independent lease services.
