# Phase 2.9 — 05 Security & Operations

**Status:** Proposed. No production code changed.
**Rule:** Security work ships before advanced agent capabilities (roadmap P29-1).

## 1. Current security posture (verified)

| Control | State | Evidence |
|---|---|---|
| Password hashing | bcryptjs (cost factor in auth service) | `apps/api/src/services/auth.service.ts` |
| Access token | JWT, 15 m, `tokenGeneration` invalidation | same |
| Refresh token | JWT in `httpOnly` cookie, `sameSite=strict`, `secure` in production, path `/api/v1/auth`, 7 d, rotated on refresh | `apps/api/src/routes/auth.routes.ts` |
| Token storage (client) | **access token in `localStorage`** (`ac.auth`) | `apps/web/src/auth/AuthContext.tsx` |
| Refresh reuse detection | MISSING | no token family/jti store |
| CSRF | SameSite=strict only; no double-submit token | — |
| Helmet / CORS | enabled; CORS allowlist from `PUBLIC_APP_URL` | `apps/api/src/server.ts` |
| Global rate limits | MISSING (only login/register) | `auth.routes.ts` |
| WS auth | token at upgrade + membership loading + per-org rooms + sanitization | `realtime/ws-server.ts`, `authorization.ts` |
| WS origin check | MISSING | no `Origin` validation |
| WS payload/connection/message limits | MISSING | `new WebSocketServer({ noServer: true })` without `maxPayload` |
| RBAC | `owner`/`admin`/`member`; URL-org authorization; 404 for cross-org reads | `middleware/auth.middleware.ts`, integration tests |
| Tenant isolation | enforced in services + unique indexes per org | 103 integration tests |
| Secrets at rest | provider keys AES-256-GCM; env secrets validated | `llm-provider-config.model.ts`, config schema |
| Audit log | task/approval events only | no security audit stream |

## 2. Target token & session architecture

### 2.1 Memory-only access token

- Keep the access token **only in React state/module memory**; never `localStorage`.
- On reload: call `POST /auth/refresh` (cookie) → new access token in memory.
- Access token TTL 15 m; refresh silently at ≤ 2 m remaining; single-flight refresh already
  exists in `apps/web/src/lib/api.ts`.
- Remove `ac.auth` persistence; keep only a non-sensitive UI hint (e.g. last org id) if needed.
- Logout: clear memory + server revokes refresh family + `tokenGeneration` bump.

**Trade-off:** a reload requires a refresh round-trip; acceptable, and it removes the XSS token
theft path.

### 2.2 Refresh rotation with reuse detection

New model `RefreshToken` (proposed):

| Field | Notes |
|---|---|
| userId, organizationId | tenant |
| tokenHash | SHA-256 of the JWT (`jti` also inside) |
| familyId | rotation family |
| issuedAt / expiresAt / usedAt / revokedAt | lifecycle |
| userAgent / ip | audit hint |

Indexes: `{tokenHash}` unique, `{familyId}`, TTL on `expiresAt`.
Flow: refresh → verify JWT → look up hash → if `usedAt` set → **reuse detected** → revoke family
+ bump `tokenGeneration` + audit; else mark used, issue new pair in same family.

### 2.3 CSRF

- `sameSite=strict` already blocks cross-site sends, but add **Origin/Referer validation** on all
  cookie-authenticated endpoints (`/auth/refresh`, `/auth/logout`, `/auth/switch-organization`).
- Add a double-submit CSRF token (`csrf` cookie, non-HttpOnly, + `X-CSRF-Token` header) as
  defence in depth if the console is ever served cross-site.
- Reject `Origin` not in the configured allowlist for both REST and WS.

## 3. WebSocket hardening

| Control | Design |
|---|---|
| Origin | allowlist `PUBLIC_APP_URL` + optional `WS_ALLOWED_ORIGINS`; reject otherwise with 403 before upgrade |
| Payload | `new WebSocketServer({ noServer:true, maxPayload: 64*1024 })` |
| Connection caps | per IP (e.g. 20), per user (10), per org (100) — counted in memory per API instance (documented as per-instance, not global) |
| Upgrade rate | token-bucket per IP (10/min) via Redis |
| Message rate | per connection (e.g. 30 msg/min) + burst; close with 1008 on abuse |
| Idle timeout | ping/pong every 30 s; close after 2 missed pongs |
| Auth | token in query (current) — move to `Sec-WebSocket-Protocol` or first-message auth to avoid proxy logs; keep query for compatibility one release |
| Replay | existing `after` cursor + sequence replay preserved |

## 4. Rate limiting (Redis-backed)

| Scope | Limit (starting values) |
|---|---|
| auth login/register | existing (10/15 min, 5/h) — keep |
| API general (per user) | 600 req/min |
| task creation | 60/min per org |
| approval decisions | 60/min per user |
| tool executions | per installation (e.g. 120/min) |
| WS upgrades | 10/min per IP |
| file upload/artifact | 30/min per org |

Implementation: `express-rate-limit` + Redis store (single Redis already required). Fail
**closed** for auth endpoints if Redis is down; fail open for read-only GETs with a warning log
(explicit policy, documented).

## 5. RBAC & agent permission boundaries

Matrix (existing roles, proposed actions):

| Action | owner | admin | member |
|---|---|---|---|
| org settings | ✅ | ✅ | ❌ |
| invite/remove member | ✅ | ✅ | ❌ |
| agent CRUD | ✅ | ✅ | ❌ |
| task create/cancel | ✅ | ✅ | ✅ |
| approvals decide | ✅ | ✅ | ✅ |
| tool install/credential rotate | ✅ | ✅ | ❌ |
| reconciliation (uncertain receipts) | ✅ | ✅ | ❌ |
| view executions | ✅ | ✅ | ✅ |
| delete organization | ✅ | ❌ | ❌ |

Agent boundaries: an agent acts with a **derived principal**
`{orgId, agentId, role: 'agent', allowedTools, riskCeiling}`. It can never call admin APIs.
Delegation cannot exceed the parent's tool ceiling or org role.

## 6. Threat analysis

| Threat | Current | Target mitigation | Status |
|---|---|---|---|
| Cross-org data access | URL-org authz + service checks + 404 non-disclosure | keep; add regression suite per new route | **IMPLEMENTED** |
| Stolen access token | localStorage XSS exposure | memory-only + short TTL | **PROPOSED** |
| Stolen refresh token | rotation, no reuse detection | family reuse detection + revoke | **PROPOSED** |
| XSS | React escaping, helmet CSP | add CSP reporting, remove localStorage token | PARTIAL |
| CSRF | SameSite=strict | Origin check + optional double-submit | PARTIAL |
| WS abuse (flood/CSWSH) | auth only | origin allowlist, caps, rate, payload limit | **MISSING** |
| Tool privilege escalation | default-deny + agent allowlist | tool tier ceiling, installation checks | PARTIAL |
| Prompt injection | tool authz from profile, not model | keep; add untrusted-content markers in context | PARTIAL |
| SSRF | URL guard + private-IP block | DNS rebinding note; redirect disable; egress proxy for T3 | PARTIAL |
| Secret exposure | provider keys encrypted, logs redacted | credential vault + output redaction + fingerprint-only APIs | PARTIAL |
| Malicious integration | no integrations yet | T3 sandbox + admin install approval | **MISSING** |
| Sandbox escape | hardened Docker, fail-closed | keep; reduce mounts; seccomp profile | IMPLEMENTED (baseline) |
| Resource exhaustion | budgets + queue concurrency | org quotas, rate limits, WS caps | PARTIAL |
| Delegation escalation | n/a | depth/fan-out/tool-ceiling intersection | **MISSING** |
| Admin abuse | no audit | AuditLog + immutable retention | **MISSING** |

## 7. Observability architecture

### 7.1 Structured logging with child context

- `createLogger(module, context)` already supports context; use child loggers per request/job/
  execution: `{ requestId, organizationId, userId, taskId, sessionId, workerId, approvalId }`.
- Redaction list already covers secrets; extend to `credential`, `ciphertext`, `x-api-key`.
- One log line per stage transition with a stable `event` field (`task.claimed`,
  `tool.succeeded`, `approval.expired`, `fence.lost`).

### 7.2 Correlation propagation

```
HTTP X-Request-ID → req.correlationId
  → queue job.data.correlationId
    → worker job logger context
      → RuntimeManager execution context
        → ToolExecutor context
          → receipts/logs/metrics labels
```

Today the ID reaches the queue and worker processor logs; runtime/tool logs do not carry it.
Add an `AsyncLocalStorage` context (Node built-in, no dependency) exposed via
`withCorrelation(id, fn)` and used by loggers/metrics.

### 7.3 Metrics (Prometheus text endpoint)

| Metric | Type | Labels |
|---|---|---|
| `ac_tasks_started_total` | counter | org |
| `ac_tasks_terminal_total` | counter | org, status |
| `ac_task_duration_seconds` | histogram | org, status |
| `ac_queue_depth` | gauge | queue, state |
| `ac_queue_job_age_seconds` | histogram | queue |
| `ac_workers_alive` | gauge | — |
| `ac_worker_active_jobs` | gauge | worker |
| `ac_llm_requests_total` | counter | provider, model, outcome |
| `ac_llm_latency_seconds` | histogram | provider, model |
| `ac_tokens_total` | counter | org, provider, model, direction |
| `ac_cost_usd_total` | counter | org, agent |
| `ac_tool_calls_total` | counter | tool, outcome |
| `ac_tool_latency_seconds` | histogram | tool |
| `ac_approvals_pending` | gauge | org |
| `ac_approval_wait_seconds` | histogram | tool |
| `ac_receipts_uncertain` | gauge | org |
| `ac_recovery_actions_total` | counter | kind |
| `ac_ws_connections` | gauge | — |
| `ac_rate_limited_total` | counter | route |

Cardinality guard: never label by taskId/userId; org label only if org count is bounded
(document: high-cardinality orgs should be aggregated).

### 7.4 Health & readiness

| Endpoint | Purpose |
|---|---|
| `GET /health/live` (exists) | process alive |
| `GET /health/ready` (exists) | Mongo + Redis reachable |
| `GET /ops/health` (proposed, admin) | API + worker liveness summary + queue backlog + recovery lag + uncertain receipts count |
| `GET /ops/metrics` (proposed) | Prometheus text; no auth on loopback or bearer-protected |
| `GET /ops/queues` (proposed, admin) | per-queue waiting/active/failed/delayed counts + oldest job age |
| `GET /ops/workers` (proposed, admin) | heartbeats with status/activeJobs/lastBeat |

Worker also exposes a lightweight HTTP server (proposed) for `/health/live` and `/ops/metrics`
so container probes do not depend on the API.

### 7.5 Admin execution inspector & reconciliation

- Extend `GET /organizations/:orgId/tasks/:taskId/execution` (exists) with `uncertain` summary,
  receipt timeline and generation/owner info.
- `GET /organizations/:orgId/receipts?status=interrupted` (proposed) for operators.
- `POST /organizations/:orgId/receipts/:id/reconcile` (proposed) → `reconcileUncertainReceipt`
  service (exists) with admin role + audit entry.
- No UI yet; the console adds it in P29-9.

### 7.6 Alerts (operational baseline)

| Alert | Condition |
|---|---|
| API down | `/health/live` failing 1 m |
| Mongo/Redis down | readiness failing 2 m |
| Queue backlog | oldest waiting job > 5 m |
| No live workers | `ac_workers_alive == 0` for 2 m while queue depth > 0 |
| Recovery lag | sweep failures > 3 in 10 m |
| Uncertain executions | `ac_receipts_uncertain > 0` for 15 m |
| Error rate | 5xx > 1 % for 5 m |
| Approval wait | p95 > 30 m (configurable) |

## 8. Operational procedures (runbooks)

1. **Uncertain tool execution**: identify via `/ops`/receipts; verify the external system state;
   reconcile (`completed`/`failed` with note); never re-approve blindly.
2. **Dead worker with running task**: confirm heartbeat stopped → let the sweeper fail the task
   (or force via admin action, which must respect fencing) → inspect receipts for uncertainty.
3. **Stuck queue**: check Redis, worker count, queue depth; scale workers; if a job is poisoned,
   inspect task state before retry.
4. **Provider outage**: breaker opens; tasks fail with `PROVIDER_UNAVAILABLE`; retry only after
   the provider recovers (retry is explicit; queued tasks are unaffected).
5. **Security incident**: rotate `AUTH_*`, bump `tokenGeneration` (global logout), revoke
   credential references, audit log review.

## 9. Compliance & data handling

- Secrets: encrypted at rest, decrypted only in worker memory, never logged/returned.
- PII: message content is retained for execution audit; add retention policy (proposed:
  configurable per org, default 90 days for messages/steps, receipts 1 year).
- Audit: 180-day TTL; export endpoint proposed.
- Backups: daily Mongo dump + Redis is ephemeral (outbox is in Mongo).
