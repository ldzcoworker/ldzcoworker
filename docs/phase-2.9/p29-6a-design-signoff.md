# P29-6a architecture review and design sign-off

**P29-6a · Proposed pending architecture review · 5 December 2026.**

**5 December 2026 · Design complete. Architecture approval pending.** A bounded manager action commits an ordered wait to the existing parent Task checkpoint. The root Task reserves lifetime slots by revision CAS. The issuing ExecutionBudget escrows each child's seven-dimensional endowment. Children use the normal execution queue and runtime. The parent returns its worker slot and resumes only after the join checkpoint is active. These properties are design obligations for future implementation gates.

### Review package

| Decision or evidence | Documents |
|---|---|
| Existing behavior and worked examples | [Repository audit](p29-6a-repository-audit.md) · [Architecture and five execution traces](p29-6a-delegation-architecture.md) |
| Authority and persistence | [Hierarchy and identity](p29-6a-task-hierarchy-and-identity.md) · [State machine and commit points](p29-6a-state-machine-and-consistency.md) · [Budget allocation](p29-6a-hierarchical-budget-design.md) · [Schema and indexes](p29-6a-schema-and-index-design.md) |
| Execution and recovery | [Suspension and ordered resume](p29-6a-parent-suspension-and-resume.md) · [Child creation and publication](p29-6a-child-creation-and-publication.md) · [Cancellation and recovery](p29-6a-cancellation-and-recovery.md) |
| Permission and inspection | [Authorization and threat model](p29-6a-authorization-and-security.md) · [Runtime, tools and grants](p29-6a-runtime-and-tool-contracts.md) · [Results, API and observability](p29-6a-api-and-observability-design.md) |
| Acceptance and release | [21 invariants](p29-6a-invariant-matrix.md) · [50 proposed crash/concurrency cases](p29-6a-crash-and-concurrency-matrix.md) · [Compatibility and rollout](p29-6a-compatibility-and-rollout.md) |
| Review boundaries | [Implementation increments](p29-6a-implementation-roadmap.md) · [Baseline verification](p29-6a-baseline-and-artifact-verification.md) · [6b handoff](p29-6a-6b-handoff.md) |

### Unresolved decisions

1. Approve a trustworthy message/action cursor, the two-image checkpoint extension and rejection of ambiguous provider history. Approve the dedicated wait status across API, UI, worker and recovery.
2. Approve lifetime-issued limits of 3 levels below the root, 5 direct children and 20 descendants, including voided slots. Decide whether the first rollout allows batches or only single-child waves.
3. Approve parent-budget escrow, single charging of the control action and the supported effects with enforceable cost/token upper bounds. Unbounded third-party billing cannot be made safe by a MongoDB predicate. The proposed fallback is to deny those effects.
4. Approve the initiating principal, live target grants, resource-scope enforcement, revocation acknowledgment and artifact catalog. The minimum result contract can ship inline-only.
5. Approve retention/erasure, tenant fairness and worker/producer/recovery compatibility criteria. Keep the existing PRV deployment gates open.

### Gate dispositions

| Gate | Disposition |
|---|---|
| Baseline checkpoint / pre-design checkpoint | VERIFIED / VERIFIED |
| Repository audit | COMPLETE |
| Task hierarchy / delegation identity / root capacity authority | PROPOSED / PROPOSED / PROPOSED |
| Hierarchical budget authority / authorization attenuation / Employee version pinning | PROPOSED / PROPOSED / PROPOSED |
| Parent suspension / worker concurrency-one safety | PROPOSED / DESIGNED |
| Child creation idempotency / queue publication recovery | DESIGNED / DESIGNED |
| Result collection / parent resume | DESIGNED / DESIGNED |
| Cascade cancellation / deadline inheritance / MongoDB standalone compatibility | DESIGNED / DESIGNED / DESIGNED |
| Crash matrix / security threat model / rollout design / implementation roadmap | PROPOSED / COMPLETE / PROPOSED / PROPOSED |
| Protected digests / protected executable inventory | 18/18 MATCH / 44/44 MATCH |
| Historical distinct test identities / new tests executed | 1,345 / 0. D01–D50 are acceptance specifications. |
| Production source / executable changes | ZERO / ZERO relative to accepted 5.3d |
| Final design checkpoint | VERIFIED by the external final manifest and size/SHA-256 receipt delivered with this report. The manifest digest is reported separately to avoid a self-referential hash. |
| PRV-03 / PRV-04 code reliability | PRESERVED / PRESERVED at the accepted 5.3d evidence level |
| Production ledger default / enforcement default / activation | DISABLED / DISABLED / BLOCKED |
| P29-6a / P29-6b | DESIGN COMPLETE / NOT STARTED |

The changed-file boundary is the 19 P29-6a documents, including this sign-off, and amendments to the canonical roadmap, ADR and backlog. The final comparison JSON identifies every path. No new delegation test, typecheck, lint, build, migration, deployment or Git mutation was performed in this increment.

