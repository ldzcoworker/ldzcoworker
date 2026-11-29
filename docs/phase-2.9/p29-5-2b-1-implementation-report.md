# P29-5.2B.1 — Implementation Report

Scope: the durable `ProviderAttempt` ledger, its state machine, recovery primitives and the C1–C5 crash
windows. **Provider dispatch wiring and fallback are not implemented** and the runtime behaviour is
unchanged.

## 1. What was delivered

| Layer | Artefact |
|---|---|
| Model | `packages/database/src/models/provider-attempt.model.ts` — one document per physical dispatch; unique `attemptId`; unique `(org, task, session, generation, turn, ordinal)`; history index `(org, task, createdAt)`; recovery index `(org, dispatchState, createdAt)`; partial TTL on `expiresAt` only |
| Module | `packages/database/src/agents/provider-attempts.ts` — `deriveAttemptId`, `canTransition`, `beginAttempt` (idempotent, duplicate-key safe), `transitionAttempt` (generation-bound CAS), `markDispatched` / `settleAttempt` / `markUncertainAttempt`, `decideUnresolvedAttempt` (pure, never replays), `listUnresolvedAttempts`, `listAttemptsForTask`, `isRetentionEligible`, `ATTEMPT_RETENTION_MS` |
| Tests | 10 unit (`apps/worker/src/runtime/provider-attempts.test.ts`), 11 integration (`apps/worker/src/__integration__/p29-5-2b-1-provider-attempts.integration.test.ts`) |
| Docs | this report, `p29-5-2b-1-ledger-design.md`, `p29-5-2b-1-crash-test-evidence.md` |

Nothing in `AgentLoop`, `RuntimeManager`, the provider adapters, the budget protocol, BullMQ options or the
recovery service was modified. The ledger is an isolated, fully tested primitive.

## 2. Authority and safety properties

* **Accounting authority unchanged**: `ExecutionBudget` still owns reservations/consumption; the ledger
  never writes budget state (verified: C1/C2 leave the budget document untouched).
* **Provenance authority**: per-attempt provider/model/state/outcome, with no credentials, prompts or bodies.
* **Fencing**: every transition CASes on `executionGeneration`; a stale generation gets
  `GENERATION_MISMATCH` and the stored state does not change.
* **Concurrency**: two simultaneous `markDispatched` calls produce exactly one `ok` and one `STATE_CHANGED`.
* **No replay**: `uncertain → dispatched` is illegal, and `decideUnresolvedAttempt` has no replay outcome.
* **Retention**: `expiresAt` is armed only on `settled`; unresolved/uncertain rows are never TTL-eligible.
* **Tenant isolation**: every read/transition filters `organizationId`; a foreign tenant sees no rows and
  `NOT_FOUND` on transition.

## 3. Regression

| Gate | Result |
|---|---|
| `pnpm typecheck` / `-r lint` / `build` | 7/7 each |
| `pnpm test` | **558** (worker 34 → **44**) |
| API integration | **224** |
| Worker integration | **99** (88 → 99) |
| `pnpm e2e` | **9** |

Integration suites were run per package (no shared-infrastructure overlap). No test deleted, weakened or
skipped. One transient `security-channel` child-process timeout observed in an earlier session was not
reproduced here; the full API suite passed 224/224.

## 4. What is explicitly NOT done (blockers for 5.2B.2)

1. **No production dispatch wiring** — the ledger is not written by the runtime, so no real attempt is
   protected yet. This is deliberate: the persistence ordering (reserve → intent → revalidate → dispatched →
   dispatch → settle → settleAttempt) must be implemented and tested as one unit.
2. **No process-level C3 test** — a SIGKILL cannot produce an attempt row until dispatch is wired, so the
   C1–C5 coverage is deterministic **state injection**, not a process kill.
3. **No fallback target iteration, no chain advancement, no F1–F12.**
4. **Recovery service untouched** — primitives are exported for the next increment; no sweeper consumes
   them yet, so unresolved attempts are currently observable only through the module API.

## 5. Risks

* Until wiring lands, an operator cannot see provider provenance for real executions.
* The `intent`-without-dispatch ambiguity is resolved conservatively (`await_lease` → `mark_uncertain`),
  which may charge an attempt that never reached the provider; that is the accepted conservative posture.
* Retention is 30 days for settled attempts only; unresolved attempts accumulate until reconciled, by design.
* The `usage` copy in the ledger is informational; budget remains authoritative for cost.
