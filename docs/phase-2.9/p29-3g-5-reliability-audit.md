# P29-3g.5 — Reliability Audit (Final P29-3 Verification)

**Baseline verified:** unit 524 · integration 249 (api 180 + worker 69) · E2E 9 · static 7/7.
**Scope:** end-to-end invariant audit of `API → BullMQ → Worker → RuntimeManager → AgentLoop →
Provider/Tool → Receipt/Budget → Checkpoint → Recovery`, plus the remaining reliability gaps.

---

## 1. Production path map (pre-increment evidence)

| Stage | Code | Authoritative record |
|---|---|---|
| API create/cancel | `apps/api/src/services/task.service.ts:425-468` (org-scoped CAS) | `Task.status` |
| Enqueue | `apps/api/src/lib/queue.ts:68-125` (`attempts: 1`, `jobId = taskId`, terminal-job removal) | BullMQ job |
| Worker consume | `apps/worker/src/workers/agent-execution.worker.ts:23-85` → `getRuntimeManager().executeTask` | task claim |
| Claim + generation | `packages/database/src/execution/fencing.ts:55-83` | `Task{status, executionGeneration, executionOwner}` |
| Deadline | `runtime-manager.ts:1124-1165` → `ensureTaskDeadline` (`packages/database/src/execution/deadlines.ts:56`) | `Task.deadlineAt` |
| Budget reserve/settle | `agent-loop.ts:312-341` → `budget-port.ts:114/188` | `ExecutionBudget{activeLease, consumed, uncertain}` |
| Provider dispatch | `agent-loop.ts:862-965` (`request.signal`, abort propagation) | provider (external) |
| Tool dispatch | `tools/executor.ts:93-590` | `ToolExecutionReceipt` |
| Checkpoint commit | `runtime-manager.ts:713-790` → `checkpoint-port.ts:29` → `checkpoints.ts:126` | `RuntimeCheckpoint` + `Task.activeCheckpoint` |
| Terminal state | `runtime-manager.ts` (fenced `markCompleted/markFailed/markCancelled`) | `Task.status` |
| Recovery | `apps/api/src/services/recovery.service.ts` (`sweepStuckRunningTasks`, `sweepResumeContinuation`, `sweepOrphanCheckpoints`) | decisions + `Task.status` |

---

## 2. Invariant audit

| Invariant | Evidence | Status |
|---|---|---|
| **INV-01 single owner** | budget/checkpoint adapters call `assertExecutionOwnership` before every state change (`budget-port.ts:64-232`, `checkpoint-port.ts:29-62`); checkpoint activation CAS includes generation+owner (`checkpoints.ts:272-317`); process tests C8 (takeover) show a stale owner commits nothing | **verified** |
| **INV-02 durable budget** | generation adoption never touches `consumed` (`execution-budget.ts:370`); retries reserve/settle per attempt (`agent-loop.ts:437-520`); crash tests C1/C8 + budget suites | **verified** |
| **INV-03 attempt accounting** | host sets `maxRetries: 0` (`host.ts:166`); per-attempt reservation/settlement; expired-lease reconciliation (`budget-leases.ts:168`) | **verified** |
| **INV-04 checkpoint authority** | `loadAuthoritativeCheckpoint` requires id+generation+version match (`checkpoints.ts:320`); a non-owner candidate is never activated (process test not needed: single-CAS proof + 15 integration tests) | **verified** |
| **INV-05 receipt authority** | `evaluateCheckpointResume` refuses `running`/`interrupted` receipts and dangling tool calls (`checkpoints.ts:372-450`); process test C3 shows an interrupted receipt blocks resume | **verified** |
| **INV-06 approval safety** | recovery `WAIT_FOR_APPROVAL` preserves pending grants (`recovery.service.ts:492-520`); grant consume is generation-bound (`approval-grants.ts:150-172`); deadline test keeps a pending approval pending | **verified** |
| **INV-07 deadline persistence** | `deadlineAt` set only when absent; recovery `DEADLINE_EXPIRED` before resume; process test C1 shows the deadline unchanged after a crash | **verified** |
| **INV-08 cancellation uncertainty** | aborts settle conservatively; tool aborts after dispatch mark the receipt `uncertain` and never release the reservation | **verified** |
| **INV-09 recovery convergence** | **gap found and fixed** — see §3 | **fixed** |
| **INV-10 tenant isolation** | every budget/checkpoint/deadline query filters `organizationId`; cross-tenant tests in budget, checkpoint, deadline and crash suites | **verified** |
| **INV-11 observability isolation** | runtime event emission is wrapped (`agent-loop.ts:248-261`); metrics handlers are wrapped (`host.ts:344-346`); logger-failure test in the budget suite | **verified** |
| **INV-12 standalone MongoDB** | all transitions are single-document CAS; no transactions anywhere (`grep` for `startSession`/`transaction` in execution code: none) | **verified** |

---

## 3. Gap found: recovery convergence (INV-09)

**Defect.** The resume chain `running → failed → pending → queued` (`recovery.service.ts:402-490`
before this increment) was a straight-line sequence inside one function. A crash between the
`failed → pending` or `pending → queued` CAS left the task in `failed`/`pending` with
`metadata.recoveryResumeCheckpoint` set and **no sweeper that recognises it**: the running sweep only
scans `running`, the queued sweep only `queued`. Manual intervention was required — a direct INV-09
violation.

**Fix (production code).**
* `advanceResumeChain` (`recovery.service.ts:285-370`) is now a re-entrant, idempotent chain: each
  CAS is attempted independently, the durable marker is written at the first step, and the marker
  clear is the unique claim that reports convergence.
* `sweepResumeContinuation` (`:379-462`) scans `failed|pending|queued` tasks carrying the marker
  older than a small grace, revalidates the **deadline** and the **checkpoint adoptability**, then
  finishes the chain (or abandons it permanently, clearing the marker, when the deadline expired or
  the checkpoint is no longer adoptable).
* `runRecoveryCycle` invokes it between the running and queued sweeps (`:1155`).
* Publication happens **before** the marker clear, so a crash between them is retried
  idempotently (deterministic job id + in-flight de-duplication).
* Report/metrics: `abandonedResumes`, `prunedCheckpoints`, `recoveryDecisions`,
  `recoveryConvergence`, `expiredBudgetLeaseReconciliations`.

**Convergence argument.** From any intermediate state the next cycle has exactly one path:
`failed`→`pending`→`queued`→enqueue, or (queued) enqueue again, or abandon with a recorded reason.
Every step is a CAS, so concurrent sweepers converge once (7 integration tests, including two
concurrent continuations).

---

## 4. Gap found: non-cooperative tool side-effect lease

`ToolExecutor` released the side-effect lease in `finally` even when the handler was still running
(promise timeout ≠ handler termination), allowing another worker to begin a conflicting operation
while the first handler continued.

**Fix.** When the handler started and the call was aborted/timed out, the lease is **kept**
(`executor.ts:434,540,581`): it expires by TTL shortly after the configured duration, the receipt is
`uncertain`, and recovery refuses auto-resume while the receipt is unresolved. Late completion cannot
overwrite authority (receipt completion is CAS'd on `status:'running'`; the result was already returned
as uncertain, and a stale worker's settlement is fenced).

---

## 5. Orphan checkpoint candidates

`pruneOrphanCheckpointCandidates` (`checkpoints.ts:507-590`) removes only non-authoritative checkpoint
documents **of terminal tasks** older than a retention window, tenant-scoped, re-checking the cutoff in
the delete. Running-task candidates are kept (activation may be in flight); authoritative documents are
never touched. Driven by `sweepOrphanCheckpoints` with a 7-day default retention, bounded to 20 tenants
per cycle.

---

## 6. Remaining gaps (documented, not silently accepted)

1. **Non-cooperative handlers cannot be force-stopped** — the lease + receipt uncertainty + fencing are
   the safety net; process isolation is required for true termination (out of scope).
2. **Transport abort ≠ remote rollback** — conservative accounting only.
3. **Clock skew** — bounds can fire early/late, never reset.
4. **Process-level C2/C4/C5** were not reproduced as real crashes; they are covered by deterministic
   state injection (P29-3g.2/3g.3 suites) because the window is a single DB write with no injectable
   barrier. See the process crash matrix.
