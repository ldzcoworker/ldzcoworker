# P29-3g.4 — Implementation Report

**Increment:** durable absolute deadlines, cancellation propagation, retry integration and
provider-attempt accounting.
**Sign-off:** `P29-3g.4 DEADLINE/RETRY SIGN-OFF: COMPLETE`
**Baseline before:** unit 511 · integration 232 (api 174 + worker 58) · E2E 9 · static 7/7.
**After:** unit **524** · integration **249** (api 180 + worker 69) · E2E **9** · static **7/7**.

Audit: `p29-3g-4-deadline-retry-audit.md`. Fault matrix: `p29-3g-4-fault-injection-matrix.md`.

---

## 1. Deadline data model and authority

**Field:** `Task.deadlineAt: Date` (`packages/database/src/models/task.model.ts:37,121`) — an absolute
wall-clock timestamp. No relative TTL is stored anywhere, so the value is comparable across
processes and survives restarts.

**Semantics (explicitly separated):**

| Concept | Representation | Reset rule |
|---|---|---|
| Task creation time | `Task.createdAt` | never |
| First execution start | `Task.startedAt` (first claim) | never |
| **Total execution deadline** | **`Task.deadlineAt`** | **never** (retry, takeover, checkpoint restore) |
| Individual provider call | `min(remaining durable deadline, attempt window)` inside `AgentLoop.callProvider` | per call, subordinate to the durable deadline |
| Individual tool call | `permissions.maxDurationMs` (existing), additionally bounded by the durable deadline via the loop's pre-tool check | per call |

**Establishment** (`AgentRuntimeManager.resolveDeadline`,
`packages/agent-runtime/src/core/runtime-manager.ts:1124-1165`): if the claimed snapshot has
`deadlineAt`, it wins; otherwise `now + employee.timeoutSeconds` is persisted through the port's
`ensureDeadline` (`packages/agent-runtime/src/core/ports.ts:107`), implemented by
`ensureTaskDeadline` (`packages/database/src/execution/deadlines.ts:56`) with a CAS that matches only
`{organizationId, executionGeneration, status:'running', deadlineAt: {$exists:false}}`. This runs
**before** the budget reservation and before any provider/tool dispatch.

**Mutation:** the only sanctioned path is `extendTaskDeadline` (`deadlines.ts:90`), fenced to
organization **and** current execution generation, used by operators/tests only — the runtime never
calls it. Task input is never consulted, so lower-trust input cannot extend a deadline.

**Enforcement points:**

1. Manager, before budget/session work (`runtime-manager.ts:428-458`) → refuses to start and fails
   the task with `EXECUTION_DEADLINE_EXCEEDED`.
2. Manager watchdog (`:497-500`) → `controller.abort('DEADLINE_EXCEEDED')` at the *remaining*
   durable time, never a fresh window.
3. AgentLoop before every turn (`agent-loop.ts:271-284` `checkTimeout`, `:232-246`
   `effectiveDeadlineAt`) → `DeadlineExceededError`.
4. Every provider attempt and retry sleep: `withRetryDeadline({deadlineAt, signal})`
   (`agent-loop.ts:448-496`).
5. Every tool call: the loop's per-tool `checkTimeout` (`agent-loop.ts:745-760` region) runs before
   the executor invocation.
6. Recovery, before any resume (`recovery.service.ts:196-203`): `DEADLINE_EXPIRED` decision.
7. Resume/retry: the persisted deadline is read from the task, never recomputed.

**Clock skew:** all processes must share a synchronized clock (NTP/Kubernetes node discipline). A
skewed worker can stop early or late, but it can never *reset* the value, because the stored absolute
timestamp is never recomputed from a local clock. Monotonic measurement is used only for local
scheduling (`effectiveDeadlineAt` vs `Date.now()` deltas), not for persistence.

---

## 2. Cancellation propagation call graph

```
API cancelTask (org-scoped CAS)                     task.service.ts:425
   → worker poll isCancelRequested                  ports.ts:238
      → manager.checkCancel → controller.abort('USER_REQUESTED')     runtime-manager.ts:1266
Manager.cancel()                                    → abort('USER_REQUESTED')          :1097
Manager.shutdown()                                  → abort('WORKER_SHUTDOWN')         :1206
External signal                                     → abort('SYSTEM')                  :232-235
Ownership lost (onStep fence check)                 → abort('OWNERSHIP_LOST')          :854
Durable deadline (watchdog)                         → abort('DEADLINE_EXCEEDED')       :499
      ↓
AgentLoop.checkCancelled → CancelledError(reason) | DeadlineExceededError     agent-loop.ts:255-270
      ↓
AgentLoop.callProvider → AbortSignal.any([attemptController, cfg.signal])
      ↓ request.signal (new field)                llm-message.interface.ts:54-62
BaseHttpAdapter.chatCompletion → fetchWithRetry(url, body, request.signal)    base-http.adapter.ts:294
      → fetch(..., signal)                        (streaming path too,                    :341)
      ↓
Abort aborts the transport. It does NOT prove the remote was not billed.        (invariant INV-03)
```

**Reason-specific outcome mapping** (`runtime-manager.ts:999-1040`):

| Reason | Outcome | Task state |
|---|---|---|
| `USER_REQUESTED` | `cancelled` | `cancelled` (fenced: only the current owner may do this) |
| `WORKER_SHUTDOWN` | `cancelled` | **unchanged** (`running`) → recovery reconciles/resumes |
| `OWNERSHIP_LOST` | fenced outcome | unchanged; nothing committed |
| `DEADLINE_EXCEEDED` | `limit_reached` + `EXECUTION_DEADLINE_EXCEEDED` | `failed` with the machine reason |
| `PROVIDER_TIMEOUT` / `TOOL_TIMEOUT` | limit / tool error | existing semantics preserved |

**Tool propagation** (`packages/agent-runtime/src/tools/executor.ts`):

* pre-dispatch guard (`:258-268`): an already-aborted signal returns `TOOL_CANCELLED` **before** the
  budget reservation and before any receipt — a proven not-executed outcome;
* each call gets a derived `AbortController` (`:421-428`) handed to the handler (`:442`), aborted on
  timeout (`:448`) and forwarded from the outer signal;
* after the handler started, a cancellation/timeout is no longer "clean": the result is flagged
  `metadata.outcomeUncertain`, the receipt is completed as `failed` **with `uncertain: true`**
  (`:528-566`, `receipts.ts` `ReceiptCompletion.uncertain`, worker `ports.ts:733`), the reservation is
  settled conservatively and never released, and the message states reconciliation is required.

---

## 3. Retry classification and execution call graph

**One authoritative layer.** The retry module was moved into the runtime package
(`packages/agent-runtime/src/core/retry-policy.ts`, re-exported from the worker module
`apps/worker/src/runtime/retry-policy.ts` for backwards compatibility) and is now used by the loop:

```
runProviderTurn                                          agent-loop.ts:437
 └─ withRetryDeadline(fn, {deadlineAt, signal, policy, onRetry})       retry-policy.ts:305
     ├─ classifyRetryDecision(error)                     retry-policy.ts:216
     │    retry | rate_limited (Retry-After) | permanent | ownership_lost
     │    | approval_required | budget_exhausted | uncertain | cancelled   → non-retryable set
     ├─ computeBackoffDelay (exponential + jitter)        retry-policy.ts:113
     ├─ refuses to sleep past deadlineAt / after signal abort → RetryDeadlineError
     └─ fn(attempt):
          checkCancelled() / checkTimeout()
          reserveTurn()            ← per-attempt durable reservation (P29-3g.1)
          callProvider()            ← per-attempt timeout/abort race
          settleTurn(actual|uncertain)  ← per-attempt settlement
```

* `providerRetry` defaults to `maxAttempts: 2` (agent loop); each attempt is a *physical* dispatch with
  its own reservation and settlement, so retries cannot bypass or reset budget (INV-05).
* Permanent/unknown errors are never retried (`classifyRetryDecision` defaults unknown → `uncertain`).
* `RetryDeadlineError` is translated to `DeadlineExceededError` (or `CancelledError` when the abort
  came first); `RetryExhaustedError` becomes a failed outcome with `Retry exhausted after N attempt(s)`.
* Fence loss and rejected settlements short-circuit retries (a stale worker never retries).

**Tool retries** remain governed by the existing receipt state machine: `completed` receipts replay
their stored output, `in_flight` blocks duplicates, non-idempotent `failed`/`interrupted` receipts are
not retried, idempotent ones may retry through the same receipt key. A new attempt still passes the
approval gate, the budget reservation, the fence probes and the side-effect lease.

---

## 4. Provider internal retry accounting (critical item)

Before: `BaseHttpAdapter` retried up to `maxRetries + 1 = 3` physical requests per logical call
(`base-http.adapter.ts:84,178-221`), visible to nobody, while the runtime reserved one `providerCall`.

Change (minimal, host-level): `apps/worker/src/runtime/host.ts:166` —

```ts
createProvider(providerType, { ...providerConfig, maxRetries: 0 })
```

Consequences, all tested:
* exactly **one** physical HTTP request per provider call (unit test asserts the adapter issues one
  429 request with `maxRetries: 0`);
* the runtime's retry policy is the only retry layer, so `reserved = attempted` per turn;
* every physical attempt is charged (`consumed.providerCalls` equals the number of dispatches —
  integration tests 429→success: 2);
* logical invocation identity is unchanged (provider calls are not idempotent at the transport level,
  so no provider idempotency key is invented);
* residuals are unchanged: a timeout/abort may still have been processed remotely (INV-03), which is
  why the loop settles conservatively rather than releasing.

---

## 5. BullMQ interaction

* `apps/api/src/lib/queue.ts:35-40` keeps `attempts: 1`; BullMQ never retries an agent execution. The
  pipeline test asserts `job.opts.attempts === 1`.
* Recovery re-enqueues through the same producer (`recovery.service.ts`), i.e. a recovered task is a
  new *execution attempt* gated by the claim CAS and the durable deadline — not a queue retry.
* The four retry concepts are now explicit: queue delivery (1 attempt), agent execution
  (claim/refuse), provider request (runtime policy), tool invocation (receipt policy).
* A stalled-job redelivery remains safe because the task claim is atomic and the generation fence
  rejects any second owner.

---

## 6. Crash / abort uncertainty handling

* An abort (cancel, deadline, shutdown, timeout) after dispatch **always** settles the reservation
  conservatively: `consumed` increases, `uncertain` becomes true, nothing is released (INV-03).
* A tool aborted after the handler started completes its receipt as `failed` with `uncertain: true`,
  and the returned result is flagged `outcomeUncertain`; recovery marks running receipts
  `interrupted`+`uncertain` (existing path) and refuses auto-resume (`UNRESOLVED_RECEIPT`).
* Deadlines/cancellation never fabricate progress: no checkpoint is committed for an aborted turn,
  and no terminal task transition is written by a worker that lost ownership.
* Shutdown leaves the task `running` and the session `active`, so recovery can reconcile the budget
  lease and resume from the authoritative checkpoint.

---

## 7. State consistency

| Requirement | Implementation |
|---|---|
| Checkpoint resume preserves `deadlineAt` | deadline lives on the task and is read, never recomputed (`resolveDeadline`) |
| Retry preserves consumed budget | per-attempt reserve/settle; generation adoption never resets consumed |
| Cancellation prevents new work | pre-dispatch guards in loop (per turn/attempt) and executor (pre-reservation) |
| Expired tasks do not resume | recovery `DEADLINE_EXPIRED` decision before resume; manager refuses at start |
| Uncertain receipts remain unresolved | unchanged receipt semantics + `uncertain` flag on aborted-after-start |
| Recovery still reconciles expired leases | P29-3g.3 reconciliation runs **before** the deadline decision |
| Stale workers cannot settle/commit | existing generation-fenced budget/checkpoint ports (tests re-run) |
| Completed receipts never replayed | existing receipt replay path unchanged |
| Approvals survive cancellation/recovery | user cancel does not touch approvals; deadline failure leaves pending approvals untouched; grant consumption remains generation-bound |

---

## 8. Fault-injection results

All rows pass (see `p29-3g-4-fault-injection-matrix.md` for the full mapping): A, A′, B, C, D, E, F,
G, G′, H, I, I′, J, J′, J″, K, L, tenant isolation, real pipeline (happy path, retry, deadline,
`attempts: 1`).

Notable deterministic techniques (no sleeps as proof):
* provider-start promise as the barrier before cancelling/shutting down;
* generation takeover performed between barrier points;
* a fake OpenAI-compatible HTTP server (`node:http`) exercised through the **real** adapter.

---

## 9. Exact files changed

**Created**

| File | Purpose |
|---|---|
| `packages/agent-runtime/src/core/retry-policy.ts` | retry module moved into the runtime (single authoritative layer) |
| `packages/database/src/execution/deadlines.ts` | `readTaskDeadline`, `ensureTaskDeadline` (set-if-absent), `extendTaskDeadline` (fenced), `isDeadlineExpired` |
| `packages/agent-runtime/src/core/agent-loop.deadline.test.ts` | 13 deterministic deadline/cancel/retry/adapter tests |
| `apps/worker/src/__integration__/p29-3g-4-deadline-retry.integration.test.ts` | 7 tests (deadline authority, retry accounting, shutdown/cancel) |
| `apps/worker/src/__integration__/p29-3g-4-pipeline.integration.test.ts` | 4 tests (real BullMQ → processor → host → HTTP adapter) |
| `apps/api/src/__integration__/recovery-deadline.integration.test.ts` | 6 tests (deadline-aware recovery, tenancy) |
| `docs/phase-2.9/p29-3g-4-deadline-retry-audit.md`, `p29-3g-4-implementation-report.md`, `p29-3g-4-fault-injection-matrix.md` | deliverables |

**Modified**

| File | Change |
|---|---|
| `packages/database/src/models/task.model.ts` | `deadlineAt` field |
| `packages/database/src/index.ts` | export the deadline module |
| `packages/agent-runtime/src/core/errors.ts` | `CancellationReason`, reason-carrying `CancelledError`, `DeadlineExceededError` |
| `packages/agent-runtime/src/core/agent-loop.ts` | durable deadline, reason-aware cancellation, retry integration, per-attempt abort propagation, `providerAttempts` |
| `packages/agent-runtime/src/core/retry-policy.ts` (worker module) | re-export from the runtime |
| `packages/agent-runtime/src/core/runtime-manager.ts` | `resolveDeadline`, deadline enforcement, reason-aware outcomes, deadline watchdog, `WORKER_SHUTDOWN`/`OWNERSHIP_LOST` semantics |
| `packages/agent-runtime/src/core/ports.ts` | `TaskSnapshot.deadlineAt`, optional `ensureDeadline` port |
| `packages/agent-runtime/src/core/runtime-events.ts` | `runtime.retry.scheduled`, `runtime.retry.exhausted`, `runtime.provider.aborted`, `runtime.deadline.exceeded` |
| `packages/agent-runtime/src/interfaces/llm-message.interface.ts` | `ChatCompletionRequest.signal` |
| `packages/agent-runtime/src/adapters/base-http.adapter.ts` | forward `request.signal` to fetch (non-streaming + streaming) |
| `packages/agent-runtime/src/tools/executor.ts` | pre-dispatch cancel guard, per-call abort controller, uncertain-after-dispatch handling |
| `packages/agent-runtime/src/tools/receipts.ts` | `ReceiptCompletion.uncertain` |
| `packages/agent-runtime/src/index.ts` | export retry module |
| `apps/worker/src/runtime/ports.ts` | `deadlineAt` snapshot, `ensureDeadline`, uncertain receipt completion |
| `apps/worker/src/runtime/host.ts` | `maxRetries: 0`, deadline/cancel/retry/abort/uncertain metrics |
| `apps/worker/src/observability/metrics.ts` | six bounded counters |
| `apps/api/src/services/recovery.service.ts` | `DEADLINE_EXPIRED` decision before resume, `deadlineAt` in the candidate projection/fail reason |
| `docs/phase-2.9/07-implementation-roadmap.md`, `09-phase-2.9-backlog.md`, `08-architecture-decisions.md` | status + ADR-021 |

Nothing was deleted, skipped or weakened. Two existing tool tests still assert `TOOL_TIMEOUT` (the
code is preserved; uncertainty is now surfaced alongside it).

---

## 10. Test results

```
pnpm typecheck        → 7/7
pnpm -r lint          → 7/7
pnpm build            → 7/7
pnpm test             → 524 unit   (shared 88 · runtime 195 · web 49 · worker 34 · api 158)
pnpm test:integration → 249        (api 180 · worker 69)
pnpm e2e              → 9
```

Deltas vs baseline: unit **+13** (deadline/retry/cancel/adapter), integration **+17** (api +6,
worker +11). No pre-existing failure is concealed.

---

## 11. Remaining risks

1. **Provider billing after abort** — a transport abort never proves the remote did not process the
   request; accounting is conservative, not exact (INV-03 is documented, not "solved").
2. **Provider-side caps** — `max_tokens` and reservations are conservative bounds; a provider may
   exceed them. No strict token/cost guarantee is claimed.
3. **Clock skew** — a badly skewed worker can stop early/late (never reset the deadline). Requires
   node clock discipline.
4. **Non-cooperative tool handlers** — cancellation cannot force-stop a handler that ignores its
   signal; only the outcome is handled safely.
5. **Deadline duration source** — currently `employee.timeoutSeconds` at first claim. A per-task
   override (product decision) is not implemented; it must go through `extendTaskDeadline` to remain
   fenced.
6. **Retry budget** — each retry consumes provider calls; a task with a large budget can retry more
   than an operator might expect (bounded by `maxAttempts: 2` and the durable budget).
7. **Deadline on already-running legacy tasks** — tasks created before this increment have no
   `deadlineAt`; the first claim under this version establishes one (they do not run unbounded).

---

## 12. Migration / rollback

* **Migration:** additive field only (`Task.deadlineAt`, no index). No data migration required.
  In-flight tasks acquire a deadline at their next claim. No new collection, no queue change.
  `ChatCompletionRequest.signal`, `ReceiptCompletion.uncertain` and the new metrics are additive.
* **Rollback:** revert the application version. The extra `deadlineAt`/`lastReconciled` fields are
  ignored by older code; jobs already enqueued are processed by the previous binary without deadline
  enforcement. No destructive schema change to undo. If the runtime retry layer must be disabled in an
  emergency, set `providerRetry.maxAttempts = 1` (retries off) — the adapter remains at
  `maxRetries: 0`, so no stacked retries reappear.

---

## 13. Sign-off

Acceptance criteria: durable deadline authoritative ✓ · survives retry/recovery ✓ · expiry prevents
new work ✓ · cancellation reaches providers ✓ and tools ✓ · side-effect uncertainty preserved ✓ ·
retry classification used in production ✓ · Retry-After/backoff respect the deadline ✓ · adapter
retries cannot bypass accounting ✓ · BullMQ cannot bypass runtime checks ✓ · budget survives retries
✓ · stale workers cannot commit ✓ · checkpoint/recovery semantics intact ✓ · approval/receipt
invariants intact ✓ · tenant-isolation tests ✓ · deterministic fault injection ✓ · real pipeline test
✓ · full regression ✓.

`P29-3g.4 DEADLINE/RETRY SIGN-OFF: COMPLETE`
