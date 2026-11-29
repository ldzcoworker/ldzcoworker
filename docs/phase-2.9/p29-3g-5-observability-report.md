# P29-3g.5 — Observability Report

## 1. Metric inventory (no duplicates; bounded labels only)

**Worker** (`apps/worker/src/observability/metrics.ts`, registry per process, scrape each worker):

| Metric | Type / labels | Source |
|---|---|---|
| `ai_coworker_budget_events_total` | counter `kind`,`reason` | `runtime.budget.uncertain`/`exhausted` |
| `ai_coworker_checkpoint_commits_total` | counter `result` (`ok`,`conflict`) | `runtime.checkpoint.committed/conflict` |
| `ai_coworker_uncertain_tool_outcomes_total` | counter | `runtime.tool.uncertain` |
| `ai_coworker_retry_attempts_total` | counter `queue` | `runtime.retry.scheduled` |
| `ai_coworker_retry_exhaustions_total` | counter `queue` | `runtime.retry.exhausted` |
| `ai_coworker_provider_aborts_total` | counter | `runtime.provider.aborted` |
| `ai_coworker_uncertain_provider_outcomes_total` | counter | `runtime.budget.uncertain` |
| `ai_coworker_deadline_exceeded_total` | counter `source` | `runtime.limit.reached` with `EXECUTION_DEADLINE_EXCEEDED` |
| `ai_coworker_cancellations_total` | counter `reason` | `runtime.cancelled` |
| `ai_coworker_execution_fencing_events_total` | counter `kind` | host/probes |
| existing: agent turns, tool executions/duration, provider failures/duration, tokens, queue gauges, worker heartbeat/ready, recovery attempts/failures, reclaimed tasks, uncertain receipts | | P29-2 |

**API** (`apps/api/src/observability/metrics.ts`):

| Metric | Type / labels | Source |
|---|---|---|
| `ai_coworker_recovery_decisions_total` | counter `decision` | `decideStuckRecovery` call sites |
| `ai_coworker_recovery_convergence_seconds` | histogram `outcome` (buckets 1s…900s) | resume completion |
| `ai_coworker_expired_budget_lease_reconciliations_total` | counter | lease reconciliation |
| `ai_coworker_orphan_checkpoints_pruned_total` | counter | conservative cleanup |
| existing: HTTP, rate limit, WS, approvals, recovery attempts/failures, reclaimed, uncertain receipts | | P29-2 |

**Guarantees:** no task/org/session/receipt/request ids as labels; registries are module singletons
(double import does not re-register); the worker exposes its own registry on `WORKER_METRICS_PORT`
while the API exposes `/metrics`, so targets are distinguishable; every metrics handler is wrapped in
`try/catch` (`host.ts:344`) so a scrape/registry failure cannot alter execution.

## 2. Structured logs

Every runtime event is logged with `taskId`, `sessionId`, `organizationId` (already patched into the
log context) and the event type; new logs: `retry.scheduled`, `retry.exhausted`, `provider.aborted`,
`checkpoint.conflict`, `tool.uncertain`, `budget.uncertain/exhausted`, `deadline.exceeded`
(classify via `limitType`), `recovery.*` decisions with `decision`/`reason`. No prompts, tool
arguments, outputs or credentials are logged (existing scrubbing unchanged).

## 3. Dashboards and alerts (initial defaults)

`infrastructure/observability/grafana-dashboard.json` and `alerts.yml` updated with:
task success/failure, budget exhaustion, retry frequency/exhaustions, deadline expiration,
cancellation reasons, recovery backlog + convergence latency, checkpoint conflicts, uncertain
side effects, worker heartbeat/health, queue backlog.

| Alert | Threshold (initial default) |
|---|---|
| RecoveryBacklogGrowing | `recovery_decisions_total` increasing for 15 m with 0 convergences |
| StaleRunningTasks | `count(running tasks) > 0` for 30 m with no completed/failed transition |
| RepeatedCheckpointConflicts | rate > 0.2/s for 10 m |
| ExcessiveBudgetUncertainty | uncertain budget events > 5 % of turns over 30 m |
| HighRetryExhaustion | exhaustions > 10 in 15 m |
| UnresolvedToolReceipts | any `interrupted` receipt older than 1 h |
| WorkerHeartbeatLoss | heartbeat age > 60 s for 5 m |
| QueueProcessingStalled | waiting > 0 and no job completion for 10 m |

These are operational starting points, **not** empirically validated SLOs.
