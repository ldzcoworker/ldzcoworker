# P29-5.2B — Fallback Crash Matrix (DESIGN ONLY, NOT IMPLEMENTED)

**Status: no code shipped.** The tree is at the verified P29-5.2A baseline (unit 548 · integration 312 ·
E2E 9 · static 7/7). Fallback dispatch, durable attempt provenance and the F1–F12 suites are **not**
implemented; this document is the crash-window analysis required before any dispatch code may land.

Why it stopped here: the durable provenance design and its crash windows must be settled *before* the
first fallback dispatch is written, and the remaining session capacity was not sufficient to implement,
test and regress both. Per the increment's own stop condition, an incomplete but safe increment was
chosen over unverified fallback logic.

---

## 1. Provenance store decision (must be settled first)

The per-attempt record needs `organizationId, taskId, sessionId, executionGeneration, providerType,
modelId, attemptOrdinal, attemptId, dispatchState, outcome, errorClass, usage?, createdAt`.

Audit of existing durable structures:

| Candidate | Verdict |
|---|---|
| `AgentExecutionStep` | one row per *logical step*, not per physical attempt; a fallback attempt inside one step would have to overload a step row — rejected |
| `TaskEvent` | append-only event log, already used for runtime events, but it is a *timeline*, not a queryable attempt ledger with state transitions (intent → dispatched → settled) |
| `RuntimeCheckpoint` | single authoritative cursor document; adding per-attempt history would bloat it — rejected |
| `ExecutionBudget` | accounting only; holds reservation/lease, not attempt identity — rejected |
| **New `ProviderAttempt` collection** | justified: bounded, indexed `(organizationId, taskId, createdAt)`, unique `attemptId`, retention via TTL index (e.g. 30 days) |

**Design:** one document per physical dispatch, created *before* the request with
`dispatchState: 'intent'`, flipped to `'dispatched'` immediately prior to the request and to
`'settled'`/`'failed'`/`'uncertain'` after settlement. `attemptId` is a deterministic UUID per
(executionGeneration, turn, attemptOrdinal) used as the idempotency key for state transitions
(CAS on `dispatchState`). No credentials, no prompts, no response bodies.

## 2. Crash windows

Legend — **Evidence:** authoritative durable facts. **Dispatch?:** whether a remote request may have
happened. **Replay?:** whether an automatic retry/fallback is safe without operator input.

| # | Window | Authoritative evidence | Dispatch? | Budget | Automatic replay | Cross-candidate advance | Operator |
|---|---|---|---|---|---|---|---|
| C1 | before intent persisted | no attempt row; budget lease state only | no | nothing reserved | safe (full re-plan) | yes | no |
| C2 | after intent, before dispatch | attempt row `intent` | no (but cannot be proven) | reservation held | **no** — treated as ambiguous | no | yes (reconcile or expire lease) |
| C3 | during remote request | attempt row `dispatched` | **yes** | reservation held | no | no | yes |
| C4 | after response, before settlement | `dispatched` + task lease | yes | reservation held, usage unknown | no | no | yes |
| C5 | after settlement, before provenance completion | attempt row still `dispatched`; budget settled (actual or conservative) | yes | settled, `uncertain` if ambiguous | no | no (next turn may proceed normally) | only if uncertain |
| C6 | after primary failure, before fallback selection | attempt row `failed`; budget settled | yes (that attempt) | charged | **yes** — failure is durable and classified | yes, if gates pass | no |
| C7 | after selection, before fallback dispatch | selection event only (not authoritative) | no for the candidate | candidate reservation not created | yes — re-decide from durable state | yes | no |
| C8 | during fallback dispatch | candidate attempt row `dispatched` | **yes** | candidate reservation held | no | no | yes |
| C9 | after fallback success, before checkpoint commit | attempt row `settled`; no checkpoint | yes | settled with actual usage | no blind replay | no | no (retry would double-bill; the existing checkpoint rules decide) |
| C10 | ownership takeover during any of the above | stale row + generation mismatch | up to the takeover instant | stale worker's settlement is rejected by the fence | stale worker must never dispatch | new owner re-reads durable state | if ambiguous |

**Rule applied in every "no" row:** an attempt whose dispatch state is `intent`/`dispatched` and whose
outcome is not recorded is *ambiguous*, not failed. Recovery must not select another candidate for it;
it must either wait for the lease to expire and settle conservatively, or require reconciliation. This is
the same conservative posture as the existing uncertain-receipt rule.

## 3. Recovery behaviour

B.2c refines C1 for the single-provider execution order. C1a has no reservation or attempt and can resume only with a covered, consistent scope. C1b has a committed reservation before acknowledged intent. An expired exact reservation receives a conservative receipt and an operator hold. C2–C5 retain the boundaries above. At C5, accounting alone cannot establish an outcome or advance the cursor. A settled single-provider success before checkpoint activation is the single-provider analogue of C9. C6–C8 and the fallback version of C9 remain design cases. [Single-provider decisions and authority](./p29-5-2b-2c-implementation-report.md)

* Recovery reconstructs the pinned EmployeeVersion (P29-4.2 pinning + P29-5.2A v2 policy) — a new agent
  revision must not change a recovered session's chain.
* The chain is **not** reset to primary: the last durable attempt row determines the next eligible target,
  and an ambiguous attempt blocks advancement.
* A completed, durable assistant turn may be adopted only through the existing checkpoint authority
  (`lastCommittedStep`/cursor), never by replaying a provider request.
* Budget is never refunded; a crashed attempt's reservation is reconciled conservatively exactly like a
  crashed turn today (`reconcileExpiredBudgetLease`).

## 4. Required tests before dispatch may ship

C1–C10 must each have a deterministic state-injection test, plus at least one **real SIGKILL** test for C3
(kill during primary dispatch) and C8 (kill during fallback dispatch) using the P29-3g.6 crash seam.
Concurrency (takeover, cancel-during-selection) must use barrier primitives, not sleeps.

## 5. Unchanged invariants

Adapters `maxRetries: 0`; BullMQ `attempts: 1`; one retry owner (`AgentLoop`); per-attempt durable
reserve/settle; generation fencing on dispatch and settlement; absolute deadline across the whole chain;
organization-scoped credentials only; ≤3 candidates and `maxAttemptsPerTarget × eligibleTargets` total
dispatches; fallback disabled ⇒ byte-identical current behaviour.

---

## Evidence levels (P29-5.2B.1)

| Window | Designed | Implemented | Unit-tested | Integration-tested | Real-process crash |
|---|---|---|---|---|---|
| C1 | yes | yes (absent-row path) | n/a | **yes** | no |
| C2 | yes | yes (`intent`) | **yes** (decision) | **yes** | no |
| C3 | yes | yes (`dispatched`→`uncertain`) | **yes** (no replay) | **yes** | **no — no dispatch boundary exists yet** |
| C4 | yes | yes (`uncertain`, `outcome: unknown`) | **yes** | **yes** | no |
| C5 | yes | yes (idempotent `settled`) | n/a | **yes** | no |
| C6–C10 | yes | **no** | no | no | no |

C1–C5 are proven by deterministic state injection only. No SIGKILL boundary exists until provider dispatch
is wired, so **C3 process-level coverage is an explicit gap**, not a completed item.

## B.3b evidence amendment

The original design and B.1 evidence tables above are historical. B.2c subsequently exercised six native single-provider process terminations. B.3b adds these deterministic multi-provider boundaries with standalone MongoDB, the API recovery inspector and a replacement worker.

| Window | Persisted boundary | Required observation |
|---|---|---|
| C6 | Primary finalized with metered retryable rejection | Sweep preserves the first row. Replacement sends ordinal 2 using the pinned chain. |
| C7 | Next target proposed, before resolution completes or budget is reserved | Reconstruct from stored facts. The old proposal confers no send rights. |
| C8 | Candidate POST received, ledger dispatched, lease open | Exact expired lease settled conservatively. Recovery holds the task and every later provider remains idle. Independently test an actual receipt with outcome still missing. |
| C9 | Candidate success finalized, before message and checkpoint authority | Recovery holds for reconciliation. Neither worker replays success. |
| C10 | Old worker parked while generation 2 uses the remaining ordinals | Original attempt identities survive. Stale writes are refused and the fourth identity receives no request. |

Real termination in the multi-provider path, particularly after receipt of the second provider's POST, remains the B.3c sign-off. See [dispatch evidence](p29-5-2b-3b-integration-test-evidence.md).
