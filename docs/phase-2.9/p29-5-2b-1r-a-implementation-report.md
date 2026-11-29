# P29-5.2B.2b.1R-A — Cross-generation attempt history and ordinal safety

## Prior behavior and integrity gate

The REC-01C manifest digest was `71e20cd1b62f5dd17abc9897c4a3f882401fa4fc63939d1fa18534f8abc6029a`. All 378 entries matched their recorded sizes and SHA-256 hashes. They cover 360 project inputs, 12 build artifacts and six evidence files. The earlier 404-file REC-01 project snapshot included 44 local tool/log files, two TypeScript build caches and one test-result file excluded by REC-01C. REC-01C added two incident reports and the native compiled test. Comparison by relative path found no omitted application or package source. REC-01B separately preserves three incident before-images.

The verified pre-edit manifest is at `C:\AICoworker-backup-1RA-pre-20261124-214004\manifest.csv`. The protected budget source had SHA-256 `470d379b4dfc39d9eb29e24cabf16dc8c6e5f13250ae428351523c22ddd79aa3` and the on-disk JS had SHA-256 `5a9580470e4e461a91397f168f4ab68ae4e2647d406228df30cb667189600c7a`.

Previously the adapter included executionGeneration in the history filter and used limit(50). An empty result following takeover could mean the old generation held all the evidence. Exactly 50 returned rows could hide further attempts. Both the attempt ID and the unique compound key included generation, so two generations could reserve the same ordinal. A duplicate-key catch could also manufacture an intent state if lookup by the losing ID returned nothing.

## Storage contract

History selects organizationId, taskId, sessionId and logicalTurnId, validates the session-prefixed turn format, sorts by ordinal and fetches at most 51 rows. The result carries each attempt's original ID, generation, ordinal, provider, model, state and recorded outcome. Row 51 causes a typed HISTORY_OVERFLOW and no partial result. Driver read failures throw STORAGE_ERROR. Physical index readiness is checked on history and begin. An absent constraint or remaining TTL index fails closed.

The additional unique key is (organizationId, taskId, sessionId, logicalTurnId, attemptOrdinal). The original generation-inclusive identity and deterministic SHA-256-derived attemptId are preserved. A second insert for the same persisted ID returns created=false and its durable state. An ordinal collision with a distinct ID throws ORDINAL_CONFLICT. Creating an intent or computing the next ordinal is only a persistence operation or candidate calculation. Future dispatch wiring still needs Task ownership, budget authority, a successful decision and dispatch-state fencing.

The history read does not confer mutation authority. The adapter's existing attempt-ID load checks organization, task, session, turn and the original generation before dispatch-state changes or reconciliation. MongoDB transitions still compare generation and prior state. The adapter does not establish current Task ownership. No API has been added to mutate an older generation during takeover.

## Offline index preparation

1. Quiesce ledger writers and old binaries that can recreate the TTL index. Use a verified backup and explicitly select the intended standalone database. The production database was never opened for this increment.
2. On that connection, invoke the exported `prepareAttemptIndexes()` from the built database package. ProviderAttempt disables automatic index building. The migration creates the collection if necessary and drops the known legacy expiresAt TTL index to protect surviving evidence.
3. The migration groups existing documents by the five-field logical key and checks for any count above one. A conflict raises ORDINAL_CONFLICT and leaves every row and ID intact. An operator can inspect that group with the same aggregate. Automatic renumbering, merging and deletion would destroy provenance. Keep writers stopped on conflict.
4. On clean data the migration builds declared indexes, including the original attemptId and generation-scoped constraints. MongoDB also rejects duplicates during the unique-index build. The final check inspects actual index keys, uniqueness, sparse/partial options and TTL presence. Re-running the migration is supported. No syncIndexes call is required in production.

Use the same quiescence when restoring a backup or changing indexes. Removing the legacy expiry index cannot recover evidence already erased. Restoring legacy writers or TTL configuration invalidates coverage assumptions.

## Retention, decisions and storage cost

The previous transition code armed expiresAt for both settled and uncertain rows. Its pure retention classifier described settled rows only. MongoDB enforced the actual index predicate, which checked just the presence of expiresAt. No existing checkpoint or task field proved that an expired logical turn could never resume.

New transitions leave expiry unarmed in every state. The migration removes automatic expiration of surviving legacy timestamps. Storage therefore grows by one document plus its indexes per retained physical attempt, with no time bound. The 50-row read bound limits work per decision, not collection size. A future pruning policy needs authoritative, irreversible turn-retirement evidence. Operators must retain and size backups accordingly.

A new session can explicitly set the immutable attemptHistoryFromStart field when created through AgentSessionModel.create under verified indexes. It records a writer contract that every turn in that fresh session uses the protected ledger from the start. Existing and uninstrumented sessions carry no positive proof. The current production session creator leaves it unset. This field must never be backfilled or supplied for reused session IDs. Raw administrative writes, manual evidence deletion and resurrection of an older database snapshot require a separate integrity review.

The adapter reads the session coverage within the same tenant and task, then reads attempts. It returns both history and historyComplete. A missing session or coverage marker still permits inspection of the surviving provenance. The decision engine requires explicit positive coverage before granting START_FIRST or CONTINUE_RETRY. It checks the ordinal sequence in returned order, ambiguity, terminal outcomes, safety conditions and the ceiling. A settled retryable response also requires separate, authoritative accounting evidence. The adapter's idempotent acknowledgement of a terminal ledger state is insufficient to set budgetSettlementVerified. This increment supplies no settlement receipts.

## Verification environment

Tests used a newly launched loopback standalone MongoDB on port 27832 and a dedicated Redis process on port 16382. The integration database was b1ra_20261124_214004_integration. The DDL tests used its separate _ordinal_test database. Before cleanup, listener ownership, MongoDB hello, data directory, selected database and Redis port/empty keyspace were verified. API and worker harnesses honor the explicit endpoints. Playwright passes the same isolated endpoints to its services and creates its own timestamped E2E database.

The targeted ledger run passed 37/37, including all 23 existing adapter/primitive cases. The 14 new standalone integration cases use the real adapter and decision engine. G1–G4 cover dispatched, ambiguous, retryable and successful historical attempts. G5–G6 check the cross-generation ceiling and next ordinal. G7–G8 check mutation and tenant/task/session/turn isolation. G9 races two generations and independently checks the server's E11000 key pattern. G10 checks 50 and 51 records. R1–R3 check the real TTL index, unresolved states, absent coverage, empty history, an apparent surviving prefix and a failed history read. M1 installs a legacy conflict, verifies the migration fails, and verifies both identities survive. Settled cases derive outcomes from observed HTTP 200/503 responses on a local test server. No test supplies a fabricated per-lease accounting receipt.

## Final regression and checkpoint

| Gate | Final run |
|---|---|
| Typecheck, lint, normal repository build | 7/7 projects each |
| Units | Shared 95, runtime 230, web 49, worker 44 and API 158. Total 576/576. |
| API integration | 224/224 in 25 files, including both process-crash suites |
| Worker integration | 125/125 in 14 files, comprising 111 existing cases and 14 new cases |
| Playwright Chromium | 9/9 |
| Native compiled ensureBudget | 1/1, loading the worker dist module |
| Total | 921 baseline + 14 new = 935 passing tests |

The first full API run passed 223/224. The cross-process security-channel delivery test timed out. Its isolated rerun passed 2/3 with the same failure. On the final unchanged API suite the security-channel file passed 3/3 and the full suite passed 224/224. On that passing run the dedicated Redis observer recorded SUBSCRIBE about 8 ms before the first test publication. The two failures have no equivalent command-order trace. This remains an intermittent test failure with unconfirmed cause. No assertion was disabled and no failing run was counted as a pass.

After the final normal build, the budget source and on-disk JS retained the pre-edit raw hashes above. The REC-01C TypeScript 5.9.3 Program.emit and comment-free AST-printer comparison returned the same executable SHA-256 for all three inputs (REC-01 original JS, current source emit and final on-disk JS): `bbfede46f3f43fb09b01743eb5d356303dd569bb0453bd08d56f3ffa1f7ba71d`. The compiled regression resolved `file:///F:/AICoworker/apps/worker/dist/runtime/execution-budget.js`. AgentLoop, RuntimeManager, the production session creator, the budget source and budget model also matched the REC-01C source checkpoint.

Verified checkpoint: `C:\AICoworker-backup-1RA-verified-20261124-214705`. Its manifest lists project sources, tests, documentation, configurations, lockfile, relevant artifacts, budget verification evidence and the pre-edit manifest. Each copy was verified by SHA-256 and file size. The earlier backups were preserved. The isolated MongoDB, Redis and command observer were stopped after verification. This increment ran no production migration.

## Sign-off

```
P29-5.2B.2b.1R-A: COMPLETE
CROSS-GENERATION ATTEMPT HISTORY: VERIFIED
GLOBAL ORDINAL UNIQUENESS: VERIFIED
HISTORY OVERFLOW SAFETY: VERIFIED
HISTORY RETENTION SAFETY: VERIFIED
HISTORICAL MUTATION ISOLATION: VERIFIED
BUDGET SOURCE INTEGRITY: VERIFIED
BUDGET BUILD ARTIFACT INTEGRITY: VERIFIED
FULL REGRESSION: PASS
VERIFIED LOCAL CHECKPOINT: COMPLETE
DURABLE PER-LEASE SETTLEMENT EVIDENCE: DEFERRED TO B.2b.1R-B
PRODUCTION LEDGER DISPATCH: NOT ENABLED
P29-5.2B.2b.2: NOT STARTED
PRV-03 FALLBACK: NOT IMPLEMENTED
```
