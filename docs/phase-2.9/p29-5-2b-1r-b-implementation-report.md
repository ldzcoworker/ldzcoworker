# P29-5.2B.2b.1R-B — Durable per-lease settlement evidence

## Integrity and prior behavior

Before editing, all 401 manifest entries in the accepted 1R-A checkpoint matched their lengths and SHA-256 digests. The manifest digest was `7cba4ea8fa0dff85d1f0b5b465f7202e1b75cf3cada2ef11191365b92eac03ae`. The new pre-edit checkpoint at `C:\AICoworker-backup-1RB-pre-20261125-061941` preserves 398 project files, including the budget source, JS, declarations and maps, database model, ledger adapter and tests. Its manifest records the verified byte lengths and hashes. The native repeated-ensureBudget regression passed before the first edit.

ExecutionBudget is one document per task, scoped to its organization. The previous settle operation read the matching active lease, calculated seven charged dimensions, and performed one findOneAndUpdate matching document ID, organization, budget generation and lease ID. It incremented consumed and version, cleared the lease and optionally marked uncertainty or exhaustion. A duplicate settle returned ok=false. A known-unused release cleared the matching lease without charging. Recovery conservatively charged an expired reservation and kept only the most recent lastReconciled entry. Adoption advanced the budget generation and preserved the active lease and totals.

The earlier code retained neither the normal settlement's lease ID nor its charged dimensions. It also lacked an acquisition-generation stamp on surviving leases. Aggregate consumption and the absence of an active lease could not distinguish actual usage, conservative charging or release. The old acquisition predicate allowed replacement of an expired lease if capacity fit, despite its comment. That path could destroy evidence before recovery.

## Receipt and write protocol

Version 1 receipts are embedded in settlementReceipts. Each contains leaseId, original executionGeneration, optional sessionId, disposition, charged dimensions and settledAt. The parent document supplies taskId and organizationId. Verified results carry both owner IDs and the matching attemptId. Only accounting facts enter the receipt. Provider identity, request contents and outcomes stay outside it.

| Operation | Authoritative change |
|---|---|
| Acquire | Keep the original task, organization, generation, active status and dimension-capacity predicates. Require a vacant lease and an available receipt slot. Persist session (when supplied) and the acquiring generation. A still-present expired lease requires recovery. |
| Actual settle | Use the original charged vector in both the consumed increments and the receipt. The pre-existing normalization produces zero for omitted fields of a partial actual vector. That arithmetic was preserved. Append actual and clear the lease in the single CAS. |
| Conservative settle | For missing actual or explicit uncertainty, charge the existing reservation vector, set uncertain and append conservative in the same update. |
| Release | Read the acquiring scope, check it in the CAS and append released_unused with seven zero charges. Keep the original version increment and zero consumption change. Recording release prevents later lease-ID reuse from aliasing earlier provenance. |
| Expired lease | The real database recovery primitive still requires the current budget generation, matching lease ID and expired timestamp. It retains lastReconciled, charges the reservation and appends conservative with the acquiring generation, even after takeover. |

Ordinary settlement and release also check the persisted lease generation; a new owner cannot submit an actual settlement for an old owner's lease. Expiry recovery can resolve that lease conservatively. The exclusive lease, the generation fence and the absence of an existing receipt for the ID make competing finalizations mutually exclusive. A repeated settlement cannot increment usage again. Reading a historical receipt is independent of this write protocol.

## Retention, capacity and rollout

All finalized dispositions remain for the lifetime of the task budget. The application has no authoritative turn-retirement marker permitting eviction, and no budget archival workflow was identified in the inspected runtime/recovery paths. The B.2b.1R-A coverage marker and bounded turn history establish decision coverage only. Neither proves a receipt can be discarded.

The cap is **512 finalized leases per task across generations**, counting tools and known-unused releases as well as provider attempts. Acquisition requires that element 511 is absent, the array is absent or has BSON array type, and its lease ID has never been recorded. All finalizers use that same slot/identity guard. Only the exclusive active lease can consume the reserved slot. No FIFO, TTL, slicing, second collection or multi-document transaction is involved.

At admission the document must also have more than 8 KiB of BSON headroom beneath 16 MiB. Lease and optional session IDs are limited to 100 UTF-16 units each. All other new receipt values have fixed keys, bounded dispositions, numeric dimensions and a timestamp. The headroom covers the bounded admission/finalization fields and recovery metadata. The real 512-receipt test document measured 152,310 BSON bytes. A separate server probe padded a legacy budget to within 4 KiB of the limit and verified refusal with no lease or version change.

The default retry policy allows three attempts, agent configuration permits up to 100 steps, and B.2b.1R-A reads up to 50 attempts per turn. None bounds a task's lifetime total across tools, releases and generations. The cap is an independent operational limit. Long-lived tasks can reach it before exhausting their numeric budget. The budget port returns the non-retryable BUDGET_RECEIPT_UNAVAILABLE refusal without recording a fictitious dimension exhaustion. An active lease already has its slot.

Deploy the worker writer and API recovery writer together after quiescing old binaries. Prefer draining active leases before upgrade. A missing receipts field supports new reservations; historical accounting stays intact. For an already-active legacy lease with unknown acquiring generation, finalization still accounts the charge and records a null origin, which reconciliation refuses to verify. Never backfill receipts from totals or lastReconciled. Physical lease IDs must stay fresh across the cutover. Mixed-version writers or direct administrative edits can invalidate these guarantees. Rollback requires quiescence and an explicit plan for budgets that already contain receipts. No production database migration was run.

## Reconciliation and provider uncertainty

The adapter checks the attempt's organization, task, session, logical turn and original generation. It looks up the attempt's actual budgetReservationId on the owning budget and requires exactly one recognized version-1 receipt. It validates generation, available session scope, timestamp, disposition and all seven finite nonnegative dimensions. A release must carry zero charges. A conflicting active lease of the same ID, an ambiguous provenance link, an absent receipt, or incomplete evidence prevents verification. A storage exception becomes a typed STORAGE_ERROR.

A positive response carries the stored attempt state and typed accounting evidence. Reconciliation performs reads only. Terminal provenance alone no longer returns positive accounting verification. A conservative receipt or a release cannot authorize retry. The pure decision engine requires actual accounting for the matching previous attempt ID as well as the independently recorded settled retryable outcome, complete history, valid ownership, safety checks and remaining capacity. A dispatched or uncertain attempt remains ambiguous even when its accounting is known. Production dispatch does not invoke this adapter.

## Executable review

TypeScript 5.9.3 Program.emit used the normal worker tsconfig. Both emitted and on-disk JS were parsed as ES2022 and printed with comments removed and LF line endings, using the REC-01C procedure. The original normalized digest was `bbfede46f3f43fb09b01743eb5d356303dd569bb0453bd08d56f3ffa1f7ba71d`; both current representations produced `f0453de9d89cb8ee92588bb23922b1e0224f42ff9bb39a751f3d2fd69c9b6402`. The comparison asserted the full statement count and identified exactly four changed top-level statements: the database helper import, acquireBudgetLease, settleBudgetLease and releaseBudgetLease. Their complete normalized diff is preserved with the checkpoint.

The changed filters and receipt writes are enumerated above. The dimension capacity arithmetic, settlement increments, recursive ensure path, existing-budget return, release version increment and generation-advance operation survived the comparison. Recovery changed in the database package: its existing increments and audit update gained a slot guard and a receipt append. Generated JS was produced by the normal build. Both native regressions loaded `file:///F:/AICoworker/apps/worker/dist/runtime/execution-budget.js`.

## Verification on 25 November 2026

Integration tests used a dedicated standalone MongoDB server on loopback port 27833 and a separate Redis process on loopback port 16383. The integration database was `b1rb_20261125_061941_integration`. The receipt suite verified its effective database name, `b1rb_20261125_061941_integration_receipt_test`, before cleanup or collection validation changes. E2E used the repository's disposable harness. The two dedicated listeners were shut down and their ports checked after the run.

| Gate | Passed | Evidence |
|---|---:|---|
| Strict typecheck, lint, normal build | 7/7 each | All workspace packages with the respective scripts |
| Unit | 576/576 | Shared 95, agent runtime 230, web 49, worker 44, API 158 |
| API integration | 224/224 | Includes both process-crash suites (4 and 3 cases) and all 3 security-channel cases |
| Worker integration | 138/138 | 125 historical cases and 13 new settlement cases |
| Browser E2E | 9/9 | All Chromium scenarios |
| Native Node compiled budget | 2/2 | Historical repeated ensure and new exact-lease settlement |
| **Distinct tests** | **949/949** | **935 historical and 14 new** |

All behavioral suites passed on the first run. The one intermediate strict-check failure was TS2532 in the new legacy-lease test. Optional element access corrected the unchecked receipt array lookup, and the subsequent full strict check passed. The targeted runs of 43 existing cases and 13 new cases overlap the full worker count. The security-channel suite passed in the full API run without a retry.

The new worker suite covers B1 through B12 and one additional legacy case. It exercises the real settlement, release, generation adoption, expiry recovery and ledger reads against standalone MongoDB. Competing actual and conservative settlers produced one winning charge and receipt. When the server rejected a receipt with validation error 121, the budget matched its entire pre-settlement document. A retry after removing that test validator succeeded. At capacity, an additional acquisition failed and evidence for the earliest unresolved attempt remained readable. Reconciliation after both successful reads and an injected storage read failure preserved the budget and the provenance documents.

The native settlement test read its persisted charge from the database after calling the built module. A final executable comparison after all suites again matched the typed emit to the on-disk worker with the digest above. The original REC-01C repeated-ensure behavior also passed through that compiled path.

## Local checkpoint and sign-off

The verified checkpoint is `C:\AICoworker-backup-1RB-verified-20261125-062846`. Its `manifest.csv` records the size and SHA-256 of each included project or evidence file. The checkpoint includes the implementation, tests, build configuration, lockfile, phase documentation, relevant generated artifacts, the normalized executable diff and the verification evidence. Each copied file was independently read back and checked against the manifest.

```text
P29-5.2B.2b.1R-B: COMPLETE
DURABLE PER-LEASE SETTLEMENT EVIDENCE: VERIFIED
ATOMIC ACCOUNTING AND RECEIPT PERSISTENCE: VERIFIED
SETTLEMENT IDEMPOTENCY: VERIFIED
RECEIPT RETENTION AND CAPACITY SAFETY: VERIFIED
LEGACY BUDGET COMPATIBILITY: VERIFIED
READ-ONLY BUDGET RECONCILIATION: VERIFIED
ACTUAL VS CONSERVATIVE ACCOUNTING: VERIFIED
PROVIDER OUTCOME INFERENCE: NOT PERMITTED FROM RECEIPTS ALONE
STRICT TYPECHECK: PASS
BUDGET EXECUTABLE DIFF: REVIEWED
PRODUCTION BUILD ARTIFACT INTEGRITY: VERIFIED
COMPILED BUDGET REGRESSION: PASS
FULL REGRESSION: PASS
VERIFIED LOCAL CHECKPOINT: COMPLETE
PRODUCTION LEDGER DISPATCH: NOT ENABLED
P29-5.2B.2b.2: NOT STARTED
C3 REAL SIGKILL: NOT IMPLEMENTED
PRV-03 FALLBACK: NOT IMPLEMENTED
```
