# P29-3g.4 — Deadline, Cancellation & Retry Architecture Audit

**Scope:** durable absolute deadlines, cancellation propagation, retry integration, provider-attempt
accounting, BullMQ interaction. Evidence is from the repository **before** this increment's changes
(line numbers refer to the pre-change files; post-change locations are in the implementation report).

**Verified baseline:** unit 511 (shared 88 · runtime 182 · web 49 · worker 34 · api 158),
integration 232 (api 174 + worker 58), E2E 9, static 7/7.

---

## 1. Execution timeline and existing time bounds

| Phase | Where | Time bound in force before this increment |
|---|---|---|
| Task claim | `apps/worker/src/runtime/ports.ts:87-106` → `packages/database/src/execution/fencing.ts:55-83` | none |
| Loop construction | `packages/agent-runtime/src/core/runtime-manager.ts:549-612` | `limits.timeoutSeconds = employee.timeoutSeconds` |
| Attempt clock | `agent-loop.ts:193` (`startedAt`), `:237-246` (`checkTimeout`) | **attempt-local wall clock** |
| Provider call race | `agent-loop.ts:862-912` (`remainingMs` from `startedAt`) | attempt-local, no transport abort |
| Manager watchdog | `runtime-manager.ts:463` `setTimeout(() => controller.abort(), timeoutSeconds*1000)` | attempt-local, generic abort |
| Tool call | `tools/executor.ts:409-423`, `:548-580` (`runWithTimeout`) | per-call `permissions.maxDurationMs` |
| Recovery | `apps/api/src/services/recovery.service.ts:152-276` | none (no deadline inspection) |

**Finding D1 — attempt-local deadline.** Every bound is derived from the attempt's own start
(`agent-loop.ts:193,239`; `runtime-manager.ts:463`), so a recovered/retried task receives a **fresh
full window** every time. There is no durable `deadlineAt` on `Task`
(`packages/database/src/models/task.model.ts:8-36`) and recovery never inspects one (grep for
`deadline` in `recovery.service.ts` before the change: none). This violates INV-01/INV-09.

**Finding D2 — conflated semantics.** `employee.timeoutSeconds` is used simultaneously as (a) the
per-attempt loop deadline, (b) the provider-call race budget and (c) the manager watchdog. Task
creation time, first-execution start, total execution timeout, provider timeout and tool timeout are
not separable.

**Finding D3 — no clock-skew statement.** Every comparison is a local `Date.now()` against an
attempt start; nothing persisted is referenced, so processes cannot disagree about an absolute value
because no absolute value exists.

---

## 2. Cancellation audit

| Source | Where (pre-change) | Reason carried |
|---|---|---|
| User cancel via API | `apps/api/src/services/task.service.ts:425-468` (org-scoped CAS) | none (status only) |
| Worker poll for cancel | `runtime-manager.ts:1229-1234` (`checkCancel`) → `controller.abort()` | **none** |
| Manager `cancel()` | `:1055-1060` → `entry.controller.abort()` | none |
| Shutdown | `:1166` → `entry.controller.abort()` | none |
| External signal | `:232-235` | none |
| Manager watchdog | `:463` | none |
| Provider timeout | `agent-loop.ts:876-884` | `LimitReachedError('timeout')` |
| Tool timeout | `tools/executor.ts:426,548` | `TOOL_TIMEOUT` |

**Finding C1 — one undifferentiated abort.** `CancelledError` has no reason
(`packages/agent-runtime/src/core/errors.ts:45-50`), so the manager cannot distinguish a user cancel
from a shutdown or an ownership loss; on every `cancelled` result it marks the task `cancelled`
(`runtime-manager.ts:960-966`). A graceful worker shutdown therefore **permanently cancels** a task
that should be resumable — a correctness defect, not a cosmetic one.

**Finding C2 — cancellation is not propagated to the transport.** `ChatCompletionRequest` has no
`signal` field (`packages/agent-runtime/src/interfaces/llm-message.interface.ts:54-62`). The loop
races the provider promise against a local timer (`agent-loop.ts:886-889`) but the adapter's HTTP
request keeps running: `BaseHttpAdapter.chatCompletion` calls
`fetchWithRetry(url, body)` **without** the signal (`adapters/base-http.adapter.ts:294`), and
`fetchWithRetry`'s `signal` parameter (`:171-177`) is unused by that call path. A cancelled
execution leaks an in-flight request, and its response is discarded while the remote may bill it.

**Finding C3 — tool cancellation is partial.** The handler receives `context.signal`
(`executor.ts:419`), and `runWithTimeout` rejects on abort (`:548-580`), but the timeout timer does
not abort anything the handler can observe, and a cancellation *after* the handler started is
reported as a plain `TOOL_CANCELLED` (`:529-546`) with a `failed` receipt — i.e. a potentially
executed external effect is presented as a clean cancellation.

---

## 3. Retry audit — more than one layer

| Layer | Where | Behaviour | Production use |
|---|---|---|---|
| Provider adapter | `adapters/base-http.adapter.ts:84` (`maxRetries ?? 2`), `:171-232` (`fetchWithRetry`) | up to 3 physical HTTP requests per logical call, exponential backoff + jitter, silent to the caller | **yes** (`createProvider`, `host.ts:146-167`) |
| Runtime retry module | `apps/worker/src/runtime/retry-policy.ts:136-354` (`withRetry`, `withRetryDeadline`, `classifyRetryDecision`) | classification, backoff, Retry-After, deadline, abort | **none** (repo-wide grep: only its own tests) |
| BullMQ | `apps/api/src/lib/queue.ts:35-40` (`attempts: 1`), `apps/worker/src/workers/index.ts:30-60` | no queue-level retry for agent execution | yes |
| Provider (remote) | external | unknown | n/a |

**Finding R1 — stacked/unauditable retries.** The adapter can issue three billable requests while the
runtime reserves **one** durable `providerCall` (`agent-loop.ts:312-327` → `budget-port.ts:114`) and
settles one (`agent-loop.ts:329-341`). Budget accounting therefore under-counts physical dispatches
by up to 3× per turn, and the runtime cannot see or bound the adapter's retries.

**Finding R2 — classification exists but is unused.** `classifyRetryDecision` maps the full taxonomy
(`retry-policy.ts:216-273`) and `withRetryDeadline` already supports absolute deadline, `AbortSignal`,
Retry-After and no-sleep-past-deadline (`:305-354`), but **no production path calls them**. A
transient 429 fails the task immediately while the adapter silently retried it — the exact opposite
of the intended layering.

**Finding R3 — no per-attempt budget.** Because retries only existed inside the adapter (below the
budget port), there is no mechanism to charge each physical attempt; a retry can therefore "reset"
perceived cost (INV-05 gap).

**Finding R4 — BullMQ is safe but for the wrong reason.** `attempts: 1`
(`queue.ts:38`) plus task-level claim/fencing prevents duplicate execution; the audit found no
reliance on BullMQ backoff. This must be preserved and made explicit: BullMQ retries must never be
able to bypass budget, receipt, approval or deadline checks.

---

## 4. Tool receipt / approval / budget interaction with retries

* Receipt state machine (`executor.ts:282-329`, `:483-492`) already blocks duplicates; a `failed`
  receipt is retryable only for idempotent tools (`:318-324`). An aborted-after-start call is marked
  `failed` today — no uncertainty marker (see C3).
* Approval grants: claim/consume are generation-bound
  (`packages/database/src/execution/approval-grants.ts:79-172`); the runtime already refuses to
  consume a grant when the approved execution is budget-blocked
  (`runtime-manager.ts:479-513`). Cancellation during approval must not consume a grant.
* Side-effect lease (`fencing.ts:115-146`) is acquired before the handler and released in `finally`
  (`executor.ts:399-407,547-556`), so a cancel/timeout cannot strand it.
* Budget generation adoption (`execution-budget.ts` P29-3g.1) prevents cross-generation settlement;
  retries must still reserve per attempt.

---

## 5. Recovery / deadline interaction

* `sweepStuckRunningTasks` (pre-change `recovery.service.ts:152-276`) fails or resumes tasks without
  consulting any execution time bound, so an expired task could be requeued and run for another full
  window (INV-01).
* `AgentRuntimeManager.recoverInterrupted` (`runtime-manager.ts:1067-1116`) only looks at session
  staleness, not deadlines.
* Checkpoint adoption (P29-3g.2/3g.3) preserves budget but has no notion of a time bound.

---

## 6. BullMQ lifecycle

* Queue producer: `apps/api/src/lib/queue.ts:35-40` — `attempts: 1`, `removeOnComplete/Fail`,
  deterministic `jobId = taskId` (`:54-58`), terminal-job removal before re-add (`:87-96`).
* Consumers: `apps/worker/src/workers/index.ts:30-60` — `Worker` with a rate limiter, no `attempts`
  override, default lock/stalled handling.
* Worker shutdown: `apps/worker/src/index.ts:95-125` — stops workers, closes observability, calls
  `runtime.shutdown()`, then disconnects; `runtime.shutdown()` aborts active executions with no
  reason (C1).
* Recovery requeues through the same producer (`recovery.service.ts:345-349`), so a recovered task is
  a **new execution attempt**, not a BullMQ retry.

**Finding B1 — distinction is implicit.** Four retry concepts coexist (queue delivery, agent
execution, provider request, tool invocation) and only the first is explicitly bounded. The runtime
must own provider/tool retries; the queue must stay at `attempts: 1`.

---

## 7. Observability hooks (P29-2)

* Worker metrics registry with bounded labels (`apps/worker/src/observability/metrics.ts:18-207`);
  `ai_coworker_agent_turns_total`, `provider_failures_total`, `execution_fencing_events_total`,
  `budget_events_total`.
* Runtime events (`runtime-events.ts:8-23`) are the transport from the runtime to metrics; every
  handler is wrapped so a metrics failure cannot alter execution (`host.ts:203-283`).
* No metric exists for deadlines, cancellation reasons, retry attempts/exhaustions or aborts.

---

## 8. Audit conclusions → work items

| ID | Finding | Work item |
|---|---|---|
| D1/D2/D3 | attempt-local, conflated, unpersisted time bounds | durable `Task.deadlineAt`, set once, enforced before every turn/attempt/tool/retry/resume |
| C1 | reason-less cancellation permanently cancels on shutdown | `CancellationReason`, reason-carrying aborts, reason-aware outcome mapping |
| C2 | adapters never receive a signal | `ChatCompletionRequest.signal`, abort controller per attempt, transport propagation |
| C3 | cancellations after dispatch look clean | per-call abort controller, uncertain receipt/result when the handler started |
| R1/R2/R3 | adapter retries bypass accounting; classification unused | one runtime retry layer (`withRetryDeadline`), `maxRetries: 0` at the host, per-attempt reservation/settlement |
| R4/B1 | queue retries must stay out of execution semantics | keep `attempts: 1`, document and test |
| §5 | recovery ignores deadlines | `DEADLINE_EXPIRED` decision before any resume; deadlines preserved |
| §7 | missing ops signals | bounded deadline/cancel/retry/abort/uncertain counters |

No finding requires a new task status: deadline expiry maps to the existing `failed` transition with
the machine-readable `EXECUTION_DEADLINE_EXCEEDED` reason (consistent with P29-3 budget exhaustion).
