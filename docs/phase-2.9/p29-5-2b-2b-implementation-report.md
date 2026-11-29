# P29-5.2B.2b — Implementation Report

**Status: production dispatch wiring NOT implemented.** Two of the increment's prerequisites were resolved
with evidence (budget identity, test-count reconciliation); the hot-path wiring, L1–L8 and the crash tests
were not written. Production execution is unchanged, so the tree remains verified and no partially enabled
hot path exists.

## 1. Test-count reconciliation (resolved)

The reported "559" and "562" were both correct; the *narrative* was wrong, not the counts.

| Step | Runtime unit | Total unit | Change |
|---|---|---|---|
| after P29-5.1 | 212 | 541 | provider registry / model catalog (+15) |
| after P29-5.2B.2R (ownership probe) | **213** | **559** | +1 ownership probe test |
| after P29-5.2B.2a (decision engine) | **230** | **562** | +17 decision tests |

Actual executed counts per package (just run): shared **95**, agent-runtime **230**, web **49**, worker
**44**, api **158** → **562**. B.2a's phrase "195→230" was a typo that skipped the intermediate steps
(195 is the pre-P29-4 count); the per-file test counts confirm it: `durable-attempt-decision.test.ts` = 17,
`agent-loop.ownership.test.ts` = 1, `provider-registry.test.ts` = 6, `model-catalog.service.test.ts` = 9.
**No test was removed, renamed or filtered.**

## 2. Budget reservation identity (resolved — no change needed)

`newLeaseId` (`packages/agent-runtime/src/core/budget.ts:251-255`) is:

```
`${kind}:${logical}[:40]:${randomUUID().slice(0,13)}`
```

so every physical attempt already receives a **unique lease id**, and settlement CASes on
`activeLease.leaseId` (`apps/worker/src/runtime/execution-budget.ts:269,292`). Consequences:

* multiple physical attempts within one logical turn can reserve and settle **independently**;
* a retry cannot overwrite the previous attempt's usage (different lease id);
* recovery cannot reset consumption (settlement is additive on `consumed`);
* the earlier design note "leaseId = sessionId:turnNumber" was **incorrect** — that string is only the
  *logical* part; the nonce makes it per-attempt.

Ledger mapping: `ProviderAttempt.budgetReservationId = reservation.leaseId` (the actual id), and
`verifiedBudgetSettlement` is derived from the budget authority for *that* lease, not for the turn. A crash
between reserve and `beginAttempt` therefore leaves an orphan lease that expires by TTL and is reconciled
conservatively — exactly the C1/C2 contract. **No budget subsystem change and no new schema field is needed.**

## 3. What remains (B.2b work not done)

1. Mongo-backed `AttemptLedgerPort` in the worker (`apps/worker/src/runtime/attempt-ledger.ts`) wrapping the
   existing `beginAttempt/transitionAttempt/listAttemptsForTask` primitives, scoped by
   org/task/session/generation, with structural error mapping (never leaking documents).
2. Invoke the engine inside `runProviderTurn` before `reserveTurn`; map `BLOCK_AMBIGUOUS`/`STOP_*` to the
   existing failure/cancel outcomes (fence loss must stay `ExecutionFenceLostError`, never a retryable
   provider failure).
3. Guard activation: ledger capability required ⇒ fail closed (no silent unledgered dispatch).
4. L1–L8 + the cross-cutting tests (suite-visible failure injection, real MongoDB, fake HTTP provider).
5. Defer C1–C5 production-path crash tests and the real SIGKILL to **B.2c** per the increment.

## 4. Why it stopped here

The remaining work is a single coupled unit: the ledger port, the in-loop gating (which must sit inside the
existing fence-loss error handling, not outside it), and the eight failure tests. Capacity in this session
allowed the two prerequisite investigations to be completed with evidence but not that coupled unit, and
shipping the port without the gating tests would enable a hot path whose failure behaviour is unverified —
explicitly forbidden by the increment.

## 5. Verification status

Unchanged and green: unit **562**, API integration **224**, worker integration **99**, E2E **9**,
typecheck/lint/build 7/7. No production code changed in this increment.

## 6. Sign-off

```
P29-5.2B.2b PRODUCTION LEDGER WIRING: BLOCKED
DURABLE RETRY RE-ENTRY: BLOCKED          (engine complete, not consulted by execution)
PER-ATTEMPT BUDGET ACCOUNTING: VERIFIED  (unique per-attempt leaseId; no change required)
L1–L8 PRODUCTION-PATH TESTS: BLOCKED
C1–C5 CRASH TESTS: DEFERRED TO B.2c
C3 REAL SIGKILL: DEFERRED TO B.2c
PRV-03 FALLBACK: NOT IMPLEMENTED
P29-5.3 CIRCUIT BREAKER: NOT STARTED
```
