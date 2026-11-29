# P29-3g.4 — Fault-Injection Matrix (Deadlines, Cancellation, Retry)

Deterministic fault injection: each "crash" is the exact persisted state a crash would leave, and
races are produced with explicit barriers (provider-start promise, generation takeover), never with
sleeps as proof. All tests use real MongoDB; the pipeline test also uses real Redis/BullMQ and a local
fake HTTP provider.

| Test | Injection | Test file | Asserted behaviour |
|---|---|---|---|
| **A** deadline survives restart | Attempt 1 cancelled mid-flight, task requeued on generation 2 | `p29-3g-4-deadline-retry.integration.test.ts` | `Task.deadlineAt` identical across attempts; `ensureTaskDeadline` cannot move it; recovery reads the same value |
| **A′** deadline established before execution | Fresh task run through the manager | same | `deadlineAt` persisted at first claim from `timeoutSeconds` |
| **B** deadline expires during backoff | 429 with `Retry-After: 60s`, 50 ms deadline | `agent-loop.deadline.test.ts` | exactly 1 provider call, `EXECUTION_DEADLINE_EXCEEDED`, no long sleep |
| **C** cancellation before dispatch | signal aborted before the turn | `agent-loop.deadline.test.ts` | 0 provider calls, `cancelled` + `USER_REQUESTED` |
| **D** cancellation after dispatch | provider hangs until its request signal aborts | `agent-loop.deadline.test.ts`, worker suite | adapter signal aborted, reservation charged, budget `uncertain`, `cancelled` |
| **E** tool cancellation after side effect | handler starts, then cancellation/timeout | `executor-budget.test.ts`, `tools.test.ts` | receipt `failed` + `uncertain`, `metadata.outcomeUncertain`, message says reconciliation required, no false rollback |
| **F** lost execution ownership | generation takeover while a provider call is pending | `p29-3g-1-budget-runtime.integration.test.ts` (existing) + deadline suite | late response rejected (`fenceLost`), no settlement, no completion |
| **G** provider internal retry | adapter with `maxRetries: 0` vs runtime retry policy | `agent-loop.deadline.test.ts` | adapter issues exactly 1 physical request; runtime performs exactly `maxAttempts` dispatches |
| **G′** per-attempt budget accounting | 429 then success through the real manager | worker suite + pipeline suite | `consumed.providerCalls = 2` for 2 physical dispatches; no lease left |
| **H** budget exhaustion during retry | providerCalls limit 1, first attempt 429 | `agent-loop.deadline.test.ts`, worker suite | 1 provider call, `MAX_PROVIDER_CALLS_EXCEEDED`, consumed budget preserved (not reset) |
| **I** worker shutdown | `manager.shutdown()` during a hung provider call | worker suite | `cancelled` + `WORKER_SHUTDOWN`, task stays `running`, session `active`, reservation charged/uncertain |
| **I′** user cancellation | `manager.cancel()` during a hung provider call | worker suite | `cancelled` + `USER_REQUESTED`, task `cancelled`, no fabricated checkpoint |
| **J** recovery after deadline | running task, expired deadline, interrupted receipt | `recovery-deadline.integration.test.ts` | `failed` with `EXECUTION_DEADLINE_EXCEEDED`, receipt `interrupted`+`uncertain`, no requeue, deadline unchanged |
| **J′** clean checkpoint + expired deadline | authoritative checkpoint, deadline in the past | same | resume refused, deadline failure |
| **J″** valid checkpoint + future deadline | same but future deadline | same | resumed to `queued`, **original deadline preserved** |
| **K** approval cancellation race | expired deadline + pending approval | same | approval stays `pending`, unconsumed, unclaimed; task fails with the deadline reason |
| **L** two workers racing | concurrent recovery sweeps / stale owner commits | `recovery-checkpoint.integration.test.ts`, `p29-3g-2` | one winner per CAS; stale worker cannot commit progress or settle |
| **Tenant** | cross-tenant deadline mutation; stale-generation mutation | `recovery-deadline.integration.test.ts` | both denied; stored deadline unchanged |
| **Pipeline** | real BullMQ job → production processor → host manager → real adapter | `p29-3g-4-pipeline.integration.test.ts` | completed task, 1 provider call, durable budget + completed checkpoint, deadline future |
| **Pipeline retry** | fake provider returns 429 once | same | 2 physical requests, 2 durable provider calls, task completed |
| **Pipeline deadline** | task with past deadline processed | same | 0 provider requests, `failed` with `EXECUTION_DEADLINE_EXCEEDED`, deadline unchanged |
| **No queue retry** | inspect BullMQ job options | same | `job.opts.attempts === 1` |

## What is *not* proven (by design)

* A transport abort does not prove the remote provider did not bill the call — the loop always settles
  the reservation conservatively after an abort (test D).
* Strict token/cost upper bounds are not guaranteed by providers; reservations are conservative, and
  settlement may overshoot a limit (next reservation fails).
* A tool handler that ignores its abort signal cannot be force-stopped; only its *outcome* is handled
  safely (uncertain, non-retryable).
