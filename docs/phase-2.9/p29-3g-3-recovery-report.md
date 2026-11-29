# P29-3g.3 — Recovery Integration & Expired Budget Lease Reconciliation

**Increment:** P29-3g.3 (recovery decisions, checkpoint adoption, conservative lease reconciliation).
**Sign-off:** `P29-3g.3 RECOVERY SIGN-OFF: COMPLETE`
**Baseline before this increment:** unit 503, integration 199, E2E 9, static 7/7.
**After this increment:** unit **511**, integration **232** (api 174 + worker 58), E2E **9**, static **7/7**.

---

## 1. Recovery call graph (production)

```
API  `startRecoveryScheduler` (interval)                 recovery.service.ts:900+
 └─ runRecoveryCycle                                     :905
     ├─ sweepExpiredApprovals                             (unchanged)
     ├─ sweepApprovedAwaitingResume                        (unchanged)
     ├─ sweepStuckRunningTasks                            :280   ← extended
     │    for each running task older than leaseTimeoutMs:
     │      1. executionLockedUntil in future      → skip (skippedActiveExecution)
     │      2. worker heartbeat alive              → skip (skippedLiveLease)
     │      3. inspectBudget                       → budget-leases.ts:96
     │           • live lease                      → skip (skippedBudgetLease)
     │           • expired lease                   → reconcileExpiredBudgetLease :168
     │                charge reservation + uncertain + clear + audit
     │      4. status = exhausted                  → FAIL "Execution limit reached: <code>"
     │      5. decideStuckRecovery                 :188
     │           RESUME_FROM_CHECKPOINT  → close stale session,
     │                                    markCheckpointRestored :457,
     │                                    running→failed→pending→queued (CAS chain),
     │                                    enqueueTaskExecution (production path)   :390-465
     │           WAIT_FOR_APPROVAL       → running→waiting_for_input, session suspended :470-497
     │           WAIT_FOR_RECONCILIATION → FAIL "RECOVERY_RECONCILIATION_REQUIRED: …"
     │           BUDGET_EXHAUSTED        → FAIL with machine reason
     │           FAILED_PERMANENTLY      → FAIL (pre-existing interrupted reason)
     ├─ sweepStuckQueuedTasks                              (unchanged; re-enqueues lost jobs)
     └─ report aggregation/meters                          :918-950

Worker  `AgentRuntimeManager.recoverInterrupted` (startup) runtime-manager.ts:1071
 └─ for each stale active session:
      owner still heartbeating                  → skip
      checkpoints.getResumeState(...).adoptable → close stale session ONLY,
                                                  deferredForResume += 1   (task stays resumable)
      otherwise                                 → existing fail path

Worker  `executeTask` (normal path, now resume-aware)     :146
 └─ claim → ensureBudget → checkpoints.getResumeState     :330
      adoptable      → history seeded from checkpoint session :682
      blocked        → fail RECOVERY_RECONCILIATION_REQUIRED / CHECKPOINT_INCONSISTENT :335-360
```

The recovery decision is **consumed by production code**: the API sweeper enqueues through the existing
`enqueueTaskExecution` (same deterministic job id and de-duplication), the worker claims the task on a
new generation, and the runtime manager adopts the checkpoint. No new queue infrastructure.

---

## 2. Recovery decisions and preconditions

Defined in `apps/api/src/services/recovery.service.ts:164-240` (`StuckRecoveryDecision` /
`decideStuckRecovery`).

| Decision | Preconditions (all must hold) | Action |
|---|---|---|
| `RESUME_FROM_CHECKPOINT` | authoritative pointer names the doc; status `in_progress`; generation ≤ current; session exists in this tenant; message count ≥ cursor; no `running`/`interrupted` receipt; no dangling tool call; no pending approval; budget not exhausted | close stale session → mark restored → `running→failed→pending→queued` → enqueue |
| `WAIT_FOR_APPROVAL` | checkpoint `awaiting_approval` **or** a pending approval exists, and a pending/approved-unconsumed approval really exists | `running→waiting_for_input`, session suspended, approval untouched |
| `WAIT_FOR_RECONCILIATION` | `UNRESOLVED_RECEIPT`, `POINTER_MISMATCH`, `INCONSISTENT`, or approval state inconsistent | fail with `RECOVERY_RECONCILIATION_REQUIRED: <reason>`; running receipts → `interrupted`+`uncertain` |
| `BUDGET_EXHAUSTED` | `ExecutionBudget.status = 'exhausted'` | fail with `Execution limit reached: <machine code>` |
| `FAILED_PERMANENTLY` | no committed progress (`NONE`) | pre-existing interrupted failure (explicit retry required) |
| `CANCELLED` | task already `cancelled` (state guard) | untouched |

Notes:
* A **missing receipt is never used as evidence** that a side effect did or did not occur; receipts are
  created before execution, so "no receipt" means "never dispatched" only inside the receipt state
  machine, and the decision path does not depend on that inference.
* An **uncertain outcome is never made retryable** because a checkpoint exists.

---

## 3. Checkpoint adoption during takeover

`RESUME_FROM_CHECKPOINT` and the runtime's own adoption implement the controlled protocol from §5.3:

1. **Authoritative for its generation** — the Task pointer names `(checkpointId, generation, version)`;
   anything else is `POINTER_MISMATCH`.
2. **Progress durably committed** — referenced session exists in the same organization and the persisted
   message count reaches `messageCursor`; otherwise `INCONSISTENT`.
3. **No unresolved side effects** — no `running`/`interrupted` receipt and no trailing assistant
   tool-call without persisted results; otherwise `UNRESOLVED_RECEIPT`.
4. **New ownership** — the API closes the stale session, then the task is requeued; the worker claims a
   new generation (fenced).
5. **Adopt the safe cursor** — the new attempt loads history from the checkpoint's session
   (`runtime-manager.ts:682`) and continues with a new provider turn; the tool call whose result is
   already persisted is **not** re-executed (integration-tested: one receipt, one handler execution).
6. **Previous owner cannot activate later progress** — its commits fail the pointer CAS
   (`STALE_GENERATION` / `NOT_ACTIVATED`, §P29-3g.2).

Old-generation checkpoints are therefore **adopted, not discarded**: each new generation advances the
same document and version monotonically, so generation N's committed progress remains the valid cursor
for N+1 while N's worker can no longer write.

**State-machine note (documented deviation):** the task policy has no `running → queued` edge, and no
new status was introduced. Resume uses the documented explicit-retry chain
`running → failed → pending → queued` (each step a single-document CAS). A crash between those three
writes leaves the task `failed` or `pending` — a safe, visible state that requires an explicit retry;
nothing executes and no budget is lost. This residual window is listed in §8.

---

## 4. Expired budget lease reconciliation

`packages/database/src/execution/budget-leases.ts` (shared by API recovery and available to the worker):

* `inspectBudget` (`:96`) — tenant-scoped, read-only: `status`, `exhaustedReason`, `uncertain`, limits,
  consumed, and the lease with `expired` computed against the caller's clock.
* `reconcileExpiredBudgetLease` (`:168`) — **only** when `activeLease.expiresAt <= now`, and only when
  the document's `executionGeneration` equals the caller's authoritative generation. It charges the
  **full reservation**, sets `uncertain: true`, clears the lease, and writes a bounded audit record
  (`lastReconciled{leaseId, at, outcome, reason, charged}`). The CAS pins
  `(taskId, organizationId, executionGeneration, leaseId, expiresAt <= now)`, so two reconcilers cannot
  double-charge (`LOST_RACE`), a stale generation cannot touch a newer lease
  (`NOT_CURRENT_GENERATION`), and a live lease is never touched (`LEASE_ACTIVE`).

Outcome taxonomy (only the defensible ones are implemented):

| Outcome | Implemented | Rationale |
|---|---|---|
| `CONFIRMED_UNUSED` (release) | **No** | From persisted state alone we cannot prove a dispatched provider request was free. Releasing would under-charge. |
| `CONFIRMED_USAGE` (settle) | Only via the owner's own settle path | Recovery has no authoritative usage record for a crashed attempt. |
| `UNKNOWN_USAGE` (conservative) | **Yes** (default) | Charges the reservation, preserves uncertainty, never resets. |
| `UNRESOLVED_EXTERNAL_EFFECT` | **Yes** (decision: `WAIT_FOR_RECONCILIATION`) | A running/interrupted receipt blocks auto-resume. |
| `OWNERSHIP_LOST` | **Yes** | `NOT_CURRENT_GENERATION` / fenced settle/settle rejection. |

"Cleared" therefore never means "discarded": consumed dimension counters keep the charge, `uncertain`
records that the outcome is unproven, and the audit trail names the lease.

### 4.1 Generation adoption audit (§5.5)

P29-3g.1's `advanceBudgetGeneration` (`execution-budget.ts:370`) moves only the fencing column, under a
`$lt` guard, after the worker has proven ownership of the new generation:

* cannot reset consumed — it never touches `consumed`;
* cannot clear uncertain reservations — it never touches `activeLease`/`uncertain`;
* cannot increase limits — it never touches `limits`;
* cannot transfer a lease — the lease stays until settled or conservatively reconciled;
* cannot permit stale settlement — the budget's own generation column fences it;
* cannot allow simultaneous reservations — the single `activeLease` blocks the second attempt
  (`LEASE_HELD`, then `LEASE_UNCERTAIN` after expiry).

A new generation therefore starts conflicting work only after the reservation is settled or reconciled
(§4), which the recovery sweeper performs before requeueing.

---

## 5. Provider and tool recovery behaviour

**Provider call crashed after dispatch** — the reservation is charged (settled conservatively by the
agent loop when it can, or reconciled by recovery when the process died) and the budget is marked
uncertain. Never reset, never assumed free, never assumed to have produced a response. No provider-side
reconciliation API is used (none is supported by the adapters; invented support was out of scope).

**Tool receipts** (authoritative, unchanged semantics):

| Receipt state | Behaviour |
|---|---|
| `completed` | never executed again; on adoption the persisted tool result is replayed into the context (integration test asserts one execution) |
| `running` | blocks auto-resume (`UNRESOLVED_RECEIPT`); recovery marks it `interrupted` + `uncertain` when failing the task |
| `interrupted` | blocks auto-resume; remains uncertain until reconciled |
| no receipt | nothing executed (receipts precede execution); a missing receipt is never treated as a side effect |
| pending approval | `WAIT_FOR_APPROVAL`; approval preserved and never consumed twice |

**Approval preservation** — `WAIT_FOR_APPROVAL` transitions the task back to `waiting_for_input` and
suspends the session; `sweepApprovedAwaitingResume` (unchanged) requeues once a human approves; the
grant stays bound to its original session and tool call and cannot authorize a different action.

**BullMQ** — recovery reuses `enqueueTaskExecution` with the existing deterministic job id: in-flight
jobs still block duplicates, terminal jobs are removed before re-adding. No new queue, no duplicate
active job (`enqueueTaskExecution` de-duplication, asserted indirectly by the concurrent-sweep test
which produces exactly one `task.queued` event).

---

## 6. Crash-consistency test matrix (A–J)

Deterministic fault injection: each "crash" is the exact persisted state the crash would leave; no
sleeps, no timing assumptions. Full matrix in `p29-3g-checkpoint-recovery-crash-matrix.md`.

| Case | Test | Result |
|---|---|---|
| **A** provider response before settlement | `p29-3g-3` “charges the reservation conservatively and clears the lease” | reservation charged + `uncertain`; no reset; new attempt can reserve again |
| **B** settlement before checkpoint | `recovery-checkpoint` “resumes a crashed task from its authoritative checkpoint” | consumed budget preserved; progress resumed instead of restarted |
| **C** receipt created before dispatch | `recovery-checkpoint` “refuses to resume while a tool receipt is unresolved” | receipt governs retry; task failed with reconciliation reason |
| **D** external tool completed before receipt completion | same (receipt left `running`) | marked `interrupted` + `uncertain`; no duplicate execution |
| **E** receipt completed before checkpoint | `p29-3g-3` “continues a restarted attempt … without repeating the tool” | completed receipt recognised; tool executed once |
| **F** checkpoint committed before queue ack | `recovery-checkpoint` resume test + `p29-3g-2` crash-before-ack | resumed from committed progress; single `task.queued` event |
| **G** generation takeover during commit | `p29-3g-2` stale-generation/takeover test | stale checkpoint cannot become authoritative |
| **H** lease expires during provider execution | `recovery-checkpoint` “reconciles an expired budget lease …” + `p29-3g-3` concurrency tests | not stolen; charged once; `uncertain`; no concurrent overspend |
| **I** approval pending during recovery | `recovery-checkpoint` “returns a task with a pending approval to waiting_for_input” | approval preserved, not consumed |
| **J** two recovery workers race | `recovery-checkpoint` concurrent sweeps + `p29-3g-3` concurrent reconcilers | one resume, one charge, no checkpoint corruption |

---

## 7. Test results (Gate B + full regression)

```
pnpm typecheck        → 7/7 projects
pnpm -r lint          → 7/7 projects
pnpm build            → 7/7 projects
pnpm test             → 511 unit  (shared 88 · runtime 182 · web 49 · worker 34 · api 158)
pnpm test:integration → 232       (api 174 · worker 58)
pnpm e2e              → 9 passed
```

Deltas vs baseline: unit **+8** (checkpoint unit tests), integration **+33** (api +9 recovery-decision
tests, worker +15 checkpoint, +9 recovery). No test was deleted, skipped or weakened; the pre-existing
recovery suite (30 tests) and budget suites remain green with unchanged assertions.

---

## 8. Remaining risks / residual crash windows

1. **Resume transition chain window** — a crash between `running→failed`, `failed→pending`,
   `pending→queued` leaves the task `failed`/`pending`. Safe (nothing executes, budget preserved) but
   requires an explicit retry; no automatic continuation sweep exists for these intermediate states.
2. **Reconciliation is deliberately lossy about usage** — an abandoned reservation is always charged in
   full. Over-charging is possible; under-charging is not. No `CONFIRMED_UNUSED` release path.
3. **Unbounded checkpoint candidates** — a candidate written by a losing writer is never cleaned up.
4. **Recovery cadence** — a crashed task is resumed on the next sweep (leaseTimeoutMs, default 180 s),
   not immediately.
5. **Worker startup sweeps defer, they do not resume** — the task stays `running` until the API sweep
   picks it up (one cycle). This is intentional (single recovery authority), but it means resume latency
   is bounded by the sweeper interval.
6. **No operator UI/CLI for reconciliation** — uncertain budget/receipt states still require manual
   database action (existing `listUncertainReceipts` read API only).
7. **Provider adapter retries** (pre-existing) can issue more physical HTTP requests than the logical
   `providerCalls` dimension records.
8. **Durable deadline** (`EXECUTION_DEADLINE_EXCEEDED`) remains in-memory → P29-3g.4.

---

## 9. Files changed

**Created**

* `packages/database/src/execution/budget-leases.ts` — inspection + conservative reconciliation.
* `apps/worker/src/__integration__/p29-3g-3-recovery.integration.test.ts` — 9 tests (lease repair,
  resume adoption, startup deferral).
* `apps/api/src/__integration__/recovery-checkpoint.integration.test.ts` — 9 tests (decisions,
  resume, approval/uncertain preservation, races, tenant isolation).
* `docs/phase-2.9/p29-3g-3-recovery-report.md`, `p29-3g-checkpoint-recovery-crash-matrix.md`.

**Modified**

* `packages/database/src/models/execution-budget.model.ts` — additive `lastReconciled` audit record.
* `packages/database/src/index.ts` — export lease inspection/reconciliation.
* `packages/agent-runtime/src/core/runtime-manager.ts` — resume-aware `recoverInterrupted`
  (`deferredForResume`), plus the P29-3g.2 adoption path it consumes.
* `apps/api/src/services/recovery.service.ts` — recovery decisions, budget reconciliation, resume,
  approval preservation, new report fields.
* `docs/phase-2.9/07-implementation-roadmap.md`, `09-phase-2.9-backlog.md`.

**Invariants preserved:** no new task status; no receipt/approval state-machine change; no lease
stealing; no budget reset; all queries organization-scoped; no credentials or payloads in checkpoints
(raw-document test asserts the allowed field set).

---

## 10. Sign-off

`P29-3g.3 RECOVERY SIGN-OFF: COMPLETE`

The recovery decisions are consumed by the production path (API sweeper → queue → worker claim →
runtime adoption), checkpoints are authoritative and generation-fenced, expired leases are reconciled
conservatively, completed receipts are never replayed, approvals are never bypassed, and budget
consumption survives takeover. Crash-safe recovery for *every* possible window is not claimed: §8 lists
the deliberate residual gaps.
