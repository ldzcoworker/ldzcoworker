# P29-6b.1 implementation report

Completed on 6 December 2026 following the verified 6a design checkpoint. The server now has a strictly decoded hierarchy and bounded roster contract on ordinary Tasks, a pure replay identity and a separate immutable request fingerprint. Only document validation consumes the new database adapter. Starting a worker, saving an ordinary Task and calling public Task creation do not issue delegation.

| Change | Review evidence |
|---|---|
| Shared server subpath and strict value decoders | [Identity](p29-6b-1-identity-contract.md) and [roster](p29-6b-1-root-roster-validation-contract.md) |
| Optional Task fields and BSON projection | [Hierarchy](p29-6b-1-hierarchy-and-schema-contract.md) and [legacy/index compatibility](p29-6b-1-legacy-and-index-compatibility.md) |
| Public writers, DTOs and worker entry points | [Reserved fields and mutation inventory](p29-6b-1-reserved-field-boundary.md) |
| Historical/new tests, deferred identities and initial failures | [Test evidence](p29-6b-1-test-evidence.md) |
| Executable comparison, direct and normalized hashes | [Artifact verification](p29-6b-1-artifact-verification.md) |
| Remaining authority and runtime dependencies | [Stale descendant](p29-6b-1-root-authority-counterexample-audit.md), [confirmed cursor](p29-6b-1-checkpoint-identity-dependency.md), [6b.2 review](p29-6b-1-6b-2-handoff.md) |

The accepted 6a manifest and independent pre-implementation copy each cover 1,500 project and 1,002 evidence files. The final external manifest inventories every project and evidence payload. Its path and SHA-256 are in the [detached checkpoint receipt](C:/AICoworker-6b1-evidence-20261205-134134/final-receipt.json). Checkpoint evidence changed-files.json lists exact added, changed and removed project paths against 6a, including declarations and source maps. Git HEAD at preflight was 2a9ee382b4504a9d406e7642c3822343eb524204.

## Required sign-off

| Gate | Disposition |
|---|---|
| BASELINE CHECKPOINT / PRE-IMPLEMENTATION CHECKPOINT | VERIFIED / VERIFIED |
| REPOSITORY MUTATION AUDIT | COMPLETE |
| HIERARCHY CONTRACT / STABLE IDENTITY DERIVATION / REQUEST FINGERPRINT | IMPLEMENTED |
| TRUSTED RUNTIME CURSOR PROVENANCE | DEFERRED. Persist an authenticated assistant message and action ordinal under the selected checkpoint. |
| ROOT ROSTER DATA CONTRACT / ROOT ROSTER CAS | IMPLEMENTED / NOT IMPLEMENTED |
| ROOT AUTHORITY COUNTEREXAMPLE | OPEN for routing all terminal/cancel paths. Proposed parent commit prevents new stale issuance. |
| CROSS-DOCUMENT OWNERSHIP GUARANTEE | The root CAS cannot prove current ownership of a descendant. A fenced immutable parent-side commit and a separately serialized root stop/arm are required. |
| LEGACY TASK COMPATIBILITY / SCHEMA AND INDEX COMPATIBILITY / RESERVED INTERNAL FIELD BOUNDARY | VERIFIED |
| MARKED TASK ACTIVATION / MIXED-VERSION ROUTING | NOT ENABLED / NOT VERIFIED |
| CHILD MATERIALIZATION / QUEUE PUBLICATION / PARENT SUSPENSION / BUDGET ESCROW / RUNTIME DELEGATION / PUBLIC DELEGATION API | NOT IMPLEMENTED |
| NEW DELEGATION TOOL | NOT REGISTERED |
| HISTORICAL TESTS EXECUTED / NEW DISTINCT TESTS / CUMULATIVE DISTINCT INVENTORY | 1,259 of 1,345 / 23 / 1,368 |
| D01–D50 FULL ACCEPTANCE | PENDING |
| PROTECTED DIGESTS / EXECUTABLE VERIFICATION | 18/18 MATCH / 44 historical and three new matched final source emit |
| TYPECHECK / LINT / BUILD | 7/7 each |
| FINAL CHECKPOINT | VERIFIED. The detached receipt is issued only after every copied payload passes byte-length and SHA-256 verification. |
| PRV-03 / PRV-04 CODE RELIABILITY | PRESERVED |
| PRODUCTION LEDGER DEFAULT / PRODUCTION ENFORCEMENT DEFAULT / PRODUCTION DELEGATION | DISABLED |
| PRODUCTION ACTIVATION | BLOCKED |
| P29-6b.1 | COMPLETE |
| P29-6b.2 / P29-6c | NOT STARTED |
