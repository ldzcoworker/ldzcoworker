# P29-5.2B.1 — ProviderAttempt Ledger Design

## 1. Authority split (non-negotiable)

| Concern | Authority |
|---|---|
| Consumption, reservations, settlement | **`ExecutionBudget`** (unchanged) |
| Which provider/model was attempted, in which state, with what outcome | **`ProviderAttempt`** (new) |

The ledger never decides how much budget was consumed, and the budget never records provider identity.
Neither collection is authoritative for the other; the reconciliation functions read budget state and
write ledger state, never the reverse.

## 2. Document contract (as implemented)

`attemptId, organizationId, taskId, sessionId, executionGeneration, logicalTurnId, attemptOrdinal,
providerType, modelId, dispatchState, outcome?, budgetReservationId?, usage?, errorCode?, createdAt,
dispatchedAt?, settledAt?, expiresAt?`

* No credentials, prompts, request/response bodies. `errorCode` is a sanitized ≤80-char classification.
* `usage` is a copy of what the budget protocol established; it is not independently authoritative.

## 3. Identity

`attemptId = sha256(orgId|taskId|sessionId|generation|logicalTurnId|attemptOrdinal).slice(0,48)`.

* Deterministic → retrying the same persistence operation targets the same document (idempotent).
* A new physical dispatch has a new ordinal → a new id. No randomness, no secret material.
* A unique compound index `(organizationId, taskId, sessionId, executionGeneration, logicalTurnId,
  attemptOrdinal)` enforces the same identity at the database level; `attemptId` is additionally unique.

## 4. State machine

```
intent ──► dispatched ──► settled
  │            │
  └────────────┴──────► uncertain ──► settled   (only with authoritative budget evidence)
```

* `intent` = preparation recorded (this does **not** prove the provider was contacted).
* `dispatched` = the runtime crossed the pre-dispatch durability boundary. Still **not** proof of receipt
  by the provider.
* `settled` = accounting and outcome durably resolved per the budget protocol. Terminal, never rewritten.
* `uncertain` = the request or its outcome cannot be established. Never becomes `success` without evidence,
  and can never return to `dispatched` (no replay).

Every transition is a CAS on `(attemptId, organizationId, executionGeneration, dispatchState)`; a stale
generation is rejected, and a concurrent loser receives `STATE_CHANGED`.

## 5. Recovery decisions (pure)

`decideUnresolvedAttempt(state, age, leaseTtl, budgetSettled, budgetUncertain)` returns only
`none | await_lease | mark_uncertain | reconcile_settled | reconcile_required`. **It can never return
"retry"**: a possibly-dispatched attempt is never replayed from ledger state alone.

## 6. Retention

`expiresAt` is armed **only** when an attempt becomes terminal (`settled`) and is set to
`now + 30 days`; `uncertain` and unresolved rows are never armed, so the TTL index cannot delete them.
`isRetentionEligible` encodes the rule, and the TTL index uses a partial filter so unset fields are excluded.
TTL is housekeeping, never correctness.

## 7. Integration boundary (this increment)

The ledger is **not** wired into dispatch. The primitives (`beginAttempt`, `markDispatched`,
`settleAttempt`, `markUncertainAttempt`, `transitionAttempt`, `listUnresolvedAttempts`,
`listAttemptsForTask`) are exported for P29-5.2B.2. The single-provider execution path, retry policy,
adapter settings and BullMQ attempts are unchanged, so no runtime behaviour changed.

## 8. Required order for wiring (next increment)

1. budget reserve → 2. `beginAttempt(intent + reservationId)` → 3. revalidate ownership/deadline →
4. `markDispatched` → 5. single HTTP dispatch → 6. settle budget → 7. `settleAttempt` (or
`markUncertainAttempt` when usage is unknown). A failure at step 2 must not dispatch; a failure at step 7
must not re-charge (reconcile from budget evidence).
