# P29-5.2B.2b.1 — Mongo-backed AttemptLedgerPort: Implementation Report

## 1. Files changed

| File | Change |
|---|---|
| `apps/worker/src/runtime/attempt-ledger.ts` | **NEW** — production adapter implementing `AttemptLedgerPort` against the `ProviderAttempt` primitives, plus `AttemptLedgerError` (typed) and `assertScope` |
| `apps/worker/src/__integration__/p29-5-2b-2b-1-attempt-ledger.integration.test.ts` | **NEW** — 12 integration tests (real MongoDB) |

No other file changed. The adapter is **not** injected anywhere: `RuntimeManager`, `AgentLoop`,
`withRetryDeadline`, provider dispatch, retry behaviour, checkpoint recovery and fallback are untouched.

## 2. Interface implementation

| Port method | Database operation | Predicates |
|---|---|---|
| `history(scope)` | `ProviderAttempt.find({org, task, session, generation, logicalTurnId}).sort({attemptOrdinal:1}).limit(50)` | full scope filter |
| `beginAttempt(input)` | `findOne({attemptId})` scope check, then `create({...intent, budgetReservationId})` | deterministic id; duplicate-key (`11000`) returns the existing state |
| `markDispatched` | `loadScoped` then `transitionAttempt(to:'dispatched')` | CAS on `(attemptId, org, generation, dispatchState:'intent')` |
| `settleAttempt` | `loadScoped` then `transitionAttempt(to:'settled', outcome, usage)` | CAS on `dispatchState:'dispatched'` |
| `markUncertainAttempt` | `loadScoped` then `transitionAttempt(to:'uncertain', outcome:'unknown')` | CAS on `intent|dispatched` |
| `reconcileFromBudget` | `loadScoped` + `getBudget(task, org)` read-only | never writes budget; returns `BUDGET_UNRESOLVED` unless the attempt is already terminal |

Scope validation happens **before** any query: 24-hex ObjectIds, non-negative integer generation, and
`logicalTurnId` must equal `${sessionId}:<positiveInt>` — so a caller cannot write into another session's
turn even by forging the turn string.

Generation is treated as a fence, not as ownership: a document matching identity but not generation raises
`GENERATION_MISMATCH`; the adapter never asserts current Task ownership (that remains the manager's probe).

## 3. Error mapping

`AttemptLedgerError` codes: `INVALID_SCOPE`, `TURN_SCOPE_MISMATCH`, `SCOPE_MISMATCH`, `NOT_FOUND`,
`ILLEGAL_TRANSITION`, `STATE_CHANGED`, `GENERATION_MISMATCH`, `STORAGE_ERROR`. Driver/database failures are
mapped to `STORAGE_ERROR`; no raw driver text is surfaced. Transition results are mapped to
`{ ok, reason?, state? }` with reasons restricted to the known set.

## 4. Budget linkage and reconciliation

`budgetReservationId` is the **actual** `reservation.leaseId` supplied by the caller (unique per physical
attempt because `newLeaseId` appends a random nonce). It is never reconstructed from `sessionId:turnNumber`.
Verified: two attempts in one turn persist distinct reservation ids.

`reconcileFromBudget` deliberately cannot prove a *past* lease settled: the budget document retains only the
active lease. Therefore it returns `{ok:false, reason:'BUDGET_UNRESOLVED'}` while the attempt's own lease is
still held, and when there is no lease evidence at all. Terminal attempts return idempotently without writing
budget state. Nothing is fabricated.

## 5. Test evidence (12 integration tests, real MongoDB)

1 intent persisted with provider/model/reservation · 2 ordered history · 3 duplicate begin idempotent ·
4 concurrent begin → one winner · 5 intent→dispatched · 6 dispatched→settled · 7 dispatched→uncertain ·
8 illegal transition rejected (`ILLEGAL_TRANSITION`) · 9 stale generation rejected
(`GENERATION_MISMATCH`, state unchanged) · 10 cross-organization isolation (empty history; mutations
rejected) · 11 cross-task rejected (`SCOPE_MISMATCH`) · 12 wrong-session rejected
(`TURN_SCOPE_MISMATCH`) · 13 distinct reservation ids per attempt · 14 database failure → typed
`STORAGE_ERROR`, no row created · 15 unresolved attempt visible · 16 settled attempt terminal, outcome
unchanged · 17 no sensitive payload persisted · 18 reconciliation unresolved without evidence (and no budget
mutation) · plus deterministic `attemptId` per ordinal.

Two assertions were corrected during development rather than the adapter being weakened: a generation
mismatch now reports `GENERATION_MISMATCH` (distinct from scope violations), and the wrong-session case is
expected to fail at scope validation (`TURN_SCOPE_MISMATCH`) because the turn string must belong to the
session.

## 6. Regression

| Gate | Result |
|---|---|
| typecheck / lint / build | 7/7 each |
| unit | **562** (shared 95 · runtime 230 · web 49 · worker 44 · api 158) |
| API integration | **224** |
| worker integration | **111** (99 → 111) |
| E2E | **9** |

Integration packages were run one at a time (no shared-infrastructure overlap). No test deleted, weakened or
skipped.

## 7. Known limitations

1. The adapter is **inactive**: nothing constructs it in production. No attempt is persisted for real runs yet.
2. `reconcileFromBudget` cannot verify historical leases; it is intentionally conservative and will keep
   returning `BUDGET_UNRESOLVED` until the budget authority exposes per-lease settlement evidence (or the
   attempt is terminal).
3. `history` is capped at 50 entries per turn, which is above the configured physical-attempt ceiling but
   worth revisiting if the ceiling ever changes.
4. No crash tests (C1–C5) or SIGKILL in this increment — deferred to B.2c.

## 8. Remaining work for B.2b.2 (in-loop wiring)

Construct the adapter in `RuntimeManager` with the real org/task/session/generation scope; gate
`runProviderTurn` before `reserveTurn` with `decideDurableAttempt`; pass the actual `reservation.leaseId`
into `beginAttempt`; map `STOP_FENCE_LOST` to the existing `ExecutionFenceLostError` path (never a retryable
provider failure); fail closed when the ledger port is unavailable; then L1–L8.

## 9. Sign-off

```
P29-5.2B.2b.1 MONGO LEDGER ADAPTER: COMPLETE
ADAPTER INTEGRATION TESTS: COMPLETE
PRODUCTION DISPATCH BEHAVIOR: UNCHANGED
P29-5.2B.2b.2 IN-LOOP WIRING: NOT STARTED
L1–L8 PRODUCTION TESTS: NOT STARTED
C3 REAL SIGKILL: NOT IMPLEMENTED
PRV-03 FALLBACK: NOT IMPLEMENTED
```
