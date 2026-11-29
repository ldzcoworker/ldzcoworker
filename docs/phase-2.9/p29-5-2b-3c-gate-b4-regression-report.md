# Gate B.4 full regression • 29 November 2026

**PASS.** All 1,118 historical cases and all 22 B.3c cases passed against the accepted workspace and normal build. Initial test failures, skipped cases, pending cases and failure-driven reruns were all zero. The Redis security-channel timeout did not recur. Its historical cause remains open. Two unchanged supplemental executions recorded C9-A and C10-A state at runtime logpoints.

## Provenance

The accepted B.3-R checkpoint and independent pre-gate copy each passed 1,367 individual size and SHA-256 checks. Both manifests hash to `f15005a3dfdf6c09b497ef35aeca9c9acd39dcaab558e78f2f4dbc3f3b32565e`. All 1,333 accepted project entries matched at preflight. The earlier 1,351-entry intermediate manifest also verified at `5f0b766a07b72cc9e8a75420b0aaa6252d984c0c47336e7a34f359ddf15f25b8`. The independent pre-gate backup is `C:/AICoworker-backup-B4-pre-20261129-101513`.

## Execution evidence

The final checkpoint's `evidence/` directory reproduces the run records from `C:/AICoworker-B4-evidence-20261129-101513`. Each suite has a JSON command, working directory, UTC start/end, relevant local endpoints and exit code alongside its raw log. Versions were Node 26.12.1, pnpm 9.15.4, Vitest 1.6.1 and Playwright 1.65.1. The full unit, API, worker and Chromium runs passed 611, 232, 169 and 9 tests respectively. Historical native groups passed 3, 23, 6, 29 and 44. The new native groups passed 6, 2 and 6. The eight GA cases are included in the 232. See [distinct inventory](p29-5-2b-3c-final-test-inventory.md) and `case-inventory.json`.

Loopback standalone MongoDB PID 17344 used port 27943. Dedicated Redis PID 7864 used port 16403 with runner-specific database slots. The API and worker used the timestamped b4_20261129_101513 scopes. Native fixtures selected isolated per-case test databases and served provider traffic on local HTTP endpoints. Chromium used ai_coworker_e2e_1795922449292. Service ownership and effective database scopes appear in `services.txt`, `scopes.log`, the native child ready events and `db-shutdown.log`. The Redis observation recorded channel timing without publication payloads. Shutdown checks confirmed both PIDs exited, all five checked ports were free and no owned native actor or E2E worker state remained.

## Build and source integrity

Strict typecheck, lint and the normal build each passed in seven workspaces. Compiler comparisons passed before and after the build for 29 historical executable modules and three additional compiled fixtures. The established TypeScript 5.9.3 parser/printer removed comments and standardized line endings for executable comparisons. The following hashes matched before and after.

| Protected input | SHA-256 |
|---|---|
| ExecutionBudget source bytes | 0035d57bb5a64b83d33ec3ae73dd38e27b907279def56dae8537a28ab47ad0f3 |
| ExecutionBudget dist bytes | 6493a233bb3d0fed53ccb7fca40bb7a34eaec9e4af5a10d57fe1184d0168303a |
| ExecutionBudget executable | f0453de9d89cb8ee92588bb23922b1e0224f42ff9bb39a751f3d2fd69c9b6402 |
| Fallback selector executable | aef588330b1ef8870754627af90a70b634f17ff460a94d60bd085d8e962089f4 |

See `pre-emit.log`, `post-emit.log`, the corresponding fixture logs, `before.txt`, `after.txt`, `resolution.log` and `source-integrity.log`. The handwritten MJS fixtures were hashed separately. Final native child events resolved the worker host and ledger and both runtime and database packages under dist. All accepted non-document project files retained their hashes after the build.

## Acceptance scope

The [canonical matrix](p29-5-2b-3c-crash-execution-plan.md) reconciles the actual boundaries, including pre-transport C7-D, remote receipt C8, pre-accounting C9-A, multi-turn checkpoint adoption, the live stale-worker fence and the cross-generation ceiling. [Crash evidence](p29-5-2b-3c-crash-test-evidence.md) cites individual observations. The [implementation report](p29-5-2b-3c-implementation-report.md) maps F1–F12. Historical reports remain available for comparison. The [sign-off](p29-5-2-prv03-reliability-signoff.md) records the production activation restrictions.
