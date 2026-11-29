# P29-5.2B.3c — C6/C7 Crash Evidence

## Test Infrastructure

- **Child fixture:** `apps/worker/test/fixtures/multi-provider-crash-child.mjs` (extended with C6/C7 barriers)
- **Parent test:** `apps/worker/test/multi-provider-c6-c7-crash.test.mjs`
- **Execution composition:** `createFallbackProviderProtocol()` → `createWorkerRuntime(protocol).executeTask()`
- **Execution entry point:** Direct RuntimeManager execution (NOT BullMQ job consumption)
- **Three provider endpoints:** DeepSeek (primary), Qwen (candidate 1), OpenAI (candidate 2)

## C6-A: Primary Finalized Before Fallback Selection

**Barrier:** After `settleAttempt` call #1 (primary outcome finalized), before fallback selection.

| Dimension | Expected | Observed |
|---|---|---|
| Primary POSTs | 1 | 1 |
| Candidate POSTs before kill | 0 | 0 |
| Primary state | settled, retryable_failure | ✅ |
| Primary receipt | actual | ✅ |
| Checkpoint | none | ✅ |

**Recovery:** Replacement worker continues at ordinal 2 with Qwen fallback. Task completes successfully. 2 receipts, checkpoint committed.

## C6-B: Primary Receipt Without Durable Outcome

**Barrier:** After `budgetPort.settle` call #1 (primary accounting settled), before `settleAttempt` (outcome persistence).

| Dimension | Expected | Observed |
|---|---|---|
| Primary POSTs | 1 | 1 |
| Candidate POSTs | 0 | 0 |
| Primary state | dispatched (not settled) | ✅ |
| Primary outcome | none | ✅ |
| Recovery disposition | blocked | ✅ |

**Recovery:** No unauthorized fallback. Zero candidate POSTs. Task failed with operator hold. Primary receipt preserved as actual.

## C7-A: Candidate Proposed Before Reservation

**Barrier:** Before `budgetPort.reserve` call #2 (candidate reservation).

| Dimension | Expected | Observed |
|---|---|---|
| Primary POSTs | 1 | 1 |
| Candidate POSTs | 0 | 0 |
| Attempt rows | 1 (primary only) | ✅ |
| Phantom attempt | none | ✅ |

**Recovery:** No phantom candidate attempt. Replacement continues at ordinal 2 and completes successfully.

## C7-B: Orphan Reservation Safety

**Barrier:** After `budgetPort.reserve` call #2 succeeds, before `beginAttempt` (candidate intent).

| Dimension | Expected | Observed |
|---|---|---|
| Primary POSTs | 1 | 1 |
| Candidate POSTs | 0 | 0 |
| Attempt rows | 1 (primary only) | ✅ |
| Active lease | orphan candidate lease | ✅ |
| Recovery disposition | blocked | ✅ |
| Orphan receipt | conservative | ✅ |
| Total charged | 2 provider calls | ✅ |

**Recovery:** Orphan lease reconciled with conservative settlement. No duplicate accounting. No fabricated attempt. Concurrent and repeated recovery converge.

## C7-C: Unresolved Intent Safety

**Barrier:** After `beginAttempt` call #2 (candidate intent written), before `markDispatched`.

| Dimension | Expected | Observed |
|---|---|---|
| Primary POSTs | 1 | 1 |
| Candidate POSTs | 0 | 0 |
| Attempt rows | 2 (primary + candidate intent) | ✅ |
| Candidate state | intent | ✅ |
| Recovery disposition | blocked | ✅ |

**Recovery:** Candidate intent preserved. No unauthorized replay. No fabricated outcome. Operator hold.

## C7-D: Ambiguous Dispatch Safety

**Barrier:** HTTP response held by independent server after dispatch CAS succeeded.

| Dimension | Expected | Observed |
|---|---|---|
| Primary POSTs | 1 | 1 |
| Candidate POSTs | 1 (received, response held) | 1 |
| Third-provider POSTs | 0 | 0 |
| Candidate state | dispatched | ✅ |
| Candidate outcome | none | ✅ |
| Recovery disposition | blocked | ✅ |
| Fallback receipt | conservative | ✅ |

**Recovery:** Original attempt and reservation identities preserved. Conservative settlement for unresolved dispatch. No fabricated outcome. No new checkpoint.

## Stability Evidence

All 6 cases run 3 times independently with fresh task/session identities:

| Run | Tests | Pass | Fail |
|---|---|---|---|
| 1 | 6 | 6 | 0 |
| 2 | 6 | 6 | 0 |
| 3 | 6 | 6 | 0 |

## Targeted Regression

| Suite | Tests | Result |
|---|---|---|
| C6/C7 crash | 6 | ✅ 6/6 |
| C8 control + crash | 2 | ✅ 2/2 |
| B.2c native crash | 6 | ✅ 6/6 |
| GA1–GA8 | 8 | ✅ 8/8 |
| **Total** | **22** | **22/22** |
