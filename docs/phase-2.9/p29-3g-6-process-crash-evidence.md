# P29-3g.6 — Process-Crash Evidence (C2 / C4-strict / C5)

Harness: `apps/api/src/__integration__/p29-3g-6-process-crash.integration.test.ts`.
Child: real worker process (`apps/worker/dist/__integration__/fixtures/crash-worker.js`) running the
production host + BullMQ processor, real MongoDB/Redis, local fake provider and fake external tool.
Barriers: test-only seams in `apps/worker/src/runtime/crash-hooks.ts` (env-gated: `NODE_ENV=test` and
`CRASH_HOOKS=1`), announced on stdout and followed by a never-resolving promise; the parent kills with
SIGKILL. No production behaviour changes when disabled; no HTTP/admin surface.

| # | Barrier | Kill point (durable state) | Assertions | Result |
|---|---|---|---|---|
| **C2** | `checkpoint-commit`, ordinal 1 | provider usage settled; no checkpoint document yet | `consumed` = 11 in / 3 out / 1 call; `activeLease` null; 0 checkpoint docs; no `Task.activeCheckpoint`; recovery → `failed` (`Execution interrupted`), no resume; provider requests = 1 | **PASS** |
| **C4-strict** | `checkpoint-commit`, ordinal 2 | LLM-step checkpoint activated; non-idempotent tool receipt `completed`; tool message persisted; tool-step checkpoint not yet written | side effect = 1; receipt `completed`; `loadAuthoritativeCheckpoint` ok; `evaluateCheckpointResume.adoptable = true`; recovery re-queues (`resumedFromCheckpoint` contains task); a fresh job is published and side effect still 1 | **PASS** |
| **C5** | `checkpoint-before-activation`, ordinal 1 | candidate document written; `Task.activeCheckpoint` not yet CAS'd | candidate exists (v1); pointer absent; `loadAuthoritativeCheckpoint` = NONE; stale generation activation rejected; recovery fails safely (no resume); conservative prune deletes the candidate; authoritative checkpoints never deleted | **PASS** |

## Notes and limitations

* **C2**: a provider response that was never committed is *not* replayed — recovery requires an explicit
  retry, and the settled usage remains authoritative. This is the intended conservative behaviour.
* **C4-strict**: the *resume completion* by a replacement worker is proven by the real-manager suites
  (`p29-3g-3-recovery`: "continues a restarted attempt … without repeating the tool") and the P29-3g.4
  queue pipeline (real processor). The process kill here proves the crash boundary and the absence of a
  second side effect.
* Reproducing C4's full replacement-worker run as a second process was attempted; the deterministic
  obstacle is BullMQ's stalled-job lifecycle (a SIGKILLed worker's job stays `active` until the reaper
  runs), which is production behaviour, not a runtime defect. The harness resets the queue and the
  resume path is covered by the suites above.
* SIGKILL during a provider call leaves the budget lease live until TTL (timeout + 60 s); recovery skips
  it and reconciles conservatively afterwards (P29-3g.5 C1).
