# P29-5.2B.3b implementation report

## Scope and checkpoints

The accepted B.3a checkpoint at `C:\AICoworker-backup-3A-verified-20261126-085038` contained 523 verified entries. The manifest SHA-256 was `8653f17a503e8bf8347ea400ada08db70b5a7efb5280651a613ec64c1c38a975`. A pre-edit snapshot at `C:\AICoworker-backup-3B-pre-20261126-091512` preserved the same manifest. The live baseline files were checked before editing.

Gate A completed before physical integration. The intermediate checkpoint at `C:\AICoworker-backup-3B-gate-a-20261126-114552` verified 547 entries against manifest SHA-256 `048bc28dff04d3f2b50f791f739aebf3929f2cd8eb5a4eaae302b52f073443ed`. Its test runs covered 29 new native compatibility cases, 611 units, 169 worker integrations, 52 targeted API cases and 23 deterministic recovery cases. Typecheck, lint and build each passed for seven projects. The compiler-output comparison covered 28 modules at that checkpoint.

## Dispatch and recovery

The normal worker composition in `apps/worker/src/runtime/host.ts` calls `createWorkerRuntime()` without a ledger. The internal caller supplies `createFallbackProviderProtocol()` for an execution already pinned to v2. The manager checks the claimed task marker and employee revision. It reads the fingerprint-verified snapshot and bypasses the mutable legacy credential choice for this protocol. Absent markers and existing single-provider session IDs keep their original interpretation.

AgentLoop's existing deadline-aware retry callback reads the authenticated frontier and asks the B.3a selector for the ordered proposal. The scoped reader checks the original attempt ID, generation, turn, receipt, lease uniqueness, accounting coverage and committed cursor. Worker and API recovery use the same structural decision for committed predecessors and the open turn. The API uses persisted evidence without resolving live credentials.

The selected worker adapter uses one active config for the owning organization, the exact model, the request's text and tool requirements, context and output limits, and prices frozen for this attempt. Registry rows with missing persisted status, modalities or USD pricing fail admission. The existing reservation and settlement use the selected rates across the same seven dimensions. The selector admits the resolved candidate against shared budget state. ExecutionBudget's CAS remains authoritative under contention.

The existing durable attempt sequence persists the actual lease, wins dispatch CAS, rechecks tool effects, ownership, cancellation and deadline, then sends a single request. The adapter disables internal retries and redirects. Metered rate limits keep their failure classification and retry delay, while persisted errors for the new protocol exclude the remote body. Ambiguous sends, missing outcomes and uncertain settlements retain their original recovery holds. Neither the final database check nor local request cancellation can establish exactly-once remote execution.

## Environment and artifact verification

Standalone MongoDB ran on `127.0.0.1:27838`, Redis on `127.0.0.1:16388`. The API and worker used the confirmed databases `b3b_api_integration` and `b3b_worker_integration`. Native runs used named disposable databases or checked per-case ObjectId names before dropping them. Final runs separated Redis keys by database index (API 2, worker 4, E2E 5, native compiled 6, Gate B 7, Gate A 8, recovery 9, single-provider crash 10, unit 11). Redis pub/sub is instance-wide. The instance was dedicated to these tests. Chromium ran against `ai_coworker_e2e_1795669318863` on the same standalone server.

The normal root build runs the workspace build scripts, including TypeScript and tsc-alias for worker and API. Native Node resolves their dist JavaScript and the workspace packages' dist exports. With TypeScript 5.9.3, Program.emit used each package's actual compiler configuration. Both emitted and installed JavaScript were parsed and reprinted with comments removed and LF line endings. All 29 module comparisons passed. The manifest and `final-emit.log` preserve the individual digests.

| Protected artifact | SHA-256 |
|---|---|
| ExecutionBudget TypeScript, raw | `0035d57bb5a64b83d33ec3ae73dd38e27b907279def56dae8537a28ab47ad0f3` |
| ExecutionBudget compiled JavaScript, raw | `6493a233bb3d0fed53ccb7fca40bb7a34eaec9e4af5a10d57fe1184d0168303a` |
| ExecutionBudget compiled JavaScript, normalized | `f0453de9d89cb8ee92588bb23922b1e0224f42ff9bb39a751f3d2fd69c9b6402` |
| B.3a fallback selector, normalized | `aef588330b1ef8870754627af90a70b634f17ff460a94d60bd085d8e962089f4` |

## Initial failures and reruns

The first Gate B build caught a reference to an employee ID before its declaration and an invalid type query on `this`. The manager now checks the claimed ID and uses the employee port's snapshot type. A later development build caught an incorrect receipt-cap constant import and was rerun after importing from the budget-leases module.

The first physical matrix passed 28/30. The 503 case correctly persisted `uncertain/unknown` and charged conservatively. The test was corrected to assert the explicit stored outcome. The 403 case exposed the upstream message in the task error. The v2 dispatch path now retains a sanitized classification. A 41-case expanded matrix then passed. The final Gate B run covered 44 cases, including raw metadata refusal, ambiguous dispatch acknowledgement and actual settlement with no recorded candidate outcome. The two faulting development runs are retained in the checkpoint evidence.

The first full API run passed 223/224. The distributed security-channel test timed out waiting for its child to report the first published event. The child prints READY immediately after starting the asynchronous subscriber. The test does not establish a Redis subscription acknowledgement before the first publish, so that race is a possible explanation. The failing run did not capture the exact subscription timing.

## Deployment boundary

B.3b covers internal physical fallback and deterministic multi-provider recovery. B.3c must establish real process-termination behavior, including a candidate whose remote endpoint already received the request. Production activation requires isolated producers, consumers and downgrades across binary versions. No public flag, backfill, shared-queue rollout, provider skipping or circuit breaker was introduced.

The [protocol note](p29-5-2b-3b-protocol-compatibility.md) describes persisted compatibility. The [test evidence](p29-5-2b-3b-integration-test-evidence.md) records the physical matrix and the F1 receipts.

## Final regression and sign-off

The complete API rerun passed 224/224, including all three distributed security-channel cases. The code and historical tests were identical on both runs. The final worker suite passed 169/169. The final SHA-256 gate covered the normal on-disk build. Database services were stopped after checking their listener PIDs and launch arguments. Post-run inspection found no test actors or listeners on ports 27838, 16388, 3000, 4010 or 5173.

| Suite | Final pass count |
|---|---:|
| Shared, agent-runtime, web, worker, API unit | 95 + 265 + 49 + 44 + 158 = 611 |
| API and worker integration | 224 + 169 |
| Chromium E2E | 9 |
| Historical compiled native | 3 |
| Historical deterministic recovery | 23 |
| Real single-provider termination | 6 |
| **Historical total** | **1,045** |
| New Gate A native compatibility | 29 |
| New Gate B native integration | 44 |
| **Total distinct cases** | **1,118** |

Reruns and targeted subsets are excluded from the distinct count. All seven projects passed each static gate. The final local checkpoint contains the verified project sources, tests, lockfile, configuration, documentation, relevant dist artifacts, compiler comparison and run logs. The detached manifest digest is supplied with the checkpoint location. Earlier checkpoint manifests were independently reverified.

```text
P29-5.2B.3b GATE A: COMPLETE
IMMUTABLE SNAPSHOT PROJECTION: VERIFIED
VERSIONED EXECUTION POLICY: VERIFIED
LEGACY SINGLE-PROVIDER COMPATIBILITY: VERIFIED
UNIQUE TENANT CREDENTIAL RESOLUTION: VERIFIED
REQUEST-SPECIFIC CAPABILITY ADMISSION: VERIFIED
SHARED CROSS-PROVIDER HISTORY VALIDATION: VERIFIED
GATE A VERIFIED CHECKPOINT: COMPLETE
P29-5.2B.3b GATE B: COMPLETE
PHYSICAL METERED-REJECTION FALLBACK: VERIFIED
HTTP 503 NEGATIVE FALLBACK GATE: VERIFIED
NO CANDIDATE SKIPPING: VERIFIED
SHARED PHYSICAL ATTEMPT CEILING: VERIFIED
CANDIDATE-SPECIFIC BUDGET ADMISSION: VERIFIED
DURABLE PROVIDER PROVENANCE: VERIFIED
CREDENTIAL ROTATION: VERIFIED
RUNTIME AND API RECOVERY COMPATIBILITY: VERIFIED
F1–F12 REVISED INTEGRATION MATRIX: PASS
C6–C10 DETERMINISTIC RECOVERY: VERIFIED
BUDGET EXECUTABLE INTEGRITY: VERIFIED
PRODUCTION BUILD ARTIFACT INTEGRITY: VERIFIED
FULL REGRESSION: PASS
FINAL VERIFIED LOCAL CHECKPOINT: COMPLETE
B.3c REAL MULTI-PROVIDER PROCESS TERMINATION: NOT STARTED
PRV-03 FALLBACK: INTEGRATED BUT CRASH SIGN-OFF PENDING
PRODUCTION ACTIVATION READINESS: BLOCKED
PRODUCTION LEDGER DISPATCH: NOT ENABLED BY DEFAULT
P29-5.3 CIRCUIT BREAKER: NOT STARTED
```
