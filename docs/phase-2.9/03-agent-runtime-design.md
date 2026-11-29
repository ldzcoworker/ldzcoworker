# Phase 2.9 — 03 Agent Runtime Design

**Status:** Proposed. No production code changed.
**Constraint:** Do not rewrite `AgentLoop` or `RuntimeManager`. Extend them through ports,
config and additive fields.

## 1. From Employee to Agent

`Employee` already is the agent entity: provider/model, system prompt, tool allowlist, budgets,
status, version. Phase 2.9 adds **role semantics** without a new collection (ADR-001).

### 1.1 Proposed additive fields on `Employee`

| Field | Type | Purpose |
|---|---|---|
| `agentType` | `worker` \| `orchestrator` \| `specialist` | coarse runtime role |
| `role` | string (≤64) | e.g. `researcher`, `reviewer`, `planner` |
| `capabilities` | string[] | declarative tags (`delegation`, `long_running`, `vision`) |
| `delegationPolicy` | object | `{ canDelegate: boolean, maxDepth, maxFanOut, allowedRoles: string[], requireApproval: boolean }` |
| `toolPolicy` | object | `{ mode: 'allowlist' \| 'denylist', riskCeiling, requireApprovalAbove }` |
| `budgets` | object | `{ maxSteps, maxToolCalls, maxTokens, maxCostUsd, timeoutSeconds }` (supersedes flat fields; keep flat fields as compatibility) |
| `defaultModel` | object | `{ providerType, modelName }` override for provider selection |

Flat legacy fields stay readable for backward compatibility; the runtime resolves
`budgets ?? flat fields`. Unknown/absent values fall back to agent defaults — never to
unlimited.

### 1.2 Agent version immutability

Every update writes an `EmployeeVersion` snapshot **before** bumping `Employee.version`
(see 02-data-model). Sessions store `employeeVersion`; approvals/receipts store the version
they ran with. A prompt change never rewrites the history of past executions.

## 2. Execution lifecycle

```mermaid
stateDiagram-v2
  [*] --> queued: task queued
  queued --> running: claim (generation+1)
  running --> waiting_for_input: approval required
  waiting_for_input --> queued: approved / re-queued
  waiting_for_input --> cancelled: rejected / expired / task cancelled
  running --> completed: normal termination
  running --> failed: error / budget / timeout
  running --> cancelled: user cancel (poll)
  completed --> [*]
  failed --> [*]
  cancelled --> [*]
```

Session states: `active → suspended → active` (approval resume) and terminal
`completed|failed|cancelled`. The task policy remains authoritative
(`packages/shared/src/task-transitions.ts`, 403 unit-tested pairs).

### 2.1 Runtime phases (existing, documented)

1. `claimForExecution` — CAS `queued→running`, `executionGeneration+1`, owner set.
2. Load agent (`Employee`) and resolve provider/model.
3. Find suspended session (approval resume) or create a new one.
4. Build context (`ContextBuilder`) from persisted messages.
5. Run `AgentLoop` with enforced limits and the tool executor.
6. Terminal write via fenced CAS + session terminal + durable event.
7. Approval suspension writes `waiting_for_input` and leaves the grant reusable.

### 2.2 Long-running executions (proposed)

Current gaps: one BullMQ job, job lock not extended per execution, no mid-loop checkpoint.

- **Lock renewal:** the worker extends the BullMQ job lock (`job.extendLock`) on each loop
  iteration and on heartbeat; lease duration ≥ 2× max provider call.
- **Heartbeat:** existing `WorkerRegistry` heartbeat continues; add `activeJobs` accuracy.
- **Checkpoint:** after each step `AgentSession.metadata.checkpoint = { step, toolCalls, usage }`
  (bounded). On restart, resume from persisted messages (already possible) and restore usage
  counters for budget enforcement.
- **Wall-clock:** hard `AbortController` timeout remains; long tasks are modelled as delegation
  + multiple tasks rather than one unbounded loop.

## 3. Budgets

### 3.1 Budget hierarchy

```
Organization quota (optional, soft)
  └─ Agent default budgets
       └─ Task budget override (≤ agent max unless role allows)
            └─ Delegation budget (child ≤ parent remaining)
```

### 3.2 Enforcement points

| Budget | Enforced in | Mechanism | Overshoot |
|---|---|---|---|
| steps | `AgentLoop` | counter | none |
| tool calls | `AgentLoop` | counter | none |
| wall clock | `RuntimeManager` | `AbortController` + timer | one in-flight provider call |
| tokens | `AgentLoop` (pre-request) | accumulated usage | one model response |
| cost (USD) | `AgentLoop` (pre-request) | `estimateCost` | one model response |
| delegation fan-out | DelegationService | count query | none (CAS on parent counter) |

**Accounting:** persist usage on the session (`AgentSession.usage`) and roll up to the task at
terminal write. Counting in memory only would lose budgets on crash; persisting every step is a
single-document `$inc` and is safe without transactions.

**Overshoot is explicit:** enforcement is check-then-call; a budget can be exceeded by at most
one provider response. The platform never claims exact budget adherence.

### 3.3 Organization quota (proposed)

`Organization.settings.monthlyBudgetUsd` checked by a **pre-flight** query on
`ExecutionMetricDaily` rollups; it is advisory (fail open to allow in-flight work to finish) and
must never be the only protection. Hard protection remains per-agent/per-task.

## 4. Cancellation

- **User cancel:** existing CAS `→cancelled`; runtime polls `isCancelRequested` every 2 s and
  aborts the controller. In-flight tool may still complete; fencing + receipts make the outcome
  uncertain rather than successful (preserved).
- **Delegation cancellation policy** (`delegationPolicy.cancelPolicy`):
  - `cascade` (default): cancelling a parent attempts to cancel all non-terminal descendants.
  - `detach`: children continue and report into a cancelled parent (result stored, no resume).
- **Propagation:** the cancel API walks the descendant set via `rootTaskId` + `depth` (bounded),
  issuing CAS cancels per task. No multi-document transaction: partial cancellation is retried
  by the recovery sweeper (it already cancels tasks whose parent is cancelled — new rule).
- **Approval-time cancellation:** cancelling a task cancels pending approvals (already
  implemented); claimed grants are left for reconciliation, never re-granted.

## 5. Delegation architecture

### 5.1 Model

Delegation is a **child task**, not a nested call stack:

- Parent runtime (or an API user) calls `DelegationService.delegate`.
- Child task has `parentTaskId`, `rootTaskId`, `delegationDepth = parent.depth + 1`,
  `delegationContext`, `delegationBudget`, `deadlineAt`.
- Child runs on the same queue and runtime as any task. Recovery, fencing, approvals and
  receipts apply unchanged.

### 5.2 Service contract (proposed)

```ts
POST /api/v1/organizations/:orgId/tasks/:taskId/delegations
{
  "role": "researcher",
  "goal": "…",
  "context": { "facts": [...], "artifacts": [...] },   // ≤ 8 KB, sanitized
  "budget": { "maxSteps": 5, "maxCostUsd": 0.25, "timeoutSeconds": 300 },
  "deadlineAt": "2026-11-24T10:00:00Z",
  "wait": false
}
→ 201 { childTaskId, depth, status }

GET /api/v1/organizations/:orgId/tasks/:taskId/delegations
→ [{ childTaskId, role, status, depth, result? }]
```

Only an **orchestrator-capable** agent (or a human with `member+` role) may delegate.
The API verifies: caller membership, parent task not terminal, `canDelegate`, depth cap,
fan-out cap, child role allowed, child tools ⊆ parent tool ceiling, child budget ≤ parent
remaining.

### 5.3 Safety rules

| Rule | Enforcement |
|---|---|
| Depth limit | hard cap 3; checked before insert and on resume |
| Fan-out | ≤ 5 active children per parent, ≤ 20 total descendants |
| Cycle prevention | depth cap + root equality; no graph structure |
| Permission boundary | child `allowedTools` intersected with parent's; cannot add tools |
| Org isolation | child must have the same `organizationId`; enforced in service |
| Context handoff | explicit, size-capped, sanitized; never the full parent conversation |
| Result contract | `{ status, summary, artifacts[], usage, error? }`, bounded ≤ 16 KB |
| Budget | child budget reserved from parent remaining (CAS `$inc` on parent usage) |
| Cancellation | policy-driven cascade |
| Recovery | children recovered independently; parent failure does not silently lose children |

### 5.4 Failure semantics

- Child fails → parent receives `failed` result; parent decides whether to retry (new child) or
  fail. No automatic retry of the same child task.
- Parent fails/cancels → cascade per policy; orphaned non-terminal children are cancelled by the
  recovery sweeper.
- Worker crash mid-delegation creation: the child task insert is the commit point; if the parent
  retries the same logical delegation it must pass an `idempotencyKey` (unique per parent+role+
  goal hash) to avoid duplicates.

## 6. Provider & model strategy

### 6.1 Historical resolution proposal

The following list predates the immutable pinned v2 policy. The [B.4 sign-off](p29-5-2-prv03-reliability-signoff.md) governs physical advance. The [5.3a design review](p29-5-3a-design-review-report.md) proposes a local veto on the exact selected target; a healthy alternative cannot skip the frontier.

1. Agent `defaultModel` (provider + model) if set and healthy.
2. Organization `defaultLLMProvider`/`defaultModel`.
3. Platform defaults from config.
4. Fallback chain only for **retryable** failures (timeout, 429, 5xx) — never after a tool
   side effect started.

### 6.2 Registry changes

- Replace the in-memory `org:providerType` cache with a `ProviderResolver` that resolves
  credentials per execution (decrypt once, cache for the execution lifetime) and invalidates on
  provider config change (event-driven or TTL ≤ 60 s).
- Add `ModelProfile` (DB) with static fallback.
- Add per-provider health: consecutive failures → breaker open for `cooldownMs`; breaker state
  is **advisory** (one process may open it while another still calls) — acceptable because the
  fallback is best-effort, not a correctness guarantee.

### 6.3 Streaming

Existing adapters expose `chatCompletionStream`. Phase 2.9 does not add streaming to the agent
loop (tool-call assembly + partial persistence is a separate increment). The console remains
polling/event-driven. Mark as future work.

## 7. Context management

- `ContextBuilder` already trims history to the model window.
- Delegation context is injected as a **system message** with an explicit marker
  (`<delegation-context>`), never as raw parent transcript.
- Prompt-injection boundary: delegated content is untrusted; tool authorization never derives
  from it (permissions come from the agent profile).

## 8. Recovery & lifecycle invariants (preserved)

1. A stale worker cannot commit state (generation + owner fencing).
2. Recovery fails dead-lease tasks and marks in-flight receipts uncertain.
3. Approval resume is crash-safe (claim → execute → consume).
4. Budget counters are persisted, so a restart cannot reset them.
5. Terminal task states are immutable; retry is explicit.

## 9. Interfaces to implement (no code in this phase)

| Interface | Location | Purpose |
|---|---|---|
| `DelegationPort` | `packages/agent-runtime/src/core/ports.ts` | runtime-side creation/inspection of child tasks |
| `DelegationService` | `apps/api/src/services/delegation.service.ts` | validation, budgets, persistence |
| `ProviderResolver` | `packages/agent-runtime/src/services/` | credential + model + breaker |
| `CheckpointPort` | runtime ports | persist/restore step + usage |
