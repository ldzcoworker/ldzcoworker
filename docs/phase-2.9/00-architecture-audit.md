# Phase 2.9 — 00 Architecture Audit

**Date:** 2026-11-23
**Scope:** Repository audit only. No production code changed.
**Baseline verification (executed before this audit):** typecheck 7/7 · lint 7/7 · build 7/7 · unit 403 · integration 115 (API 103 / Worker 12) · E2E 6.

## 1. Method

1. Enumerated workspace packages, apps, models, routes, pages and runtime modules.
2. Read the actual implementation of the runtime, executor, fencing, approvals, receipts, recovery, worker host, queue, realtime and auth paths.
3. Ran targeted greps to verify or falsify each claimed Phase 2.8 capability (not trusting the debt matrix).
4. Classified every finding: **VERIFIED** (source + tests), **PARTIAL**, **MISSING**, **UNKNOWN**.
5. Recorded contradictions between documentation and source.

Commands used are reproducible (`Get-ChildItem`, `Select-String`, plus the six verification scripts). Environment observed: MongoDB 8.0.3 **standalone**, Redis 8.10.3, Docker Desktop, Chromium/Playwright.

## 2. Repository structure (verified)

```
apps/api        Express REST /api/v1 + WebSocket /ws + recovery scheduler
apps/worker     BullMQ consumers + Agent Runtime host + heartbeat registry
apps/web        React 18 + Vite + Tailwind + TanStack Query
packages/shared        types, Zod schemas, task transition policy, constants
packages/config        validated environment (zod)
packages/database      Mongoose models + outbox + fencing + grant lifecycle
packages/agent-runtime native AgentLoop, RuntimeManager, providers, tools
docs/                  phase-2.8 debt matrix; phase-2.9 (this set)
infrastructure/        EMPTY directory (README references it)
```

Package boundaries are respected: apps depend on packages; `agent-runtime` does not import
database/API/worker code; persistence is injected through ports.

## 3. Findings

### 3.1 Runtime & execution

| # | Area | File | Finding | Class | Consequence | Action |
|---|---|---|---|---|---|---|
| R1 | Execution lifecycle | `packages/agent-runtime/src/core/runtime-manager.ts` | Claim → session (resume or create) → context → loop → terminal; supports suspend/approval resume; cancellation polling every 2 s; hard timeout via `AbortController`. | VERIFIED | Solid base for Phase 2.9. | Reuse; add budgets beyond employee defaults. |
| R2 | Fencing | `packages/database/src/execution/fencing.ts` | `claimTaskExecution` increments `executionGeneration`, records `executionOwner`; `assertTaskOwnership` requires running + generation + owner; terminal writes use `completeTaskExecution` / `failTaskExecution`. | VERIFIED | Stale workers cannot commit state. | Preserve exactly. |
| R3 | Side-effect lease | same file + `tools/executor.ts` | `executionLockedUntil` acquired before handler, released after; recovery skips locked tasks (`skippedActiveExecution`). | VERIFIED | Narrows reclaim-during-tool window. | Keep; document residual window (see ADR-010). |
| R4 | Budgets | `core/agent-loop.ts` | Enforced: `maxSteps` (1..100), `maxToolCalls` (≤200), `timeoutSeconds` (10..3600), `maxTokens`, `maxCostUsd` (checked before each model request). | VERIFIED | Per-employee budgets work. | Extend with org quotas, task overrides, delegation budgets. |
| R5 | Retry policy | `apps/worker/src/runtime/retry-policy.ts` | Implemented + 16 unit tests, **not imported by any production module**. | PARTIAL | Failed executions are terminal; retry is manual. | Wire into queue/runtime after budgets (P29-4). |
| R6 | Delegation | `packages/database/src/models/task.model.ts` | No `parentTaskId`/depth/fan-out fields; no delegation service. `metadata` is untyped. | MISSING | Multi-agent orchestration impossible today. | Add explicit delegation model (P29-6). |
| R7 | Long-running tasks | `runtime-manager.ts`, `worker-registry.ts` | Single BullMQ job per task; heartbeat exists but the job lock is not extended per execution; no checkpoint/resume mid-loop (only approval suspension). | PARTIAL | Tasks longer than lock duration are at risk. | Add lease renewal + checkpointing (P29-4/7). |
| R8 | Memory | `employee.model.ts` (`memoryScopes`) | Field is declared and validated but **never read** by runtime. | MISSING | No memory feature despite schema. | Defer; remove or implement deliberately (ADR-013). |

### 3.2 Tools, approvals, receipts, sandbox

| # | Area | File | Finding | Class | Consequence | Action |
|---|---|---|---|---|---|---|
| T1 | Registry/executor | `tools/registry.ts`, `tools/executor.ts` | Code-only registry; pipeline: registry → permission (default deny) → approval gate → receipt → sandbox handler; output/time caps; `SafeToolExecutor` fallback. | VERIFIED | Trusted-native tool path is production-grade. | Reuse for external tools behind adapters. |
| T2 | Approval lifecycle | `tools/approval.ts`, `database/execution/approval-grants.ts` | `approved → claimed → consumed`; claim bound to session+toolCall+generation; newer generation may supersede older claim; expiry sweeper; no automatic re-grant. | VERIFIED | Crash-safe approvals. | Preserve; add policy objects for per-tool rules. |
| T3 | Receipts | `models/tool-execution-receipt.model.ts`, `tools/receipts.ts` | Unique idempotency key (org+task+session+tool@version+argsHash), duplicate states (completed/in_flight/failed/interrupted), `uncertain` + `reconciliation`, generation binding. | VERIFIED | At-most-once for non-idempotent tools. | Keep; add operator reconciliation endpoint/UI. |
| T4 | Sandbox | `tools/sandbox.ts` | Docker: `--network none`, `--read-only`, tmpfs, non-root, cap-drop, memory/CPU/PID limits; fail-closed when engine/image missing; `TOOL_SANDBOX_MODE=local|docker`. | VERIFIED | Real OS isolation. | Extend with per-tool mounts/limits; keep fail-closed. |
| T5 | External/MCP tools | — | No integration adapters, no MCP client/server, no tool installation model; registry is compiled code only. | MISSING | Cannot add SaaS/API tools without redeploy. | Design `ToolInstallation` + adapter layer (P29-7). |
| T6 | Tool versioning | `tools/registry.ts` | Version string exists; registry keys by name+version but only one version registers; executor resolves enabled name only. | PARTIAL | Cannot run two versions or pin per agent. | Add version resolution in tool platform increment. |
| T7 | Credential isolation | `models/llm-provider-config.model.ts` | Provider API keys AES-256-GCM encrypted at rest; tool credentials do not exist yet. | PARTIAL | Provider secrets handled; integration secrets undefined. | `CredentialReference` + envelope encryption (P29-7). |

### 3.3 Providers & models

| # | Area | File | Finding | Class | Consequence | Action |
|---|---|---|---|---|---|---|
| P1 | Adapters | `adapters/*.adapter.ts` | DeepSeek, Qwen, OpenAI, OpenAI-compatible share `BaseHttpAdapter`; factory switch on `LLMProviderType`. | VERIFIED | No provider hardcoded in core loop. | Keep interface; add registry metadata. |
| P2 | Model metadata | `services/model-metadata.service.ts` | Static table: context window, pricing, tool support, streaming; `estimateCost`, `supportsToolCalling`. | PARTIAL | New models require code changes. | Move to DB-backed `ModelProfile` with static fallback (P29-5). |
| P3 | Provider registry | `services/provider-registry.service.ts` | In-memory cache keyed `org:providerType`; comment says production decryption is future work. | PARTIAL | No eviction on key rotation; multi-process caches diverge. | Replace with per-execution resolution + cache invalidation. |
| P4 | Fallback/health | — | No circuit breaker, no fallback provider, no per-provider health state. | MISSING | One provider outage fails tasks. | Add fallback chain + breaker (P29-5). |
| P5 | Stale config | `packages/config/src/index.ts` | `OPENCLAW_BASE_URL`/`OPENCLAW_API_TOKEN` exist with no adapter; `DEFAULT_LLM_PROVIDER` accepts `alibaba|deepseek|openclaw` while `LLMProviderType` is `deepseek|qwen|openai|openai-compatible` (no `alibaba`/`openclaw` mapping). | UNKNOWN (dead/inconsistent config) | Operators can set a default provider the runtime cannot resolve. | Align enums, remove dead vars (P29-2). |

### 3.4 API, security, realtime

| # | Area | File | Finding | Class | Consequence | Action |
|---|---|---|---|---|---|---|
| S1 | Access token storage | `apps/web/src/auth/AuthContext.tsx` | Access token persisted in `localStorage` (`ac.auth`) and sent as Bearer. | VERIFIED (risk) | XSS steals 15-minute tokens. | Memory-only + refresh cookie (P29-1). |
| S2 | Refresh cookie | `apps/api/src/routes/auth.routes.ts` | `httpOnly`, `secure` in production, `sameSite: strict`, path `/api/v1/auth`, 7 d, rotated on refresh. | VERIFIED | Good baseline; no reuse detection. | Add rotation reuse detection + CSRF token. |
| S3 | Rate limiting | `auth.routes.ts` | Only login/register limiters; no global/API/tool limits. | PARTIAL | Abuse of task creation, uploads, WS. | Redis-backed global + per-org limits (P29-1). |
| S4 | WebSocket | `apps/api/src/realtime/ws-server.ts` | Token auth at upgrade, membership loading, per-org rooms, durable replay by sequence, sanitization. No origin validation, `maxPayload`, connection caps, message rate limits or idle timeout. | PARTIAL | CSWSH and resource-exhaustion risk. | Harden (P29-1). |
| S5 | RBAC | `middleware/auth.middleware.ts` | `requireAuth`, `requireOrgRole`, `requireOrgContext`, `optionalAuth`; authorization uses URL `:orgId`/`:id`; services re-verify membership. | VERIFIED | Cross-org reads return 404, foreign writes 403 (tested). | Keep; add agent-scoped principals. |
| S6 | Correlation | `middleware/request-context.ts` | `X-Request-ID` accepted/generated; propagated into queue job payload and worker processor logs. Runtime/tool logs lack it; no logger child context. | PARTIAL | Trace stops at runtime boundary. | Context propagation (P29-3). |
| S7 | Global input limits | `server.ts` | `express.json({limit:'10mb'})`, helmet, CORS allowlist; no request-size policy per route. | PARTIAL | 10 MB JSON is generous. | Tune + per-route limits. |
| S8 | Audit log | — | Task/approval events exist (`TaskEvent`), but no dedicated security/admin audit stream. | MISSING | Admin actions not attributable. | `AuditLog` model (P29-1). |

### 3.5 Worker, queues, recovery, observability

| # | Area | File | Finding | Class | Consequence | Action |
|---|---|---|---|---|---|---|
| W1 | Heartbeat | `models/worker-heartbeat.model.ts`, `runtime/worker-registry.ts` | Register/beat/drain/stop; liveness used by recovery and runtime session recovery. | VERIFIED | Stale worker detection works. | Expose health/metrics (P29-3). |
| W2 | Queues | `shared/constants`, `workers/index.ts` | `orchestration` and `agent-execution` consumed; **no producer enqueues orchestration jobs** (only a comment in recovery). | PARTIAL (dead queue) | Wasted concurrency and confusing ops. | Either use for delegation/planning or remove (P29-6). |
| W3 | Queue producers | `apps/api/src/lib/queue.ts` | Deterministic job id `task-<id>`, fail-fast Redis, terminal-job removal to allow re-runs, 3 s enqueue timeout. | VERIFIED | Duplicate delivery controlled. | Preserve. |
| W4 | Retry of failed jobs | `workers/agent-execution.worker.ts` | No BullMQ `attempts`/backoff; failures are terminal and task-level. | PARTIAL | Transient provider errors require manual retry. | Retry classification (P29-4). |
| W5 | Health endpoints | `apps/api/src/routes/health.ts` | `/health` (deps), `/health/live`, `/health/ready`. No worker/queue/runtime health. | PARTIAL | Ops cannot see backlog or dead workers. | Add `/ops/health` + metrics (P29-3). |
| W6 | Metrics | — | No Prometheus/metrics endpoint, no counters/histograms, no approval wait time. | MISSING | Blind operations. | Metrics layer (P29-3). |
| W7 | Uncertain executions | `recovery.service.ts`, receipts | Uncertain receipts + interrupted recovery exist; no UI/API list for operators. | PARTIAL | Reconciliation requires DB access. | Ops API + UI (P29-8). |
| W8 | Logger context | `lib/logger.ts` | `createLogger(module, context)` exists; callers pass ad-hoc fields; no request/worker/task child logger. | PARTIAL | Inconsistent fields, no trace threading. | Child context (P29-3). |

### 3.6 Frontend

| # | Area | File | Finding | Class | Consequence | Action |
|---|---|---|---|---|---|---|
| F1 | Routes | `apps/web/src/App.tsx` | `/`, `/employees`, `/employees/:id`, `/tasks`, `/tasks/:id`, `/approvals`, `/tools`, `/organization`; no `/settings` route although sidebar links to it → falls into `*` redirect. | PARTIAL (dead link) | Confusing UX; no settings surface. | Settings page or remove link (P29-9). |
| F2 | Dashboard | `DashboardPage.tsx` | Health query + "Recent Activity Placeholder"; statistics endpoint exists but unused there. | PARTIAL | Dashboard not operational. | Real data (P29-9). |
| F3 | Progress | `TasksPage.tsx`/`TaskDetailPage.tsx` | Polling while active; step counts available from execution inspector; no percentage semantics. | PARTIAL | Progress UI imprecise. | Step-based progress (P29-9). |
| F4 | Resilience | `apps/web/src` | No error boundary, no shared empty/error components (per-page ad hoc). | MISSING | One render error blanks the app. | Error boundary + states (P29-9). |
| F5 | Auth | `AuthContext.tsx` | Token in localStorage; boot distinguishes 401/403 from transient errors. | PARTIAL | See S1. | P29-1. |
| F6 | Realtime | `lib/ws.ts` | Authenticated WS with sequence cursor on reconnect, dedupe, injected socket for tests. | VERIFIED | Correct convergence with polling fallback. | Keep. |

### 3.7 Data & infrastructure

| # | Area | Finding | Class | Consequence |
|---|---|---|---|---|
| D1 | MongoDB topology | Standalone (`hello.setName` undefined; `replSetGetStatus` unavailable). No multi-document transactions. | VERIFIED | Cross-document operations must be CAS + idempotent recovery. |
| D2 | Indexes | Task: status+org, idempotency unique sparse, executionGeneration; Receipt: unique key, stale index, org+status; Approval: pending/task indexes; Realtime: org+sequence unique. | VERIFIED | Reasonable. Some duplicate-index warnings were removed in 2.8. |
| D3 | Deployment | Only `.env.example`; `infrastructure/` empty; no Dockerfile/compose/CI files. | MISSING | No reproducible deployment. |
| D4 | Test infra | 34 source test files; E2E 4 specs / 6 tests; integration harness refuses unsafe DB drops and fails loudly if Mongo/Redis absent. | VERIFIED | Strong integration base. |
| D5 | Model count | 15 models; no Agent/AgentVersion/Integration/ToolInstallation/ExecutionMetric/AuditLog/Credential. | VERIFIED | Gaps for 2.9. |

## 4. Verification of reported limitations

| Reported limitation | Verdict | Evidence |
|---|---|---|
| MongoDB standalone, no transactions | **CONFIRMED** | `hello.setName` undefined; integration test asserts `withTransaction` rejects. |
| External side effects not exactly-once | **CONFIRMED** | Receipt/fence design documents at-most-once; race tests accept the residual window. |
| Operator cancellation can race in-flight tool | **CONFIRMED** | Cancel CAS allows `running→cancelled`; lease only respected by recovery, not by cancel. |
| Lease and fencing are separate mechanisms | **CONFIRMED** | `executionGeneration` vs `executionLockedUntil` + separate helpers. |
| Retry policy not wired | **CONFIRMED** | No production import of `retry-policy.ts`. |
| Logger context incomplete | **CONFIRMED (PARTIAL)** | `createLogger` supports context; no child logger propagation. |
| Access token in localStorage | **CONFIRMED** | `auth/AuthContext.tsx` `ac.auth`. |
| WS/API hardening incomplete | **CONFIRMED** | No origin check, payload cap, connection/message limits; only auth-route rate limits. |
| Dashboard/settings/monitoring incomplete | **CONFIRMED** | Placeholder activity; no settings route; health-only dashboard. |
| Worker/queue health and metrics incomplete | **CONFIRMED** | No metrics endpoint; `/health` covers API dependencies only. |

## 5. Stale or contradictory documentation

| Document | Claim | Reality |
|---|---|---|
| `README.md` | references `infrastructure/` with Docker/deployment configs | directory empty |
| `phase-2.8-debt-matrix.md` G1 | "DONE (first 5 suites, 36 tests)" | now 11 API suites / 103 tests + 2 worker suites / 12 tests |
| `phase-2.8-debt-matrix.md` A4 | "retry policy" | not wired (matrix notes it) |
| `packages/config` | `OPENCLAW_*` env vars; `DEFAULT_LLM_PROVIDER` enum `alibaba|deepseek|openclaw` | no adapter for `openclaw`; `alibaba` ≠ domain `LLMProviderType` (`deepseek|qwen|openai|openai-compatible`); conflicts with the rule against OpenClaw runtime |
| Employee schema | `memoryScopes` | unused by runtime |
| `apps/worker` | consumes `orchestration` | no producer exists |

## 6. Test infrastructure inventory

- Unit: 34 files (shared 88, runtime 151, web 40, worker 16, api 108 = 403 tests).
- Integration: API 11 suites / 103 tests (Mongo/Redis/Docker), worker 2 suites / 12 tests.
- E2E: 4 specs / 6 tests (execution, approval, reconnect, isolation ×2, realtime).
- Harness: `apps/api/src/test-utils/db.ts` refuses unsafe DB names, drops DB, syncs indexes; `apps/worker/src/test-utils/env.ts` + `vitest.integration.config.ts`.

## 7. Unresolved questions (require product/architecture decision)

1. Should `Employee` be renamed `Agent` (with a compatibility alias), or remain the domain term?
2. Is the `orchestration` queue reserved for a future planner/CEO agent, or should it be deleted?
3. Do we need an organization-level spend quota, or only per-agent budgets?
4. Are external integrations a Phase 2.9 requirement, or can they be deferred to 2.10?
5. Which deployment target is authoritative (single VM + Docker Compose vs Kubernetes)?
6. Is MongoDB replica-set migration acceptable in 2.9 (enables transactions), or must CAS-only remain mandatory?
7. Memory scopes: delete the unused field or schedule a memory phase?
