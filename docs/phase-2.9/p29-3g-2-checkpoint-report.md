# P29-3g.2 — Runtime Checkpoint Commit & Generation Fencing

**Increment:** P29-3g.2 (authoritative checkpoint commits in the production runtime).
**Sign-off:** `P29-3g.2 CHECKPOINT SIGN-OFF: COMPLETE`
**Verified baseline before this increment:** unit 503, integration 199 (api 165 + worker 34), E2E 9, static 7/7.
**After P29-3g.2 (Gate A):** unit 511, worker integration 49, static 7/7.

---

## 1. Audit findings (file/line evidence)

### 1.1 Execution timeline and authoritative records

| # | Transition | Where | Authoritative record |
|---|---|---|---|
| 1 | Task claim / generation bump | `apps/worker/src/runtime/ports.ts:87-106` → `packages/database/src/execution/fencing.ts:55-83` | `Task{status, executionGeneration, executionOwner}` |
| 2 | Budget reservation | `packages/agent-runtime/src/core/agent-loop.ts:312-327` → `apps/worker/src/runtime/budget-port.ts:114` | `ExecutionBudget.activeLease` |
| 3 | Provider dispatch | `agent-loop.ts:371-391` (`callProvider` at `:596`) | provider (external) |
| 4 | Provider response persisted | `runtime-manager.ts:838-895` (`onMessage`/`onStep`) | `AgentMessage`, `AgentExecutionStep` |
| 5 | Budget settlement | `agent-loop.ts:329-341` → `execution-budget.ts:239` | `ExecutionBudget.consumed`, `uncertain` |
| 6 | **Checkpoint commit (new)** | `runtime-manager.ts:840,892,934` → `runtime/checkpoint-port.ts:29` → `database/execution/checkpoints.ts:126` | `RuntimeCheckpoint` + `Task.activeCheckpoint` |
| 7 | Tool receipt create | `packages/agent-runtime/src/tools/executor.ts:282-329` | `ToolExecutionReceipt{status:'running'}` |
| 8 | External side effect | `executor.ts:330-345` | external system |
| 9 | Receipt completion | `executor.ts:483-492` | `ToolExecutionReceipt{status:'completed'}` |
| 10 | Approval transition | `executor.ts:147-179` (suspend) · `runtime-manager.ts:570-677` (resume) | `Approval{status, claimedGeneration, consumedAt}` |
| 11 | Task terminal transition | `runtime-manager.ts:865-905` etc. → `ports.ts` fenced CAS | `Task.status` |
| 12 | Generation takeover | `fencing.ts:55-83` + `execution-budget.ts:370` (`advanceBudgetGeneration`) | `Task.executionGeneration`, `ExecutionBudget.executionGeneration` |

### 1.2 State of the checkpoint primitive before this increment

* `RuntimeCheckpointModel` existed (`packages/database/src/models/runtime-checkpoint.model.ts:27-50`) with
  `executionGeneration`, `version`, `lastCommittedStep`, `messageCursor`, `lastReceiptId`,
  `pendingApprovalId`, `budgetVersion`, `status`, `restoredAt`.
* The P29-3 service (`apps/worker/src/runtime/checkpoint.ts:34-115`) validated the task generation and
  **then** performed an independent checkpoint CAS. Two separate MongoDB operations → TOCTOU window:
  worker A validates generation N, worker B claims N+1, A writes checkpoint N, and any reader could
  select A's write because nothing tied the write to the *current* generation.
* Nothing in the runtime wrote or read checkpoints (verified by repo-wide grep before the change).

### 1.3 Findings that shaped the design

1. **Standalone MongoDB** (`recovery.service.ts:8-10`): no multi-document transactions → authority must
   be a single-document CAS.
2. **No resume plumbing existed**: the manager always rebuilt history from the *new* session
   (`runtime-manager.ts:680` pre-change), so a restarted attempt started from scratch even if progress
   was committed.
3. **Dangling tool-call danger**: an assistant message with `toolCalls` is persisted before tools run
   (`agent-loop.ts:559-575`), so a crash mid-tool leaves history that cannot be replayed safely. Any
   adoption must detect it.
4. **Task state machine** (`packages/shared/src/task-transitions.ts:31-40`) has no `running → queued`
   edge, which constrains how recovery may resume a task (see P29-3g.3 report §3).

---

## 2. Authoritative commit protocol

Implemented in `packages/database/src/execution/checkpoints.ts` and used by both the worker runtime and
the API recovery sweeper (one implementation, no duplicated authority logic).

```
commitCheckpoint(input)                                   checkpoints.ts:126
 1. verify (taskId, organizationId) are valid ObjectIds   → NOT_OWNER
 2. checkpoint document CAS:
      none  → create (generation G, version 1)            → 11000 ⇒ VERSION_CONFLICT
      gen > G → STALE_GENERATION                          (:196)
      gen = G → require input.version = stored version    (:205)
      gen < G → adopt stored version + 1 (monotonic)      (:212)
    version is monotonic ACROSS generations, so a
    (generation, version) pair never repeats (no ABA)
 3. Task pointer activation — ONE findOneAndUpdate:
      { _id, organizationId, status ∈ allowedRoles,
        executionGeneration = G, executionOwner = workerId,
        $or[ no pointer | pointer.gen < G |
             (pointer.gen = G ∧ pointer.version < version) ] }
      $set activeCheckpoint {generation, version, checkpointId, lastCommittedStep, activatedAt}
                                                          (:272-317)
 4. pointer CAS failed ⇒ NOT_ACTIVATED (candidate kept, never authoritative)
```

**Why this is TOCTOU-safe.** Authority is granted only by step 3, on the `Task` document, in a single
atomic operation whose filter includes the caller's generation *and* owner *and* a strictly newer
(generation, version). A stale worker can therefore only ever:
* write a checkpoint document that no pointer names (step 2 succeeds, step 3 fails), or
* be rejected before writing (step 2 refuses when a newer generation already wrote).

`loadAuthoritativeCheckpoint` (`:320`) re-reads the pointer and requires
`checkpoint._id === pointer.checkpointId`, `generation` and `version` to match; any mismatch returns
`POINTER_MISMATCH`, which callers treat as "no trustworthy progress".

**Status-specific activation roles** (`:272`): progress commits (`in_progress`) require a `running`
owned task; the two terminal markers accept the state the runtime sets just before committing
(`completed`, `waiting_for_input`) because the manager commits them *after* the corresponding task
transition. Neither marker can ever be adopted as executable progress.

**Idempotence after a crash before acknowledgement.** A repeated commit with a stale expectation
returns `VERSION_CONFLICT` plus the *actual* current version (re-read on CAS failure), and the runtime
adopts that version and retries once (`runtime-manager.ts:713-760`). No silent overwrite.

---

## 3. Checkpoint write integration (production runtime)

Wired through a new port (`packages/agent-runtime/src/core/checkpoint-port.ts:85`), optional in
`RuntimeManagerDeps` (`runtime-manager.ts:58`) and always supplied by the worker host
(`apps/worker/src/runtime/host.ts:155` → `runtime/checkpoint-port.ts:64`).

| Boundary | Commit site | Status | Cursor |
|---|---|---|---|
| Confirmed provider step (step + messages + budget settled) | `runtime-manager.ts:840` (inside `onStep`, after `steps.record` and `sessions.update`) | `in_progress` | `lastCommittedStep = step.stepNumber`, `messageCursor = persistedMessageCount` |
| Completed tool step (receipt closed before the step is recorded) | same `onStep` (`stepType: 'tool'`) | `in_progress` | same |
| Approval suspension (task already `waiting_for_input`) | `runtime-manager.ts:934` | `awaiting_approval` + `pendingApprovalId` | `result.stepsUsed` |
| Successful completion (task already `completed`) | `runtime-manager.ts:892` | `completed` + final `budgetVersion` | `result.stepsUsed` |
| Failure / cancellation / fence loss | — | **no commit** (progress is not fabricated) | — |

Ordering guarantees the checkpoint never advances beyond persisted state:
* `AgentLoop.runProviderTurn` settles the budget **before** returning, and `onStep` runs after the
  assistant message and step are persisted (`agent-loop.ts:559-628`) → budget + step + message are all
  durable when the commit happens.
* A tool step is only recorded after `executor.execute` returned, which happens after
  `receipts.complete` (`executor.ts:483`) and after the budget settlement (`:456`) → a tool checkpoint
  can never claim progress for an in-flight receipt.
* The commit is attempted **after** the durable writes, never instead of them.

Checkpoint failures never fail an execution: every commit is wrapped (`runtime-manager.ts:713-760`),
logged, and a rejected commit simply does not advance the cursor.

---

## 4. Generation-fencing proof

1. **Stale worker, same generation as the doc, older pointer** — the activation filter requires
   `executionOwner === workerId`; a different identity fails → `NOT_ACTIVATED`, pointer unchanged
   (integration test “rejects a commit from a worker that no longer owns the task”).
2. **Stale worker after takeover** — the doc's generation is older than the caller's? No: the caller is
   older, so step 2 returns `STALE_GENERATION` (or `VERSION_CONFLICT` when the doc was not yet advanced
   by the new owner), and the pointer still names the old generation until the *new* owner commits.
   Integration test “never advances the pointer backwards or with a stale generation” asserts the
   pointer is unchanged after the stale attempt and that the new owner's commit advances it with a
   **monotonic** version (no reset-to-1 ambiguity on takeover).
3. **Concurrent commits** — two writers that observed the same version: exactly one CAS wins; the loser
   receives `VERSION_CONFLICT` with the winner's version (integration test “lets exactly one of two
   concurrent commits win the CAS”).
4. **Pointer mismatch cannot be adopted** — a candidate written by a non-owner has no pointer, so
   `evaluateCheckpointResume` reports `NONE`/`POINTER_MISMATCH`; the integration test “refuses adoption
   when a checkpoint doc is not the authoritative one” proves the candidate is ignored.

---

## 5. Resume-cursor semantics

`lastCommittedStep` + `messageCursor` are **not** treated as proof of resumability on their own.
`evaluateCheckpointResume` (`checkpoints.ts:372`) validates, in order:

1. pointer names the doc (id + generation + version) — else `POINTER_MISMATCH`;
2. `status === 'awaiting_approval'` → `AWAITING_APPROVAL` (never bypass an approval);
3. `status === 'completed'` → nothing to resume;
4. checkpoint generation newer than the caller → `STALE_GENERATION`;
5. referenced `sessionId` exists for this task **and** organization — else `INCONSISTENT`;
6. persisted message count ≥ `messageCursor` — else `INCONSISTENT`;
7. **no** `running`/`interrupted` receipt for the task — else `UNRESOLVED_RECEIPT`;
8. the last persisted message is not an assistant turn with unanswered `toolCalls` — else
   `UNRESOLVED_RECEIPT` (receipts are authoritative; a dangling call is never replayed or guessed);
9. no `pending` approval — else `AWAITING_APPROVAL`.

Only then is the checkpoint adoptable, and the runtime seeds the new attempt's history from the
checkpoint's session (`runtime-manager.ts:682`) instead of starting over. If adoption is blocked by
`UNRESOLVED_RECEIPT`/`INCONSISTENT`, the attempt refuses to start and fails the task with
`RECOVERY_RECONCILIATION_REQUIRED` / `CHECKPOINT_INCONSISTENT` (`runtime-manager.ts:335-360`).

Deliberate limitation: the runtime does **not** claim that a checkpoint alone makes an execution
resumable. Resumability is a property of the validated *persisted* state (steps, messages, receipts,
approvals), which is exactly what step 5–9 check.

---

## 6. TOCTOU / race tests

All against a real MongoDB (no mocks, no sleeps):

| Test | File | Asserts |
|---|---|---|
| Commit makes a checkpoint authoritative | `p29-3g-2-checkpoint.integration.test.ts` | pointer matches doc; generation/version/cursors |
| Non-owner commit rejected | same | `NOT_ACTIVATED`, pointer absent (candidate never authoritative) |
| Stale generation + takeover | same | stale commit rejected; pointer unchanged; new owner advances with version+1 |
| Concurrent CAS | same | exactly one ok, loser gets `VERSION_CONFLICT` + current version |
| Crash before acknowledgement | same | stale retry → `VERSION_CONFLICT`; retry with current version advances idempotently |
| Cross-tenant | same | foreign read `NONE`, foreign write rejected, no doc created |
| Unresolved receipt blocks adoption | same | `UNRESOLVED_RECEIPT` |
| Pending approval blocks adoption | same | `AWAITING_APPROVAL` |
| Awaiting-approval checkpoint | same | `AWAITING_APPROVAL` |
| Sensitive payload exclusion | same | raw checkpoint doc has only cursor/reference fields, no prompt/args/key |

---

## 7. Test results (Gate A)

```
pnpm typecheck        → 7/7
pnpm -r lint          → 7/7
pnpm build            → 7/7
pnpm test             → agent-runtime 182 (was 174; +8 checkpoint unit tests)
worker integration    → 49 (was 34; +15 checkpoint tests)
existing budget suites (p29-3g-1: 13, p29-3: 9) unchanged and green
```

---

## 8. Remaining risks

1. **Two-write protocol window**: a crash between the checkpoint document write and the pointer CAS
   leaves a candidate that is never authoritative. It is inert, but it can only be garbage-collected by
   a future maintenance job (not implemented).
2. **Resume refuses rather than repairs** on `UNRESOLVED_RECEIPT`/`INCONSISTENT`; the operator must
   reconcile (no automatic repair path).
3. **`restoredAt` is set by recovery**, not by the adopting runtime attempt (`markCheckpointRestored`
   is called by the API sweeper). A direct retry that adopts a checkpoint without the sweeper does not
   set it — observability gap, not a correctness gap.
4. **Checkpoint cadence** is per committed step; a task with very long steps checkpoints less often.
5. **Crash between the task's terminal transition and the terminal checkpoint commit** leaves the task
   terminal with a stale `in_progress` checkpoint; terminal tasks are never resumed, and the completion
   path is idempotent, so this is benign.
6. The former P29-3 service (`apps/worker/src/runtime/checkpoint.ts`) is retained for backwards
   compatibility with its P29-3 tests but is **not** used by the runtime; the authoritative path is the
   new protocol.

---

## 9. Files changed

**Created**

* `packages/database/src/execution/checkpoints.ts` — commit/load/activate/evaluate/restore protocol.
* `packages/agent-runtime/src/core/checkpoint-port.ts` — `RuntimeCheckpointPort` + resume helpers.
* `apps/worker/src/runtime/checkpoint-port.ts` — worker adapter (adds fencing identity).
* `apps/worker/src/__integration__/p29-3g-2-checkpoint.integration.test.ts` — 15 integration tests.

**Modified**

* `packages/database/src/models/task.model.ts` — `activeCheckpoint` pointer (additive, no index change).
* `packages/database/src/index.ts` — export the checkpoint protocol.
* `packages/agent-runtime/src/core/runtime-manager.ts` — checkpoint port, adoption, per-step/suspend/
  complete commits, deferral-aware startup recovery.
* `packages/agent-runtime/src/core/agent-loop.ts` — expose the last settled `budgetVersion`.
* `packages/agent-runtime/src/index.ts` — export the port and helpers.
* `packages/agent-runtime/src/core/runtime-manager.test.ts` — harness support + 8 checkpoint unit tests.
* `apps/worker/src/runtime/host.ts` — wire `checkpointPort`.
* `docs/phase-2.9/07-implementation-roadmap.md`, `09-phase-2.9-backlog.md` — status.

Nothing was deleted, skipped or weakened. No existing assertion changed.

`P29-3g.2 CHECKPOINT SIGN-OFF: COMPLETE`
