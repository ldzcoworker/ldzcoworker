# P29-5.2B.2 — Dispatch Wiring Design (NOT IMPLEMENTED)

**Status: design only. No production code changed.** Baseline re-verified: unit **558**
(95 + 212 + 49 + 44 + 158), API integration 224, worker integration 99, E2E 9, static 7/7. The
single-provider dispatch path is deliberately **not** wired, so the hot path cannot be left partially
enabled.

## 1. Integration contract (resolved)

1. **Turn identity is durable, not a loop counter.** `runProviderTurn` already receives `turnNumber`,
   which derives from `stepsUsed` restored by the durable checkpoint on recovery. Therefore
   `logicalTurnId = `${sessionId}:${turnNumber}`` is stable across a worker restart for the *same*
   logical turn. This is the correct anchor — not `withRetryDeadline`'s local `attempt` counter.
2. **Ordinal per physical dispatch.** `attemptOrdinal` = 1 + (highest durable ordinal recorded for that
   `(task, session, generation, logicalTurnId)`), read from the ledger *before* the first dispatch of the
   turn. A retry of a **persistence write** reuses the same ordinal (deterministic `attemptId`), while a
   genuinely new HTTP dispatch increments it.
3. **Crash stability.** Because the ordinal comes from the ledger (not memory), a crash between attempts
   does not renumber anything. Re-reading yields the same next ordinal.
4. **New dispatch, new identity.** Incrementing the ordinal yields a different `attemptId`
   (`sha256(org|task|session|generation|turn|ordinal)`), so two physical requests can never share provenance.
5. **Budget linkage.** `reserveTurn`'s `leaseId` (already derived from `sessionId:turnNumber`) is passed to
   `beginAttempt({ budgetReservationId })`; the ledger copies it for reconciliation only — budget remains the
   accounting authority.
6. **Generation authority.** `executionGeneration` in the ledger is provenance, **not** proof of ownership.
   Before dispatch the loop must query authoritative task ownership (the manager's existing fence/ownership
   port) and abort if it no longer owns the generation.
7. **Durable commit.** A provider response is committed only through the existing path (message append →
   `onStep` → checkpoint). The ledger never commits a response.
8. **Crash between budget and ledger.** `intent` rows without dispatch resolve conservatively:
   `await_lease` → `mark_uncertain`. The reservation is never silently released.
9. **Ledger write failure.** Fail closed: no dispatch. No fallback to an unledgered path.

## 2. Required ordering (per physical attempt)

```
verify ownership + generation                  (authoritative task read)
check cancellation + durable deadline
reserve budget (existing primitives)           → leaseId
beginAttempt(intent, leaseId, ordinal)
revalidate ownership + deadline + cancellation  (the residual check-then-send window)
markDispatched                                  (CAS intent→dispatched)
dispatch exactly one HTTP request
settle budget (existing protocol)               (actual or conservative)
settleAttempt | markUncertainAttempt            (from settlement evidence)
```

Ordering rationale: the ledger's `intent` must exist **before** the request can possibly happen; the
`dispatched` CAS immediately before the request is the durability boundary that makes an attempt
"may have happened" after a crash.

## 3. Why it is not wired in this increment

Two blockers, both structural rather than exploratory:

1. **Retry-loop re-entry semantics.** `withRetryDeadline` restarts its local attempt counter at 1 after a
   crash. Wiring the ordinal from the ledger means the loop must, on re-entry, (a) read the highest ordinal
   for the turn, (b) continue only if every prior attempt is `settled` with a retryable outcome, and
   (c) block when any prior attempt is `intent`/`dispatched`/`uncertain`. That changes the retry contract in
   §8 of the increment ("a confirmed retryable failure must remain retryable, an ambiguous one must not"),
   and it needs its own tests (retry-after-settled-retryable vs block-on-ambiguous).
2. **Ownership probe plumbing.** The loop currently has no authoritative task-ownership port; the manager
   checks ownership at settlement time. A pre-dispatch probe must be added to the loop's ports and supplied
   by the manager, with a deterministic takeover test.

Both are implementable, but wiring them without the accompanying test matrix would enable a hot path whose
failure modes are unverified. Per the increment's stop condition, the path was left disabled.

## 4. Test plan for the wiring increment (ready to execute)

* Unit: ordinal selection from ledger state; turn identity stability; retry-after-settled-retryable allowed;
  block on `intent`/`dispatched`/`uncertain`.
* Integration (fake HTTP provider, real MongoDB): normal success; retryable failure → retry with ordinal 2;
  permanent failure; timeout/ambiguous; cancellation before and during; deadline before dispatch; budget
  exhaustion; L1–L8 ledger-failure matrix; concurrent transitions; takeover; cross-tenant; v1 and v2 pinned
  versions.
* C1–C5 with the real path (state injection), plus **one real SIGKILL at C3** using the P29-3g.6 harness:
  fake provider observes the request → kill → parent inspects ledger (`dispatched`), budget (reservation
  held), generation → run recovery → assert no replay, no duplicate provider request, conservative charge.

## 5. Residual race (must be documented in code)

The ownership check and the HTTP request are not atomic. Between `markDispatched` and the remote receiving
the request, ownership can be lost; the request may still complete remotely. The ledger records the attempt,
settlement is fenced, and the stale worker cannot commit — but it can have *dispatched*. Exactly-once remote
dispatch is never claimed.

---

## Implementation status (P29-5.2B.2R)

**Shipped:** the authoritative **pre-dispatch ownership probe**.

* `AgentLoopConfig.verifyOwnership?: () => Promise<boolean>` — called inside `runProviderTurn` after
  `checkCancelled()`/`checkTimeout()` and **before** `reserveTurn()`.
* On `false` the loop throws `ExecutionFenceLostError`, which the loop converts into a `failed` outcome:
  no budget reservation, no ledger intent, **no provider request**.
* `RuntimeManager` supplies it as `() => this.ownsExecution(taskId, organizationId, generation)` — the
  existing fence authority, not a second one.
* Verified: new unit test (probe false ⇒ 1 probe, 0 provider calls, failed outcome) and the full worker
  integration suite (**99 passed**) proves the positive path still dispatches and completes.

**NOT shipped (unchanged from the previous increment):** ledger wiring into the hot path, durable retry
re-entry from attempt history, L1–L8, C1–C5 on the production path, and the real SIGKILL C3 test. The
`ProviderAttempt` primitives remain unwired, so no attempt is persisted for real executions yet.
