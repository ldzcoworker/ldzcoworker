# P29-2 — Observability & Operations Foundation: Architecture Amendment

**Status:** Implemented (see `p29-2-implementation-report.md`).
**Baseline verified:** typecheck/lint/build 7/7 · unit 453 · integration 170 (api 158 + worker 12) · E2E 9.

## 1. Audit of the repository (actual state before P29-2)

| Area | Existing | Evidence | Gap |
|---|---|---|---|
| Request ids | `X-Request-ID` accepted/generated; response header | `apps/api/src/middleware/request-context.ts` | No AsyncLocalStorage; untrusted id not validated; not in logs |
| Logging | pino with service/version, redaction of common secrets | `apps/api/src/lib/logger.ts`, `apps/worker/src/lib/logger.ts` | No correlation mixin; no lifecycle `event` naming |
| Queue boundary | `TaskExecutionJobData {taskId, orgId, requestedAt?, correlationId?}` | `packages/shared/src/types/index.ts`, `apps/api/src/lib/queue.ts` | ALS not serialized; requestId absent; no task.queued event |
| Worker | `agent-execution.worker.ts` logs job id/task id | `apps/worker/src/workers/agent-execution.worker.ts` | Context not restored; no task claimed/finished events or metrics |
| Runtime events | typed emitter (`runtime.started/completed/failed/cancelled/tool.*/llm.*`) | `packages/agent-runtime/src/core/runtime-events.ts` | Not exported to metrics; only debug logging |
| Health | `/health`, `/health/live`, `/health/ready` (Mongo+Redis) | `apps/api/src/routes/health.ts` | No timeout, security-channel check, or worker readiness |
| Worker heartbeat | Mongo `WorkerHeartbeatModel`, 5 s beats, 30 s stale | `apps/worker/src/runtime/worker-registry.ts` | No operational surface/metrics |
| Operations | None | — | No read-only ops API |
| Rate limiting | Prometheus-unaware | `apps/api/src/lib/rate-limit.ts` | No rejection metrics |
| Realtime | local gauges absent | `apps/api/src/realtime/ws-server.ts` | No connection/upgrade metrics |
| Recovery | cycle logs only | `apps/api/src/services/recovery.service.ts` | No recovery/uncertainty metrics |
| Ops assets | none | `infrastructure/` | No Prometheus/Grafana/alerts/runbook |

## 2. Decisions

### 2.1 Correlation (P29-2a)

- Per-app `AsyncLocalStorage` modules (`observability/context.ts`), because the shared
  package is browser-consumed and must not import `node:async_hooks`.
- API middleware validates a client `X-Request-ID` (`^[A-Za-z0-9._:-]{8,128}$`) or
  generates one, then runs the remaining chain inside the context. Auth attaches
  `userId`/`organizationId`; queue producers add `taskId`/`jobId`.
- Queue data is the **only** cross-process carrier: `correlationId` + `requestId` are
  serialized in `TaskExecutionJobData`; the worker restores them with `taskId`,
  `organizationId`, `jobId` before invoking the runtime.
- Pino `mixin` attaches context fields to every record; runtime events patch
  `sessionId`/`taskId` inside the active task context.
- Refresh-session credentials are never placed in context; `sessionId` means the
  Agent session only.

### 2.2 Metrics (P29-2b)

- `prom-client` in API and worker; separate registries per process.
- Bounded labels: HTTP `method/route/status` with route templates (`req.baseUrl+req.route.path`,
  never raw URL/query); WS `reason`/`type`; queue name/state; task status; tool name;
  token kind. No user/org/task/session ids as labels.
- API `/metrics`: token-protected (`METRICS_TOKEN`, Bearer) or loopback-only when no
  token is configured. Worker: dedicated HTTP server bound to `WORKER_METRICS_HOST`
  (default `127.0.0.1`) on `WORKER_METRICS_PORT` (default 9464), with its own
  `/metrics`, `/health/live`, `/health/ready`. Scrape API and every worker
  independently.
- Queue gauges refresh on a 10 s timer, not at scrape time; `pending_approvals`
  is cached 10 s to avoid DB work per scrape.
- Metric failures are caught; they cannot change execution semantics.

### 2.3 Health/readiness (P29-2c)

- Liveness stays dependency-free.
- Readiness: required checks Mongo, Redis, and — when the realtime security channel
  is enabled — the Pub/Sub subscriber. Checks time out at 1.5 s and aggregate through
  a pure `evaluateReadiness` helper (unit-tested).
- Worker readiness: Mongo, Redis, registry status `ready`, and workers started.
- Heartbeat: existing Mongo registry is the operational heartbeat; `lastBeatAt` is
  exposed as a metric and operations API shows age/alive with
  `WORKER_HEARTBEAT_STALE_MS` (default 30 s). Heartbeat is independent of BullMQ locks.

### 2.4 Operations API (P29-2d)

- Organization-scoped under `/api/v1/organizations/:orgId/operations/...`, owner/admin
  only. Read-only: no retries, completions, lease overrides or receipt mutation.
- Overview, queue counts, worker heartbeats, task timeline (task events, agent steps,
  approvals, receipts; bounded payload allowlist) and receipts (no output preview or
  arguments).
- Timeline states its entries as observed records and task status as authoritative;
  uncertain receipts are flagged explicitly.

### 2.5 Alerts/dashboard/runbook (P29-2e)

- Deployment-ready Prometheus scrape example, alert rules with documented initial
  thresholds, one Grafana dashboard JSON, and a runbook that forbids editing
  generations/receipts.

## 3. Invariants preserved

- No task-status, approval-consumption, lease, receipt, or generation mutation was added.
- Realtime outbox and replay contract unchanged.
- Audit write/revocation semantics unchanged (metrics/logging are side-effect free).
- Logging never throws into execution paths; metric updates are wrapped.

## 4. Rollback

- `METRICS_ENABLED=false` removes `/metrics` and the worker observability server.
- `METRICS_TOKEN` rotation is configuration-only.
- Correlation/logging changes are additive; `X-Request-ID` is still returned.
- `WORKER_METRICS_PORT=0` disables the worker listener binding to a random port; the
  worker still starts (health probes then require restarting with a port).
