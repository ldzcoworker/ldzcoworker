# PRV-04 final code reliability verification

## 4 December 2026 — Final verification of the timer-remediated build

**P29-5.3d COMPLETE. PRV-03 code reliability PRESERVED. PRV-04 code reliability COMPLETE at the verified code level. Production activation BLOCKED.**

| Gate | Current result |
| --- | --- |
| Baseline and pre-edit checkpoint | VERIFIED, 2209/2209 entries each. The accepted manifest digest is f68483191199e57671a6ef06ee750997f685036734b67fb9d8f971304b13b230. |
| QA-53D-01 | COMPLETE. Finite barrier, terminal failure, child exit and deterministic harness coverage. [Harness evidence](p29-5-3d-harness-reliability-report.md) |
| Historical inventory and execution | 1335 executed, 1335 PASS, 0 unresolved FAIL, 0 SKIP, 0 BLOCKED, 0 NOT EXECUTED. |
| New identities and cumulative inventory | 1 harness + 5 compiled integration + 4 native process = 10 new, 1345 accepted. [Case ledger](p29-5-3d-test-identity-reconciliation.md) |
| Full security-channel regression | PASS 3/3 first run. The historical symptom did not reproduce. The previous root cause remains unverified. |
| T01–T15 and native timer schedules | PASS 15/15 and 12/12. Default-timeout resets had 24 POSTs per process and 0 retained deadlines. [Individual results](p29-5-3d-timer-resource-regression.md) |
| H01–H30 and E01–E38 | PASS at the accepted boundaries. [H01–H30](p29-5-3d-h01-h30-final-matrix.md) · [E01–E38](p29-5-3d-e01-e38-final-matrix.md) |
| PRV-03 native crash matrix | All 13 canonical rows PASS. Distinct uninterrupted C8 control also passed. [Individual cases](p29-5-3d-prv03-crash-regression.md) |
| H30-A / H30-B / H30-C / fetch-entry | 3/3 each. No referenced completed deadline. [Stability runs](p29-5-3d-enforcing-process-stability.md) |
| Accepted enforcing C10-B / fully real-503-primed C10-B | 3/3 each. No stale durable or health publication, zero replacement HTTP POSTs. [Snapshots and counts](p29-5-3d-real-http-primed-c10b-evidence.md) |
| Before-send / after-send kills, independent scope and restart | PASS 3/3 at each of pre-reserve, post-dispatch-before-fetch, and post-receipt-of-POST. Independent scope and restart VERIFIED. [PID and recovery matrix](p29-5-3d-worker-scope-and-restart-evidence.md) |
| Durable differential | VERIFIED across ten worker pairs and uncertain recovery. [Paired results](p29-5-3d-durable-differential-report.md) |
| Capacity / heap lifecycle | VERIFIED in bounded runs through 4096 entries and tickets. All measured post-cleanup counts returned to zero. [Retention and heap](p29-5-3d-capacity-and-memory-report.md) |
| Admission performance | Full 1024/4096-subject CLOSED grant p50 30.4/111.5 µs. No approved numerical SLA. |
| Worker performance | Exporter enabled, task p50 disabled/passive/enforcing 154.20/150.11/149.58 ms. 45 samples per mode. [Percentiles and workload](p29-5-3d-performance-benchmark-report.md) |
| Metrics cardinality and overhead | VERIFIED, 14 admission + 16 passive observations + 8 discards. Recording p50 259 ns, HTTP scrape p50 2.655 ms. [Actual scrape results](p29-5-3d-metrics-verification.md) |
| Provider writers and rollout | Repository writers VERIFIED. External writers, mixed-version routing, rollback rehearsal and staging UNVERIFIED. BullMQ recommends Redis ≥6.2.0, local test version 5.0.14.1. [Rollout gates](p29-5-3d-writer-and-rollout-audit.md) |
| First failures and reruns | H30-B added timer expectation, three new kill fixture assertions, and a standalone metrics environment bootstrap were corrected and reverified. [First-run evidence](p29-5-3d-full-regression-evidence.md) |
| Typecheck / lint / build | PASS 7/7 each. Program.emit 44/44 and protected digests 18/18 MATCH. [Module hashes](p29-5-3d-artifact-verification.md) |
| Production source / executables | ZERO changes against the accepted R1 checkpoint. All pre-existing generated files matched byte for byte. |
| Final local checkpoint | External verified manifest at C:/AICoworker-backup-53d-final-verified-20261204-183042/manifest.csv. Manifest count and digest are supplied out of band to avoid self-reference. |
| Isolation | STOPPED. Final listener checks are in shutdown.log. |
| Production ledger / enforcement defaults | DISABLED / DISABLED. No deployment or production data operations. |
| P29-6 | NOT STARTED. [Read-only architecture handoff](p29-5-3d-p29-6-readiness-handoff.md) |

**Changed files.** The checkpoint includes eight changed or new test/benchmark files and 21 documentation files. Exact names and old/new hashes are in 53d-final-evidence/changed-files.json. The complete case ledger and raw command outputs are in the same evidence directory.

The previous controlled stop and remediation history follow.


## Controlled stop on 3 December 2026

**P29-5.3d BLOCKED.** A completed nonstreaming HTTP attempt can retain its referenced Node deadline timer after a connection reset before response headers. The failing resource-lifetime assertion reproduced against the accepted compiled baseline and the normal workspace build. Section 4 requires a separate production-change authorization. The earlier PRV-03 sign-off and 5.3c.3 results remain historical.

| Executable and schedule | Completed POSTs | Successful responses | Resets | Adapter enter / settle | Referenced adapter timers after completion | Time to natural Node idle after server closed |
|---|---:|---:|---:|---|---:|---:|
| accepted-control (1800 ms) | 12 | 12 | 0 | 12 / 12 | 0 | 0.8 ms |
| accepted-reset (1800 ms) | 12 | 6 | 6 | 12 / 12 | 6 | 1794.3 ms |
| normal-reset (1800 ms) | 12 | 6 | 6 | 12 / 12 | 6 | 1798.1 ms |
| default-reset (60000 ms) | 24 | 12 | 12 | 24 / 24 | 12 | 59993.2 ms |

The independent loopback server consumed the complete request, then either sent a valid completion or destroyed the connection before sending headers. The original Node fetch implementation, timeout and adapter ran unchanged. A read-only async_hooks probe attributed timer allocations to the adapter and held only WeakRefs to their handles. The child checked those handles after the adapter settled, the server closed and two event-loop turns elapsed. The process then exited naturally. The checkpoint and workspace runs used identical adapter JS bytes, SHA-256 066981976a9f93b6a20013411973af0c33454f90f6d3cabcd13e91575b1b4b24.

**Violated resource-lifetime invariant.** Once the physical attempt has settled, its deadline timer has no remaining work and must release its event-loop reference. On early transport rejection, outstanding timer count grows with recently completed failures, independently of live HTTP calls and breaker tickets. The timers expire at their configured deadlines. This establishes temporary retention and delayed natural process exit. It does not establish permanent heap growth, a measured production shutdown delay, duplicate POSTs or a durable-accounting failure.

**Production boundary.** In packages/agent-runtime/src/adapters/base-http.adapter.ts, fetchWithRetry allocates the timeout at line 199. The normal response path clears it at line 224, and the already-aborted branch clears it at line 215. A native promise rejection before headers skips both. The attempt finally at line 260 signals observation settlement and leaves the timeout referenced. The compiled baseline creates the timer at line 130. The actual resolver sets maxRetries to zero and otherwise uses the adapter's 60,000 ms default. The reproducer exercises this adapter directly rather than claiming completed worker crash acceptance.

**Requested remediation.** Let the per-attempt cleanup own the original timer handle and clear it on every exit. Keep the current early clear on receipt of headers, pre-fetch signal check, transport-entry notification, settlement notification, timeout classification and retry order. Check the retry path releases its timer before waiting for backoff. A regression test must verify that successful, refused/reset, synchronously failed and already-aborted attempts retire their timers. Re-run the current control and failing reproductions, then the R2 and H30 schedules. This changes the protected adapter source and compiled digest. Record newly authorized hashes separately while retaining this baseline.

## Evidence and gate status

- Baseline and pre-edit backup VERIFIED. Each of 2,045 manifest records matched. There were 1,447 project files and 598 checkpoint-only records. Manifest SHA-256 7118523d62865c700a3c8845fa8d67102408276ba5d02f438ef273862c7d3dfd.
- The preflight checked all 18 supplied digests against the checkpoint records. The accepted TypeScript 5.9.3 parser/printer reproduced 44 distinct on-disk normalized executable hashes. Typecheck, lint and normal build each passed seven workspaces. Every pre-existing live project file matched the accepted manifest again after the build. The per-module final Program.emit gate remains outstanding.
- Canonical ledger reconciled 1,320 distinct accepted identities, including all 408 outside the preceding scope. At this stop, PASS 0, FAIL 0, SKIPPED 0, individually BLOCKED 0, NOT EXECUTED 1,320. The new resource diagnostics were outside the accepted historical inventory. No new accepted identity was added. The first reset failure and independent checkpoint and workspace corroboration are recorded separately from the success control.
- H01–H30, E01–E38, the full security-channel suite, the PRV-03 native crash matrix, final H30 and C10-B stability, real-503 priming, before/after-send kills, independent worker scope, saturation/heap and timing benchmarks, metrics cardinality, paired durable execution and deployment writer review have no current final result. Their previous passes cannot close this increment.
- The new evidence is classified as a production lifecycle defect. No production source, generated executable or Git state was modified by the remediation. Current project change inventory consists of this report.
- The dedicated MongoDB 8.0.3 standalone and Redis 5.0.14.1 listeners used ports 27961 and 16421. Their command lines and PIDs are retained. Both listeners were closed. No production or staging deployment was performed. External writers, mixed-version routing, staging, Redis deployment compatibility and rollback remain unvalidated. Production ledger and enforcement defaults are disabled. Production activation is blocked. P29-6 has not started.

The partial external checkpoint contains inventory-before.json, the four raw diagnostic logs, timer-results.json, transport-lifecycle.mjs, static gate command records, the preflight log and earlier accepted evidence. To reproduce the reset/control comparison, run Node on transport-lifecycle.mjs with arguments PROJECT_ROOT, reset or success, timeout in milliseconds (0 selects the adapter default), and number of request pairs. An exit code of one records the violated cleanup assertion. No database or credentials beyond the loopback fixture are needed.


## 4 December 2026 — HTTP attempt timer remediation

The verified R1 build retires each nonstreaming attempt deadline before retry backoff and preserves the header and actual settlement boundaries. The original 5.3d stop remains historical evidence. Full 5.3d verification awaits review of the new protected adapter hashes and 1,335-case inventory. PRV-04 final code sign-off remains pending. [R1 results](p29-5-3d-r1-implementation-report.md)
