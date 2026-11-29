# AI Coworker — Operations Runbook (P29-2)

Scope: operating the API, workers and Agent Runtime safely. This runbook is
**read-only by default**. Do not modify task status, execution generations,
approval state or tool receipts directly in MongoDB.

## 1. Entry points

| Probe | Purpose |
|---|---|
| `GET /health/live` (API, worker) | Process alive; no dependency checks |
| `GET /health/ready` (API) | MongoDB + Redis + realtime security subscriber |
| `GET /health/ready` (worker observability port) | MongoDB + Redis + worker ready |
| `GET /metrics` (API, worker) | Prometheus; token or loopback-only |
| `GET /api/v1/organizations/:orgId/operations/*` | Admin-only operational views |

Worker observability listens on `WORKER_METRICS_HOST:WORKER_METRICS_PORT`
(default `127.0.0.1:9464`). Scrape every worker separately.

## 2. Identify a stuck task

1. `GET .../operations/tasks/:taskId/timeline` — status is authoritative; timeline
   entries are observed records.
2. Distinguish states:
   - **queued**: no `task.started` event, queue `waiting` > 0. Check workers and Redis.
   - **running**: `task.started` present, no terminal event. Check the worker heartbeat
     (`operations/workers`) and agent-step timestamps; a stale worker is a dead worker.
   - **uncertain**: an `interrupted`/`uncertain` tool receipt exists. The side effect
     may have happened. Reconciliation is required; never force a retry.
3. Check `ai_coworker_worker_heartbeat_age_seconds` and the queue depth panel.

## 3. Failed tool receipt

- `GET .../tasks/:taskId/receipts` shows status, error code, uncertainty and generation
  (no arguments or output previews).
- `interrupted` + `uncertain=true` means the runtime could not prove the external
  outcome. Use the reconciliation flow (operator decision) — do not edit receipts.
- A fencing conflict is logged/metric'd when the worker no longer owns the generation.
  It means another worker or a restart took ownership; this is expected after recovery.

## 4. Dead worker

- Heartbeat age > `WORKER_HEARTBEAT_STALE_MS` (default 30 s) or `alive=false` in
  `/operations/workers`.
- Confirm the process exists, then restart it. Recovery will reclaim interrupted
  executions according to the existing recovery policy.
- Never delete heartbeat or generation fields manually to "free" a task.

## 5. Fencing conflicts

- `ai_coworker_execution_fencing_events_total` rising means duplicate execution
  attempts or stale ownership.
- Verify only one worker is processing the task and that the queue is not duplicated.
- Do not reset `executionGeneration` or edit `executionOwner`/lease fields.

## 6. Redis / MongoDB outage

- **Redis**: readiness 503; auth/security limiters fail closed (503
  `LIMITER_UNAVAILABLE`); WS upgrades rejected; queue jobs stop. Restore Redis; do not
  disable rate limiting to "work around" the outage in production.
- **MongoDB**: readiness 503; API errors; worker execution cannot persist state.
  Do not mark tasks complete/failed by hand. After recovery, inspect uncertain receipts.
- Liveness stays 200 during transient dependency outages; do not restart-loop healthy
  processes because readiness is down.

## 7. Missing realtime events

1. Confirm the WebSocket is connected (`ai_coworker_ws_connections_active`).
2. Reconnect the client: it replays from `after` cursor using durable events.
3. Check `ai_coworker_ws_upgrade_failures_total` by reason and the API logs
   (`realtime` module).
4. If the security subscriber is disconnected, API readiness is 503; restore Redis.

## 8. Security events

- Rate-limit spikes: inspect `ai_coworker_rate_limit_rejections_total{policy}` and audit
  logs (`GET /organizations/:orgId/audit`, admin only).
- Revocations are local-first and distributed via Redis; a missed Pub/Sub event is
  closed by revalidation within `WS_SESSION_REVALIDATE_MS` (default 60 s).

## 9. What must not be changed manually

- `executionGeneration`, execution ownership/lease fields.
- Task status transitions by hand.
- Approval grant consumption/state.
- Receipt status, `uncertain`, or reconciliation fields.
- Refresh-session documents.

## 10. Initial alert thresholds

Documented defaults (tune per deployment): queue waiting > 50 for 10 m, task failure
ratio > 20 % for 10 m, provider failure ratio > 20 % for 10 m, heartbeat age > 30 s,
rate-limit rejections > 5/s for 5 m. See `infrastructure/observability/alerts.yml`.

## P29-3g.5 — reliability operations

**Recovery convergence.** A resumed task walks `running → failed → pending → queued`. If the recovery
process dies mid-chain, the durable marker `metadata.recoveryResumeCheckpoint` keeps the task
recognisable and the next cycle's continuation sweep finishes it. Do **not** clear that marker by hand
unless you intend to abandon the resume. Abandoned resumes (expired deadline, unadoptable checkpoint)
are terminal and recorded in `TaskEvent` with `decision`/`phase`.

**Stuck budgets.** A task killed during a provider call keeps its budget lease until TTL
(provider timeout + 60 s). Recovery skips a live lease and reconciles it conservatively once expired
(charged + `uncertain`). Never delete an `ExecutionBudget` document to "unstick" a task.

**Uncertain tool outcomes.** `interrupted`/`uncertain` receipts must be reconciled by a human. Inspect
`GET .../operations/receipts` (uncertain) and the `UnresolvedToolReceipts` alert; requeue only after
reconciliation.

**Orphan checkpoint candidates.** The recovery cycle prunes non-authoritative candidates of terminal
tasks after 7 days (`checkpointRetentionMs`). Authoritative checkpoints are never deleted. If you must
clean up manually, delete only documents whose `_id` is not named by `Task.activeCheckpoint`, and only
for terminal tasks.

**Alerts to watch:** `RecoveryBacklogGrowing`, `RepeatedCheckpointConflicts`, `UnresolvedToolReceipts`,
`QueueProcessingStalled`, `WorkerHeartbeatLoss`, `HighRetryExhaustion`, `ExcessiveBudgetUncertainty`.
Thresholds are initial defaults.

**Do not:** reset `executionGeneration`, edit `deadlineAt` (use the fenced `extendTaskDeadline`
primitive), delete receipts, or force-cancel tasks with uncertain side effects.
