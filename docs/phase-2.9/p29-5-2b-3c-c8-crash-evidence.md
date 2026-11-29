# P29-5.2B.3c — C8 Crash Evidence

## Test Infrastructure

- **Child fixture:** `apps/worker/test/fixtures/multi-provider-crash-child.mjs`
- **Parent test:** `apps/worker/test/multi-provider-c8-crash.test.mjs`
- **Execution composition:** `createFallbackProviderProtocol()` with v2 marker
- **Three provider endpoints:** DeepSeek (primary), Qwen (candidate 1), OpenAI (candidate 2)
- **Service isolation:** Dedicated MongoDB (port 27841) and Redis (port 16390)

## C8 Control — Normal Multi-Provider Fallback

| Dimension | Expected | Observed |
|---|---|---|
| Primary POSTs | 1 | 1 |
| Candidate1 POSTs | 1 | 1 |
| Candidate2 POSTs | 0 | 0 |
| Attempt ordinals | 1, 2 | 1, 2 |
| Primary outcome | retryable_failure | retryable_failure |
| Candidate outcome | success | success |
| Distinct leases | yes | yes |
| Actual receipts | 2 | 2 |
| Checkpoint committed | yes | yes (1) |
| Task status | completed | completed |

## C8 Crash — Real Forced Termination After Remote Receipt

### Stage 1: Primary Completion
- Primary returns HTTP 429 with valid usage
- Primary attempt ordinal 1 settled as retryable_failure
- Primary actual receipt: disposition=actual, costMicros=3

### Stage 2: Fallback Remote Receipt
- Worker selects Qwen candidate (ordinal 2)
- Independent Qwen HTTP server receives complete POST body
- Server holds response (no completion sent)
- Worker hangs waiting for HTTP response
- Parent polls until fallback attempt row appears as `dispatched`

### Stage 3: Forced Termination
- Worker PID recorded
- SIGKILL sent via `child.kill('SIGKILL')`
- Process exit confirmed (ESRCH on PID probe)
- Exit signal: SIGKILL, code: null

### Stage 4: Recovery
- Lease expiry triggers recovery sweep
- Initial, concurrent, and repeated sweeps all converge
- Conservative settlement created for fallback lease
- Task marked `failed` with `providerLedgerRecovery: blocked`
- Replacement process starts, reports `skipped`, exits cleanly

### Stage 5: Final Assertions

| Assertion | Result |
|---|---|
| Primary POST count = 1 | ✅ |
| Qwen POST count = 1 | ✅ |
| OpenAI POST count = 0 | ✅ |
| No duplicate dispatch | ✅ |
| Original primary attempt ID preserved | ✅ |
| Original fallback attempt ID preserved | ✅ |
| Original fallback reservation ID preserved | ✅ |
| Primary actual receipt unchanged | ✅ |
| Exactly one conservative fallback settlement | ✅ |
| No duplicate charge | ✅ (providerCalls = 2) |
| No fabricated outcome | ✅ |
| No new checkpoint | ✅ (0 checkpoints) |
| Operator-hold disposition | ✅ (blocked) |
| Concurrent recovery convergence | ✅ (no errors) |
| Replacement skips correctly | ✅ (status = skipped) |

### Stability

| Run | Duration | Result |
|---|---|---|
| 1 | ~5s | ✅ PASS |
| 2 | ~5s | ✅ PASS |
| 3 | ~5s | ✅ PASS |

### Sample Evidence (from run 1)

```json
{
  "platform": "win32",
  "death": { "code": null, "signal": "SIGKILL" },
  "beforeKill": {
    "taskStatus": "running",
    "rows": [
      { "ordinal": 1, "state": "settled", "outcome": "retryable_failure" },
      { "ordinal": 2, "state": "dispatched" }
    ],
    "activeLease": true,
    "receipts": 1,
    "checkpoints": 0
  },
  "afterRecovery": {
    "taskStatus": "failed",
    "hold": "blocked",
    "rows": [
      { "ordinal": 1, "state": "settled", "outcome": "retryable_failure" },
      { "ordinal": 2, "state": "dispatched" }
    ],
    "activeLease": false,
    "receipts": [
      { "disp": "actual" },
      { "disp": "conservative" }
    ],
    "consumed": { "providerCalls": 2 },
    "checkpoints": 0
  },
  "posts": [1, 1, 0]
}
```

## Limitations

- C8 uses HTTP response hold (same pattern as B.2c C3). The child naturally hangs waiting for the response; no child-side barrier interception is needed.
- C10-B (live stale-worker race) is NOT a SIGKILL scenario and requires separate implementation.
- C10-C (cross-generation ceiling) requires compiled runtime admission verification, not necessarily process termination.
- The remaining 12 crash boundaries (C6-A, C6-B, C7-A through C7-D, C9-A, C9-B, C9-Control, C10-A, C10-B, C10-C) are deferred to Gate B.2 and B.3.
