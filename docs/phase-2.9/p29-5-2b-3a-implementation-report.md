# P29-5.2B.3a — Advisory fallback selection

The only new executable source is `packages/agent-runtime/src/core/fallback-decision.ts`. Its companion Vitest suite exercises the selector directly. There is no import from the worker, scheduler, AgentLoop, RuntimeManager or package entry point. Changing providers in a running task remains unavailable. The implementation leaves historical identities, snapshot hashing, budget arithmetic, queue attempts and the API recovery protocol intact.

The acceptance boundary is the proposed target of the next physical attempt. Production still needs an exact credential and capability resolver, a verified history projection, a deployment-compatible policy pin and a fresh dispatch CAS. [Architecture and failure evidence](./p29-5-2b-3a-fallback-architecture-audit.md) · [Selection policy and F/C acceptance mapping](./p29-5-2b-3a-fallback-decision-contract.md)

## Policy requiring a decision

F1 demands a fallback after a primary 503. The current pinned turn persists an uncertain outcome and a conservative charge for this window. B.3a refuses it. Adopt a confirmed, actually metered rejection for the positive integration case and retain 503 as a negative case. Alternatively, design independently verifiable outcome and billing evidence before revising the policy. A second choice concerns F4. Adopt a stop at the first ineligible candidate or specify how recovery authenticates a skipped candidate. The implemented conservative policy uses the stop. Neither choice enables physical fallback.

## Verification scope

All 556 entries in the accepted B.2c checkpoint passed byte-length and SHA-256 checks. Project entries also matched the live workspace before edits. The pre-edit snapshot is `C:/AICoworker-backup-3A-pre-20261126-084330`. The baseline manifest digest was `86a4ef1af13f0e51fcae72872304a562cd7defc7d218fc53fa24cc49e68d6954`.

The 35 new tests cover D1–D28, empty history, a duplicate primary, foreign accounting, future generation, unavailable candidate, wrong turn scope and unmatched accounting. D13 uses the durable permanent classification which the worker records for a confirmed authentication rejection. D27 reconstructs from cloned evidence. D28 demonstrates that the pure input is independent of live configuration. Persistence evidence for schema versions, order and fingerprint rejection comes from the seven existing worker fingerprint integration cases. Passing the new policy through a resumed worker after a live Employee edit is a B.3b integration gate.

Standalone MongoDB used a fresh dbPath on 127.0.0.1:27837. Before test cleanup, connection probes verified the effective names b3a_api_integration and b3a_worker_integration. The fresh Redis listener on port 16387 had zero keys before testing. Worker and browser runs used Redis databases 4 and 5, respectively. Native cases and Playwright used their existing generated database names. The six process-death cases are single-provider regressions. They do not demonstrate a multi-provider failover.

## Protected artifacts

All 1,010 historical tests and 35 new decision tests passed, for 1,045 distinct tests. Unit totals were shared 95, agent-runtime 265, web 49, worker 44 and API 158 (611 total). API integration passed 224, worker integration 169, Chromium E2E 9, historical compiled Node tests 3, deterministic recovery 23 and real single-provider process termination 6. Typecheck, lint and build each passed 7/7. All executed suites passed on first execution. Unit/static/build checks were repeated after adding explicit wrong-turn and unmatched-accounting checks. Reruns and a native compiled import smoke check are excluded from the distinct count. The first build covered 33 new unit scenarios and the final unit run covered all 35.

The final emit audit matched 23 normal-build modules, including the inert selector at normalized SHA-256 `aef588330b1ef8870754627af90a70b634f17ff460a94d60bd085d8e962089f4`. A native import of `packages/agent-runtime/dist/core/fallback-decision.js` returned KEEP_PRIMARY for an eligible empty legacy turn. Both disposable service processes exited and all five test ports closed. The verified checkpoint is `C:/AICoworker-backup-3A-verified-20261126-085038`.

The REC-01C comparison uses the workspace TypeScript compiler, each project's tsconfig, Program.emit, an ES2022 JavaScript parse and a comment-free LF printer. It compares emitted code with normal build output. The checkpoint includes the verifier and the per-module digest log. The protected execution-budget source digest is `0035d57bb5a64b83d33ec3ae73dd38e27b907279def56dae8537a28ab47ad0f3`, compiled raw digest `6493a233bb3d0fed53ccb7fca40bb7a34eaec9e4af5a10d57fe1184d0168303a` and normalized executable digest `f0453de9d89cb8ee92588bb23922b1e0224f42ff9bb39a751f3d2fd69c9b6402`.

## Sign-off

Credential resolution is blocked for multi-provider execution until the resolver refuses ambiguous configs. Capability and recovery verification below refer to the B.3a evidence contract. Actual endpoint compatibility, multi-provider recovery and credential rotation remain integration gates.

```text
P29-5.2B.3a ARCHITECTURE AUDIT: COMPLETE
IMMUTABLE FALLBACK CONFIGURATION: VERIFIED
FAILURE CLASSIFICATION CONTRACT: POLICY DECISION REQUIRED
SHARED PHYSICAL ATTEMPT CEILING: VERIFIED
DETERMINISTIC FALLBACK DECISION PRIMITIVE: COMPLETE
CREDENTIAL RESOLUTION CONTRACT: BLOCKED
CAPABILITY COMPATIBILITY CONTRACT: VERIFIED
CROSS-PROVIDER HISTORY CONTRACT: VERIFIED
RECOVERY COMPATIBILITY CONTRACT: VERIFIED
EXISTING SINGLE-PROVIDER BEHAVIOR: UNCHANGED
BUDGET EXECUTABLE INTEGRITY: VERIFIED
FULL REGRESSION: PASS
VERIFIED LOCAL CHECKPOINT: COMPLETE
B.3b RUNTIME FALLBACK INTEGRATION: NOT STARTED
B.3c FALLBACK CRASH VERIFICATION: NOT STARTED
PRV-03 FALLBACK: NOT IMPLEMENTED
PRODUCTION ACTIVATION READINESS: BLOCKED
PRODUCTION LEDGER DISPATCH: NOT ENABLED BY DEFAULT
P29-5.3 CIRCUIT BREAKER: NOT STARTED
```

