# Rhiz Harness agent instructions

Ship verified outcomes with the least necessary human intervention, code and model reasoning.

## Read once, retrieve as needed

- [Constitution](docs/RHIZ_HARNESS_CONSTITUTION.md): highest authority, including durable Work, portability, bounded authority and independent acceptance.
- [Exact-candidate proof](docs/AGENT_PROOF_AND_CI_SPEND.md): mandatory before integration; failed, skipped or empty CI is not proof.
- [Documentation index](docs/README.md): retrieve the relevant vocabulary, boundaries, Kernel contract, ADRs, and module guides for the change. The [ADR index](docs/decisions/README.md) owns authority and numbering.
- [Compound Engineering Plan](docs/COMPOUND_ENGINEERING_PLAN.md), [provenance](docs/PROVENANCE.md) and [benchmark contract](docs/BENCHMARK_CONTRACT.md): consult when changing learning, adopting upstream work, or making performance claims.

## Execute

1. Start with an open issue, reproduced defect, benchmark gap or constitutional requirement. Join existing Work through the [read-only agent handoff](docs/AGENT_HANDOFF.md) instead of asking for repeated context.
2. Use the canonical operator and existing owner modules. Prefer deterministic guarded execution of resolved decisions; call a model for unresolved judgment. Keep hosts replaceable.
3. Remove clerical work and duplicated policy at its source; introduce abstractions only for a proven gap or required portable contract. Follow the [system boundaries](docs/SYSTEM_BOUNDARIES.md).
4. Preserve typed durable evidence, Guard and independent Verify/Review/Board authority. Worker output never establishes acceptance. Run all deliberate candidate-breaking proofs through `src/disposable.ts` (ADR 0019).
5. Learn from outcomes through the Refiner and reviewed promotion. Prefer mechanized tests, guards, retrieval and routing to recurring prompt instructions.

The project is in active dogfood and convergence. Use the smallest change that closes the verified gap; no parallel core or unrelated product expansion. Source, tests, executed falsifiers and receipts determine what is proven.

Keep this file a short entry point; replace redundant guidance with a canonical reference. Never duplicate a policy already owned elsewhere.
