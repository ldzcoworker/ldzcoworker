# P29-2 — Observability & Operations Foundation: Implementation Report

**Status:** Implemented and verified.
**Baseline:** static 7/7 · unit 453 · integration 170 (api 158 + worker 12) · E2E 9.
**Final:** static 7/7 · unit **462** (api 158) · integration **177** (api 165 / 16 suites + worker 12) · E2E **9**.

## 1. Architecture audit (actual findings)

| Area | Finding | Evidence |
|---|---|---|
| Request ids | header accepted without validation; no ALS | `apps/api/src/middleware/request-context.ts` |
| Logs | pino; no correlation mixin, no lifecycle `event` names | `apps/api/src/lib/logger.ts`, `apps/worker/src/lib/logger.ts` |
| Queue | `correlationId` optional in job data; requestId absent | `packages/shared/src/types/index.ts:552`, `apps/api/src/lib/queue.ts` |
| Worker | context not restored; no task/tool metrics | `apps/worker/src/workers/agent-execution.worker.ts` |
| Runtime events | typed emitter already exists | `packages/agent-runtime/src/core/runtime-events.ts:8` |
| Health | `/health/ready` Mongo+Redis only, no timeouts | `apps/api/src/routes/health.ts` |
| Heartbeat | Mongo registry, 5 s beat / 30 s stale | `apps/worker/src/runtime/worker-registry.ts:26` |
| Operations | none | — |
| Recovery | logs only | `apps/api/src/services/recovery.service.ts:559` |

## 2. Decisions and trade-offs

- Per-app AsyncLocalStorage (shared package is browser-consumed and must not import
  `node:async_hooks`).
- Queue job data is the only cross-process carrier; no implicit ALS propagation assumed.
- prom-client with separate API/worker registries; route-template labels only; queue
  gauges refreshed on a timer (not per scrape); pending approvals cached 10 s.
- `/metrics`: bearer token when `METRICS_TOKEN` is set, otherwise loopback-only.
  Worker metrics on a separate local HTTP server (one scrape target per process).
- Operations API is organization-scoped, owner/admin only, read-only.
- Timeline sanitizes payload keys (prompt/arguments/output never returned).

## 3. Files created

- `apps/api/src/observability/{context.ts,metrics.ts,readiness.ts}`
- `apps/worker/src/observability/{context.ts,metrics.ts,server.ts}`
- `apps/api/src/routes/operations.routes.ts`
- Tests: `apps/api/src/observability/{context.test.ts,readiness.test.ts}`,
  `apps/api/src/__integration__/observability.integration.test.ts`
- `infrastructure/observability/{prometheus.yml,alerts.yml,grafana-dashboard.json}`
- Docs: `p29-2-observability-amendment.md`, this report,
  `p29-2-operations-runbook.md`

**Modified:** API/worker loggers (mixin + extra redaction), request-context (validation
+ ALS), auth middleware (context fields), queue producer (serialize requestId/
correlationId; task.queued log), worker processor (context, task events/metrics), host
(runtime-event metrics/logs, provider timing/failures, fencing counter), worker registry
(getters), workers index (queue metrics), worker index (observability server,
readiness, metrics refresh, recovery metrics, shutdown), API server (metrics middleware
+ endpoint), health route (readiness with timeouts/security channel), rate-limit (metrics),
WS server (WS metrics), approval routes (decision metrics), recovery service (metrics),
`packages/config` (observability settings), `packages/shared` (requestId in job data).

## 4. Correlation propagation

`requestId`/`correlationId` are created/validated in HTTP middleware and stored in ALS.
Auth adds `userId`/`organizationId`. `enqueueTaskExecution` serializes
`correlationId` + `requestId` into `TaskExecutionJobData`. The worker restores
`{correlationId, requestId, taskId, organizationId, jobId}` before `executeTask`.
Runtime events patch `sessionId`/`taskId`; pino's mixin attaches fields to every record.
A test proves a job enqueued inside a context carries the ids.

## 5. Metrics catalog (selected)

| Metric | Labels |
|---|---|
| `ai_coworker_http_requests_total`, `_duration_seconds`, `_errors_total` | method, route template, status |
| `ai_coworker_rate_limit_rejections_total`, `_limiter_unavailable_total` | policy |
| `ai_coworker_ws_connections_active` | — |
| `ai_coworker_ws_upgrade_failures_total`, `_disconnects_total`, `_messages_total` | reason / type |
| `ai_coworker_pending_approvals`, `_approval_decisions_total` | — / decision |
| `ai_coworker_recovery_*`, `_uncertain_receipts_total` | sweep |
| worker: `ai_coworker_queue_jobs`, `_oldest_waiting_age_seconds` | queue, state |
| worker: `ai_coworker_jobs_processed_total`, `_job_duration_seconds` | queue, status |
| worker: `ai_coworker_task_executions_total`, `_duration_seconds` | status |
| worker: `ai_coworker_agent_turns_total`, `_provider_call_duration_seconds`, `_provider_failures_total`, `_llm_tokens_total` | — / kind |
| worker: `ai_coworker_tool_executions_total`, `_tool_duration_seconds` | tool, status |
| worker: `ai_coworker_execution_fencing_events_total`, `_worker_heartbeat_age_seconds`, `_worker_ready` | kind |

## 6. Health/readiness

- API `/health/live`: 200 while the process runs, no dependencies.
- API `/health/ready`: Mongo, Redis and (when enabled) the realtime security subscriber,
  each with a 1.5 s timeout; 503 unless every required check is connected. Body contains
  statuses only (no connection strings or credentials).
- Worker `/health/live`: 200; `/health/ready`: Mongo + Redis + registry `ready` +
  workers started, else 503.
- Heartbeat remains the existing Mongo registry; age is exposed in metrics and the
  operations API (`alive` vs `stale`).

## 7. Operations API contracts

`GET /api/v1/organizations/:orgId/operations/overview|queues|workers` and
`.../tasks/:taskId/timeline|receipts`, all `requireAuth` + owner/admin.
- Overview: task counts, pending approvals, uncertain receipts, heartbeat summary,
  queue counts.
- Timeline: task events, agent steps, approvals, receipts sorted by time, capped by
  `OPERATIONS_MAX_TIMELINE_ITEMS`; task status is authoritative; entries are observed;
  uncertain receipts flagged.
- Receipts: status/uncertain/error/generation/times only — no arguments or output.
- Read-only: no mutation endpoints were added.

## 8. RBAC / tenant isolation evidence

Integration tests: owner 200; member 403; other organization 403/404; task timeline
returns 404 for another tenant; receipts never include `outputPreview`/arguments.
Audit API remains admin-only from P29-1b.

## 9. Failure-injection results

| Scenario | Result |
|---|---|
| Metrics update throws / registry issue | Metric helpers are guarded; HTTP middleware wraps recording in `try/catch`; execution paths unaffected |
| Redis unavailable | readiness unit aggregation → not_ready; production limiter fail-closed (P29-1b tests) |
| Mongo unavailable | readiness → not_ready (unit); worker readiness false |
| Heartbeat stale | operations test creates old heartbeat → `alive=false`; metric can alert |
| Concurrent contexts | unit test proves no ALS leakage across awaits |
| Cross-tenant timeline | integration 404/403, no data |
| Uncertain receipt | timeline/receipts flag `uncertain=true`, never "success" |
| Provider failure | wrapper increments `provider_failures_total` and rethrows unchanged |
| Logger failure | pino mixin returns plain fields; no throw path into execution |
| Metrics scrape overlap | read-only registry rendering; no task/receipt mutation |

## 10. Regression

```
pnpm typecheck        → 7/7
pnpm -r lint          → 7/7
pnpm build            → 7/7
pnpm test             → 462
pnpm test:integration → 177 (api 165 / 16 suites + worker 12)
pnpm e2e              → 9
```

No tests deleted/skipped/weakened.

## 11. Performance measurements

**Not benchmarked.** No latency/overhead claims are made. Design limits overhead:
route-template label lookup, guarded metric updates, queue gauges on a 10 s timer, cached
pending-approval count, and no DB work on `/metrics`.

## 12. Remaining risks

1. Recovery-cycle logs carry aggregate/request context but not per-task ALS restore;
   task ids appear in messages, not as structured context fields.
2. Metrics endpoint without `METRICS_TOKEN` relies on loopback detection; behind a
   proxy, configure the token (or `TRUST_PROXY`) correctly.
3. Worker `/metrics` uses a separate port; deployment must scrape every worker.
4. No dashboards are provisioned automatically; JSON is an import artifact.
5. Alert thresholds are initial defaults, not measured production baselines.
6. Correlation does not yet propagate into tool sandbox subprocesses (P29 scope).
7. `outputPreview` is excluded from operations responses; incident deep-dives need
   existing receipt reconciliation tooling.

## 13. Deployment

- API: set `METRICS_ENABLED`, `METRICS_TOKEN`, scrape `/metrics`; keep `/health/*`.
- Worker: expose `WORKER_METRICS_HOST/PORT` to the scraper network only; scrape each
  instance; add liveness/readiness probes on the same port.
- Prometheus: import `infrastructure/observability/prometheus.yml` + `alerts.yml`;
  Grafana: import `grafana-dashboard.json` and select the Prometheus datasource.
- Do not expose `/metrics` publicly.

## 14. Sign-off

`P29-2 OPERATIONAL SIGN-OFF: COMPLETE` for the implemented scope, with the documented
remaining risks (notably per-task recovery ALS and unbenchmarked overhead).
