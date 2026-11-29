# P29-5.2 — Architecture Audit (Provider Fallback)

**Status: audit + design complete; implementation NOT STARTED.** The working tree is unchanged from the
verified P29-5.1 baseline (unit 541 · integration 303 · E2E 9 · static 7/7). No production behaviour was
modified. This document is the handoff for the implementation increment.

## 1. Existing behaviour (verified by inspection)

| Concern | Current implementation | Consequence for fallback |
|---|---|---|
| Provider selection | `runtime-manager.ts:884-887` — `createProvider(employee.providerType, {apiKey, baseUrl, defaultModel})` from the **pinned** employee snapshot | the provider is fixed for the whole attempt; there is no switch point |
| Loop config | `agent-loop.ts:58-60` — `provider: ILLMProvider`, `model: string` (single target) | a target must become a first-class value |
| Retry owner | `agent-loop.ts:435-522` — `withRetryDeadline` wraps `reserve → callProvider → settle` per attempt; adapters use `maxRetries: 0`; BullMQ `attempts: 1` | fallback must extend this loop, not wrap it |
| Classification | `retry-policy.ts:216 classifyRetryDecision` → `retry \| rate_limited \| permanent \| ownership_lost \| approval_required \| budget_exhausted \| uncertain \| cancelled` | reuse verbatim; no second taxonomy |
| Budget | per-attempt `reserveTurn`/`settleTurn`; on a dispatch error the reservation is settled conservatively (`agent-loop.ts:459-464`) | every fallback attempt must reserve/settle like any physical attempt |
| Deadline / cancel | `checkCancelled`, `checkTimeout`, `effectiveDeadlineAt`, `AbortSignal.any` | gates for fallback |
| Side-effect boundary | `ToolExecutionReceipt` statuses + `Task.executionLockedUntil` + checkpoint `lastReceiptId`; executor marks in-flight receipts and `uncertain` outcomes | durable source for "has a side effect started?" |
| Pinned config | `EmployeeVersion.snapshot` canonical config + `configFingerprint` over `CONFIG_KEYS` (`agent-versions.ts:44-63`) | fallback policy must live here to be pinned/versioned |
| Provenance | `providerAttempts` count in the loop result; `runtime.*` events; session/step records have no per-attempt provider | additive provenance needed |

## 2. Smallest safe integration point

`AgentLoop.runProviderTurn` (`agent-loop.ts:435`) is the **only** place that owns a physical provider
attempt: it reserves, dispatches, settles, classifies and retries. Fallback therefore belongs exactly
there, as an outer loop over an ordered target list, with `withRetryDeadline` still handling retries
*within* a target. Nothing else in the runtime may dispatch a provider request.

Sketch (not implemented):

```
for (const target of [primary, ...candidates]) {
  attemptsUsedTotal += 1..maxAttemptsPerTarget
  try { return await withRetryDeadline(fn(target), bounds) }
  catch (error) {
    decision = decideFallback({ error, sideEffectsStarted, budget, deadline, cancelled, ownership, tried })
    if (!decision.ok) throw fallbackRefusal(error, decision.reason)
    emit('runtime.provider.fallback', {...}); continue
  }
}
throw FallbackExhausted
```

Total physical attempts are bounded by `maxAttemptsPerTarget × (1 + candidates.length)` with
`candidates ≤ 3` — no multiplicative retries beyond that explicit bound.

## 3. Safety contract (the decision function)

`fallbackAllowed = retryableFailure && safePreEffectState && validOwnership && budgetAvailable && deadlineRemaining`

| Condition | Source | Refusal reason |
|---|---|---|
| retryable | `classifyRetryDecision` ∈ {retry, rate_limited} | `NOT_RETRYABLE` |
| not auth/config/validation | classification `permanent`; HTTP 400/401/403/404/422 | `PERMANENT`, `AUTH_FAILURE` |
| no side effect started | durable receipts (`running`/`completed`/`failed`/`interrupted`) or checkpoint `lastReceiptId` | `SIDE_EFFECT_STARTED` |
| ownership | existing fence (`assertExecutionOwnership` at settlement; loop's fence probe) | `OWNERSHIP_LOST` |
| budget | next reservation would fit the durable limit | `BUDGET` |
| deadline | `remainingMs() > 0` and no attempt window left | `DEADLINE` |
| not cancelled | abort reason | `CANCELLED` |
| candidate configured, distinct, not already tried | pinned policy | `NO_CANDIDATE`, `CHAIN_EXHAUSTED` |
| candidate credentials for **this** org | `providerCredentialPort.resolve` | `CANDIDATE_UNAVAILABLE` (skip, never borrow) |
| capability compatible | required tools/structured output/modalities/context | `INCOMPATIBLE` |

**Never fallback on:** authentication/authorization, invalid credentials or configuration, unsupported
capabilities, validation errors, user cancellation, ownership loss, deadline/budget exhaustion, uncertain
tool outcomes, or any started tool side effect — even if the tool later times out.

A request whose response was lost may already have been billed; the attempt is settled conservatively and
fallback is **not** claimed to prevent duplicate billable requests.

## 4. Configuration

`providerFallback: { enabled: boolean; candidates: Array<{ providerType, modelId }> }`, default
`{enabled:false, candidates:[]}`, `candidates ≤ 3`, duplicates and the primary target rejected, validated in
the shared zod schema at write time, versioned through `EmployeeVersion`, and included in the canonical
fingerprint so rollback restores the historical policy.

## 5. Migration hazard (must be handled first)

`CONFIG_KEYS` currently defines the canonical fingerprint. **Adding a key naively invalidates every
existing snapshot**: stored fingerprints were computed without it, `loadActiveAgentVersion` recomputes and
mismatches, and the P29-4.2 hard gate would refuse *all* existing agents.

Required approach (one of):
1. fingerprint **schema version** stored alongside the fingerprint, with per-version canonicalization
   (`v1` without `providerFallback`, `v2` with it), or
2. treat a missing key as absent during canonicalization and only include it when the snapshot carries it.

Option 1 is preferred (explicit and auditable). This must land **before** any write path can emit
`providerFallback`, with tests proving old snapshots still load and new ones round-trip.

## 6. Provenance plan

Per physical attempt: `{ attempt, providerType, modelId, outcome: 'success'|'error', errorCode?, usage? }`,
emitted as `runtime.provider.attempt` and included in the loop result and completion event. The
session/step records stay single-provider-shaped, so a session that used multiple providers must not be
summarised by one model field — the attempt list is the authoritative provenance.

## 7. Why this increment is not implemented

Remaining session capacity was insufficient to implement, migrate (fingerprint versioning), test and
regress the loop integration plus twelve production-path scenarios without shipping unverified fallback
logic — the highest-risk change in P29-5 so far. The verified baseline is preserved.

**Handoff order for P29-5.2 implementation:**
1. fingerprint schema versioning + normalization tests (blocking prerequisite);
2. `providerFallback` schema/model/validation + CAS-write tests;
3. `decideFallback` pure module reusing `classifyRetryDecision` + unit tests for all refusal reasons;
4. loop target loop with bounded attempts, events and provenance;
5. manager wiring (per-candidate credential resolution, durable side-effect probe);
6. F1–F12 production-path tests (fake HTTP providers), F11 via state injection **and** a real process kill;
7. metrics (`fallback_attempted|succeeded|exhausted|refused_total{reason}`), docs, regression.
