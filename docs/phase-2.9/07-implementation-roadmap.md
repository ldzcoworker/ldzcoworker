# Phase 2.9 — 07 Implementation Roadmap

**Status:** Proposed. No production code changed.
**Rule:** Each increment is independently shippable, tested and reversible. Security and data
integrity precede advanced agent capabilities.

## 1. Prioritization

| Rank | Criterion | Consequence |
|---|---|---|
| 1 | Security / data integrity | P29-1 before any new surface |
| 2 | Architectural dependency | observability before budgets, budgets before delegation |
| 3 | Operational value | health/metrics before UI polish |
| 4 | User-facing value | console after APIs exist |
| 5 | Implementation risk | small increments with feature flags |

## 2. Dependency graph

```mermaid
flowchart LR
  A[P29-1a Session security] --> B[P29-1b Edge & WS hardening]
  B --> C[P29-2 Observability foundation]
  C --> D[P29-3 Budgets, retry, long-running]
  C --> E[P29-4 Agent registry & profiles]
  D --> E
  C --> F[P29-5 Provider & model registry]
  D --> F
  E --> G[P29-6 Delegation]
  C --> H[P29-7 Tool platform]
  A --> H
  B --> I[P29-8 Deployment baseline]
  C --> I
  C --> J[P29-9 Operations console]
  D --> J
  G --> J
  H --> J
  J --> K[P29-10 Deferred: streaming / MCP / memory]
```

## 3. Increments

---

### P29-1a — Session security (memory-only token, refresh family, CSRF) — **IMPLEMENTED**

> **Implemented 2026-11-23.** Evidence: `p29-1a-security-test-report.md`; migration/rollback:
> `p29-1a-migration-and-rollback.md`. Amended design: `p29-1a-security-amendment.md`.
> The authoritative model is a **single session-family document** with a current-token hash +
> generation and one bounded previous hash (not a document per token). Rotation is a
> single-document CAS; a legitimate concurrent refresh gets `409 REFRESH_RACE` within a bounded
> grace window; reuse outside it revokes the family. The minimal `AuditLog` foundation moves
> **into P29-1a** (it was a hard dependency). Logout revokes only the current session;
> revoke-all bumps `tokenGeneration`. Rollback to localStorage tokens is **not permitted**.

1. **Objective:** eliminate the XSS token-theft path and make refresh rotation detectable.
2. **Scope:** web auth storage; session-family model + CAS rotation + reuse detection; Origin
   checks on cookie endpoints; per-session logout; revoke-all-sessions API; audit foundation.
3. **Reuse:** `AuthContext`, `ApiClient` single-flight refresh, `tokenGeneration`, cookie options.
4. **New modules:** `packages/database/src/models/refresh-token.model.ts`;
   `apps/api/src/services/session.service.ts`; `apps/web/src/auth/tokenStore.ts` (in-memory).
5. **DB changes:** `RefreshToken {userId, organizationId, tokenHash unique, familyId, issuedAt,
   expiresAt, usedAt, revokedAt, userAgent, ip}` + TTL; no change to `User` beyond existing
   `tokenGeneration`.
6. **API:** `POST /auth/refresh` (rotate + reuse detection), `POST /auth/logout` (revoke family),
   `POST /auth/sessions/revoke-all`; all validate `Origin`.
7. **Frontend:** token in memory only; silent refresh on boot; logout clears server session;
   forbidden/expired UX.
8. **Security:** removes localStorage token; reuse detection revokes family + bumps generation.
9. **Unit:** token store, refresh single-flight, reuse detection service, Origin validator.
10. **Integration:** rotate→reuse→family revoked; concurrent refresh (one wins); logout revokes;
    CSRF/origin rejection; integration DB tests.
11. **E2E:** register→reload→still authenticated via refresh; revoke-all → forced logout.
12. **Acceptance:** `localStorage` contains no token; reuse returns 401 and invalidates the
    family; all cookie endpoints reject foreign Origin; suites green.
13. **Dependencies:** none.
14. **Risk/rollback:** refresh latency on reload; API image can be reverted (stateless refresh
    accepts again) but the web client must never revert to localStorage tokens.

---

### P29-1b — Edge & WebSocket hardening + audit foundation — **IMPLEMENTED**

1. **Objective:** bound abuse surfaces and make admin actions attributable.
2. **Scope:** Redis-backed rate limits (API/task/approval/upload/WS upgrade), WS origin allowlist,
   `maxPayload`, connection caps, message rate, idle timeout, `AuditLog`.
3. **Reuse:** helmet/CORS, existing auth limiters, `authorization.ts`, `createLogger`.
4. **New modules:** `apps/api/src/middleware/rate-limit.ts` (Redis store),
   `apps/api/src/realtime/limits.ts`, `models/audit-log.model.ts`, `services/audit.service.ts`.
5. **DB changes:** `AuditLog` (02-data-model) + TTL 180 d; no change to existing collections.
6. **API:** no new public endpoints; `GET /organizations/:orgId/audit` (admin) proposed.
7. **Frontend:** show 429 with retry-after; connection-cap messaging; no layout change.
8. **Security:** CSWSH blocked; floods bounded; admin trace.
9. **Unit:** limiter keying, WS limit math, origin matcher, audit sanitizer.
10. **Integration:** rate limit 429 + headers; WS rejected for foreign origin; oversized frame
    closed; connection cap enforced; audit row written for a decision.
11. **E2E:** rapid approve clicks hit limit gracefully; WS reconnect still works.
12. **Acceptance:** measured limits enforced; audit rows queryable; no regression in 6 E2E.
13. **Dependencies:** P29-1a.
14. **Risk/rollback:** per-instance vs global caps (documented); limits configurable via env,
    set high initially and tighten.

---

### P29-2 — Observability foundation — **IMPLEMENTED**

1. **Objective:** correlated logs, metrics, health for API and worker.
2. **Scope:** AsyncLocalStorage correlation across API→queue→worker→runtime→tool; child loggers;
   metrics registry; `/ops/metrics`, `/ops/health`, `/ops/workers`, `/ops/queues`; worker health
   HTTP server.
3. **Reuse:** `createLogger`, `request-context`, queue `correlationId`, `WorkerHeartbeat`,
   BullMQ queue counts.
4. **New modules:** `packages/shared/src/observability/context.ts`,
   `apps/api/src/observability/metrics.ts`, `apps/worker/src/observability/server.ts`,
   `apps/api/src/routes/ops.routes.ts`.
5. **DB changes:** none (metrics in-process; optional rollups later).
6. **API:** `GET /ops/metrics` (Prometheus), `/ops/health`, `/ops/workers`, `/ops/queues`
   (admin or loopback).
7. **Frontend:** none (console consumes in P29-9).
8. **Security:** ops endpoints admin-only; no secrets in labels/logs.
9. **Unit:** context propagation, metric label cardinality guard, health aggregation.
10. **Integration:** correlation ID appears in worker/runtime/tool logs for a real task; queue
    depth reflects jobs; worker health reports heartbeat.
11. **E2E:** dashboard health widget still works; WS unaffected.
12. **Acceptance:** one request ID traceable end-to-end; metrics endpoint scrapes; health reflects
    a stopped worker.
13. **Dependencies:** P29-1b.
14. **Risk/rollback:** metric overhead; registry is lock-free counters; disable via env.

---

### P29-3 — Budgets, retry and long-running executions — **DONE (3g.1–3g.6; code COMPLETE, staging gate open)**

> Runtime integration landed in P29-3g.1 (durable budgets in AgentLoop/tools), P29-3g.2
> (authoritative checkpoint commit + generation fencing) and P29-3g.3 (recovery
> decisions, checkpoint resume, expired-lease reconciliation). Durable deadlines
> P29-3g.4 adds durable absolute deadlines, cancellation propagation, one retry layer and
> per-attempt provider accounting. See p29-3g-4-implementation-report.md. Earlier:
> p29-3g-1-budget-runtime-report.md, p29-3g-2-checkpoint-report.md,
> p29-3g-3-recovery-report.md and p29-3g-checkpoint-recovery-crash-matrix.md.
> Final closure: p29-3g-5-reliability-audit.md, p29-3g-5-process-crash-matrix.md,
> p29-3g-5-observability-report.md, p29-3g-5-implementation-report.md,
> p29-3-final-reliability-signoff.md (CONDITIONAL: C2/C4-strict/C5 process coverage and
> bounded performance benchmarks outstanding).

1. **Objective:** deterministic budgets across restarts; wire the retry policy; support long runs.
2. **Scope:** persist usage on `AgentSession` (and roll up to Task), task budget overrides,
   retry classification + backoff for retryable provider/queue errors, job lock renewal,
   checkpoint field, org monthly soft quota.
3. **Reuse:** `AgentLoop` limits, `retry-policy.ts`, `WorkerRegistry`, queue producer.
4. **New modules:** `apps/api/src/services/budget.service.ts`,
   `apps/worker/src/runtime/checkpoint.ts`, queue retry integration.
5. **DB changes:** `AgentSession.usage {tokensIn,tokensOut,costUsd,steps,toolCalls}`;
   `Task.budget`, `Task.usage`; `Organization.settings.monthlyBudgetUsd` (additive).
6. **API:** `GET /…/tasks/:id/usage`; budget fields in task create/update (validated).
7. **Frontend:** budget display on task detail (P29-9 consumes).
8. **Security:** prevents denial-of-wallet; no authorization change.
9. **Unit:** budget math, retry classification, backoff bounds, checkpoint restore.
10. **Integration:** crash mid-execution restores usage; budget exceeded → `limit_reached`;
    retryable failure retried with backoff; non-retryable not retried; lock renewed for a long
    fake provider call.
11. **E2E:** task completes within budget; over-budget task fails with a clear reason.
12. **Acceptance:** usage survives restart; a retryable failure eventually succeeds; a
    non-retryable one fails once; no duplicate side effects (receipts still block).
13. **Dependencies:** P29-2 (metrics), P29-1b.
14. **Risk/rollback:** retry duplicating work — retry only failures that occurred before any tool
    side effect; feature flag per queue.

---

### P29-4 — Agent registry & profiles — **BACKEND COMPLETE (4.1 + 4.2 A/B); UI in P29-9**

> Delivered in 4.1: structured profile fields + resolver, `EmployeeVersion` append-only history,
> backfill primitive, version read APIs, execution-time snapshot guarantee. Remaining: rollback and
> publish lifecycle (4.2), agent UI (P29-9 per AGT-04). See `p29-4-implementation-audit.md` and
> `p29-4-1-implementation-report.md`.

1. **Objective:** first-class agent configuration with version history.
2. **Scope:** `agentType`, `role`, `capabilities`, `delegationPolicy`, `toolPolicy`, `budgets`,
   `defaultModel`; `EmployeeVersion` snapshots; APIs; agent detail UI.
3. **Reuse:** `Employee` model/routes/UI, `version` counter.
4. **New modules:** `models/employee-version.model.ts`,
   `apps/api/src/services/agent.service.ts` (wrapper over employee service).
5. **DB changes:** additive fields + `EmployeeVersion` (unique org+employee+version); backfill
   one snapshot per agent.
6. **API:** extend employee DTOs; `GET /…/employees/:id/versions`, `GET …/versions/:version`.
7. **Frontend:** profile/capabilities/tools/budgets/versions tabs.
8. **Security:** only owner/admin can create/publish agents; published agents immutable per
   version.
9. **Unit:** version snapshot ordering, policy validation, default resolution.
10. **Integration:** update creates a snapshot and bumps version; session records the version;
    invalid policies rejected.
11. **E2E:** edit agent → new run uses new version → history shows both.
12. **Acceptance:** no execution runs with an unversioned config; rollback to a previous version
    is possible (creates a new version, never mutates history).
13. **Dependencies:** P29-3.
14. **Risk/rollback:** legacy fields; resolve `budgets ?? flat`; migrations additive.

---

### P29-5 — Provider and model registry, fallback and breaker — in progress

B.2b.2 wires a pinned single-provider task into the existing retry owner. B.2c adds recovery through the API scheduler and verifies forced worker termination at remote receipt. Production activation requires an exclusively routed, compatible worker pool. The default worker has no ledger execution capability. [In-loop verification](./p29-5-2b-2b-2-implementation-report.md) · [Recovery decisions](./p29-5-2b-2c-implementation-report.md) · [Crash evidence](./p29-5-2b-2c-crash-test-evidence.md)

B.3a adds an inert, unit-tested fallback selector. Physical integration requires a shared pinned-history contract in the worker and recovery inspector, verified candidate resolution, and a policy decision for canonical F1 and candidate skipping. [Selection contract](./p29-5-2b-3a-fallback-decision-contract.md)

1. **Objective:** provider resilience independent of core runtime.
2. **Scope:** `ModelProfile` DB + static fallback, provider resolver with per-execution
   credentials, retry/backoff for provider errors, fallback chain, circuit breaker, health.
3. **Reuse:** adapters/factory/metadata, `LLMProviderConfig` encryption, `retry-policy`.
4. **New modules:** `models/model-profile.model.ts`,
   `packages/agent-runtime/src/services/provider-resolver.ts`,
   `packages/agent-runtime/src/services/provider-health.ts`.
5. **DB changes:** global `ModelProfile`; no tenant change.
6. **API:** `GET /models` (admin/curated), provider health in `/ops`.
7. **Frontend:** model picker from registry; provider health row.
8. **Security:** fallback must use the same org credential boundaries; never cross-org keys.
9. **Unit:** resolution order, breaker transitions, fallback only on retryable.
10. **Historical integration proposal, superseded by [B.4 sign-off](p29-5-2-prv03-reliability-signoff.md)**: primary 503 → fallback succeeds (fake provider); breaker opens after N
    failures; credential rotation invalidates the resolver cache.
11. **E2E:** task completes with fallback provider configured.
12. **Acceptance:** no provider name hardcoded in runtime; fallback measurable; health visible.
13. **Dependencies:** P29-3.
14. **Risk/rollback:** fallback changing model output; restrict to compatible model families and
    record the provider actually used on the session.

---

### P29-6 — Delegation (child tasks, bounded)

1. **Objective:** agent-to-agent delegation with strict bounds.
2. **Scope:** Task delegation fields, `DelegationService`, APIs, depth/fan-out/budget/cycle
   checks, cancellation cascade, result contract, recovery rules, orchestration queue decision.
3. **Reuse:** Task/Session/recovery/fencing/queue; one orchestrator only.
4. **New modules:** `apps/api/src/services/delegation.service.ts`,
   `packages/agent-runtime/src/core/delegation.port.ts`, delegation UI.
5. **DB changes:** delegation fields + indexes (02-data-model); no new edge collection.
6. **API:** `POST/GET /…/tasks/:id/delegations`; child status in task detail.
7. **Frontend:** delegation panel, child list, cancel cascade action.
8. **Security:** child tools ⊆ parent ceiling; same org; admin role for cross-agent delegation
   policy changes; depth/fan-out hard limits.
9. **Unit:** depth/fan-out validation, budget reservation, cycle impossibility, result schema.
10. **Integration:** parent creates child → child completes → parent reads result; depth 4
    rejected; fan-out cap rejected; cancel cascade; worker crash recovery of child; duplicate
    delegation idempotency.
11. **E2E:** orchestrator agent delegates to researcher; UI shows both tasks and result.
12. **Acceptance:** no delegation can exceed depth 3/fan-out 5/20 descendants; child cannot use a
    tool the parent lacks; cancellation policy honored; recovery leaves no orphan terminal-less
    children.
13. **Dependencies:** P29-4 (roles/policies), P29-3 (budgets), P29-2 (observability).
14. **Risk/rollback:** runaway fan-out — hard caps + kill switch `DELEGATION_ENABLED=false`;
    orchestration queue: either used here or deleted.

---

### P29-7 — Tool platform (installations, credentials, generic adapter)

1. **Objective:** add external tools safely without touching native tool trust.
2. **Scope:** `ToolInstallation`, `CredentialReference`, adapter contract, generic HTTP adapter,
   tier flags, health/breaker, audit, executor resolution hook.
3. **Reuse:** registry/executor/permissions/approvals/receipts/sandbox/URL guard.
4. **New modules:** models, `packages/agent-runtime/src/tools/adapters/` (contract + http-json),
   `apps/api/src/services/installation.service.ts`, `credential.service.ts`.
5. **DB changes:** two new models (02-data-model), additive `installationId` on receipts.
6. **API:** installations CRUD (admin), credentials create/rotate (never read), tool health.
7. **Frontend:** tools/installations/integrations screens.
8. **Security:** secrets encrypted, never returned; T3 approval mandatory; SSRF guard; rate
   limits per installation; audit on install/rotate/disable.
9. **Unit:** adapter schema mapping, credential encryption round-trip, tier enforcement, SSRF
   cases.
10. **Integration:** install→execute with real fake HTTP server; credential rotation; disabled
    installation blocked; receipt records installation; health check.
11. **E2E:** admin installs HTTP tool → agent uses it with approval → receipt visible.
12. **Acceptance:** no external tool runs without an enabled installation + credential; secrets
    absent from API responses/logs; all calls receipted.
13. **Dependencies:** P29-1a (secret handling), P29-2 (metrics), P29-3 (timeouts/budgets).
14. **Risk/rollback:** external side effects — default `at_most_once` + approval; disable
    adapter via env flag; models additive.

---

### P29-8 — Deployment & release engineering baseline

1. **Objective:** reproducible deployment and recovery.
2. **Scope:** Dockerfile(s) for api/worker/web, compose for local/prod-like, healthchecks,
   graceful shutdown wiring, backup/restore scripts, CI pipeline skeleton.
3. **Reuse:** existing env schema, health endpoints, worker shutdown.
4. **New files:** `infrastructure/Dockerfile.api|worker|web`, `docker-compose.yml`,
   `infrastructure/backup.sh|restore.sh`, `.github/workflows/ci.yml` (or equivalent).
5. **DB changes:** none; document replica-set option.
6. **API:** none.
7. **Frontend:** built static assets served behind the same origin/proxy.
8. **Security:** non-root containers, read-only rootfs where possible, secrets via env/secret
   store, no baked credentials.
9. **Unit:** none (config validation tests).
10. **Integration:** compose-up smoke test (health ready, worker heartbeat, one task).
11. **E2E:** run Playwright against the composed stack.
12. **Acceptance:** `docker compose up` yields a working stack; restart preserves state; backup
    restores.
13. **Dependencies:** P29-2 (health), P29-1b.
14. **Risk/rollback:** infra-only changes; keep previous image tags.

---

### P29-9 — Operations console (frontend)

1. **Objective:** make operations visible without database access.
2. **Scope:** dashboard real data, task step progress + uncertain banner, settings, agents UI,
   approvals polish, ops console, reconciliation, error boundaries/shared states.
3. **Reuse:** existing pages, Query keys, RealtimeClient, polling.
4. **New modules:** `components/states/*`, `components/ErrorBoundary.tsx`,
   `pages/SettingsPage.tsx`, `pages/OperationsPage.tsx`, `pages/IntegrationsPage.tsx`,
   `features/execution/*`, `features/delegation/*`.
5. **DB/API:** consumes P29-2/3/4/6/7 endpoints.
6. **API:** none new (consumes).
7. **Frontend:** full IA per `06-frontend-operations-design.md`.
8. **Security:** role-gated routes; no secrets rendered; sanitized arguments.
9. **Unit:** state components, progress derivation, role gating, error mapping.
10. **Integration:** none (frontend unit + E2E).
11. **E2E:** dashboard KPIs, task uncertain banner, ops workers table, settings save.
12. **Acceptance:** every screen has loading/empty/error/forbidden states; no placeholder data;
    a render error is contained.
13. **Dependencies:** P29-2, P29-3, P29-4, P29-6, P29-7.
14. **Risk/rollback:** UI-only; ship screens behind a route flag if APIs lag.

---

### P29-10 — Deferred advanced capabilities

| Capability | Gate |
|---|---|
| Provider streaming to UI | after budgets + observability |
| MCP client | after T3 sandbox + credential vault + audit |
| Shared memory / memory scopes | product decision (ADR-013) |
| Multi-region / HA | infrastructure phase |
| Billing/metering | after metrics rollups proven |

## 4. Test strategy (applies to every increment)

| Layer | Requirement |
|---|---|
| Unit | pure logic, table-driven where possible; no network |
| Integration | real MongoDB (and Redis/Docker where the workflow requires) — no mocks |
| E2E | Playwright against a real API+worker+web stack |
| Fail-loud | missing infrastructure fails the suite, never skips silently |
| Regression | preserve Phase 2.8 suites; add, never weaken |

## 5. Increment completion checklist

- [ ] tests added at the correct layer and passing
- [ ] `typecheck`, `lint`, `build`, `test`, `test:integration`, `e2e` green
- [ ] metrics/logs/audit added if the increment changes lifecycle
- [ ] migration script idempotent + verified counts
- [ ] rollback path documented and exercised (flag or revert)
- [ ] debt matrix updated with evidence, not intention

## B.3b multi-provider execution checkpoint

Internal v2 execution integrates ordered fallback into AgentLoop's existing retry owner. The [implementation report](p29-5-2b-3b-implementation-report.md) records the intermediate compatibility gate, standalone regression and per-attempt evidence. B.3c real process termination in the multi-provider path remains outstanding. Production activation depends on exclusive producer/consumer routing and downgrade isolation.

## PRV-03 Gate B.4 • 29 November 2026

Gate B.4 closes the PRV-03 code reliability milestone. The final regression passed 1,118 historical plus 22 distinct B.3c cases, including the compiled crash and live-race matrix. Production activation remains blocked pending queue isolation, mixed-version and rollback validation, and staging evidence. At the B.4 checkpoint P29-5.3 had not started. PRV-04 internal process-local primitives are complete ([5.3b report](p29-5-3b-implementation-report.md)). 5.3c.1 establishes atomic configuration revisions and exact adapter snapshot binding ([5.3c.1 revision report](p29-5-3c-1-implementation-report.md)). Writer-first rollout verification remains outstanding. The next gates are 5.3c.2 passive observation, 5.3c.3 isolated v2 enforcement and 5.3d reliability verification. An ambiguous 503 stops v2 progression. See the [PRV-03 reliability sign-off](p29-5-2-prv03-reliability-signoff.md).

## P29-5.3c.2 checkpoint

Explicit pinned v2 passive observation is complete for the tested composition. The next review covers pre-reservation admission. Full reliability verification remains scheduled for 5.3d. See the [implementation report](p29-5-3c-2-implementation-report.md).

## P29-5.3c.3-R1 primitive amendment

H06/H16 reject an occupied subject during clock failure. H10/H28/H30 retain HALF_OPEN exclusivity from grant through definitive abandonment or actual finalization. Historical H01–H30 definitions and unrelated dispositions remain intact. Full-worker H30, C10-B and E01–E38 await separate integration review. See the [R1 lifecycle amendment](p29-5-3c-3-r1-ticket-lifecycle-amendment.md).

## P29-5.3c.3-R2

Rejection attribution and the pre-fetch guard are verified. Worker enforcing integration awaits separate review. [R2 evidence](p29-5-3c-3-r2-implementation-report.md)

## Internal pinned-v2 admission verified

5.3c.3 completed the internal worker enforcement gate. Full-worker H30-A/B/C and the live C10-B ownership-loss schedule each passed three final runs. The next proposed gate is 5.3d final reliability. [Implementation evidence](p29-5-3c-3-enforcement-implementation-report.md)


## 4 December 2026 — HTTP attempt timer remediation

The verified R1 build retires each nonstreaming attempt deadline before retry backoff and preserves the header and actual settlement boundaries. The original 5.3d stop remains historical evidence. Full 5.3d verification awaits review of the new protected adapter hashes and 1,335-case inventory. PRV-04 final code sign-off remains pending. [R1 results](p29-5-3d-r1-implementation-report.md)


## 4 December 2026 — Final verification of the timer-remediated build

P29-5.3d completed code-level verification of the explicitly composed pinned-v2 worker. All 1,335 accepted historical cases and ten new cases passed. The R1 ticket lifecycle, R2 attribution, R1 adapter timer repair and standalone recovery contract remain authoritative. Production activation stays blocked pending operational gates. P29-6 remains an architecture handoff only. [Final sign-off](p29-5-3d-final-reliability-signoff.md)

## 5 December 2026 — P29-6a design review

The design increment is complete. The proposed implementation order is inert task hierarchy and identity (6b), admission and escrow (6c), child materialization/publication (6d), suspension and join (6e), cancellation/recovery (6f), runtime action integration (6g) and native reliability verification (6h). No producer may issue a delegation at an intermediate gate. Each gate needs independent authorization, including any change to protected accounting or provider behavior. [Implementation roadmap](p29-6a-implementation-roadmap.md) · [Design sign-off](p29-6a-design-signoff.md)

## 5 December 2026 — Delegation foundation and separate authority review

P29-6b is split. P29-6b.1 supplies the inert hierarchy, validated root roster and replay identity. P29-6b.2 requires independent review of parent issuance, root CAS and stop ordering. 6c owns budget escrow. The production producer gate follows compatible readers, routing, recovery, authorization and accounting. [6b.1 implementation report](p29-6b-1-implementation-report.md)
