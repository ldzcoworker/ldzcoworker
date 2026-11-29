# P29-3 — Implementation Report

**Sign-off:** `P29-3 RELIABILITY SIGN-OFF: CONDITIONAL` (see §12).
**Roadmap mapping:** P29-3 = budgets, retry, long-running (`07-implementation-roadmap.md:131`);
provider registry/fallback remain P29-5.

## 1. Audit

See `p29-3-reliability-amendment.md` §1. Key evidence: in-memory limits
(`agent-loop.ts:16-22,92-119,182-197`), existing retry policy
(`apps/worker/src/runtime/retry-policy.ts`), recovery (`recovery.service.ts:559+`),
fencing (`runtime-manager.ts` fence port), receipts/leases unchanged.

## 2. Implemented

### Durable budgets (`apps/worker/src/runtime/execution-budget.ts`, model)

- One `ExecutionBudget` doc per task; tenant-scoped; limits only tightened.
- Atomic exclusive lease with capacity CAS across eight dimensions
  (turns, providerCalls, input/output/total tokens, costMicros, toolCalls).
- Settlement with actual usage or conservative reservation on unknown usage
  (`uncertain=true`); stale generation cannot settle/release; expired lease is
  `LEASE_UNCERTAIN` and is never silently stolen.
- Exhaustion reasons: `MAX_TURNS_EXCEEDED`, `MAX_PROVIDER_CALLS_EXCEEDED`,
  `TOKEN_BUDGET_EXCEEDED`, `COST_BUDGET_EXCEEDED`, `MAX_TOOL_CALLS_EXCEEDED`;
  `EXECUTION_DEADLINE_EXCEEDED` reserved for the runtime deadline path.

### Retry taxonomy and deadline-aware retry

- `classifyRetryDecision`: retry / rate_limited / permanent / ownership_lost /
  approval_required / budget_exhausted / uncertain / cancelled. Unknown → uncertain.
- `withRetryDeadline`: absolute deadline, AbortSignal, Retry-After, jitter, bounded
  attempts; stops before sleeping past the deadline.

### Checkpoints (`apps/worker/src/runtime/checkpoint.ts`, model)

- Fenced, versioned cursor document; ownership check against current task generation;
  CAS on `(generation, version)`; stale generation rejected; takeover resets version.
- Stores references/cursors only (no prompts, arguments, outputs, secrets).
- Org-scoped load/save and `markCheckpointRestored`.

## 3. Files created

- `packages/database/src/models/execution-budget.model.ts`
- `packages/database/src/models/runtime-checkpoint.model.ts`
- `apps/worker/src/runtime/execution-budget.ts`
- `apps/worker/src/runtime/checkpoint.ts`
- `apps/worker/src/runtime/retry-classification.test.ts`
- `apps/worker/src/__integration__/p29-3-primitives.integration.test.ts`
- Docs: amendment, crash-window matrix, this report.

**Modified:** `packages/database/src/index.ts` (exports), `apps/worker/src/runtime/retry-policy.ts`
(additive taxonomy/deadline helpers).

No existing model, receipt, approval, fencing, queue or runtime semantics were changed.

## 4. Tests and evidence

Worker unit: **26** (16 existing + 10 retry taxonomy/deadline).
New integration (real MongoDB): **9**, covering:
- 8 concurrent lease acquisitions → exactly 1 succeeds, 7 `LEASE_HELD`;
- settlement charges actual usage and frees the lease;
- capacity rejection after consumption;
- `ensureBudget` cannot raise limits;
- unknown usage charges the reservation and sets `uncertain`;
- stale generation cannot settle and cannot acquire;
- release only for the matching lease;
- checkpoint version CAS, stale-generation rejection, generation-takeover reset,
  cross-organization isolation;
- checkpoint document contains no prompt/tool payload.

## 5. Baseline comparison

P29-2 final: static 7/7 · unit 462 · integration 177 (api 165 + worker 12) · E2E 9.
P29-3 (primitive scope): unit **472** (api 158, shared 88, runtime 151, web 49,
worker 26) · worker integration **21** (12 + 9); API integration unchanged.
Full-suite verification is recorded in the final message.

## 6. Invariants preserved

Receipt state transitions, approval consumption, side-effect leases, execution
generation fencing, uncertain-outcome handling, and the recovery state machine were not
modified. New services only read/verify the current generation.

## 7. Crash-window status

Matrix in `p29-3-crash-window-matrix.md`. Windows 1, 3, 7, 9, 10 are covered by existing
fencing/recovery plus the new CAS primitives; windows 2, 5, 6 and 8 lack automatic
budget/checkpoint reconciliation because the primitives are not yet wired into execution.

## 8. Remaining work / blockers (why CONDITIONAL)

1. **No execution integration:** `AgentLoop`/`RuntimeManager` do not call the budget
   service, so current runs still use in-memory limits only.
2. **No checkpoint writes during execution:** checkpoints are not created per committed
   step and recovery does not load them → resume-from-checkpoint is inactive.
3. **No lease reconciliation in recovery:** expired leases remain `LEASE_UNCERTAIN` and
   require manual/operator settlement.
4. **No runtime cancellation/abort propagation changes:** existing timeout/cancel paths
   are unchanged.
5. **No Prometheus metrics** for budget/retry/checkpoint (catalog extension not done).
6. **No E2E coverage** for budget exhaustion (not user-visible yet).

These are correctness-critical for the acceptance criteria, so COMPLETE cannot be claimed.

## 9. Migration / rollback

Additive collections; no migration required. Rollback = ignore/delete
`executionbudgets`/`runtimecheckpoints`; retry additions are backward compatible.

## 10. Sign-off

`P29-3 RELIABILITY SIGN-OFF: CONDITIONAL` — durable CAS primitives and retry taxonomy are
implemented and tested; execution/recovery integration, budget/checkpoint enforcement and
observability remain outstanding.
