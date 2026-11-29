# P29-3g.6 — Staging Validation

**Status: NOT EXECUTED.** No staging environment was available or authorised in this session. This
document is an executable checklist; it is not a claim of staging success. The project must not be
described as production-validated until these checks have actually run.

## 1. Configuration audit (static, from the repository)

| Item | Finding |
|---|---|
| Deployment assets | `infrastructure/observability/{prometheus.yml,alerts.yml,grafana-dashboard.json}` only; no container/compose/Kubernetes manifests are committed. TrueNAS/container deployment configuration lives outside the repository and was not inspected. |
| API scrape | `prometheus.yml` targets the API `/metrics` (token or loopback). |
| Worker scrape | Worker metrics on `WORKER_METRICS_HOST:WORKER_METRICS_PORT` (default `127.0.0.1:9464`), one target per worker. |
| Health | API `/health/live`, `/health/ready`; worker liveness/readiness on the observability port. |
| Clock | `Task.deadlineAt` is absolute wall clock; all hosts must use NTP/chrony. |
| Migration | Additive only (`Task.deadlineAt`, `Task.activeCheckpoint`, `ExecutionBudget.lastReconciled`); no migration script needed. |
| Rollback | Revert the release; older code ignores the new fields. Tasks in `failed`/`pending` with `metadata.recoveryResumeCheckpoint` require an explicit retry after rollback. |

## 2. Checklist (execute in staging, in order)

1. **Dependencies** — start MongoDB and Redis; confirm API `/health/ready` = 200 and worker readiness
   reflects both dependencies.
2. **Clock** — `chronyc tracking` (or `timedatectl`) on every node; skew < 1 s.
3. **Mongo restart** — restart MongoDB; confirm workers reconnect, readiness recovers, no task stuck in
   `running` without a lease.
4. **Redis restart / BullMQ** — restart Redis; confirm jobs resume, no duplicate task execution (check
   `Task.executionGeneration` and receipts), and that `QueueProcessingStalled` clears.
5. **Graceful shutdown** — send SIGTERM to one worker during a long provider call: task must stay
   `running`, dispatch accounted, and recovery resume it.
6. **Forced termination** — SIGKILL a worker during a provider call: lease remains, recovery reconciles
   it after TTL, no duplicate provider dispatch.
7. **Recovery worker availability** — confirm the API recovery scheduler runs every cycle, emits
   `ai_coworker_recovery_decisions_total`, and converges a crashed task (checkpoint adoption).
8. **Prometheus** — both targets `UP`; verify the new metrics appear with bounded label sets.
9. **Alert rules** — `promtool check rules` on `alerts.yml`; then force one condition (e.g. stop a
   worker) and confirm `WorkerHeartbeatLoss`/`QueueProcessingStalled` fire, then resolve.
10. **Grafana** — import `grafana-dashboard.json`; every panel returns data; no `NaN`/`No data` on the
    task/recovery rows.
11. **Tenant isolation spot-check** — with two organizations, confirm operations views and budget/
    checkpoint documents are scoped; a cross-tenant request is rejected.
12. **Rollback rehearsal** — deploy the previous build on one worker; confirm the mixed-version window
    is safe (old worker does not write checkpoints, new fields ignored) and queued tasks drain.
13. **Migration compatibility** — start the new version against a database written by the previous one;
    confirm no index errors and that legacy tasks acquire `deadlineAt` on their next claim.

## 3. Evidence to capture

For each step: timestamp, node, command, observed status, alert state, and any task/budget ids
(never credentials). Attach Prometheus query results for the new metrics.

## 4. Known pre-conditions for a meaningful run

* A staging MongoDB/Redis pair dedicated to the test (never production).
* At least two worker processes to exercise takeover and multi-worker scrape.
* A fake provider reachable from the staging workers (do not use paid APIs).
* The same release artifacts that will be promoted.
