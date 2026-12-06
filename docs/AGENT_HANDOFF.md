# Portable agent handoff

Status: candidate source-checkout interface; no live cross-provider or throughput claim.

A new worker should recover Work identity, revision, current evidence and the
next recorded action from the same repository without asking a human to paste
a conversation. This command is an advisory projection over the existing
Board and durable Ledger. It creates no new state, lease, queue or authority.

After installing and building Rhiz Harness in its source checkout:

~~~sh
node scripts/agent-handoff.mjs --repo /path/to/target-repo
node scripts/agent-handoff.mjs --repo /path/to/target-repo --work work:example
node scripts/agent-handoff.mjs --repo /path/to/target-repo --affected-by work:example
node scripts/agent-handoff.mjs --repo /path/to/target-repo --expect-snapshot <digest>
~~~

Use the same commands with any CLI-capable worker (Codex, Claude, Gemini, or a
local model behind an authorized host). The inventory reports current
revision, active Attempt owners and lease expirations, independent check
status, open decisions, integration status and declared dependency state.
The exact Work view includes the objective, scope, non-goals, acceptance
criteria, task and attempt identities, current-revision check event references,
and the operator's existing next-action reason.

The dependency view traverses declared WorkContract dependencies in reverse,
including transitive dependents and cycles. Unknown dependencies remain
unknown; a locally accepted dependency is an observed state, not an
authorization or assertion of current external validity. This is a local
impact inspection, not an automated invalidation of downstream Work.

The snapshot digest covers the committed events in every readable,
unambiguous local Work stream discovered by the existing Ledger reader.
It allows a successor to detect changed inputs without trusting old notes.
A read across multiple Ledgers is not atomic. Before an effect, the existing
Crew/Guard/operator path must re-read and enforce its current lease, revision
and authority. Never use the snapshot digest as a permission token.

Exit codes: 0 = observation returned; 1 = invalid request or exact Work not
found; 2 = incomplete/ambiguous Ledger coverage; 3 = snapshot changed. A
nonzero response requires investigation before relying on the view. Even a
zero result is advisory only. Do not resume a live Attempt, accept on behalf
of a human, or merge based solely on this output.

The report is local, permission-sensitive data. It contains Work identifiers
and, in exact Work mode, contract text and a possibly worker-derived reason.
Do not commit it, publish it, or send it across a Context boundary without
authorized filtering. The command does not include raw tool arguments, complete Ledger events or
Context fragment contents. Free-text fields and resource references may still
contain sensitive information; never assume the output is redacted. This
command performs no network calls, provider calls or writes.

Use the canonical operator and Integration Controller for execution and
delivery; see [Getting Started](GETTING_STARTED.md) and
[Integration Controller](INTEGRATION_CONTROLLER.md).

## Evidence and promotion

- Regression fixtures: a recorded active lease, read-only replay, exact Work
  selection, snapshot change after amendment, missing/ambiguous dependencies,
  transitive/cyclic impact and corrupt/duplicate Ledgers.
- Follow-up experiment: compare agent restart/handoff with and without this
  command, holding base, model, scope and acceptance criteria fixed. Count
  repeated prompts, context recovery tokens, duplicate execution, stale
  attempts and attributed merged PRs per human message.
- Provenance: inspiration from the public description of EOS
  (https://github.com/novaspivack/eos), recorded 2026-12-05. No EOS source,
  schemas, implementation, dependency or license was incorporated; this
  interface is independently written against Rhiz's existing contracts.
  Verify upstream revision and license before any future source reuse.
