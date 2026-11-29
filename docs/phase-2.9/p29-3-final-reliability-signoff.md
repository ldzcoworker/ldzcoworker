# P29-3 — Final Reliability Sign-off

**Increment closed:** P29-3g.5 (observability, process-level fault injection, reliability closure).
**Baseline at start:** unit 524 · integration 249 · E2E 9 · static 7/7.
**Final regression (P29-3g.6):** static **7/7** · unit **524** · integration **268** (api **197** +
worker **71**) · E2E **9**. No test deleted, skipped or weakened.

## 1. What P29-3 delivered

| Increment | Delivered |
|---|---|
| P29-3 | Budget/retry/checkpoint primitives, crash-window matrix |
| P29-3g.1 | Durable budget in the real AgentLoop; fenced Mongo adapter; per-attempt accounting |
| P29-3g.2 | Authoritative checkpoint commit (Task pointer CAS), monotonic versions, resume validation |
| P29-3g.3 | Recovery decisions, checkpoint adoption, expired-lease reconciliation |
| P29-3g.4 | Durable absolute deadlines, cancellation reasons, one retry layer, per-attempt provider accounting |
| P29-3g.5 | Recovery convergence, side-effect lease safety, orphan checkpoint cleanup, process-level crash tests, complete metrics/alerts/dashboard |

## 2. Invariant status (evidence)

| Invariant | Status |
|---|---|
| INV-01 single execution owner | verified (fenced ports + process test C8) |
| INV-02 durable budget | verified (adoption never resets consumed; C1/C8) |
| INV-03 provider attempt accounting | verified (host `maxRetries: 0`; 2 dispatches → 2 consumed) |
| INV-04 checkpoint authority | verified (pointer CAS; 15 checkpoint tests) |
| INV-05 receipt authority | verified (unresolved receipt blocks resume; process test C3) |
| INV-06 approval safety | verified (pending preserved; grants generation-bound) |
| INV-07 deadline persistence | verified (set-if-absent; recovery never extends; C1) |
| INV-08 cancellation uncertainty | verified (abort ⇒ uncertain charge/receipt) |
| INV-09 recovery convergence | **defect found and fixed in P29-3g.5** (7 convergence tests) |
| INV-10 tenant isolation | verified across budget/checkpoint/deadline/recovery suites |
| INV-11 observability isolation | verified (wrapped handlers + logger-failure test) |
| INV-12 standalone MongoDB | verified (single-document CAS only) |

## 3. Process-level verification performed

Executed real-process kill/restart tests against real MongoDB/Redis/BullMQ and a local fake provider:
C1 (kill during provider request), C3/C4 (kill during a non-cooperative non-idempotent tool; side
effect exactly once; uncertain receipt blocks replay), C7 (graceful SIGTERM: no user cancellation, no
fabricated completion, dispatch still accounted), C8 (ownership takeover: stale owner commits nothing).
C6 convergence is covered by state-injection tests at each transition boundary (7 cases).

## 4. Remaining operational limitations

**P0 (correctness / unsafe duplication):** none known. No evidence of duplicate side effects,
budget reset, deadline extension, approval bypass or stale-worker commit was found or produced.

**P1 (significant operational gaps):**
1. C2, C4-strict and C5 were **not** reproduced as real process kills (sub-millisecond two-write
   windows without an injectable barrier). They are covered by deterministic state injection and by
   the single-document CAS construction; a fault-injection hook is needed for true process coverage.
2. No bounded performance benchmark (budget CAS, checkpoint commit, claim concurrency, metrics
   overhead) was executed in this increment; only coarse suite timings exist.
3. A SIGKILL during a provider call blocks recovery until the lease TTL (provider timeout + 60 s);
   operations must expect this delay (documented in the runbook).
4. Uncertain non-idempotent tool outcomes still require operator reconciliation (no automated
   reconciliation; deliberately).
5. Orphan checkpoint pruning is driven by the recovery cycle with a 7-day default retention; no
   operator CLI was added.

**P2 (bounded limitations / improvements):**
1. Non-cooperative handlers cannot be force-terminated; process isolation is the only true fix.
2. Clock skew can stop work early/late (never reset the deadline).
3. Adapter/provider caps remain conservative, not strict billing guarantees.
4. Dashboard panels and alert thresholds are initial defaults, not validated SLOs.
5. Staging/TrueNAS validation (Redis/BullMQ restart, rolling deploy, clock sync, scrape config) is
   still required before production readiness is claimed.

## 5. P29-3g.6 closure (2026-11-23)

The three P29-3g.5 conditions are closed:

1. **C2, C4-strict and C5 were reproduced as real process SIGKILL crashes** through test-only,
   environment-gated seams (`checkpoint-commit` ordinal barrier and `beforeActivation`) — see
   `p29-3g-6-process-crash-evidence.md`.
2. **Bounded benchmarks were executed** for budget reservation/settlement, task claim, checkpoint
   commit+activation, recovery sweep and concurrent claim contention — see
   `p29-3g-6-performance-benchmarks.md`.
3. **Prometheus rules were validated** at syntax and metric-existence level. Synthetic/staging
   evaluation was **not** executed (no Prometheus/`promtool` available, no staging access).

Lease-expiry safety was additionally proven: after the side-effect lease expires, a replay of the same
logical invocation is refused by the receipt state machine (`NON_IDEMPOTENT_RETRY_BLOCKED`), a late
handler completion cannot overwrite the authoritative receipt or budget, and cross-session replay is
blocked by recovery's `UNRESOLVED_RECEIPT` refusal (documented operator decision required).

## 6. Sign-off

```
P29-3g.6 VERIFICATION SIGN-OFF: COMPLETE
P29-3 CODE RELIABILITY SIGN-OFF: COMPLETE
P29-3 STAGING READINESS: NOT VALIDATED
```

Code-level verification is complete: every mandatory code gate passes. Staging remains an open release
gate — the project must **not** be described as production-validated until the checklist in
`p29-3g-6-staging-validation.md` has actually been executed. Historical (superseded):

```
P29-3g.5 RELIABILITY SIGN-OFF: CONDITIONAL   (superseded by 3g.6)
P29-3 OVERALL SIGN-OFF: CONDITIONAL          (superseded by the 3g.6 code sign-off)
```

**Why the earlier CONDITIONAL:** the required process-level matrix is only partially executed as
real process kills (C1, C3/C4, C7, C8 executed; C2, C4-strict, C5 covered only by deterministic state
injection), and the bounded performance checks required by §12 were not run. No correctness defect is
known, and every executed production-path test passes; the conditions are verification coverage and
staging validation, not observed failures.

**Path to COMPLETE:** (1) add a test-only fault-injection hook (or an OS-level kill harness) and
reproduce C2/C4-strict/C5 as real crashes; (2) add the bounded performance benchmark suite; (3) run the
staging validation checklist (Redis/Mongo restart, worker SIGKILL/SIGTERM under load, clock skew,
rolling deploy, rollback); (4) confirm dashboards/alerts against real traffic.
