# B.3c native multi-provider crash execution plan

Preparation only, 2026-11-27. Verified all 584 entries in `C:\AICoworker-backup-3B-verified-20261126-165937` by size and SHA-256. Every manifest-listed project file matched the workspace byte for byte. Manifest SHA-256 is `a1f2bf71b4810e8e02ec8977c6a0b49c7329502ba2bb8b5b7ab5a3a5f1012cf0`. The archived regression records 1,118 distinct passing cases and seven passes per static gate.

## Harness to reuse

The B.2c parent in `apps/worker/test/provider-recovery-crash.test.mjs` owns the HTTP fixture, captures IPC events with bounded waits, kills the native child, awaits process exit, reads MongoDB, runs competing API sweeps and starts a distinct replacement. Its child in `test/fixtures/provider-crash-child.mjs` verifies compiled module paths, starts the worker registry and shortens real reservation TTLs to three seconds. Its six historical cases all expect a recovery hold. C6, C7 and C10 need a resumable branch.

After authorization, reuse that lifecycle with the v2 task and independent endpoints from `apps/worker/test/fixtures/fallback-execution.mjs`. Pass the v2 task scope to both children, use the v2 fixture's state reader, and query checkpoints by its task and organization. Decode the v2 marker to check session identity. Select `createFallbackProviderProtocol()` only in the test child. Keep the fake servers in the parent so they survive worker death. Require a metered primary 429 and its actual receipt before every candidate boundary.

## Crash points and acceptance

POST counts below are cumulative, ordered by primary, first candidate and second candidate. Each barrier must match the intended task and invocation. Race its acknowledgement against child exit and a timeout.

| Case | Synchronization and kill point | Expected recovery |
|---|---|---|
| C6 · finalized rejection | Park on entry to the second `fallback.read`, before reading the frontier. Verify ordinal 1 is settled retryable with its exact actual receipt and no active lease, then kill. | API requeues. Generation 2 sends ordinal 2 once, settles its own lease and commits candidate output. POSTs 1/1/0. |
| C7 · advisory proposal | Park on entry to the second `fallback.resolve`, after selection identifies the exact next model and before calling the real resolver. Verify no ordinal-2 lease, intent or POST, then kill. | Replacement resolves the pinned candidate afresh. One new lease, ordinal 2, one committed result. POSTs 1/1/0. |
| C8 · candidate in flight | At the first candidate server, consume the complete POST body, record the model and withhold the response. Verify ordinal 2 is dispatched with its active lease. Kill while the server is parked. B.3b's second `budgetPort.settle` hook is already after the response. | Before expiry the lease stays live. After expiry competing sweeps produce one conservative receipt for that lease and hold the task. The primary retains its actual receipt. Release the response after death. Replacement skips, with POSTs 1/1/0. |
| C9 · success before checkpoint | After candidate success, park immediately before the first assistant `messagePort.append` as in the B.3b fixture. Verify ordinal 2 is settled success with actual accounting, no active lease and no activated checkpoint. Kill before the append. | API holds for checkpoint reconciliation. No fabricated result, replay or additional charge. Replacement skips. POSTs 1/1/0. |
| C10 · generation takeover | Park generation 1 at its second `fallback.resolve`. Kill and confirm exit, sweep, then park generation 2 immediately after its real ordinal-2 reservation and before `ledger.beginAttempt`. Probe the writer fence using the old generation and original identity while the successor lease is live. Release generation 2 and return metered 429s from both remaining endpoints. | Stale write refused. The probe leaves the successor lease, receipts and original row intact. Final ordinal/generation pairs are 1/1, 2/2 and 3/2. POSTs 1/1/1. Configure a fourth identity and verify zero requests to it. The dead PID cannot issue a late write; the separate stale-authority probe supplies that evidence. |

## Verification on resumption

Use a disposable loopback standalone MongoDB and Redis instance. Confirm the effective per-case database and queue namespace before cleanup. Capture worker IDs and PIDs, dist paths, boundary and exit events, per-endpoint POST counts, attempt and lease IDs, receipt dispositions, budget versions, session, checkpoint and task result. Compare snapshots before death, after exit, after each sweep and after replacement. Check that repeated sweeps preserve historical rows and cannot charge the same lease twice. Release all barriers and reap children in teardown.

Run the new native matrix first, then the six historical native crash cases and the full accepted regression before sign-off. Report new cases separately from the 1,118 baseline. Production activation remains blocked on routing isolation.
