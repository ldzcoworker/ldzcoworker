# P29-3g.5 — Process-Level Crash Matrix

Real processes: the worker fixture (`apps/worker/src/__integration__/fixtures/crash-worker.ts`,
compiled to `apps/worker/dist/.../crash-worker.js`) runs the **production** worker host
(`getRuntimeManager`) and the production BullMQ processor against real MongoDB, real Redis and a local
fake provider. The parent test kills it at explicit barriers (provider request observed / external
side-effect observed / SIGTERM). No sleeps are used as proof of a race.

Harness: `apps/api/src/__integration__/p29-3g-5-process-crash.integration.test.ts`
(prerequisite: `pnpm build`).

| ID | Injection point | Expected | Observed result |
|---|---|---|---|
| **C1** | SIGKILL during the provider request (fake provider never answers) | reservation preserved, nothing settled, no checkpoint, no stale commit; recovery skips the live lease, then reconciles conservatively once expired | PASS — lease active + `consumed.providerCalls=0` + no `activeCheckpoint`; `skippedBudgetLease≥1`; after aging the lease: reconciled, `uncertain=true`, `consumed.providerCalls=1`, budget generation unchanged |
| **C3/C4** | SIGKILL after the non-idempotent external tool's side effect, before receipt completion (handler deliberately ignores its abort signal) | side effect occurs exactly once; receipt stays `running`; recovery marks it `interrupted`+`uncertain` and refuses resume | PASS — `sideEffectHits=1`; receipt `running` → after recovery `interrupted`+`uncertain`; task `failed` with `RECOVERY_RECONCILIATION_REQUIRED`; count stays 1 |
| **C7** | SIGTERM during the provider request (graceful shutdown path: `manager.shutdown()`) | transport aborted, task NOT user-cancelled, dispatch still accounted, no fabricated completion | PASS — task `running` (not cancelled), no `completed` checkpoint, `(consumed + reserved) ≥ 1` |
| **C8** | Ownership takeover while the provider request is pending, then the response is released | stale owner cannot settle, activate a checkpoint, or commit; new owner/generation intact | PASS — `consumed.providerCalls=0`, no checkpoint, task `running` under `worker-B`, generation 2 |
| **C2** | crash after settlement, before checkpoint activation | no budget reset; safe recovery decision | Covered by deterministic state injection: `p29-3g-3` (settlement-before-checkpoint resume) and `p29-3g-5` convergence tests. Not reproduced as a real process kill: the window is one DB write with no injectable barrier. |
| **C4 (strict)** | crash after receipt completion, before the tool-step checkpoint | completed tool is never re-executed | Covered by the receipt-authority tests (replay returns the stored output; P29-3g.4 pipeline + `executor-budget` suites). Process-level variant is dominated by C3/C4 above (same barrier family). |
| **C5** | crash between the checkpoint candidate write and the `Task.activeCheckpoint` CAS | candidate can never be selected as authoritative | Covered by `p29-3g-2` (single-CAS TOCTOU proof: non-owner candidate is never authoritative; pointer mismatch rejected) and by the pruning rules (authoritative never deleted). No injectable barrier exists between the two writes without a test hook. |
| **C6** | crash between recovery transitions | convergence without duplicate execution | Covered by `recovery-convergence.integration.test.ts` (7 tests: crash after `running→failed`, after `failed→pending`, queued-before-publication, two concurrent continuations, expired deadline, unadoptable checkpoint, full cycle). Process-level recovery kill is exercised implicitly by C1/C3 (recovery runs in the parent's process). |

## Multi-worker races

* Two concurrent recovery sweeps: one winner per CAS (`recovery-checkpoint`, `recovery-convergence`).
* Two concurrent budget reconcilers: one charge (`p29-3g-3`).
* Two concurrent checkpoint commits: one version winner (`p29-3g-2`).
* Two workers competing for a task: claim CAS + generation fence (`stale-worker`, C8).
* Two concurrent recovery resumes: one published job, one event (`recovery-convergence`).

## Honest limits

* C2/C4(strict)/C5 are **not** real-process reproductions. The two-write windows are sub-millisecond
  and require an injection hook that would exist only for tests; the unsafe outcome is instead
  excluded by construction (single-document CAS + authoritative pointer) and proven by state-injection
  tests.
* A SIGKILL during a provider request leaves a lease that blocks recovery until its TTL (provider
  timeout + 60 s). Tests age the persisted expiry instead of sleeping; production behaves as designed.
