# P29-3 — Runtime Reliability & Budget Controls: Architecture Amendment

**Status:** Partially implemented — see sign-off in `p29-3-implementation-report.md`.
**Roadmap mapping (authoritative):** `docs/phase-2.9/07-implementation-roadmap.md:131`
names **P29-3 — Budgets, retry and long-running executions**. Its scope is persisted
usage, task budget overrides, retry classification/backoff, job lock renewal, a
checkpoint field and org soft quota. Provider/model registry and fallback are **P29-5**.
This increment preserves that numbering; no later increment was implemented.

## 1. Audit findings

| Component | Current behavior | Evidence | Gap |
|---|---|---|---|
| AgentLoop limits | in-memory `maxSteps/maxToolCalls/timeout/maxTokens/maxCostUsd`; reset every attempt | `packages/agent-runtime/src/core/agent-loop.ts:16-22,92-119,182-197` | not durable; retries/recovery reset consumption |
| RuntimeManager | claims generation, runs loop, persists outcome; fence port exists | `packages/agent-runtime/src/core/runtime-manager.ts` (`RuntimeManagerDeps.fence`) | no durable budget/checkpoint ports |
| Retry policy | `retryable`/`permanent`, backoff+jitter, `withRetry` | `apps/worker/src/runtime/retry-policy.ts` | no rate-limit/ownership/budget/approval/uncertain taxonomy; no deadline-aware retry |
| Task/session state | generation fencing, receipts, approvals | `packages/database/src/models/*` | no `ExecutionBudget`/`RuntimeCheckpoint` models |
| Recovery | sweep expired approvals, stuck running/queued, marks interrupted receipts uncertain | `apps/api/src/services/recovery.service.ts:559+` | no budget/checkpoint reconciliation |
| BullMQ | attempts:1, deterministic job id, application-level ownership | `apps/api/src/lib/queue.ts`, worker ports | lock ownership deliberately distinct from execution fencing |

## 2. Decisions

### 2.1 Durable budget (P29-3b)

New `ExecutionBudget` document, one per task, tenant-scoped. `limits` are only ever
tightened (`$min`), never raised. An **exclusive lease** (`activeLease`) is acquired with
a single-document CAS that also checks capacity
(`consumed + estimate <= limits` for every dimension). Settlement charges the
actual usage, or the reservation when usage is unknown (conservative) and sets
`uncertain=true`. A stale generation cannot settle or release a lease. An expired lease
is **not** stolen automatically (`LEASE_UNCERTAIN`): the provider may already have
charged; recovery must settle it.

Dimensions: turns, providerCalls, input/output/total tokens, estimated cost in
micro-USD, toolCalls. Cost is explicitly an estimate, not confirmed billing. Unknown
usage is never written as zero.

### 2.2 Retry taxonomy (P29-3c)

`classifyRetryDecision` maps failures to: `retry`, `rate_limited` (Retry-After),
`permanent`, `ownership_lost`, `approval_required`, `budget_exhausted`, `uncertain`,
`cancelled`. Unknown failures are `uncertain` (never auto-retried).
`withRetryDeadline` uses an **absolute** deadline, abort signal, Retry-After, bounded
attempts and exponential backoff with jitter; it refuses to sleep past the deadline and
never retries non-idempotent/uncertain outcomes.

### 2.3 Checkpoints (P29-3d)

`RuntimeCheckpoint` is a cursor/reference document (task, org, generation, version,
sessionId, lastCommittedStep, messageCursor, lastReceiptId, pendingApprovalId,
budgetVersion, status). Saving first verifies the task still has the caller's
executionGeneration, then CAS-writes on `(generation, version)`. Older generations are
rejected; a newer generation takeover resets version to 1. No prompts, arguments,
outputs or credentials are stored.

## 3. Explicit non-goals / integration status

The durable primitives are **not yet wired into `AgentLoop`/`RuntimeManager` execution
or the recovery sweeper**. Consequently P29-3 is **not COMPLETE**: current runs still
enforce the pre-existing in-memory limits, and checkpoints are not written per step or
used to resume. This is recorded as the primary blocker in the implementation report.

## 4. Crash-window summary

See `p29-3-crash-window-matrix.md` for the ten windows and required recovery actions.

## 5. Rollback

Models are additive. Deleting the two collections (or ignoring them) returns the system
to P29-2 behavior; no existing model was modified. Retry extensions are additive.
