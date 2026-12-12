# ADR 0028: One Rule selection and content-bound Context identity

Status: proposed; candidate in #67. Refines ADR 0010 rule selection semantics; no change to constitutional authority.

Rules already selects applicability, priority, guard binding and count. Context's second 3/6 rule cap silently loses selected instructions and the old FNV digest identifies only marker count and estimated tokens, not actual text. Context defaults and literal path validation also had duplicate definitions.

**Decision:** Rules owns selection; Context preserves distinct selected rule identities and full text. Duplicate identity with equal text costs one fragment; conflicting text refuses. An over-budget composition refuses with a typed error instead of silently cutting a selected rule. Retrieval strategies still select files, symbols, history, architecture documents and skills. Context's budget is an estimate, not provider token accounting. Derive exported defaults from the schema; reuse the path schema and stable identifier comparator. Bind the exact rendered worker pack with SHA-256; old Ledger FNV digests remain historical shape identifiers and must never qualify as exact-content evidence.

This does not authorize any action, alter a WorkContract, change active guard semantics, or prove native model-call savings. The Context owner remains separate from Guard, Board and Verify. Pack bodies are not stored in public events; hashes alone cannot reconstruct them. Host retention and evidence access remain bounded.

Source inspiration (no upstream code copied): [Agentless](https://arxiv.org/abs/2407.01489), [Building effective agents](https://www.anthropic.com/research/building-effective-agents), [Temporal durable execution](https://docs.temporal.io/durable-execution), [HarnessMM](https://arxiv.org/abs/2610.32813), [mini-swe-agent](https://github.com/SWE-agent/mini-swe-agent). Keep native callback proof and comparison under #65. Benchmark before asserting savings. Existing guard and independent proof requirements remain intact.
