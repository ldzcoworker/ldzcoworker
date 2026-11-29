# P29-5.2 — Fallback Design & Test Matrix

**Not implemented.** Companion to `p29-5-2-architecture-audit.md`; the tree remains at the verified
P29-5.1 baseline.

## 1. Canonical contract

```
ProviderFallbackPolicy = {
  enabled: boolean                 // default false — never inferred, never auto-enabled
  candidates: Array<{ providerType, modelId }>   // ≤ 3, unique, excludes the primary target
}
```

* Validated at configuration-write time (shared zod schema), versioned through `EmployeeVersion`,
  included in the canonical fingerprint **only after fingerprint schema versioning lands**.
* Rollback restores the historical policy because it is part of the copied canonical configuration.
* Existing agents: `enabled: false`, empty chain (fallback never activates silently).
* Selection per attempt: `[primary, ...candidates]`; a candidate is skipped (not fatal) when the
  organization has no credential for it or it is capability-incompatible; the chain is bounded.

## 2. Decision table

`fallbackAllowed = retryable && !sideEffectStarted && ownershipValid && budgetFits && deadlineRemaining && !cancelled`

| Failure | Classification | Fallback | Reason recorded |
|---|---|---|---|
| HTTP 429 | rate_limited | yes (if gates pass) | `RATE_LIMITED` |
| HTTP 500 / 502 / 503 | retry | yes | `RETRYABLE` |
| Network timeout / reset (response lost) | retry | yes; attempt charged conservatively | `RETRYABLE` |
| HTTP 400 / 422 | permanent | no | `PERMANENT` |
| HTTP 401 / 403 | permanent | no | `AUTH_FAILURE` |
| Unsupported model | permanent | no | `PERMANENT` |
| Missing credential (candidate) | n/a | skip candidate | `CANDIDATE_UNAVAILABLE` |
| User cancellation | cancelled | no | `CANCELLED` |
| Worker shutdown | cancelled (not user) | no | `CANCELLED` |
| Ownership loss | ownership_lost | no | `OWNERSHIP_LOST` |
| Deadline expired | deadline | no | `DEADLINE` |
| Budget exhausted | budget_exhausted | no | `BUDGET` |
| Tool receipt uncertain / side effect started | uncertain | no | `SIDE_EFFECT_STARTED` / `UNCERTAIN` |

## 3. Test matrix (to be implemented)

| ID | Scenario | Type | Key assertion |
|---|---|---|---|
| F1 | primary 503 → fallback succeeds | production path | task completes; provenance names the fallback; `consumed.providerCalls = 2` |
| F2 | primary 429 | production path | bounded attempts per policy; no unbounded retry |
| F3 | primary 401 | production path | no fallback; explicit reason; no secret in error |
| F4 | missing fallback credential | integration | candidate skipped; never another org's credential |
| F5 | side effect started | production path | fallback refused; three receipts at most; one external effect |
| F6 | budget exhausted by primary | integration | zero fallback dispatches; conservative charge kept |
| F7 | deadline expires | integration | no dispatch after deadline; deadline unchanged |
| F8 | cancel during primary / backoff | integration | no further dispatch; task not user-cancelled on shutdown |
| F9 | ownership takeover | integration | stale worker cannot dispatch or commit fallback |
| F10 | pinned V1 policy vs V2 | production path | resumed session uses V1 chain, not V2 |
| F11 | crash after failed primary | state injection + one real kill | no budget reset; no duplicate dispatch; no unsafe replay |
| F12 | fallback credential rotated | integration | next resolution uses the new key; tenant isolation |

## 4. Metrics plan

`provider_fallback_total{event="attempted|succeeded|exhausted", trigger}`,
`provider_fallback_refused_total{reason}` (bounded enum), reuse `provider_attempt_*` for per-attempt
outcomes. No org/task/model-per-version labels. Structured logs carry `taskId`, `generation`,
`providerType`, `modelId`, `attempt` and are the operator's path from a task to the actually-used provider.

## B.3b amendment to the F1–F12 acceptance matrix

Keep the design-stage matrix above as the original acceptance record. ADR-012's amended accounting and ordering requirements govern new v2 task executions. The runtime and API inspector both authenticate original generation, ordered identities, linked lease receipts and committed cursor evidence.

| Gate | Current acceptance |
|---|---|
| F1 / F1-N | A confirmed 429 with valid usage advances from primary to the exact next candidate and commits its output. A 503 or uncertain timeout stops after the primary. |
| F2 | Actual usage, retryable outcome and exact predecessor receipt must agree. Missing, malformed and mismatched evidence stop. |
| F3 | A permanent authentication rejection stops with a sanitized task error. |
| F4 | Missing, ambiguous or unusable first-candidate credentials stop before reservation. Later candidates receive zero requests. |
| F5 | Durable started or uncertain tool effects veto a new attempt, including when recorded during resolution. |
| F6 | Estimate and reserve at the selected model's rates against the existing shared limits. |
| F7 | The existing absolute deadline governs resolution, backoff and every physical send. |
| F8 | Cancellation during request, candidate resolution or backoff prevents subsequent dispatch. |
| F9 | Check ownership before reservation, after intent and after the dispatch CAS. The final probe and remote send remain separate operations. |
| F10 | Replacement execution loads the pinned employee revision after live edits. |
| F11 | Deterministic recovery resumes only from authenticated evidence and retains the shared three-attempt ceiling. Real multi-provider termination remains B.3c. |
| F12 | Each subsequent resolution reads the unique active tenant config and honors credential and endpoint rotation. |

The [integration evidence](p29-5-2b-3b-integration-test-evidence.md) maps these gates to native worker cases.
