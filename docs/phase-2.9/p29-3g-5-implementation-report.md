# P29-3g.5 — Implementation Report

**Baseline:** unit 524 · integration 249 (api 180 + worker 69) · E2E 9 · static 7/7.
**Final:** unit **524** · integration **260** (api **191** + worker 69) · E2E **9** · static **7/7**.

## 1. Production fixes

| Fix | File(s) | Effect |
|---|---|---|
| Recovery convergence (INV-09) | `apps/api/src/services/recovery.service.ts` (`advanceResumeChain`, `sweepResumeContinuation`, cycle wiring) | a crash between `running→failed→pending→queued` no longer strands a task; the chain is re-entrant, idempotent and converges on the next sweep; expired deadlines or unadoptable checkpoints abandon the resume permanently with a recorded reason |
| Side-effect lease safety | `packages/agent-runtime/src/tools/executor.ts` (`keepLeaseForUncertainHandler`) | the lease is no longer released while a non-cooperative handler may still be running; it expires by TTL and recovery/receipt uncertainty blocks conflicting work |
| Orphan checkpoint cleanup | `packages/database/src/execution/checkpoints.ts` (`pruneOrphanCheckpointCandidates`), `recovery.service.ts` (`sweepOrphanCheckpoints`) | removes only non-authoritative candidates of terminal tasks past retention; never authoritative, never a running task, tenant-scoped CAS delete |
| Observability | `runtime-manager.ts` (`runtime.checkpoint.committed/conflict`), `agent-loop.ts` (`runtime.tool.uncertain`), `apps/worker/src/observability/metrics.ts` (2 counters), `apps/api/src/observability/metrics.ts` (4 metrics) | checkpoint conflicts, uncertain tool outcomes, recovery decisions, convergence latency, lease reconciliation and pruning are now measurable with bounded labels |
| Alerting/dashboard | `infrastructure/observability/alerts.yml`, `grafana-dashboard.json` | reliability alert group + five panels (validated JSON) |

No schema migration beyond the P29-3g.4 `Task.deadlineAt`. No retry/approval/receipt state-machine
change. No new queue mechanism (the deterministic job id + existing producer are reused).

## 2. Evidence

* Process-level: C1 (provider kill), C3/C4 (non-idempotent tool kill, side effect exactly once),
  C7 (SIGTERM), C8 (takeover) — `p29-3g-5-process-crash.integration.test.ts` (4 tests).
* Convergence: 7 tests (`recovery-convergence`).
* Budget/checkpoint/deadline/approval/tenant invariants: 258 tests across the P29-3/P29-3g suites,
  all green.
* Non-cooperative handler late completion: covered by C3 (real process) and the executor unit tests
  (`outcomeUncertain`, uncertain receipt, no release, conservative settlement).
* Full regression run recorded in the final sign-off document.

## 3. Performance observations

Not benchmarked formally in this increment (no reproducible measurement harness was added): the
integration suite timings are reported as coarse observations only (API suite ~90 s for 191 tests,
worker suite ~25 s for 69 tests, process-crash suite ~32 s for 4 process kills). **Bounded
budget-CAS/checkpoint/claim benchmarks remain outstanding** — a P1 gap, not presented as capacity
guidance.

## 4. Files changed

**Created:** `apps/worker/src/__integration__/fixtures/crash-worker.ts` (compiled fixture),
`apps/api/src/__integration__/p29-3g-5-process-crash.integration.test.ts`,
`apps/api/src/__integration__/recovery-convergence.integration.test.ts`, five P29-3g.5 docs.
**Modified:** `apps/api/src/services/recovery.service.ts`, `packages/database/src/execution/checkpoints.ts`,
`packages/database/src/index.ts`, `apps/api/src/observability/metrics.ts`,
`apps/worker/src/observability/metrics.ts`, `apps/worker/src/runtime/host.ts`,
`packages/agent-runtime/src/core/runtime-manager.ts`, `packages/agent-runtime/src/core/agent-loop.ts`,
`packages/agent-runtime/src/core/runtime-events.ts`, `packages/agent-runtime/src/tools/executor.ts`,
`infrastructure/observability/{alerts.yml,grafana-dashboard.json}`, roadmap/backlog/ADR/runbook.

## 5. Migration / rollback

Additive metrics and one behaviour change (lease retention on uncertain handler completion; recovery
continuation sweep). Rollback = revert the version: older code ignores the new metrics and the
`recoveryResumeCheckpoint` marker; tasks left in `failed`/`pending` with the marker require the
documented explicit retry. No data migration, no destructive schema change, no queue change.
