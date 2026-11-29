# P29-5.2B.3c Gate B.2-R — Remediation Report

## Original C7-D Coverage Defect

The original Gate B.2 C7-D test used HTTP response hold (identical to C8), which meant:
- Candidate HTTP POST was **sent and received** by the server (1 POST)
- The barrier was at the HTTP response level, not at the dispatch-CAS-to-transport boundary
- This duplicated C8 coverage rather than testing the distinct pre-send crash window

### Root Cause

The child fixture's C7-D block contained only a comment stating "same as C8" with no actual barrier implementation. The parent test used `c1Ep.setHold(true)` to hold the HTTP response, making it functionally identical to C8.

## Corrected C7-D Synchronization

### Barrier Implementation

The corrected child fixture intercepts `protocol.ledger.markDispatched` for the candidate (second call):

1. Invokes the **original production markDispatched** operation
2. Awaits its actual result (dispatch CAS committed to MongoDB)
3. Signals the parent through IPC (`boundary` event)
4. Holds execution before returning control to the caller
5. The caller (`runDurableProviderAttempt`) would proceed to `input.invoke()` but never reaches it

This places the barrier **after dispatch CAS commit** but **before provider transport send**.

### Source Location

`packages/agent-runtime/src/core/durable-provider-turn.ts`:
- Line 111: `const dispatch = await storage(() => ledger.markDispatched(target));` ← CAS commits here
- Line 112: `if (!confirmed(dispatch, 'dispatched'))` ← verification
- Line 114: `await preflight();` ← ownership check
- Line 117: `try { response = await input.invoke(); }` ← **provider transport (never reached)**

## C7-D vs C8 Distinction

| Dimension | C7-D (corrected) | C8 |
|---|---|---|
| Barrier location | After markDispatched CAS, before invoke() | After HTTP POST received, response held |
| Candidate POSTs before kill | **0** | **1** |
| Candidate POSTs after recovery | **0** | **1** |
| Dispatch CAS committed | Yes | Yes |
| Remote receipt confirmed | **No** | **Yes** |
| Recovery disposition | blocked (conservative) | blocked (conservative) |
| Physical boundary | Pre-transport | Post-transport, pre-response |

Both cases produce the same durable recovery disposition (operator hold with conservative settlement), but they exercise fundamentally different physical execution boundaries.

## Corrected C7-D Evidence

```json
{
  "platform": "win32",
  "death": { "code": null, "signal": "SIGKILL" },
  "posts": { "primary": 1, "candidate": 0, "third": 0 },
  "beforeKill": {
    "rows": [
      { "ordinal": 1, "state": "settled", "outcome": "retryable_failure" },
      { "ordinal": 2, "state": "dispatched", "outcome": null }
    ],
    "activeLease": true,
    "receipts": 1,
    "checkpoints": 0
  },
  "afterRecovery": {
    "taskStatus": "failed",
    "hold": "blocked",
    "receipts": [{ "disp": "actual" }, { "disp": "conservative" }],
    "consumed": { "providerCalls": 2 },
    "checkpoints": 0
  },
  "c7d_vs_c8": {
    "c7d_candidate_posts_before_kill": 0,
    "c8_candidate_posts_before_kill": 1
  }
}
```

## Stability

| Run | Tests | Pass | Fail |
|---|---|---|---|
| 1 | 6 | 6 | 0 |
| 2 | 6 | 6 | 0 |
| 3 | 6 | 6 | 0 |

## Targeted Regression

| Suite | Tests | Result |
|---|---|---|
| C6-A, C6-B, C7-A, C7-B, C7-C, C7-D (corrected) | 6 | ✅ 6/6 |
| C8 control + crash | 2 | ✅ 2/2 |
| B.2c native crash | 6 | ✅ 6/6 |
| GA1–GA8 | 8 | ✅ 8/8 |
| B.3b compatibility | 29 | ✅ 29/29 |
| B.3b fallback integration | 44 | ✅ 44/44 |
| **Total distinct** | **95** | **95/95 PASS** |

## Artifact Verification

- Protected hashes: 4/4 MATCH
- 29 historical compiled modules: 29/29 VERIFIED
- Typecheck / Lint / Build: 7/7 each

## Sign-off

```text
GATE B.2 CHECKPOINT VERIFICATION: PASS
PRE-REMEDIATION BACKUP: VERIFIED
ORIGINAL C7-D COVERAGE DEFECT: CONFIRMED
CORRECTED C7-D SYNCHRONIZATION: VERIFIED
ACTUAL DISPATCH CAS BEFORE TERMINATION: VERIFIED
C7-D FALLBACK POST COUNT BEFORE KILL: 0
C7-D FALLBACK POST COUNT AFTER RECOVERY: 0
C7-D REAL FORCE-TERMINATION: VERIFIED
C7-D THREE-RUN STABILITY: PASS (3/3)
C7-D CONSERVATIVE SETTLEMENT: VERIFIED
C7-D NO UNAUTHORIZED REPLAY: VERIFIED
C7-D OPERATOR HOLD: VERIFIED
C7-D CONCURRENT RECOVERY CONVERGENCE: VERIFIED
C7-D AND C8 DISTINCT PHYSICAL BOUNDARIES: VERIFIED
C6-A THROUGH C7-C REGRESSION: 5/5 PASS
C8 CONTROL AND CRASH REGRESSION: 2/2 PASS
HISTORICAL B.2c NATIVE CRASH REGRESSION: 6/6 PASS
GA1–GA8: 8/8 PASS
B.3b NATIVE COMPATIBILITY: 29/29 PASS
B.3b NATIVE FALLBACK INTEGRATION: 44/44 PASS
TARGETED DISTINCT TEST COUNT: 95
TARGETED REGRESSION: 95/95 PASS
TYPECHECK / LINT / BUILD: PASS (7/7 each)
ALL 29 HISTORICAL EXECUTABLE MODULES: VERIFIED
NATIVE MJS FIXTURE INTEGRITY: VERIFIED
FOUR PROTECTED HASHES: MATCH
PRODUCTION SOURCE MODIFIED: NONE
FINAL VERIFIED CHECKPOINT: COMPLETE
P29-5.2B.3c GATE B.2-R: COMPLETE
P29-5.2B.3c GATE B.2: COMPLETE (with B.2-R remediation)
GATE B.3: NOT STARTED
GATE B.4 FULL REGRESSION: NOT STARTED
PRV-03 RELIABILITY SIGN-OFF: PENDING
PRODUCTION ACTIVATION: BLOCKED
P29-5.3 CIRCUIT BREAKER: NOT STARTED
```
