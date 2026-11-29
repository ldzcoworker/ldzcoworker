# P29-5.2B.1 — Crash Test Evidence

## Method

* **Unit** (`apps/worker/src/runtime/provider-attempts.test.ts`, 10 tests): identity determinism, transition
  table (legal + illegal + unknown state), conservative decision (no replay), retention eligibility.
* **Integration** (`apps/worker/src/__integration__/p29-5-2b-1-provider-attempts.integration.test.ts`,
  11 tests, real MongoDB): unique identity, idempotent begin, concurrent CAS, stale generation, tenant
  isolation, unresolved query, retention arming, duplicate-key enforcement and **C1–C5 state injection**.
* **Process level:** **NOT EXECUTED.** The ledger is not wired into dispatch, so there is no C3 boundary a
  SIGKILL could cross that would produce an attempt row. This is an explicit coverage gap, not a claim.

## C1–C5 results

| Window | Reproduced as | Ledger state | Budget state | Dispatch may have occurred | Replay allowed | Observed |
|---|---|---|---|---|---|---|
| C1 | no attempt row + an independent lease | absent | lease `lease-c1` held, `consumed.providerCalls = 0` | no | yes (nothing to replay) | PASS |
| C2 | `beginAttempt` only | `intent`, `budgetReservationId` recorded, `expiresAt` unset | untouched (ledger never writes budget) | not proven | no | PASS — decision `await_lease`, never "failed" |
| C3 | `beginAttempt` + `markDispatched` | `dispatched` → `uncertain` (`WORKER_LOST`) | untouched | **yes** | no | PASS — `uncertain → dispatched` is illegal |
| C4 | dispatched, no budget settlement | `uncertain`, `outcome: 'unknown'`, no `usage` | untouched | yes | no | PASS — no false success |
| C5 | budget settled, ledger update retried | `settled` once; second attempt `ILLEGAL_TRANSITION`; one row | authoritative; not double-charged | yes | no | PASS — idempotent reconciliation |

## What is NOT proven

* No **real SIGKILL** test: the C3 boundary does not exist until dispatch is wired (P29-5.2B.2). The C1–C5
  evidence above is deterministic **state injection**, which is explicitly weaker than a process kill.
* No production dispatch path is protected by the ledger yet. Do not read this as runtime fallback safety.
* C6–C10 remain designed-only.
