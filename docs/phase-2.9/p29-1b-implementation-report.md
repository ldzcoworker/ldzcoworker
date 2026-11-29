# P29-1b — API & WebSocket Edge Hardening: Implementation Report

**Status:** Implemented and verified.
**Date:** 2026-11-23.
**Baseline:** unit 444 · integration 149 (api 137 / 13 suites + worker 12) · E2E 9 · static 7/7.
**Final:** unit **453** · integration **170** (api 158 / 15 suites + worker 12) · E2E **9** · static 7/7.

## 1. Architecture audit (actual state before changes)

| Area | Finding | Evidence |
|---|---|---|
| Redis | singleton `ioredis`; no subscriber helper | `apps/api/src/lib/redis.ts` |
| WS auth | `?token=` query only | `realtime/ws-server.ts` upgrade handler |
| WS limits | none (`new WebSocketServer({noServer:true})`) | same |
| WS origin | none | same |
| WS revocation | local registry + 60 s revalidation | `closeRealtimeSessions`, `revalidateRealtimeSessions` |
| API limits | express-rate-limit in-memory for login/register only | `routes/auth.routes.ts` |
| Trust proxy | unset → `req.ip` may be proxy IP | `server.ts` |
| Audit | session events, bounded write; no query API; approvals not audited | `services/audit.service.ts` |
| Sensitive endpoints | JWT only; revoked-session access token still accepted ≤15 min | `approval.routes.ts` |

## 2. Architecture decisions

- **Distributed revocation:** dedicated Redis subscriber on `ai-coworker:security:v1`, versioned zod
  schema, bounded fields, `eventId` dedupe, local-first application, ignore echo by
  `sourceInstanceId`, immediate revalidation on subscriber `ready`. Pub/Sub is documented as
  **best-effort**; periodic DB revalidation (60 s) is the durable fallback.
- **WS auth migration:** first-message `{type:'auth',token}` within 500–5000 ms; query token kept
  behind `WS_AUTH_MODE=both` compatibility window. Browser client no longer puts tokens in URLs.
- **Limits:** local per-instance connection caps (documented), 64 KiB payload, 30 msg/10 s per
  connection, 90 s idle timeout, 1 MiB outbound buffer → close 4008 (durable replay recovers).
- **Rate limiting:** single atomic Lua `INCR + PEXPIRE`; hashed identities; policy registry;
  fail-closed for auth/security/task/approval/WS-upgrade, documented fail-open for reads;
  `429 + Retry-After`; `503 LIMITER_UNAVAILABLE` on Redis outage.
- **Audit:** reused existing model/service; approval decisions audited; admin-only org-scoped
  query API with bounded pagination; no duplicate model.
- **Sensitive guard:** `requireActiveSession` checks RefreshSession for tokens carrying `sid` on
  approval decisions and audit reads (fail closed on Mongo error); ordinary GETs unchanged.

## 3. Security invariants

| Invariant | Enforcement |
|---|---|
| SEC-INV-01 auth | WS upgrade + first message verified before registration; REST unchanged |
| SEC-INV-02 tenancy | WS membership snapshot revalidated; audit queries org-scoped; rooms dropped on removal |
| SEC-INV-03 distribution | Redis security channel + reconnect revalidation |
| SEC-INV-04 Redis failure | fail-closed limiters; WS upgrade 503; Pub/Sub loss bounded by revalidation |
| SEC-INV-05 bounds | payload/caps/msg-rate/idle/backpressure/bounded audit pages |
| SEC-INV-06 secrets | no tokens in URLs/logs/audit; audit sanitizer; hashed limiter keys |
| SEC-INV-07 compatibility | query-token window; REST/WS/replay/approval/task flows pass |
| SEC-INV-08 minimal | reused RefreshSession, AuditLog, Redis, `ws`, existing routers |

## 4. Implementation evidence (files)

**Created**
- `apps/api/src/realtime/security-channel.ts` — schema, local-first publish, subscriber, dedupe, reconnect hook.
- `apps/api/src/lib/rate-limit.ts` — Lua limiter, policy registry, middleware, WS admission.
- `apps/api/src/middleware/session-guard.middleware.ts` — authoritative session check.
- `apps/api/src/routes/audit.routes.ts` — admin org audit query.
- `apps/api/src/test-utils/security-subscriber-child.ts` — cross-process subscriber fixture.
- Tests: `apps/api/src/lib/rate-limit.test.ts`, `apps/api/src/__integration__/edge-hardening.integration.test.ts` (18),
  `apps/api/src/__integration__/security-channel.integration.test.ts` (3).
- Docs: `p29-1b-edge-security-amendment.md`, this report.

**Modified**
- `apps/api/src/realtime/ws-server.ts` — origin check, first-message auth, pending-auth cap/timeout,
  connection counters, message rate, idle, backpressure, distributed apply, filtered revalidation.
- `apps/api/src/index.ts` — configure/start security channel; stop on shutdown.
- `apps/api/src/lib/redis.ts` — `createRedisSubscriber`.
- `apps/api/src/server.ts` — `trust proxy`, global read limiter, audit router.
- `apps/api/src/routes/auth.routes.ts` — distributed auth/refresh/security limiters; publish session revocation.
- `apps/api/src/routes/task.routes.ts` — task-mutation limiter on POST/PATCH/DELETE.
- `apps/api/src/routes/approval.routes.ts` — decision limiter + active-session guard + audit hooks.
- `apps/api/src/services/session.service.ts`, `auth.service.ts` — publish revocation events.
- `apps/api/src/middleware/origin.middleware.ts` — ws/wss origin normalization (proxy compatibility).
- `packages/config/src/index.ts` — all P29-1b settings.
- `packages/shared/src/types/index.ts` — `auth` client message.
- `apps/web/src/lib/ws.ts` (+tests) — first-message auth, 4001 stops reconnect.
- `apps/web/vite.config.ts` — dev proxy origin rewrite (documented).
- `apps/api/src/test-utils/env.ts`, `vitest.config.ts` — test tuning.
- `docs/phase-2.9/{07,09}` — status/evidence updates.

## 5. API/WS contracts

- WS close codes: `4001` revoked/auth failure/idle/no-membership/session mismatch, `4003` connection
  cap/auth-mode forbidden, `1008` message-rate policy, `1009` payload too large, `4008` backpressure.
- Upgrade rejections: `403` bad/missing origin (missing allowed only non-production), `429`
  upgrade rate (with `Retry-After`), `503` Redis unavailable, `401` no acceptable credentials.
- HTTP: `429 {error.code:'RATE_LIMITED'}` + `Retry-After`; `503
  {error.code:'LIMITER_UNAVAILABLE'}`; `401 SESSION_REVOKED`; `403` audit RBAC; audit pagination
  `page/limit` with limit capped by `AUDIT_QUERY_MAX_PAGE_SIZE` (100).
- Client WS protocol: connect → `auth` frame → `ready` → `subscribe {after?}`.

## 6. Redis failure behavior

| Case | Behavior |
|---|---|
| Limiter Redis down (critical) | 503, no mutation performed |
| Limiter Redis down (read policy) | allow + warning (documented) |
| WS upgrade limiter down | 503 rejection |
| Subscriber disconnected | periodic revalidation continues (DB authoritative) |
| Subscriber reconnect | immediate revalidation of all connections |
| Publish failure | logged; local apply already done; revalidation covers remote |
| Duplicate event | eventId dedupe; close idempotent |

## 7. Multi-instance / fault evidence

- **Cross-process delivery:** real child process subscribes with production channel code; parent
  publishes `session.revoked` → child receives exactly once; duplicate publish → one delivery;
  malformed → ignored and subscriber remains alive (`security-channel.integration.test.ts`).
- **Shared limit:** two independent limiter servers with the same identity share Redis: 2 allowed,
  next two 429 (`edge-hardening`).
- **Concurrency:** 10 parallel requests at max 3 → exactly 3×200 and 7×429.
- **Fail modes:** injected Redis failures → 503 (critical) and 200 (read fail-open).
- **Window reset:** real Redis, 1.2 s window resets to allow.
- **Local-first revocation:** publishing a session revoke closes the local socket without waiting
  for Pub/Sub.

## 8. Regression verification

```
pnpm typecheck        → 7/7
pnpm -r lint          → 7/7
pnpm build            → 7/7
pnpm test             → 453 (shared 88 · runtime 151 · web 49 · worker 16 · api 149)
pnpm test:integration → 170 (api 158 / 15 suites + worker 12)
pnpm e2e              → 9 passed
```

No tests deleted/skipped/weakened. The WS client tests were updated for the new auth handshake, and
an origin proxy bug (`ws://` Origin) was fixed rather than bypassed. One E2E failure was found and
fixed (proxy rewrote Origin to `ws://…`; normalization now maps ws/wss to http(s)).

## 9. Security findings

| Severity | Finding | Fix |
|---|---|---|
| HIGH | No WS Origin validation → cross-site socket hijack risk | Strict pre-upgrade allowlist; foreign/malformed → 403 |
| HIGH | Token in URL (proxy/browser logs) | First-message auth; query kept only for compatibility |
| HIGH | No distributed revocation → revoked users kept receiving events on other instances | Redis security channel + local apply + periodic revalidation |
| HIGH | No WS payload/caps/message limits → memory/CPU exhaustion | 64 KiB payload, per-IP/user/org caps, 30/10 s rate, idle, backpressure |
| MEDIUM | In-memory auth limits bypass multi-instance | Atomic Redis Lua limiter, shared enforcement |
| MEDIUM | `req.ip` proxy trust ambiguous | `TRUST_PROXY` config; no raw XFF by default |
| MEDIUM | Revoked-session access token could decide approvals ≤15 min | `requireActiveSession` guard on approval decisions/audit |
| MEDIUM | No audit query/admin action trail | Org audit API + approval audit hooks |

## 10. Remaining risks / deferred

1. Connection caps are **per-process** (documented; shared/Redis-leased caps deferred).
2. Cross-instance revocation is immediate locally, bounded by `WS_SESSION_REVALIDATE_MS` (60 s)
   elsewhere; Pub/Sub remains best-effort.
3. Query-token compatibility remains available when `WS_AUTH_MODE=both` (default); production can
   set `message`.
4. Audit is best-effort/awaited with timeout; not transactional with mutations.
5. Sensitive-session guard covers approvals/audit only; provider-credential and other security
   settings mutations still rely on JWT + generation semantics (follow-up).
6. Membership-role change/removal publish helpers exist in the channel contract but no HTTP
   mutation endpoint currently calls them; periodic revalidation handles removals within 60 s.
7. No performance benchmark was run; no latency claims are made.
8. WebSocket connection caps do not account for multiple API instances.
9. Rate limits for uploads are not wired (no upload endpoints exist).

## 11. Sign-off

`P29-1b SECURITY SIGN-OFF: COMPLETE` for the implemented scope. All mandatory distributed-revocation,
WS-hardening, rate-limiting and audit acceptance criteria are covered by executed tests; the
local-only connection caps and the 60 s cross-instance bound are explicit, documented limitations
permitted by the brief.
