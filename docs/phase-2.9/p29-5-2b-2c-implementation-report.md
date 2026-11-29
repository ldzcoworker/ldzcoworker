# P29-5.2B.2c — Single-provider crash recovery

## Ownership and persistence

API startup installs `startRecoveryScheduler`. Its tick runs `runRecoveryCycle → sweepStuckRunningTasks → recoverPinnedExecution`. A fresh worker heartbeat, active tool lock or unexpired budget lease defers takeover. The first Task CAS matches tenant, immutable session marker, status, owner, generation and lock expiry. It removes the dead owner and sets `providerLedgerRecovery=inspecting`. This phase survives an API restart and prevents worker claims. An inspection read failure leaves it closed for the next sweep. Worker startup defers pinned sessions to this API sweep.

After revocation, the inspector reads the covered session and the indexed attempt history, verifies deterministic identities, ordinals, original generations and exact reservation links, and consults the canonical Task checkpoint. An expired reservation can be charged once through the existing ExecutionBudget CAS, matching budget generation, original lease generation, session, lease ID, expiry and available receipt slot. The same write clears the lease and appends the conservative receipt. An orphan with no acknowledged insert follows this rule even when zero rows are visible. A lost insert acknowledgement cannot prove non-dispatch.

Historical ProviderAttempt access by recovery is read-only throughout. Recovery never changes an ordinal, fabricates an outcome or calls an adapter. The worker checks its Task ownership before its ordinary provenance writes. The pinned session has a generation stamp for reopening, progress and terminal writes. Only the fenced Task checkpoint pointer establishes committed progress. Recovery closes the expired generation's session and records either a durable operator hold or a resumable decision on the Task. The latter uses the existing failed → pending → queued path and enqueue function. The queued-work sweep can recover a lost enqueue. A fresh execution claim and the existing decision engine still gate every physical request.

## Recovery decisions

The table assumes a dead owner, a matching running Task and a covered pinned session except where stated. An unexpired lease always defers this operation. Terminal or cancelled tasks cannot be claimed through the recovery path. An expired deadline prevents requeue, even when an expired exact lease can be settled. Every row permits only reads of historical provenance.

| Case | Evidence | Budget operation | Task and physical dispatch |
|---|---|---|---|
| A / C1a | Verified budget, empty covered turn, consistent cursor, no lease or side effect | None | Requeue for a fresh claim and a first attempt. Missing session, coverage or budget requires an operator. |
| B / C1b | Expired provider reservation, no acknowledged intent | Conservative settlement of the exact lease | Hold. No automatic request or ordinal reset. |
| C / C2 | Intent plus expired matching lease | Conservative settlement | Hold. No dispatch. |
| D | Intent plus exact unused release | Keep zero charge and release receipt | Hold. Release cannot classify a provider outcome. |
| E / C3 / C4 | Dispatched, active reservation, no durable outcome | On expiry charge the reservation conservatively | Hold. Remote receipt or response in volatile memory gives the replacement no replay permission. |
| F | Dispatched or uncertain with conservative receipt | Keep existing charge | Hold for operator reconciliation. |
| G / C5 | Dispatched or uncertain with actual receipt and missing outcome | Read receipt with exact original identity | Hold. No second charge or replacement lease. |
| H | Durable retryable failure plus actual charge for that attempt | Read exact receipt | Eligible for the existing retry owner only with budget, time, complete history, safe tools and ordinals remaining below three. |
| I | Settled success, missing committed progress, including a persisted message ahead of the cursor | None | Hold. No replay. |
| J | Settled success with consistent active checkpoint and durable tool-message boundary | None | Continue the next logical turn. A committed final answer without a Task result requires operator reconciliation. |
| K | Missing evidence, receipt conflict, ambiguous tools, pending grant, incompatible or incomplete history | Refuse unauthorised repair. A separately verified expired lease may already have been charged. | Hold or retry inspection on storage error. No dispatch. |

Task cancellation, deadline and generation predicates guard transitions. Budget and Task operations are individually atomic on standalone MongoDB. A Task read and a write to a different document are separate operations. A final successful ownership check can also precede takeover before an HTTP send. These windows preclude an exactly-once claim about remote execution. A durable dispatch acknowledgement plus unresolved outcome prohibits an automatic resend in the tested windows.

## Deployment

API producers and ordinary workers share BullMQ's `QUEUES.AGENT_EXECUTION` queue with one execution attempt. Default host composition omits the ledger protocol. Marker-aware workers refuse incompatible execution. A pre-marker binary can ignore the marker. Production routing does not enforce an exclusive compatible worker pool. Activation is blocked until producers, credentials, queue namespace and consumers isolate pinned jobs, including during downgrade. Drain or quarantine pinned work before rolling back a capable pool. The isolated test Redis service exercises this operational separation locally. No public activation setting or migration is part of this change.

## Evidence

The real-crash harness directly invokes the compiled host's `executeTask` entry point in each child. This is the same task execution boundary used by the worker. It deliberately supplies the internal ledger capability. BullMQ consumer routing and the default CLI's production activation are outside that proof. The API sweep and queue producer are exercised through the existing recovery service. Database write authority assumes trusted application processes with their assigned credentials. A caller with unrestricted direct database write access is outside the fencing protocol.

The pre-edit checkpoint matched all 480 entries of the B.2b.2 manifest, including byte lengths and SHA-256. The project entries matched the live workspace. The pre-edit copy is `C:\AICoworker-backup-2C-pre-20261125-181537`. The accepted baseline manifest digest is `4cfae047ad2d5286b51f8ef3c9c1b209184c50b26c5fac36e361aa583338ea21`.

The normal build and a separate TypeScript 5.9.3 Program.emit compare executable syntax with the REC-01C printer. The checkpoint includes the comparison program and per-module digests. ExecutionBudget source SHA-256 is `0035d57bb5a64b83d33ec3ae73dd38e27b907279def56dae8537a28ab47ad0f3`, raw compiled JavaScript is `6493a233bb3d0fed53ccb7fca40bb7a34eaec9e4af5a10d57fe1184d0168303a`, and normalized executable JavaScript is `f0453de9d89cb8ee92588bb23922b1e0224f42ff9bb39a751f3d2fd69c9b6402`.

## Acceptance results

Gate A passed strict typecheck, lint and build in all seven workspaces, all 169 worker integration cases (including L1–L8 and S1–S15), 52 targeted API recovery cases, all three existing native tests and 23 new deterministic recovery cases. The intermediate checkpoint contains 534 verified entries. Gate B subsequently passed six actual process deaths with six independent restarts. The final normal build passed, and all 22 executable comparisons matched the Gate A digests. Native module resolution used the worker host and ledger adapter under `apps/worker/dist/runtime`, the runtime and database packages' `dist/index.js` exports, and `apps/api/dist/services/recovery.service.js`.

| Final full regression | Passed | Counting basis |
|---|---:|---|
| Unit | 576 | Shared 95, agent-runtime 230, web 49, worker 44, API 158 |
| API integration | 224 | All 25 files, including both historical real-crash suites |
| Worker integration | 169 | All 16 files |
| Chromium E2E | 9 | All scenarios |
| Historical native compiled | 3 | Two budget and one provider execution |
| New deterministic recovery | 23 | Gate A cases |
| New native process termination | 6 | C1b–C5 and finalized success |
| **Distinct tests** | **1,010** | **981 historical plus 29 new** |

All three final static gates passed 7/7. Targeted runs and reruns contribute no additional distinct tests. Gate A's first historical worker run passed 168/169. Gate B's first harness run passed 2/6. The S8 fixture change, the optional receipt-array assertion and their passing reruns are documented in the [crash evidence](./p29-5-2b-2c-crash-test-evidence.md). Every final full suite passed on its first full-regression run.

The standalone server used `127.0.0.1:27836`. The verified API and worker databases were `b2c_20261125_181537_integration` and `b2c_20261125_181537_worker_integration`. Native cases used separate `ledger_recovery_<id>_test` databases. E2E created its own timestamped database. The Redis listener was dedicated to this increment on 16386, with separate logical databases 4 and 5 for the final worker and E2E runs. Both private services exited. The three E2E ports and both storage ports had no remaining listeners, and no test crash actor remained.

The final local checkpoint is `C:\AICoworker-backup-2C-verified-20261125-184320`. Its `manifest.csv` lists byte sizes and SHA-256 for the project snapshot, verified build artifacts and evidence. Machine-readable records for both successful six-case runs are in `verification/crashes.jsonl`. The original B.2b.2 and B.2c pre-edit manifests were rechecked in full.

```text
P29-5.2B.2c GATE A RECOVERY IMPLEMENTATION: COMPLETE
P29-5.2B.2c GATE B PROCESS-CRASH VERIFICATION: COMPLETE
C1 ORPHAN RESERVATION RECOVERY: VERIFIED
C2 PRE-DISPATCH RECOVERY: VERIFIED
C3 REAL PROCESS TERMINATION AT REMOTE RECEIPT: PASS
C4 PRE-SETTLEMENT RECOVERY: VERIFIED
C5 ACCOUNTING-PROVENANCE CRASH WINDOW: VERIFIED
HISTORICAL RECONCILIATION AUTHORITY: VERIFIED
RECOVERY IDEMPOTENCY: VERIFIED
NO UNAUTHORIZED PROVIDER REPLAY: VERIFIED FOR TESTED CASES
CROSS-GENERATION RETRY CEILING: VERIFIED
CHECKPOINT AND SESSION RECOVERY: VERIFIED
BUDGET ACCOUNTING INTEGRITY: VERIFIED
PRODUCTION BUILD ARTIFACT INTEGRITY: VERIFIED
FULL REGRESSION: PASS
VERIFIED LOCAL CHECKPOINT: COMPLETE
SINGLE-PROVIDER DURABLE EXECUTION CODE SIGN-OFF: COMPLETE
PRODUCTION ACTIVATION READINESS: BLOCKED
PRODUCTION LEDGER DISPATCH: NOT ENABLED BY DEFAULT
PRV-03 FALLBACK: NOT IMPLEMENTED
P29-5.3 CIRCUIT BREAKER: NOT STARTED
```
