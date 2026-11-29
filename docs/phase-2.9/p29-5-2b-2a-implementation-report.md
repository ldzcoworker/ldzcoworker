# P29-5.2B.2a — Implementation Report

## Changed files

| File | Change |
|---|---|
| `packages/agent-runtime/src/core/durable-attempt-decision.ts` | NEW — pure decision engine + inert ledger port types |
| `packages/agent-runtime/src/core/durable-attempt-decision.test.ts` | NEW — 17 deterministic unit tests |
| `packages/agent-runtime/src/core/agent-loop.ts` | `attemptLedger?: AttemptLedgerPort` added to `AgentLoopConfig` (declared, never invoked) |
| `packages/agent-runtime/src/index.ts` | exports |

No runtime behaviour changed: `reserveTurn`, `callProvider`, `settleTurn`, `withRetryDeadline`, the retry
sequence, budget accounting, checkpoint recovery and the ownership probe are untouched. Fallback remains
inert; no schema change; no migration.

## Decision function

`decideDurableAttempt(input: DurableAttemptDecisionInput): DurableAttemptDecision`

Inputs: ordered durable history for one logical turn (`attemptOrdinal`, `dispatchState`, `outcome` — all
persistable fields), per-turn physical ceiling, ownership validity, deadline, cancellation, verified budget
settlement, side-effect started/uncertain.

Outputs: `START_FIRST`, `CONTINUE_RETRY`, `BLOCK_AMBIGUOUS`, `STOP_PERMANENT`, `STOP_EXHAUSTED`,
`STOP_ALREADY_SUCCEEDED`, `STOP_FENCE_LOST`, `STOP_UNSAFE`, `STOP_INCONSISTENT`.

Helpers: `deriveLogicalTurnId(sessionId, turnNumber)` and `nextOrdinalFromHistory(history)` (eligibility
input only — it never authorises a dispatch).

## Decision table (evaluation order)

| # | Condition | Decision |
|---|---|---|
| 1 | cancelled | `STOP_UNSAFE(CANCELLED)` |
| 2 | deadline expired | `STOP_UNSAFE(DEADLINE_EXPIRED)` |
| 3 | ownership invalid | `STOP_FENCE_LOST(OWNERSHIP_LOST)` — never a provider failure |
| 4 | duplicate/gap ordinal, unknown state, settled without outcome, attempt after terminal | `STOP_INCONSISTENT` |
| 5 | any `intent` / `dispatched` / `uncertain` | `BLOCK_AMBIGUOUS` (with the blocking ordinal + state) |
| 6 | last settled `success` | `STOP_ALREADY_SUCCEEDED` (checkpoint authority resolves) |
| 7 | last settled `permanent_failure` / `cancelled` | `STOP_PERMANENT` |
| 8 | side effect started / uncertain | `STOP_UNSAFE` |
| 9 | `history.length >= ceiling` | `STOP_EXHAUSTED` (durable count, not process-local) |
| 10 | empty history | `START_FIRST` |
| 11 | last settled `retryable_failure` and settlement verified | `CONTINUE_RETRY` with next ordinal |
| 12 | last settled `retryable_failure`, settlement unverified | `STOP_UNSAFE(SETTLEMENT_UNVERIFIED)` |
| 13 | anything else | `STOP_INCONSISTENT(UNSUPPORTED_HISTORY_SHAPE)` |

## Tests (17, all passing)

empty history · one settled retryable · multiple settled retryable · ceiling reached · intent blocks ·
dispatched blocks · uncertain blocks · settled permanent · settled success blocks redispatch · ownership
loss · cancellation · deadline · side effect started/uncertain · missing settlement evidence · duplicate
ordinal · ordinal gap + settled-without-outcome + attempt-after-terminal · stable logical turn identity
across recovery and no cross-turn/cross-session collision · next ordinal from durable history ·
persistence retry does not create a new dispatch · purity (frozen input, deterministic output).

## Regression

| Gate | Result |
|---|---|
| typecheck / lint / build | 7/7 each |
| unit | **562** (shared 95 · runtime **230** · web 49 · worker 44 · api 158) |
| API integration | **224** |
| worker integration | **99** |
| E2E | **9** |

## Remaining B.2b work

1. Supply `AttemptLedgerPort` from the worker (Mongo-backed, scoped by org/task/session/generation).
2. Invoke the engine inside `runProviderTurn` before `reserveTurn`, and use its decision to gate each
   physical attempt; block on `BLOCK_AMBIGUOUS`, stop on the `STOP_*` family.
3. Resolve budget reservation identity per physical attempt (`leaseId` currently derives from
   `sessionId:turnNumber`; the wiring must prove independent reserve/settle per attempt).
4. L1–L8 and C1–C5 on the production path, then the real SIGKILL at `markDispatched`.

The decision engine is not yet consulted by execution, so no attempt is persisted for real runs.
