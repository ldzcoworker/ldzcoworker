# P29-3g.6 — Final Verification Report

**Baseline verified:** unit 524 · integration 260 (api 191 + worker 69) · E2E 9 · static 7/7.

## 1. Audit findings

**Lease expiry vs handler lifetime.** A handler promise can outlive both the side-effect lease
(`executionLockedUntil = maxDuration + 5 s`, `executor.ts`) and, for >15 min handlers, the budget lease
(`ttlMs ?? 15 min`, `execution-budget.ts:186`). Audit conclusion:

* **Same logical invocation** (same organization + task + **session** + tool@version + args hash — the
  receipt idempotency key): after the handler times out, the receipt is durable `failed` + `uncertain`;
  a replay returns `NON_IDEMPOTENT_RETRY_BLOCKED` and the handler is not invoked again. **Proven**
  (lease-expiry test).
* **Cross-session** (a new attempt gets a new session → different receipt key): the receipt block does
  **not** apply. The safety net there is recovery-level: while a receipt is `running`/`interrupted`,
  `evaluateCheckpointResume` returns `UNRESOLVED_RECEIPT`, recovery fails the task with
  `RECOVERY_RECONCILIATION_REQUIRED` and never auto-resumes (proven by process test C3 in P29-3g.5).
  A *human* explicit retry can re-execute a non-idempotent tool in a new session — this is an accepted,
  documented operator decision, not an automatic replay.
* **Late completion** cannot overwrite authority: the executor already returned; the receipt write is
  CAS'd on `status:'running'`; no code path consumes the late value.
* The lease is a *recovery-skipping hint*, not a mutex for arbitrary different invocations.

No new correctness defect was found; no code change was required for the lease path (P29-3g.5 already
keeps the lease while the handler may run).

**Other audit items:** budget/deadline/checkpoint invariants re-verified (all suites green); crash
hooks are test-only and env-gated; fixtures refuse non-integration databases.

## 2. Real process-crash evidence (C2, C4-strict, C5)

Test-only crash seams (`apps/worker/src/runtime/crash-hooks.ts`, inert unless `NODE_ENV=test` **and**
`CRASH_HOOKS=1`; no HTTP endpoint, no task-input path):
`checkpoint-commit` (ordinal-gated, before the checkpoint write) and
`checkpoint-before-activation` (inside `commitCheckpoint`, after the candidate write, via an optional
`beforeActivation` parameter that production never passes).

| Scenario | Kill point | Observed |
|---|---|---|
| C2 | after durable settlement, before checkpoint (commit ordinal 1) | `consumed` = 11 in / 3 out / 1 provider call persisted; **no** checkpoint doc and no pointer; recovery fails the task (`Execution interrupted`), **no resume**, provider requested exactly once (no duplicate dispatch) |
| C4-strict | after the completed non-idempotent receipt, before its checkpoint (ordinal 2) | side effect **1**; receipt `completed`; the LLM-step checkpoint is authoritative; `evaluateCheckpointResume` adoptable; recovery re-queues the task. Resume-completion through a fresh worker is proven by `p29-3g-3-recovery` and the P29-3g.4 queue pipeline |
| C5 | candidate written, before activation CAS | candidate exists (v1) but `Task.activeCheckpoint` absent → `loadAuthoritativeCheckpoint` = NONE; a stale generation cannot activate it; recovery fails safely; conservative prune removes the candidate (terminal task) |

## 3. Recovery convergence

Re-verified with the P29-3g.5 suite (7 tests): crash after `running→failed`, after `failed→pending`,
queued-before-publication, after publication before marker clear, two concurrent sweepers, deadline
expiry during continuation, unadoptable checkpoint, full cycle. Convergence is idempotent; the marker
clear is the unique claim; publication precedes the clear. Queue delivery is not exactly-once — safety
comes from the deterministic job id plus task claim/generation fencing.

## 4. Benchmarks

See `p29-3g-6-performance-benchmarks.md`: budget acquire p50 2.20 ms / p95 3.37 ms / p99 3.81 ms
(n=100); settle p50 3.13 / p95 4.79 / p99 6.77 ms (n=100); claim p50 1.89 / p95 4.78 / p99 8.42 ms
(n=30); checkpoint commit+activation p50 4.70 / p95 7.20 / p99 11.85 ms (n=30); recovery sweep
50 tasks in 700.9 ms (71.3 tasks/s); contention 40 claims / 20 tasks → 20 winners in 25.7 ms
(1558 claims/s). Node v26.12.1, MongoDB 8.0.3, i5-8250U ×8, 15.9 GB, Windows 11, local standalone.

## 5. Alert validation

Levels distinguished:
* **Syntax validated** — `alerts.yml` parsed structurally; every rule has `alert`, `expr`, `for`, `labels`, `annotations`.
* **Metric existence validated** — every `ai_coworker_*` metric referenced by an expression is defined in `apps/api` or `apps/worker` metrics modules (checked by name; histogram `_bucket/_count/_sum` suffixes allowed).
* **Synthetic rule evaluated** — NOT EXECUTED (no Prometheus/`promtool` in the environment).
* **Staging fired / production validated** — NOT EXECUTED.

Thresholds remain initial operational defaults, not SLOs. See the staging checklist.

## 6. Security

Crash hooks: environment-only (`NODE_ENV=test` + `CRASH_HOOKS=1`), no endpoint, not reachable from task
input/approvals/tools; the child fixture exits(2) unless the database name contains `integration`;
tests kill only PIDs they spawned; benchmark tenants are freshly created per test; checkpoint cleanup is
tenant-scoped and never deletes the authoritative document; metrics use bounded label sets only.

## 7. Exact files changed (this increment)

**Created:** `apps/worker/src/runtime/crash-hooks.ts`,
`apps/api/src/__integration__/p29-3g-6-process-crash.integration.test.ts`,
`apps/worker/src/__integration__/p29-3g-6-lease-and-bench.integration.test.ts`,
`apps/api/src/__integration__/p29-3g-6-benchmark.integration.test.ts`, four P29-3g.6 docs.
**Modified:** `packages/database/src/execution/checkpoints.ts` (optional `beforeActivation` seam),
`apps/worker/src/runtime/checkpoint-port.ts` (ordinal/activation barriers),
`apps/worker/src/__integration__/fixtures/crash-worker.ts` (DB-name guard),
`docs/phase-2.9/p29-3-final-reliability-signoff.md`, roadmap, backlog, runbook.

## 8. Regression

Final counts: static **7/7** · unit **524** · integration **268** (api **197** + worker **71**) · E2E **9**.
No test deleted, skipped or weakened.

## 9. Remaining risks

**P0:** none known.
**P1:** cross-session non-idempotent retry requires an explicit human decision (documented above);
C4's post-resume completion is proven by real-manager/queue tests rather than a second process kill;
Prometheus rules are not evaluated against a live/synthetic Prometheus; staging is not validated.
**P2:** non-cooperative handlers cannot be force-terminated; clock skew; conservative provider billing
bounds; alert thresholds are defaults.

## 10. Sign-off

`P29-3g.6 VERIFICATION SIGN-OFF: COMPLETE`
`P29-3 CODE RELIABILITY SIGN-OFF: COMPLETE`
`P29-3 STAGING READINESS: NOT VALIDATED`

Staging is a separate release gate: the project is **not** production-validated until the checklist in
`p29-3g-6-staging-validation.md` has actually been executed on a staging environment.
