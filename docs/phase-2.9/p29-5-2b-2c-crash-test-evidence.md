# P29-5.2B.2c — Crash verification evidence

## Gate A

Native Node loaded the built worker host, Mongo ledger adapter, runtime, API recovery service and database helpers. Each case used its own generated MongoDB database, validated its effective name before cleanup, and sent requests to a loopback HTTP server. Standalone MongoDB listened on 27836 and the dedicated Redis process on 16386. The parent counted physical POSTs. Barriers paused execution at named port calls or held the response after the independent HTTP server had read the complete request. Sweeps used the public service's injectable clock just past expiry. Both the original owner's resumed calls and the replacement used normal runtime composition.

| Deterministic window | POSTs across recovery | Persisted observations |
|---|---:|---|
| C1b, before acknowledged intent | 0 | No attempt. One conservative receipt for original lease. |
| C2, before dispatch CAS | 0 | Original intent retained. One conservative receipt. |
| C3, response held after POST | 1 | Dispatched, no durable outcome, one conservative receipt. A delayed response cannot charge again. |
| C4, response observed by worker | 1 | Dispatched, no durable outcome, one conservative receipt. |
| C5, accounting before provenance | 1 | Dispatched with actual receipt. Sweeps leave the charge unchanged. |
| Finalized success before message | 1 | Settled success. Operator hold at the uncommitted cursor. |
| Message before pointer | 1 | Cursor conflict. Operator hold. |
| Terminal turn checkpoint before Task result | 1 | Authoritative in-progress pointer preserved. Final result needs reconciliation. |

The matrix also exercises a covered empty first turn, pre-session claim loss, missing/conflicting/foreign evidence, cancellation and deadline, storage read failure, missing coverage and default-host refusal. A real expired reservation fills slot 512 after 511 surviving unused releases. A historical unused release alongside an intent cannot support retry. A paused live owner cannot settle or release the successor's reservation, activate a stale checkpoint, write a stale Task result or close the adopted active session. A committed tool turn resumes at turn 2. Three metered rejections span generations (ordinals 1, 2 and 3) and stop at three HTTP requests. A still-recent draining worker retains its in-flight request until its heartbeat ages out.

Gate A initially exposed one historical S8 failure. Its fixture used the live execution adapter after cancellation to manufacture contradictory provenance. The new owner check correctly rejected the write. The fixture now asserts this rejection, seeds the same contradiction with the underlying storage adapter and retains all original retry and HTTP assertions. All 169 historical worker tests subsequently passed.

| Acceptance cases | Checks in the deterministic suite |
|---|---|
| A1, A2, A4, A8 | Concurrent and repeated API sweeps, immutable historical rows, unique receipts, replacement claim refusal, late old-owner completion and physical POST totals at each boundary. Existing S1 also exercises a requeued new generation with an unresolved row. |
| A3, A10 | A fresh generation reaches its reservation barrier on the next turn. Old-generation budget, checkpoint, session and Task writes fail. |
| A5, A6, A7 | Remove the matching receipt, inject a conflicting generation, or present a foreign tenant to the scoped recovery entry. |
| A9 | Finalized success before message, between message and pointer, and after pointer but before Task completion. |
| A11, A12 | Cancel the Task, expire its deadline, or make the index reader fail. A re-entrant inspection after storage recovery still refuses dispatch. |
| A13, A15 | Remove coverage or interrupt before the first pinned session exists. A forced queued status with the recovery hold and a default worker cannot downgrade the Task. |
| A14, A16 | Recover an orphan at the last receipt slot. Release an intent's exact lease and inspect the resulting unused receipt and zero provider charge. |

## Gate B — real Windows process termination

The 534-file Gate A checkpoint was verified before the child harness was added. Its manifest SHA-256 is `9592d408924f4072985979f81a0cc42136e49fe8130b770ce6dbe70e77dc4bdb` in `C:\AICoworker-backup-2C-gate-a-20261125-183619`.

The native harness starts a fresh Node process with its own worker registry, Mongo connection, normal compiled host and explicitly injected ledger capability. IPC identifies the child and the reached port boundary. C3 has no child-side pause. The parent HTTP server reads the complete POST body and withholds the response. The parent calls the returned ChildProcess handle's `kill('SIGKILL')`, waits for its exit and probes the original PID. On Windows this is forced termination. Node reported exit code `null` and signal label `SIGKILL` in each case. The PID probe returned `ESRCH`. Every replacement was a separately spawned process, reported `skipped`, and exited normally with code 0.

Times below are UTC on 2026-11-25, from the first passing six-case run. POST counts include the replacement.

| Boundary | Killed PID | Barrier time | Exit time | Replacement PID | POSTs | Durable evidence after recovery |
|---|---:|---|---|---:|---:|---|
| C1b, reservation before intent | 19112 | 11:38:25.024 | 11:38:25.072 | 8508 | 0 | Original lease charged conservatively. No attempt row. |
| C2, intent before dispatch authorization | 13460 | 11:38:35.912 | 11:38:35.984 | 23060 | 0 | Intent retained, conservative receipt. |
| C3, remote receipt | 22184 | 11:38:19.374 | 11:38:19.422 | 9728 | 1 | Original dispatched row retained, conservative receipt, unknown outcome. |
| C4, response before accounting | 7548 | 11:38:43.331 | 11:38:43.364 | 19344 | 1 | Dispatched and conservatively charged. The response died with the worker. |
| C5, receipt before provenance | 4140 | 11:38:47.124 | 11:38:47.148 | 5448 | 1 | Actual receipt retained. Budget version and dispatched row unchanged. |
| Finalized success before message/checkpoint | 11240 | 11:38:50.797 | 11:38:50.825 | 16792 | 1 | Settled success retained. No committed cursor or second request. |

For C3 the Task was `6b06c8a8c537994e56270379`, its pinned session was `6b06c8a8c537994e56270378`, and provider attempt `ab8a32a33000dd8563696bc9a920e976cd4837002c506acd` retained generation 1, turn 1 and ordinal 1. Lease `turn:6b06c8a8c537994e56270378:1:929f8cb9-a19b` survived process death. Recovery charged it once for one provider call and 366 estimated tokens. The two sweepers, a repeated sweep and the replacement produced one receipt, zero checkpoint rows and the same unresolved provenance. The expiry clock is injected into the existing sweep. The POST and process termination occurred in real time.

The first harness run passed two cases. Four cases stopped at a harness assertion that assumed an empty receipt array was materialized before the first settlement. The schema permits the field to be absent. The corrected assertion accepts both representations of zero receipts, and still requires exactly one matching receipt after accounting. The full six-case rerun passed. Detailed JSON records in the checkpoint include original and replacement PIDs, timestamps, resolved modules, scoped identities, ledger rows, budget versions, consumed dimensions and receipts. Cases before session creation, after message persistence, after pointer activation and the live stale-owner races use Gate A barriers.
