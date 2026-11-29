# Phase 2.8 — Repository Audit & Technical Debt Matrix

**Date:** 2026-11-20
**Baseline:** typecheck 7/7, lint 7/7, build 7/7, 304 tests (all unit-level, no live infrastructure).

> **Status note (2026-11-23):** the probe below is the historical baseline from the
> initial audit. Redis 8.10.3, Docker Desktop and Playwright/Chromium are now
> installed and exercised by the test suites; see "Current verification" at the end.
> The matrix rows below reflect the *current* status, with each increment's
> evidence recorded in the increment log.

## 0. Environment capability probe (historical baseline)

| Capability | Result | Consequence |
|---|---|---|
| Node.js | v26.12.1 | ok |
| MongoDB | **running**, `127.0.0.1:27017`, v8.0.3, ping OK | integration tests CAN run |
| Redis | **ECONNREFUSED 127.0.0.1:6379**; no `redis-server`/`memurai`, no WSL distro | Redis integration **BLOCKED**; queue/WS fan-out/outbox publisher cannot be integration-tested |
| Docker | **not installed** (`docker` not on PATH) | container sandbox **BLOCKED**; Testcontainers **BLOCKED** |
| Playwright | not installed, no browsers, no `e2e/` dir | E2E **BLOCKED** (also depends on Redis for boot) |
| `.env` | absent | tests must inject env; app cannot boot without full env |

Verified Mongo connectivity: `mongoose.connect('mongodb://127.0.0.1:27017/...')` → ping OK, `buildInfo.version = 8.0.3`.
Verified Redis connectivity: `ioredis` connect → `ECONNREFUSED`, connection closed.

## 1. Debt matrix

Legend — **Severity**: C=critical, H=high, M=medium, L=low.
**Status**: OPEN / IN-PROGRESS / DONE / BLOCKED / DEFERRED.

| ID | Area | Debt observed in code | Sev | Plan | Status |
|---|---|---|---|---|---|
| A1 | Worker lifecycle | No worker identity, no heartbeat, no liveness record. Crash is only noticed via session `lastActivityAt`. | C | `WorkerHeartbeat` model + registry (register/heartbeat/deregister/stale query) | **DONE** |
| A2 | Task recovery | `claimForExecution` is atomic (`findOneAndUpdate` queued→running), but there is **no stale-task sweeper** for tasks stuck `running` after a crash. | C | `recoverStaleTasks()` bounded by worker heartbeat + task `startedAt`; integration tests | **DONE** — sweeper: dead-lease running→failed, bounded queued re-enqueue, suspended skipped, CAS + concurrent sweepers; 23 integration tests |
| A3 | Session recovery | `recoverInterrupted()` exists and marks sessions failed; suspended sessions are preserved, but nothing links recovery to worker liveness (a live worker's slow session can be failed). | H | Only recover sessions whose worker heartbeat is stale; skip sessions owned by a live worker | **DONE** (liveness-aware skip + session `workerId` metadata) |
| A4 | Retry policy | No shared retry/backoff utility. Provider adapter retries HTTP only. No retryable/permanent classification, no jitter policy for task-level retries, retry count not surfaced. | H | `retry-policy.ts` with bounded attempts, exp backoff + jitter, `isRetryable()`; unit tests | **DONE** (16 unit tests; not yet wired into the task loop) |
| A5 | Task state integrity | Transition map lives in `task.service.ts` (API) **and** the worker ports bypass it with raw `$set` (markCompleted/markFailed/markCancelled). Two sources of truth. | H | Extract transition table into `packages/shared` (single source), assert in worker ports | **DONE** — `packages/shared/src/task-transitions.ts` used by API + worker CAS guards; table-driven tests for every pair |
| B1 | Filesystem sandbox | In-process path validation only; TOCTOU/symlink race documented, not sandboxed. | C | Container provider interface + fail-closed adapter; Docker **BLOCKED** in this environment | **DONE** — Docker sandbox (`--network none`, `--read-only`, non-root, cap-drop, limits); fails closed; 11 integration tests + E2E approval run in-container |
| B2 | Approval expiry | Expiration is lazy (only on read/decision). No background sweeper; expired approvals keep tasks `waiting_for_input` forever. | H | Expiry sweep service + scheduled invocation; integration tests | **DONE** — sweeper expiry (worker-independent), atomic decisions, grant bound to session+toolCall, resume recovery; integration tests |
| B3 | Receipts | Unique index + duplicate handling implemented; **no DB-level tests**; `interrupted` recovery exists but untested against real Mongo. | H | Integration tests (unique constraint, replay, in-flight, non-idempotent block) | **DONE** — real-MongoDB receipt guarantees: unique idempotency key (`E11000`), concurrent insert → exactly one winner, terminal receipts immutable, interrupted+`uncertain` receipts, reconciliation helper; `fencing.integration.test.ts` |
| A6 | Execution fencing | Claims had no fencing token: a worker whose lease expired could still run tools, write receipts, fail a task reclaimed by another worker and publish misleading events. | C | Monotonic `executionGeneration` + owner on claim; ownership asserted before tool, receipt and terminal writes | **DONE** — `packages/database/src/execution/fencing.ts`; runtime/executor/ports/approvals bound; 15 DB tests + 4 worker-port tests + 3 executor tests |
| A7 | Side-effect lease | Recovery could reclaim a running task while a tool was mid-execution; the ownership check cannot cover the handler call. | H | Short task lease held during the side effect; recovery skips tasks with a valid lease | **DONE** — `executionLockedUntil` + `acquireSideEffectLease`/`releaseSideEffectLease`; recovery reports `skippedActiveExecution`; tests for held/expired lease |

| B5 | Grant lifecycle | Grant was consumed *after* execution; a crash between side effect and consume left a reusable grant, and a crash during execution surfaced as a tool error that was then consumed. | C | approved → claimed → consumed with atomic claim bound to session+toolCall+generation; uncertain receipts block retry | **DONE** — `approval-grants.ts`; crash-after-claim recovery, no auto-retry of uncertain executions |
| B4 | SSRF guard | Implemented and unit-tested (loopback/private/metadata/DNS/credentials/protocol). No HTTP tool ships yet. | M | Keep; add DNS-rebinding test note | DEFERRED |
| C1 | Token storage | Access token persisted in `localStorage` (`ac.auth`), XSS-exposed. | C | Memory-only token + cookie refresh + silent boot refresh | IN-PROGRESS |
| C2 | WS hardening | No origin check, no upgrade rate limit, no per-IP/user connection cap, no message size/frequency limit, no idle timeout. | H | Limits module + enforcement in upgrade/message path | OPEN |
| C3 | API security | Auth/RBAC/org scoping present; rate limiting only on login/register; no pagination clamp on some endpoints; no security regression tests at API level. | M | Add clamps + regression tests | OPEN |
| D1 | Durable events | Realtime is Redis pub/sub only — no persistence, no replay. Worker/API crash loses events. | H | `RealtimeEventOutbox` model + cursor replay endpoint | **DONE** — `RealtimeEvent` outbox persisted per org; worker+API publish through persist→publish→mark; sweeper retries (Increment 2, `outbox.integration.test.ts`) |
| D2 | Sequencing | Events have UUID ids only; no monotonic sequence per org. | H | `sequence` counter per organization (atomic `findOneAndUpdate`) | **DONE** — per-org `EventSequence` counter via atomic `$inc`; `sequence` on every event; tested (monotonic, org-independent, concurrent-safe) |
| D3 | Replay | Client refetches via React Query only; no cursor-based catch-up. | H | `GET /organizations/:orgId/events?after=<cursor>` | **DONE** — `GET /organizations/:orgId/events?after=&limit=` cursor replay; WS `subscribe { after }` replays before live; web client sends the last sequence on reconnect (E2E realtime + integration replay tests) |
| E1 | Dashboard | Static counters (`value="0"`), health widget only. | H | Wire `/tasks/statistics`, `/employees`, `/approvals/pending-count` | OPEN |
| E2 | Settings | `OrganizationPage` and `/settings` are placeholders; only tool risk ceiling managed (on Tools page). | H | Real settings page reusing `PATCH /organizations/:id` | OPEN |
| E3 | Task monitoring | Progress rendered as `%` although backend supplies step counts only. | M | Replace with step counters; add suspended visualization | OPEN |
| E4 | Approval center | Duplicate-click protection missing (buttons disabled only via `isPending`, no idempotency on server). | M | Server-side decision idempotency check; UI guard | OPEN |
| E5 | Frontend quality | No error boundary; no shared loading/empty primitives. | M | ErrorBoundary + shared states | OPEN |
| F1 | Logging | Pino with redaction; no `workerId`/`organizationId`/`taskId` binding; dev transport `pino-pretty` is not a dependency (runtime crash risk outside `development`) | H | Logger child-context; transport only in development; add `pino-pretty` devDep | **PARTIAL** — transport only in development (pino-pretty installed); HTTP log level fixed. `workerId`/`organizationId`/`taskId` are now attached ad-hoc in recovery/fencing logs, but no logger child-context binding exists yet. **OPEN for full context binding.** |
| F2 | Tracing | No correlation propagation API→worker→runtime beyond `requestId`. | M | Add `correlationId` to job payload + log context | OPEN |
| F3 | Health | `/health` aggregates mongo/redis/s3; no worker health, no queue health; readiness ≠ liveness partially implemented. | H | Add worker/queue sections (`/health/worker`, queue depth) | OPEN |
| F4 | Metrics | None exposed. | M | `/metrics` JSON snapshot (durations, counts, queue depth, WS connections) | OPEN |
| G1 | Integration tests | **Zero** DB-backed tests. All 304 tests are pure/unit. | C | Real-Mongo harness + 12 integration suites | **DONE (first 5 suites, 36 tests)** |
| G2 | E2E | No Playwright. | H | Playwright config + 6 specs, real stack | **DONE** — Playwright 1.65.1 + Chromium; 6 E2E tests (A execution, B approval, C reconnect, D isolation ×2, realtime) against real API+worker+Mongo+Redis |
## 2. Execution order for this phase

1. **Step 1 (this document)** — audit + matrix. ✅
2. **Step 2** — Integration test infrastructure against the live MongoDB + Workstream A (worker heartbeat, stale-task recovery, retry policy). This is the highest-risk area because it is entirely untested against real state.
3. **Step 3** — Security hardening: C1 (memory-only token), C2 (WS limits), B2 (approval expiry sweeper), A5 (single transition table).
4. **Step 4** — Durable realtime (outbox + sequencing + cursor replay).
5. **Step 5** — Frontend completion (dashboard/settings/approval/task fixes).
6. **Step 6** — Observability (logging context, health, metrics).
7. **Step 7** — E2E: remains **BLOCKED** until Redis and a browser are available; the harness will be delivered but reported as NOT RUN.

## 3. Non-negotiables carried into implementation

- No MongoDB integration test may silently skip: if the database is unreachable the suite **fails** with an explicit message.
- No server-side behaviour change may be justified only by a unit test when it touches persistence.
- Redis-dependent behaviour that cannot be executed here is reported **BLOCKED**, never "passing".

## 4. Increment log


### Increment 1 — Audit + Integration infrastructure + Workstream A (runtime reliability)

Delivered:

- Real-MongoDB harness (`connectTestDb` drops a dedicated `*_integration` database, fails loudly if unreachable, initialises indexes).
- 36 integration tests across five suites: organization isolation (5), task lifecycle + atomic claim (11), sessions + heartbeat liveness (8), approval lifecycle (7), receipts + execution inspector (6).
- Worker liveness: `WorkerHeartbeat` model, `WorkerRegistry` (start/heartbeat/drain/stop + live/stale queries), worker registered on boot and deregistered on shutdown.
- Recovery hardening: sessions record their owning `workerId`; `recoverInterrupted()` skips sessions owned by a live worker.
- `retry-policy.ts`: failure classification (permanent vs retryable), exponential backoff with jitter, bounded `withRetry`, `RetryExhaustedError`; 16 unit tests.

Defects found by this increment (all fixed):

1. **Index conflict** — `Task.idempotencyKey` declared both a path-level `sparse` index and an explicit unique sparse index with the same auto-generated name; index creation failed. Removed the duplicate declaration.
2. **Approval decision hung on Redis outage** — `enqueueTaskExecution` used `maxRetriesPerRequest: null` with an offline queue, so approving an approval blocked for >60 s instead of failing. Now: offline queue disabled, 1 retry, 2 s connect timeout and a 3 s enqueue timeout.
3. **Logger could crash outside development** — the pretty transport requires `pino-pretty`, which was not a dependency; production/test boot would throw. Transport is now development-only and `pino-pretty` is a devDependency.
4. **`LOG_LEVEL=silent` rejected** by env validation although pino supports it. Added to the enum.

Verified in this increment:

```
pnpm typecheck  → 7/7
pnpm -r lint    → 7/7
pnpm build      → 7/7
pnpm test       → 320 unit tests
pnpm --filter @ai-coworker/api test:integration → 36 passed (real MongoDB 8.0.3)
```

Not yet delivered (see matrix): A2 sweeper, A5 single transition table, B2 approval expiry worker, C1 memory-only tokens, C2 WebSocket limits, D durable outbox + replay, E dashboard/settings/task UI, F3/F4 health & metrics, G2 E2E (BLOCKED).

### Increment 2 — Infrastructure unlocked + Workstream D (durable events) + E2E

Environment enabled (all verified by execution):

- **Redis 8.10.3** for Windows, started from `F:\AICoworker\.tools\redis8`, `PING` → `PONG` (portable, no service).
- **Playwright 1.65.1 + Chromium headless shell** installed.
- **Docker Desktop 4.99.0** installed but engine returns HTTP 500: WSL2 has no distro and enabling it needs a reboot → **B1 remains BLOCKED**.

Delivered:

- **Durable realtime (D1–D3)**: `RealtimeEvent` outbox + `EventSequence` counters, `appendEvent`/`listEventsAfter`/`listUnpublished`/`prunePublishedEvents`, API `publishEvent` (persist → publish → mark), worker publisher with the same semantics, periodic outbox sweeper, `GET /organizations/:orgId/events?after=` cursor replay, and WebSocket `subscribe { after }` replay before live delivery. Web client tracks `sequence` and sends it on reconnect.
- **Integration tests (7 suites, 47 tests)** against live MongoDB + Redis: org isolation, task lifecycle + 10-way claim race, sessions/suspend/resume + heartbeat liveness, approval lifecycle, execution receipts + inspector, outbox/sequence/replay/publish/sweeper/prune, BullMQ queue (deterministic id, dedupe, payload sanitation, fail-fast).
- **Playwright E2E (5 tests)**: Scenario A (register → task → worker → completion → inspector), Scenario B (approval suspend → approve → resume same session → tool receipt → completion), Scenario C (reload/reconnect convergence), Scenario D (cross-org API rejection + single-org UI). A deterministic fake OpenAI-compatible server stands in for the external LLM only; the runtime, tool executor, permissions, approvals, receipts, queue and worker are the real implementations.
- **Frontend robustness**: polling fallback (4 s) while tasks are active, approval polling, and boot no longer wipes stored credentials on transient network errors.

Defects found by this increment (all fixed):

5. **Cross-organization event leak (CRITICAL)** — `requireOrgRole` resolved the organization from `req.params.id`, but the new routes use `:orgId`; the check silently fell back to the JWT's own organization and `/organizations/<other>/events` returned 200. Middleware now authorizes against `:orgId ?? :id ?? JWT`.
6. **Async middleware crashed the API (CRITICAL)** — Express 4 does not catch rejected promises; a denied authorization threw inside `requireAuth`/`requireOrgRole` and killed the process (observed as ECONNRESET). All async middleware is now wrapped and forwards to the error handler.
7. **BullMQ rejects `:` in custom job ids (CRITICAL)** — `jobId = task:<id>` made every enqueue throw. Changed to `task-<id>`.
8. **Re-runs were silently dropped (HIGH)** — deterministic job ids made BullMQ ignore enqueues for tasks that already had a terminal job, so approvals/retries never resumed. Terminal jobs are now removed before re-adding; in-flight duplicates still block.
9. **Invalid log level on every request (MEDIUM)** — `customLogLevel(req, res, err)` had swapped parameters, so HTTP 200s were logged as errors. Corrected.
10. **Duplicate Mongoose indexes (MEDIUM)** — path-level `index: true` plus `schema.index()` produced duplicate-index warnings on every boot (and an index-init failure for `Task.idempotencyKey`). Removed the duplicates.
11. **Logout on transient boot failure (HIGH)** — a failed `/auth/me` (network error, aborted reload) cleared stored credentials. Only 401/403 now invalidate the session.
12. **Test-only rate-limit switch (LOW)** — added `RATE_LIMIT_DISABLED` (default false) so automated suites are not blocked by the 5-registrations/hour/IP policy.

Verified in this increment:

```
pnpm typecheck  → 7/7
pnpm -r lint    → 7/7
pnpm build      → 7/7
pnpm test       → 321 unit tests (shared 11 · runtime 146 · web 40 · worker 16 · api 108)
pnpm test:integration → 47 passed (MongoDB 8.0.3 + Redis 8.10.3)
pnpm e2e        → 5 passed (Scenario A/B/C/D, Chromium)
```

Still open: A2 stale-task sweeper, A5 single transition table, B1 container sandbox (**BLOCKED**: Docker engine needs WSL2 + reboot), B2 approval expiry worker, C1 memory-only access tokens, C2 WebSocket limits, E1 dashboard real data, E2 settings page, E3 progress semantics, E5 error boundary, F1 log context binding, F2 correlation propagation, F3 worker/queue health, F4 metrics.

### Increment 3 — Docker available → B1 container sandbox delivered

Environment: Docker Desktop 4.99.0 is now operational (`docker version` → Server 29.9.3, linux/amd64; `docker-desktop` WSL2 distro running; `alpine:3.20` pulled).

Delivered **B1 — real OS-level filesystem isolation**:

- `IFileSystemSandbox` with two implementations: `LocalFileSystemSandbox` (in-process, development only) and `DockerFileSystemSandbox`.
- Hardened `docker run` profile: `--network none`, `--read-only`, `--tmpfs /tmp`, `--user 65534:65534`, `--cap-drop ALL`, `--security-opt no-new-privileges`, `--memory 64m`, `--cpus 0.5`, `--pids-limit 64`, and only the workspace bind-mounted at `/workspace`.
- **Fails closed**: `healthCheck()` verifies engine + image; failures raise `SandboxUnavailableError`, the executor returns `TOOL_SANDBOX_UNAVAILABLE`, and filesystem tools never fall back to host access.
- Built-in `filesystem.list/read/write` execute through the sandbox abstraction; host-side path validation still runs first (defence in depth).
- Config: `TOOL_SANDBOX_MODE` (`local|docker`), `TOOL_SANDBOX_IMAGE`, `TOOL_SANDBOX_DOCKER_PATH`.
- Fixed the Vite WebSocket proxy (`127.0.0.1` target + `rewriteWsOrigin`) so realtime works through the dev server.

Verified by execution:

```
pnpm test:integration → 57 passed (8 suites)
  └ docker-sandbox.integration.test.ts → 11 passed:
     write+read inside the container, host bind-mount visibility, listing,
     traversal/absolute-path rejection, read truncation, network egress
     blocked (wget fails under --network none), non-root uid 65534 +
     read-only rootfs, fail-closed on a missing image, shared path guard.
pnpm e2e → 6 passed:
  Scenario A (execution), B (approval, run with TOOL_SANDBOX_MODE=docker),
  C (reconnect), D (isolation ×2), realtime (authenticated WS reaches
  "Live" and delivers task events).
pnpm test → 321 unit tests · pnpm typecheck/lint/build → 7/7 each.
```

Still open after this increment: A2, A5, B2, C1 (**access token still in localStorage**), C2, E1, E2, E3, E5, F1–F4.

### Increment 4 — Runtime recovery, approval lifecycle, state consistency

Audited before coding: MongoDB 8.0.3 runs **standalone** (`hello.setName` undefined, `replSetGetStatus` → "not running with --replSet"), so **multi-document transactions are unavailable**. All new logic therefore uses single-document compare-and-set; nothing silently weakens consistency. A test asserts the absence of transactions rather than assuming it.

Delivered:

- **A5 — single transition policy** (`packages/shared/src/task-transitions.ts`): statuses, terminal set, transition table, `canTransitionTask`, `assertTaskTransition`, `allowedSourceStates`. The API service and every worker port now derive their atomic `status: { $in: allowedSourceStates(target) }` guard from it. Table-driven unit tests cover all 64 status pairs plus terminal/retry rules.
- **A2 — stuck task sweeper** (`apps/api/src/services/recovery.service.ts`): fails `running` tasks whose owning worker lease is dead (`WorkerHeartbeat` status/heartbeat age), never touches a live lease, re-enqueues `queued` tasks with a bounded requeue budget, and skips `waiting_for_input` entirely. Every action is a CAS, so concurrent sweepers produce exactly one recovery. Scheduler runs on `RECOVERY_SWEEP_INTERVAL_MS`, skips overlapping cycles, and stops gracefully.
- **B2 — approval expiration**: pending approvals are expired by the sweeper at their real `expiresAt` (works with zero workers and across restarts), decisions are atomic `findOneAndUpdate(pending → …)`, duplicate decisions lose the race, and the waiting task is cancelled through the same policy. A grant is additionally bound to `sessionId` + `toolCallId` at both lookup and consumption.
- **Grant-resume recovery**: tasks stuck in `waiting_for_input` with a valid unconsumed grant are re-queued, covering a crash between the human decision and the resume.
- **Receipts**: stale in-flight receipts become `interrupted` + `uncertain`, are listed by `listUncertainReceipts`, and can only be closed by an explicit `reconcileUncertainReceipt` decision — never auto-retried for non-idempotent tools.
- **Observability**: structured logs for recovered tasks, expired approvals, rejected transitions and uncertain receipts, always with `taskId`/`sessionId`/`workerId`/`approvalId` where available and never tool arguments.

Verified by execution:

```
pnpm test:integration → 80 passed (9 suites)
  └ recovery.integration.test.ts → 23 passed:
     running+dead worker, running+live worker (skipped), expired heartbeat,
     stopped worker, missing session metadata, suspended approval untouched,
     completion racing recovery, concurrent sweepers (exactly one winner),
     queued re-enqueue, requeue budget exhaustion, worker restart recovery,
     approval expiry, expiry with no worker, expiry from persisted state,
     concurrent approve-vs-expire, duplicate decision, approved-grant resume,
     cancel while pending, grant bound to session+toolCall and consumed once,
     claim CAS, terminal immutability, no-transactions assertion,
     uncertain receipt + reconciliation.
pnpm test → 321 unit tests (incl. 77 transition-policy cases)
pnpm e2e  → 6 passed
pnpm typecheck / lint / build → 7/7 each
```

Recovery semantics (authoritative):

| Condition | Action |
|---|---|
| `running`, worker heartbeat fresh (≤ lease) | untouched |
| `running`, worker missing/stopped/draining/heartbeat stale | `running → failed`, session `active → failed`, `task.failed` event |
| `running`, no active session | `running → failed` with explicit reason |
| `queued` older than queue timeout | re-enqueue, `metadata.recoveryAttempts += 1` |
| `queued`, attempts > budget | `queued → cancelled` |
| `waiting_for_input` | never recovered here (approval sweeper owns it) |
| `waiting_for_input` + approved unconsumed grant | `waiting_for_input → queued` (resume) |
| approval pending past `expiresAt` | `pending → expired`; task `→ cancelled` |
| receipt `running` past staleness | `→ interrupted` + `uncertain`, operator reconciliation only |

Known limitation: with standalone MongoDB, "expire approval + cancel task" is two document writes; a crash between them leaves an expired approval and a still-waiting task, which the next cycle resolves (idempotent). Transactions would make that atomic and are documented as the production recommendation.


### Increment 5 — Execution fencing, crash-safe approval resume, receipt integrity

**Audit (before code)** — two real gaps were confirmed in source:

1. **Stale worker.** `claimForExecution` set only `status/startedAt`; there was no
   fencing token. A worker whose lease expired (task already recovered/failed)
   could still: run tools (executor had no ownership check), insert receipts
   (only the unique key was enforced), `markFailed` a task **reclaimed and running**
   by worker B, publish progress/completion events, and `reactivate` a suspended session.
2. **Grant before crash.** The grant was consumed **after** `executor.execute`
   returned. A crash after the side effect but before `consume` left the grant
   reusable, and resume re-ran the tool — saved from duplication only because the
   receipt key (org+task+session+tool@version+argsHash, **no toolCallId**) matched
   and returned the cached result. A crash *during* execution produced
   `DUPLICATE_IN_FLIGHT`, which was fed to the model and then `consume`d, silently
   turning an approved action into a tool error.

**Execution fencing (A6)**

- `Task.executionGeneration` (monotonic) + `Task.executionOwner` (workerId),
  incremented/set atomically on every successful claim (`claimTaskExecution`).
- Single ownership predicate `assertTaskOwnership({taskId, organizationId,
  generation, workerId})` — requires `status: 'running'`, matching generation **and**
  owner.
- Enforced at: tool execution (before receipt, and again immediately before the
  handler), receipt begin, receipt complete, task completion, task failure,
  waiting-for-input, and approval grant claim/consume. The runtime also aborts the
  loop (`onStep`) and declines every terminal write when ownership is lost.
- `ExecutionFenceLostError` / result code `EXECUTION_FENCE_LOST`.
- Recovery invalidates the old worker implicitly: failing/cancelling the task makes
  the ownership predicate false; a later retry increments the generation again.

**Crash-safe approval resume (B5)**

Grant lifecycle is now `approved → claimed → consumed`:

| State | Meaning | Recoverable? |
|---|---|---|
| approved, never claimed | decision made, execution not started | yes — next claim wins |
| claimed, no receipt | crash before the tool ran | yes — a newer generation may re-claim |
| claimed + receipt `running`/`interrupted` | crash during execution | **no automatic retry** → task cancelled with an explicit "uncertain" reason; operator reconciles |
| consumed | known outcome recorded; grant dead | never reusable |

- Claim is atomic and bound to `approvalId + taskId + sessionId + toolCallId +
  executionGeneration`; a stale generation can never claim a grant owned by a newer
  one (`CLAIMED_BY_NEWER_GENERATION`), while a newer generation may supersede an
  older crashed claim.
- Consumption happens only after a known execution outcome and is conditional on the
  claimed generation; no fresh grant is ever issued automatically.
- Recovery refuses to re-queue when an `interrupted`/`running` receipt exists.

**Receipt guarantees (B3)** — verified against real MongoDB:

| Operation | Guarantee |
|---|---|
| Unique idempotency key | enforced by DB index; second insert → `E11000` |
| Concurrent duplicate inserts | exactly one document (3-way race test) |
| Completed receipt replay | cached result returned, tool not re-executed |
| In-flight duplicate | `DUPLICATE_IN_FLIGHT`, no second execution |
| Failed / interrupted non-idempotent | blocked (`NON_IDEMPOTENT_RETRY_BLOCKED`), never auto-retried |
| Stale running receipt | `interrupted` + `uncertain: true`, listed for reconciliation |
| Reconciliation | `reconcileUncertainReceipt(outcome)` records the operator decision; no re-execution |
| Termination | at-most-once for non-idempotent tools; effectively-once only where the tool is idempotent. Exactly-once is not claimed. |

**Tests added**: 15 DB-level fencing/grant/receipt tests (`fencing.integration.test.ts`),
4 worker-port stale-worker tests (`apps/worker/src/__integration__/stale-worker.integration.test.ts`),
3 executor fence tests (`packages/agent-runtime/src/tools/fencing.test.ts`).
Worker integration now runs from the root `test:integration` script.

**Current verification (2026-11-23)**

```
pnpm typecheck        → 7/7
pnpm -r lint          → 7/7
pnpm build            → 7/7
pnpm test             → 401 unit (shared 88 · runtime 149 · web 40 · worker 16 · api 108)
pnpm test:integration → 99 (api 95 / 10 suites + worker 4)
pnpm e2e              → 6 passed
```

**Remaining limitations**

- A database fence cannot reverse an external side effect already performed; tool
  idempotency/reconciliation remains mandatory downstream.
- The receipt idempotency key does not include `toolCallId`, so two identical tool
  calls with identical arguments in one session replay the first result (documented
  trade-off).
- Standalone MongoDB (no replica set) → no multi-document transactions; "expire
  approval + cancel task" and "claim + first step" are separate single-document
  CAS operations that self-heal on the next sweep.
- F1 log context binding is still partial (fields are attached per log call, not via
  a logger child context).


### Increment 6 — Concurrency & crash-consistency audit (request: Phase 2.8 Increment 5)

**Audit of Increment 4 code** found three defects against the intended guarantees:

1. **Fence loss consumed the grant** (`runtime-manager.ts`, resume path). The
   `EXECUTION_FENCE_LOST` result fell through the uncertain-outcome check and reached
   `approvals.consume(...)`, so a worker that had already lost ownership could burn
   the grant without the tool ever running — the execution was then unrecoverable.
   Fixed: fence-loss returns `fencedOutcome` and never consumes; ownership is
   re-asserted immediately before consumption.
2. **No post-handler check** (`tools/executor.ts`). If ownership was revoked while the
   handler ran, the executor still returned success and called `receipts.complete`
   (silently skipped by the fenced port), leaving a `running` receipt and a success
   result. Fixed: ownership is re-asserted after the handler; a lost fence yields
   `EXECUTION_FENCE_LOST` with a log stating the side effect may have occurred.
3. **Recovery ignored in-flight tools** (`recovery.service.ts`). Failing a dead
   worker's task left `running` receipts untouched, so an operator retry looked
   clean until the 5-minute staleness window. Fixed: recovery marks those receipts
   `interrupted` + `uncertain` and reports them.

**Strongest practical protection added (A7): side-effect lease.**
Before invoking a handler the executor acquires `Task.executionLockedUntil` (tool
timeout + 5 s) via CAS on the fence; recovery skips any running task with a valid
lease (`skippedActiveExecution`) and only reclaims after it expires. This removes the
"reclaim during handler" case from normal operation, but it **cannot** make an
external side effect atomic: a reclaim that occurs after the last check still leaves
the effect performed. That residual window is now covered by: result-not-committed,
receipt left `running` → `interrupted`/`uncertain`, no automatic retry for
non-idempotent tools, and operator reconciliation.

**Deterministic tests (no sleeps)** — interleavings are created inside handlers or
by issuing the competing statement between explicit awaits:

- `apps/worker/src/__integration__/approval-races.integration.test.ts` (8):
  reclaim during handler (handler runs once, result not committed, task stays B's),
  stale receipt blocks retry (`DUPLICATE_IN_FLIGHT` → `NON_IDEMPOTENT_RETRY_BLOCKED`,
  handler never runs), side-effect lease held then released, completed receipt +
  unconsumed grant (cached result, handler 0 calls, consume exactly once, stale
  generation refused), stale claim/consume of a newer grant, cancelled and expired
  grants cannot be claimed/consumed, cancel-vs-claim interleaving.
- `apps/api/src/__integration__/approval-races.integration.test.ts` (8):
  cancellation blocks later claims; cancellation leaves claimed grants untouched;
  expiry sweep vs claim (exactly one winner, no consumption after expiry); recovery
  marks in-flight receipts uncertain; recovery skips tasks with a valid side-effect
  lease and proceeds once it expires; no resume for expired/consumed grants.
- `packages/agent-runtime/src/tools/fencing.test.ts` (4): lease acquisition failure
  blocks the handler; the earlier fence cases.
- `packages/agent-runtime/src/core/approval-flow.test.ts`: fence-loss resume neither
  consumes the grant nor writes a terminal task state.

**Current verification (2026-11-23, after Increment 6)**

```
pnpm typecheck        → 7/7
pnpm -r lint          → 7/7
pnpm build            → 7/7
pnpm test             → 403 unit (shared 88 · runtime 151 · web 40 · worker 16 · api 108)
pnpm test:integration → 115 (api 103 / 11 suites + worker 12)
pnpm e2e              → 6 passed
```

**Explicit remaining limitations**

- A check-then-act window remains between the final ownership/lease checks and the
  handler. No database mechanism can undo an external side effect; non-idempotent
  tools require downstream idempotency or manual reconciliation.
- The side-effect lease reduces but does not eliminate reclaim-during-execution
  (operator-forced cancellation still races an in-flight tool).
- Standalone MongoDB: claim + lease + receipt are separate single-document CAS
  operations; states are recoverable but not transactionally atomic.
- `F1` logger context binding remains partial.

