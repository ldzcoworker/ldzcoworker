# P29-3g.1 — Durable Execution Budget: Production Runtime Integration

**Increment:** P29-3g.1 only (no checkpoint write/restore, no recovery reconciliation).
**Status:** `P29-3g.1 BUDGET INTEGRATION SIGN-OFF: COMPLETE`
**Baseline verified against the repository before any change:** unit **472**, integration **186**
(api 165 + worker 21), E2E **9**, static **7/7**.
**After this increment:** unit **503**, integration **199** (api 165 + worker 34), E2E **9**, static **7/7**.

---

## 1. Audit findings (file/line evidence)

All line numbers in §1 refer to the **pre-change** files (verified before editing).
§9 lists the post-change locations.

### 1.1 Where provider calls are dispatched

| Concern | Evidence |
|---|---|
| Single provider invocation site in the loop | `packages/agent-runtime/src/core/agent-loop.ts:428-478` (`callProvider`), invocation at `:452-455` |
| Per-turn call site | `agent-loop.ts:207` (`const response = await this.callProvider(history)`) |
| Provider construction | `packages/agent-runtime/src/core/runtime-manager.ts:538-542` |
| Worker provider wrapper (metrics only) | `apps/worker/src/runtime/host.ts:146-167` |
| Provider-side request cap | `agent-loop.ts:429-435` (`maxTokens: this.cfg.maxOutputTokens`), set from `runtime-manager.ts:600` (`Math.min(employee.maxTokens, 8192)`) |
| Internal provider retries (pre-existing) | `packages/agent-runtime/src/adapters/base-http.adapter.ts:84` (`maxRetries ?? 2`), `:171-232` (`fetchWithRetry`) |
| Missing usage is normalized to zeros (pre-existing) | `base-http.adapter.ts:309-315` |

### 1.2 Where tool calls are dispatched

| Concern | Evidence |
|---|---|
| Loop → executor boundary | `agent-loop.ts:309-320` |
| Executor pipeline (registry → policy → permission → validation → approval → fence → receipt → sandbox → handler) | `packages/agent-runtime/src/tools/executor.ts:93-409` |
| Approval gate (suspends) | `executor.ts:147-179` |
| Ownership probe | `executor.ts:183-195`, `:286-301` |
| Idempotency receipt | `executor.ts:197-249`, completion `:369-373` |
| Logical invocation identity | `packages/agent-runtime/src/tools/receipts.ts:53-68` (`buildIdempotencyKey` = org:task:session:tool@version:argsHash) |
| Tool-call budget counter (attempt-local) | `agent-loop.ts:286-289` |

### 1.3 Where agent turns are counted

`agent-loop.ts:158-160` (`stepsUsed`, `toolCallsUsed` initialised per attempt), incremented at
`:199`. `maxSteps` is enforced at `:182-184` from `ExecutionLimits` (`:16-22`), which
`runtime-manager.ts:337-342` derives from the employee. **Nothing persisted this counter**, so a
retry/restart reset it — the defect this increment fixes.

### 1.4 Where token usage becomes available

`agent-loop.ts:210-223`: after the response, `response.usage` is accumulated and cost is estimated.
Unknown usage was impossible to express: `ChatCompletionResponse.usage` was required
(`packages/agent-runtime/src/interfaces/llm-response.interface.ts:24-33`) and the HTTP adapter
substituted `{0,0,0}` when the provider omitted it (`base-http.adapter.ts:309-315`) — i.e. a missing
measurement was silently converted to "free".

### 1.5 Where provider cost is estimated

`agent-loop.ts:214-223` via injected `estimateCost`; worker wiring
`apps/worker/src/runtime/host.ts:179-180` → `estimateCost()` from
`packages/agent-runtime/src/services/model-metadata.service.ts`.

### 1.6 Logical tool invocation identity

Deterministic per `(organization, task, session, tool@version, argumentsHash)`
(`receipts.ts:53-68`). This is stable across physical retries and is the identity the tool budget
reuses.

### 1.7 How the runtime obtains `executionGeneration`

`runtime-manager.ts:202` (`claimed.executionGeneration ?? 0`) from the atomic claim
(`packages/database/src/execution/fencing.ts:55-83`, `$inc: executionGeneration`).
It is passed to tools at `agent-loop.ts:316-318` and to the approved-resume path at
`runtime-manager.ts:406`.

### 1.8 How ownership is revalidated

`runtime-manager.ts:848-863` (`ownsExecution` → `ExecutionFencePort`), port definition
`packages/agent-runtime/src/core/ports.ts:64-70`, worker implementation
`apps/worker/src/runtime/ports.ts:547-559` → `assertTaskOwnership`
(`packages/database/src/execution/fencing.ts:90-106`: task running + generation + owner).
Additional probes: before each step (`runtime-manager.ts:574-577`), before/after every tool
(`executor.ts:183-195`, `:286-301`, `:346-367`), before every terminal commit
(`runtime-manager.ts:619`, `:658`, `:709`).

### 1.9 How budget exhaustion maps to task state

Before this increment: not at all (the budget service was unused). The only existing exhaustion
path was `LimitReachedError` → `limit_reached` → task `failed`
(`runtime-manager.ts:703-739`). The state machine
(`packages/shared/src/task-transitions.ts:31-40`) has **no** budget-specific status, so exhaustion
maps to existing `running → failed` with a machine-readable reason — no new status introduced.

### 1.10 Execution paths that bypass AgentLoop

**None.** `AgentRuntimeManager.executeTask` is the only entry point
(`apps/worker/src/workers/agent-execution.worker.ts:50`), and it is the only constructor of
`AgentLoop` (`runtime-manager.ts:549`). `apps/api` contains **no** import of
`AgentRuntimeManager`, `chatCompletion`, or `ToolExecutor` (repo-wide grep). Provider adapters are
reached only through `createProvider` (`host.ts:146-167`).

### 1.11 Additional findings that mattered

1. **Budget could never follow a retry.** `ExecutionBudgetModel` stores one document per task with
   `executionGeneration` (`packages/database/src/models/execution-budget.model.ts:51-56`), and
   `acquireBudgetLease` filters on it (`apps/worker/src/runtime/execution-budget.ts:190-233`).
   `ensureBudget` (`:122-161`) never advanced it, so a task retried on generation 2 could never
   acquire budget again (`NOT_CURRENT_GENERATION`). A minimal, fenced generation-adoption step was
   required (§6.1).
2. **Mongoose subdocuments are not spreadable.** The settlement merge
   `{ ...ZERO_DIMENSIONS, ...current.activeLease.estimated, ...input.actual }`
   (`execution-budget.ts:262`) silently charged zeros for every dimension omitted from `actual`,
   and any `{...doc.limits}` read produced zeros. Fixed with an explicit field-wise reader
   (`readDimensions`), covered by an integration test.
3. Lease conflicts (`LEASE_HELD`/`LEASE_UNCERTAIN`) and expired leases were already conservative:
   an expired lease is never stolen (`execution-budget.ts:167-233`).

---

## 2. Actual runtime budget call graph

```
apps/worker/src/index.ts
  └─ getRuntimeManager()                         host.ts:131
       ├─ deps { ports…, budget: budgetPort }    host.ts:152
       └─ createToolExecutor()                   host.ts:90
            └─ { …, budget: budgetPort }         host.ts:104

AgentRuntimeManager.executeTask                 runtime-manager.ts:146
  ├─ tasks.claimForExecution → generation       :189 / :202
  ├─ budget.ensureBudget(org, task, generation, derivedLimits)   :359
  │     └─ budgetPort.ensureBudget               budget-port.ts:77
  │          ├─ assertExecutionOwnership         ports.ts:547
  │          ├─ ensureBudget()  ($min limits)    execution-budget.ts:122
  │          ├─ advanceBudgetGeneration()        execution-budget.ts:370
  │          └─ getBudget() → BudgetState        execution-budget.ts:326
  ├─ AgentLoop{ budget }                         :647
  │    └─ per turn:  reserveTurn → provider → settleTurn
  │         ├─ budgetPort.reserve                budget-port.ts:114
  │         │    ├─ assertExecutionOwnership
  │         │    ├─ acquireBudgetLease (CAS)     execution-budget.ts:167
  │         │    └─ markBudgetExhausted on denial
  │         └─ budgetPort.settle                 budget-port.ts:188
  │              ├─ assertExecutionOwnership
  │              └─ settleBudgetLease (CAS)      execution-budget.ts:239
  └─ ToolExecutor.execute (from AgentLoop)       executor.ts:93
       ├─ approval gate (returns before budget)  :147
       ├─ budget.reserve({toolCalls:1})          :258
       ├─ receipts.begin                         :285
       ├─ handler                                :330
       ├─ budget.settle({toolCalls:1})           :456
       └─ receipts.complete                      :483
```

Every arrow that mutates budget state is scoped to
`{taskId, organizationId, executionGeneration}` and is preceded by an ownership check.

---

## 3. RuntimeBudgetPort

`packages/agent-runtime/src/core/budget.ts` (Mongoose-free; the only budget surface the runtime may
use):

```ts
export interface RuntimeBudgetPort {
  ensureBudget(input: EnsureBudgetInput): Promise<BudgetState>;
  reserve(input: ReserveBudgetInput): Promise<ReserveBudgetResult>;
  settle(input: SettleBudgetInput): Promise<SettleBudgetResult>;
  release(input: ReleaseBudgetInput): Promise<boolean>;   // only if provably not executed
  getState(input: BudgetLookupInput): Promise<BudgetState | null>;
}

interface BudgetScope {
  taskId: string;
  organizationId: string;
  executionGeneration: number;
  sessionId?: string;          // logical identity for audit, never authorization
}

type ReserveBudgetResult =
  | { ok: true; reservation: BudgetReservation; state: BudgetState }
  | { ok: false;
      code: 'BUDGET_EXHAUSTED' | 'BUDGET_LEASE_HELD' | 'BUDGET_LEASE_UNCERTAIN'
          | 'BUDGET_LEASE_LOST' | 'BUDGET_NOT_CURRENT_GENERATION' | 'BUDGET_NOT_FOUND';
      state?: BudgetState;
      exhaustion?: BudgetExhaustionReason;   // MAX_TURNS_EXCEEDED | …
      dimension?: BudgetDimension };         // turns | providerCalls | toolCalls | tokens | cost
```

Adaptation of the suggested interface (documented, not silent):

* `reserve` returns a **discriminated result** instead of throwing, because a refusal is a normal,
  terminal control-flow outcome (the operation must not start).
* `release` was added and is **restricted by contract** to operations that provably never started
  (used only before a receipt exists / before a provider request is dispatched).
* `getState` is organization-scoped and takes no generation (a read may legitimately observe a
  newer generation).

Errors (`core/errors.ts`): `BudgetExhaustedError` (`code` = machine-readable reason,
`retryable = false`), `BudgetRejectedError` (`BUDGET_LEASE_HELD`, `BUDGET_LEASE_UNCERTAIN`,
`BUDGET_LEASE_LOST`, `BUDGET_NOT_FOUND`, `BUDGET_SETTLEMENT_FAILED`), `ExecutionFenceLostError`
(`code = 'EXECUTION_FENCE_LOST'`). `LimitReachedError['limitType']` was widened to a shared
`ExecutionLimitType` so budget reasons flow through the existing limit/session/event path.

Both `AgentLoopConfig.budget` and `RuntimeManagerDeps.budget` (and `ToolExecutorDeps.budget`) are
**required** — a composition that forgets the durable budget is a type error, not a silent
bypass.

---

## 4. Worker adapter implementation

`apps/worker/src/runtime/budget-port.ts` (`createBudgetPort`, singleton `budgetPort` at `:239`):

| Port method | Implementation | Fencing |
|---|---|---|
| `ensureBudget` | `assertExecutionOwnership` → `ensureBudget()` (`$min`, never raises) → `advanceBudgetGeneration()` → re-read and verify generation | throws `ExecutionFenceLostError` when the task/generation is not owned |
| `reserve` | ownership check → `acquireBudgetLease` (single-document CAS over 7 dimensions + exclusive lease) | `BUDGET_NOT_CURRENT_GENERATION`; lease conflict → `LEASE_HELD`/`LEASE_UNCERTAIN`; denial persists `markBudgetExhausted` with the computed reason |
| `settle` | ownership check → `settleBudgetLease` (CAS on `{generation, leaseId}`) | failure is resolved to `NOT_CURRENT_GENERATION` vs `LEASE_LOST` vs `NOT_FOUND` |
| `release` | ownership check → `releaseBudgetLease` (matching lease only) | `false` when not owned or lease mismatch |
| `getState` | `getBudget(taskId, organizationId)` | organization-scoped query |

No second persistence layer was introduced: the adapter is a thin projection of the existing
`apps/worker/src/runtime/execution-budget.ts` primitives onto the core port.

### 4.1 Minimal primitive extension (documented compatibility change)

* `advanceBudgetGeneration` (`execution-budget.ts:370`): moves the budget's fencing column to a
  **strictly newer** generation only (`executionGeneration: { $lt: … }`). It never touches
  `consumed`, `limits`, `activeLease`, `status`, or `uncertain`. The adapter calls it only after
  ownership of the new generation has been proven against the task document, so a stale worker
  cannot adopt a budget. Without it, every retry would be permanently unable to acquire budget.
* `readDimensions` (`:66`) + `blockingDimension` (`:397`) + `classifyExhaustion` (`:418`) +
  `toBudgetState` (`:442`): explicit dimension reads (fixing the mongoose-subdocument spread
  defect) and deterministic dimension → reason mapping
  (`turns→MAX_TURNS_EXCEEDED`, `providerCalls→MAX_PROVIDER_CALLS_EXCEEDED`,
  `toolCalls→MAX_TOOL_CALLS_EXCEEDED`, tokens→`TOKEN_BUDGET_EXCEEDED`,
  `costMicros→COST_BUDGET_EXCEEDED`).
* Settlement merge now honours the documented "omitted dimensions fall back to the reservation"
  contract instead of charging zeros.

No change to receipt state transitions, approval claim/consume, side-effect leases, or the
recovery state machine.

---

## 5. Provider reservation / settlement behaviour

Per turn (`agent-loop.ts:364-391`):

1. `checkCancelled()` and `checkTimeout()` (`:430-431`).
2. In-memory guards (`maxSteps`, `maxTokens`, `maxCostUsd`) — retained as a fast local guard.
3. **`reserveTurn`** (`:312`): `reserve({ turns: 1, providerCalls: 1, inputTokens: estimate,
   outputTokens: maxOutputTokens, totalTokens: sum, costMicros: estimate })`;
   lease TTL = remaining timeout + 60 s so the lease outlives the request.
   A refusal **throws before dispatch** and the provider is never called.
4. Dispatch (`callProvider`, unchanged timeout/abort race).
5. Read usage honestly (`readUsage`, `:276`): unknown when the provider omitted it, when the adapter
   flagged `usageUnknown`, or when the vector is all zeros (indistinguishable from omission).
6. **`settleTurn`** (`:329`): known usage → complete actual vector (tokens, cost from the estimator,
   `turns: 1`, `providerCalls: 1`); unknown usage → settle with `uncertain: true`, charging the
   reservation and flagging the durable budget uncertain.
7. A **rejected settlement** (stale generation / lost lease) throws
   `ExecutionFenceLostError`; the loop returns `fenceLost: true` and the manager refuses to commit.

Failure behaviour:

| Outcome | Budget handling |
|---|---|
| Provider error / timeout / cancellation after dispatch | **conservative settlement** (reservation charged, budget marked uncertain), never released |
| Provider returns no usage | conservative settlement + `usageUnknown` on the result/session, `runtime.budget.uncertain` event |
| Reservation refused (capacity) | `BudgetExhaustedError` → `limit_reached`, `limitReached.type` = machine reason, no provider call |
| Reservation refused (lease held/uncertain) | `BudgetRejectedError` → `failed`, non-retryable, no provider call |
| Settlement rejected | fence-loss outcome, nothing committed |

**Enforcement strength (documented, not overclaimed):**
* Output tokens are bounded *at the provider* where supported (`max_tokens` ← `maxOutputTokens`) and
  reserved at that value; providers may still exceed it, so the reservation is a defensible
  estimate, not a mathematical upper bound.
* Input tokens are reserved from a `~/3.5 chars` estimate of the exact history and tool
  descriptors; the estimate can be low. Settlement may therefore overshoot a durable limit; the
  *next* reservation then fails (capacity CAS includes `consumed`). Enforcement is **conservative**,
  never a hard guarantee against provider overage.
* `providerCalls` counts **logical** calls. Pre-existing adapter-level retries
  (`base-http.adapter.ts:84`) can issue additional physical HTTP requests under one logical call;
  this increment introduced no new retries.
* Cost is charged at the model-price estimate; when the estimator cannot price a model, cost is not
  charged (documented residual).

---

## 6. Agent turn accounting

* Durable `turns` and `providerCalls` are reserved **before** each turn and settled after it
  (`agent-loop.ts:312-391`). One logical turn = one provider call, so both dimensions are reserved
  together and each is enforced independently by the durable budget.
* `validateLimits`/`maxSteps` remain (`agent-loop.ts:433-435`), so existing `maxSteps` behaviour is
  preserved *within* an attempt; the durable budget is the cross-attempt authority.
* **Reserved vs committed turns:** a turn is *reserved* (capacity held, exclusive lease) from just
  before dispatch until settlement. It becomes *committed* when the settlement increments
  `consumed`. A crash between dispatch and settlement leaves an uncommitted lease, which later
  becomes `LEASE_UNCERTAIN`; it is charged at the reservation on reconciliation — never silently
  dropped. `markBudgetExhausted` records the reason durably on refusal.
* Because `consumed` only ever increases and limits only ever tighten, a worker restart or a new
  generation cannot reset turns. Verified by integration test
  “consumed budget survives a new runtime attempt” (attempt 1 consumes 2, attempt 2 gets exactly 1
  more, attempt 2's outcome is `MAX_TURNS_EXCEEDED`).
* Derivation used by the manager (`deriveBudgetLimits`, `budget.ts`): `turns = maxSteps`,
  `providerCalls = maxSteps`, `toolCalls = maxSteps × 3`, `costMicros = ceil(maxCostUsd × 1e6)`;
  token ceilings keep the P29-3 platform defaults (200k input / 50k output / 250k total) because
  production previously had no token budget at all. Limits are never raised by a later attempt.

---

## 7. Tool-call accounting

Order in `ToolExecutor.execute` (`executor.ts`):

```
registry → policy → permission → validation →
approval gate (returns approval_required, NO budget) →
ownership probe → BUDGET RESERVE (toolCalls: 1) →
receipt begin (idempotency) → sandbox → ownership re-check →
side-effect lease → handler → ownership re-check → BUDGET SETTLE (toolCalls: 1) → receipt complete
```

* **Reserve before executing**; a refusal returns `status: 'budget_exhausted'` with the reason code,
  never reaches the handler, and creates no receipt.
* **Stable logical identity**: the lease id embeds the same idempotency key the receipt uses
  (`executor.ts:214-222`, `newLeaseId('tool', idempotencyKey)`), so a physical retry of one logical
  invocation cannot mint a fresh budget: a replayed/`in_flight`/non-idempotent-blocked receipt
  **releases** the reservation because nothing executed.
* **Approval semantics unchanged**: the gate runs first, so a suspended invocation consumes **no**
  tool-call budget (integration-tested). The approved-resume path in the manager
  (`runtime-manager.ts:479-513`) now refuses to **consume** a grant when the approved execution is
  budget-blocked — nothing ran, so the grant stays approved for a newer generation.
* **Fence lost before the handler** → reservation released (provably not executed) and
  `EXECUTION_FENCE_LOST` returned.
* **Fence lost after the handler** → the reservation is neither settled nor released (the side
  effect may exist); the receipt is left `running` for the existing stale sweep, and
  `EXECUTION_FENCE_LOST` is returned.
* **Rejected settlement after execution** → the outcome is never published as success
  (`EXECUTION_FENCE_LOST` / `BUDGET_SETTLEMENT_FAILED`), and the receipt is left `running` so
  recovery marks it uncertain.
* **Handler timeout/cancel/throw** → conservative settlement (reservation charged, budget flagged
  uncertain).

### Crash-safety rule (explicit)

Reservation + receipt + side effect span **three MongoDB documents and an external effect**; they
are **not** atomic. We do not claim they are:

| Window | State | Accounting |
|---|---|---|
| reserve → crash before receipt | lease active, no receipt | tool provably did not run (no receipt), but the lease is charged on reconciliation; no auto-release in this increment (§11) |
| receipt running → crash before handler | receipt `running` | existing stale sweep marks `interrupted`+uncertain; lease stays accounted |
| during side effect | receipt `running`, side-effect lease held | outcome uncertain; no auto-retry; lease stays accounted |
| after side effect → crash before settlement | receipt `running`, side effect may exist | uncertain; the reservation is charged, never released |
| settlement done → crash before receipt complete | receipt `running`, budget committed | recovery marks the receipt uncertain; budget is correct (charged once) |

Non-idempotent reservations are never released automatically.

---

## 8. Ownership / fencing behaviour

* Every state-changing budget call goes through the worker adapter, which calls
  `assertExecutionOwnership` (task `running` + matching `executionGeneration` + matching
  `executionOwner`) **before** touching the budget document.
* The durable budget independently CASes on `executionGeneration` and `activeLease.leaseId`, so even
  a bypassed ownership probe cannot settle another generation's lease.
* Organization scope is part of every query (`taskId + organizationId`), and `advanceBudgetGeneration`
  is itself tenant-scoped.
* `reserve`/`settle` on a foreign organization cannot read or mutate another tenant's budget
  (integration-tested: no document created, limits/consumed/lease unchanged).
* Generation adoption only moves the fencing column forward and only after ownership is proven; the
  previous generation's lease is preserved, so a takeover cannot erase consumed budget or steal an
  in-flight reservation.

---

## 9. Exact files changed

**Created**

| File | Purpose |
|---|---|
| `packages/agent-runtime/src/core/budget.ts` | `RuntimeBudgetPort`, dimensions, reasons, `deriveBudgetLimits`, `microUsd`, `newLeaseId`, failure→error mapping |
| `packages/agent-runtime/src/core/budget.fixture.ts` | In-memory port doubles for unit tests (strict + permissive); excluded from build |
| `packages/agent-runtime/src/core/agent-loop.budget.test.ts` | Loop-level budget unit tests (11) |
| `packages/agent-runtime/src/tools/executor-budget.test.ts` | Executor budget unit tests (11) |
| `apps/worker/src/runtime/budget-port.ts` | Real Mongo/fenced adapter + `budgetPort` singleton |
| `apps/worker/src/runtime/budget-exhaustion-classification.test.ts` | Retry-classification unit tests (8) |
| `apps/worker/src/test-utils/budget.ts` | Permissive port for non-budget suites |
| `apps/worker/src/__integration__/p29-3g-1-budget-runtime.integration.test.ts` | Real MongoDB integration suite (13) |
| `docs/phase-2.9/p29-3g-1-budget-runtime-report.md` | This report |

**Modified**

| File | Change |
|---|---|
| `packages/agent-runtime/src/core/agent-loop.ts` | required `budget`; reserve/settle per turn; honest usage reading; fence/budget error results; safe event emission |
| `packages/agent-runtime/src/core/runtime-manager.ts` | required `budget`; `ensureBudget` before execution; pass port to loop; `fenceLost` and `budgetStop` handling; approval grant not consumed on budget refusal |
| `packages/agent-runtime/src/core/errors.ts` | `BudgetExhaustedError`, `BudgetRejectedError`, `ExecutionFenceLostError`, `ExecutionLimitType` |
| `packages/agent-runtime/src/core/runtime-events.ts` | `runtime.budget.uncertain`, `runtime.budget.exhausted` |
| `packages/agent-runtime/src/core/tool-executor.interface.ts` | `status: 'budget_exhausted'` |
| `packages/agent-runtime/src/tools/executor.ts` | required `budget`; reservation before receipt; release/settle discipline; `budgetErrorResult` |
| `packages/agent-runtime/src/interfaces/llm-response.interface.ts` | `usageUnknown?: boolean` |
| `packages/agent-runtime/src/adapters/base-http.adapter.ts` | flag omitted usage as unknown instead of implying zero |
| `packages/agent-runtime/src/index.ts` | export the port, helpers and new errors |
| `packages/agent-runtime/tsconfig.json` | exclude `*.fixture.ts` from the build |
| `packages/agent-runtime/src/core/{agent-loop,runtime-manager,approval-flow}.test.ts`, `src/tools/{tools,fencing}.test.ts` | supply the now-required budget port (assertions unchanged; one additive approval test) |
| `apps/worker/src/runtime/execution-budget.ts` | `readDimensions`, `advanceBudgetGeneration`, `blockingDimension`, `classifyExhaustion`, `toBudgetState`; correct settlement merge |
| `apps/worker/src/runtime/host.ts` | wire `budgetPort` into the manager and the tool executor; budget metrics/log events |
| `apps/worker/src/observability/metrics.ts` | bounded `ai_coworker_budget_events_total` counter |
| `apps/worker/src/__integration__/approval-races.integration.test.ts` | supply a permissive budget port (approval/receipt assertions untouched) |

Nothing was deleted, skipped, or weakened. No existing test assertion was relaxed; the only edits to
existing tests are the new required dependency.

---

## 10. Test results

### 10.1 Full regression (fresh runs)

```
pnpm typecheck        → 7/7 projects pass
pnpm -r lint          → 7/7 projects pass
pnpm build            → 7/7 projects pass
pnpm test             → 503 unit tests pass
                        shared 88 · agent-runtime 174 · web 49 · worker 34 · api 158
pnpm test:integration → 199 integration tests pass
                        api 165 · worker 34 (was 21)
pnpm e2e              → 9 passed
```

Baseline deltas: unit **+31** (runtime +23, worker +8), worker integration **+13**. API unit and
integration counts are unchanged (158 / 165). E2E unchanged (9).

### 10.2 Required tests → evidence map

| Required | Where | What it proves |
|---|---|---|
| **A** Real AgentLoop budget enforcement | `agent-loop.budget.test.ts` (provider called exactly `providerCalls`), integration `INTEGRATION: AgentLoop enforces the durable provider-call budget` (fake provider, real Mongo, limit 2 → 2 calls, `MAX_PROVIDER_CALLS_EXCEEDED`, `exhaustedReason` persisted), plus the manager-level “durable provider limit wins over maxSteps” (0 provider calls) | provider never invoked beyond the limit; refusal prevents dispatch |
| **B** Durable consumption | integration “consumed budget survives a new runtime attempt” (attempt 1 → 2 consumed, retry gen 2 → exactly 1 more call, `MAX_TURNS_EXCEEDED`, counters persisted, generation adopted without reset); unit “a new attempt cannot reset consumed turns” | retry/restart cannot reset consumed budget |
| **C** Concurrent reservation | integration “lets exactly one of two concurrent reservations win” (real CAS) + “a second loop attempt is refused while the first holds the lease” (deterministic interleaving via provider gate) | only the permitted reservation succeeds |
| **D** Lost execution ownership | integration “rejects stale settlement and keeps the reservation accounted for” (B claims gen+1 while A is inside the provider call, A settles late → `fenceLost`, consumed 0, lease still present, budget generation = B's) | stale settlement/success rejected; reservation retained |
| **E** Unknown usage | unit + integration “unknown provider usage is charged conservatively” (`uncertain=true`, reservation charged, `usageUnknown` reported, never zero) | conservative accounting, no zero-conversion |
| **F** Tool budget | unit `executor-budget.test.ts` (blocks handler, no receipt, release/settle discipline) + integration “blocks the excess invocation before any receipt or side effect” (real ToolExecutor + real receipts, 1 execution, 1 receipt) + “the host-built tool executor enforces the durable budget” (`createToolExecutor()`) | real tool path enforces the durable budget |
| **G** Approval safety | integration “does not consume a tool-call budget for an approval-suspended invocation” (consumed 0, pending approval intact, then approved call charges exactly 1); unit “does not reserve any budget for an approval-suspended invocation”; `approval-flow.test.ts` “does not consume a grant when the approved execution is budget-blocked” | no premature consumption, no bypass |
| **H** Cross-tenant isolation | integration “organization B can neither read nor modify organization A budget” | org isolation for read/reserve/ensure |
| **I** Exhaustion classification | `budget-exhaustion-classification.test.ts` (all 5 reasons → `budget_exhausted`, `retryable=false`, `withRetryDeadline` attempts once; lease conflict → `uncertain`, fence → `ownership_lost`) | exhaustion never retried, never a transient provider failure |
| **J** Observability failure isolation | unit “keeps budget accounting correct when the event pipeline throws”; integration “completes and settles correctly when the logger throws” | observability cannot change budget correctness |

Real MongoDB is used for every CAS/ownership/fencing assertion; providers and tool handlers are
deterministic fakes; no paid API call is made.

---

## 11. Remaining crash windows

Inherited gaps that this increment does **not** close (all deliberately out of scope):

1. **Expired/active lease reconciliation** — a worker that crashed with an active lease leaves the
   budget unacquirable until that lease expires (`LEASE_HELD` → `LEASE_UNCERTAIN`). The reservation
   is charged conservatively on reconciliation, and **no automatic release** happens in this
   increment, so the task blocks until an operator/recovery step settles it. This is the largest
   operational gap (deferred to P29-3g.2).
2. **Provider cost/tokens are estimates at reservation time** — settlement can overshoot a limit; the
   *next* reservation fails. Conservative, not a mathematical cap.
3. **Logical vs physical provider calls** — adapter-level retries (pre-existing) can issue more HTTP
   requests than `providerCalls` records.
4. **Budget reservation vs external side effect** — not atomic (documented matrix in §7); a crash
   between reservation and settlement charges the reservation and requires reconciliation.
5. **No checkpoint writes/restoration** — an attempt always restarts from the persisted message
   history; budget is reconciled per turn, but step-level resume does not exist.
6. **`EXECUTION_DEADLINE_EXCEEDED`** exists in the vocabulary but the deadline is still enforced by
   the in-memory loop timer (durable deadline migration deferred).
7. **Session created before `ensureBudget`** — on an ownership loss detected during
   `ensureBudget`/approval-claim, the session stays `active` until the recovery sweep (pre-existing
   pattern, unchanged); the new owner's `findActiveByTask` guard can then skip until recovery runs.

---

## 12. Risks deferred to P29-3g.2 / P29-3g.3

**P29-3g.2 (recovery & lease reconciliation)**
1. Reconcile expired leases: settle from the recorded reservation, mark `uncertain`, and unblock the
   task — with a concurrency test against real MongoDB.
2. Make recovery consume budget state so a reclaimed task cannot re-spend a lease.
3. Reconcile in-flight receipts against their budget reservations (window 2/5/6 in
   `p29-3-crash-window-matrix.md`).
4. Decide the operator path for `status: 'exhausted'` budgets (currently terminal per task, by
   design: retries cannot reset consumption).

**P29-3g.3 (checkpoints & durable deadlines)**
5. Write checkpoints per committed step with the budget version, and restore on retry.
6. Migrate the execution deadline to durable state (`EXECUTION_DEADLINE_EXCEEDED`).
7. Consider per-invocation budget ledger if "one charge per logical invocation" must survive a
   *settled* retry of an idempotent tool; today it is enforced by receipt replay + reservation
   release, not by a durable invocation ledger.
8. Budget dashboards/alerts on `ai_coworker_budget_events_total`.

---

## 13. Acceptance criteria

- [x] Real AgentLoop uses durable budgets
- [x] Worker host constructs the real budget adapter (`host.ts:104`, `:152`; host-built executor
      integration-tested)
- [x] Provider calls require successful reservation
- [x] Tool calls require successful reservation
- [x] Agent turns are durably accounted for
- [x] Retry/restart cannot reset consumed budget
- [x] Budget exhaustion prevents additional work
- [x] Unknown usage is accounted for conservatively
- [x] Stale generations cannot settle budgets
- [x] Approval/receipt/fencing invariants remain intact
- [x] Concurrent budget tests pass (real MongoDB CAS)
- [x] Real runtime integration tests pass
- [x] Cross-tenant tests pass
- [x] Full regression passes (typecheck, lint, build, unit, integration, E2E)

Crash-safe recovery is explicitly **not** claimed: recovery, checkpoint restoration and expired-lease
reconciliation are P29-3g.2/P29-3g.3.

---

`P29-3g.1 BUDGET INTEGRATION SIGN-OFF: COMPLETE`
