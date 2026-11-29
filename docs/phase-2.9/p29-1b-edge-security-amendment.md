# P29-1b — Edge Security Architecture Amendment

**Status:** Implemented (see `p29-1b-implementation-report.md`).
**Baseline verified:** typecheck/lint/build 7/7, unit 444, integration 149 (api 137 + worker 12), E2E 9.

## 1. Actual repository state (audit)

| Area | Current implementation | Evidence | Gap |
|---|---|---|---|
| Redis client | singleton `ioredis`, `maxRetriesPerRequest:3`, retry strategy | `apps/api/src/lib/redis.ts` | No subscriber factory, no security channel |
| WS auth | `?token=` query param at upgrade, `verifyAccessToken` + membership load | `realtime/ws-server.ts` upgrade handler | Token in URL, no first-message auth, no auth timeout |
| WS limits | none: `new WebSocketServer({ noServer: true })` | same | no `maxPayload`, caps, message rate, idle timeout, backpressure |
| WS origin | none | same | any origin can upgrade |
| WS revocation | local registry, close on logout/revoke-all/password, 60 s revalidation | `ws-server.ts` `closeRealtimeSessions`, `revalidateRealtimeSessions` | not distributed |
| API rate limits | only login/register via in-memory `express-rate-limit`; `RATE_LIMIT_DISABLED` | `routes/auth.routes.ts` | no shared limiter, no task/approval/refresh/WS limits |
| Trust proxy | not configured | `server.ts` | `req.ip` may be proxy IP; XFF untrusted |
| Audit | `AuditLog` + service + session events + timeout; no query API; approval/admin actions not audited | `services/audit.service.ts`, `models/audit-log.model.ts` | query API, action coverage |
| Sensitive endpoints | JWT only | `approval.routes.ts` | revoked-session access token still accepted ≤15 min |
| Correlation | `X-Request-ID`, correlation middleware, response header | `middleware/request-context.ts` | not attached to audit/WS logs |

## 2. Decisions

### 2.1 Redis security channel (distributed revocation)

- Dedicated **subscriber** connection (`duplicate()`) — a subscribed ioredis connection cannot run normal commands.
- Channel `ai-coworker:security:v1`; message versioned `{version:1, eventId, type, userId, sessionId?, organizationId?, occurredAt, sourceInstanceId}`.
- Zod validation; payload bounded (`userId/sessionId/orgId` ≤64, unknown keys stripped); reject invalid messages with a sanitized warning.
- **Local-first**: the publisher applies the revocation locally before/independent of Pub/Sub; it also ignores its own echoed event (`eventId` + `sourceInstanceId` dedupe LRU 1000).
- **Best-effort delivery** (documented): a disconnected subscriber misses events. Mitigations: periodic authoritative revalidation (default 60 s), immediate revalidation on subscriber `ready`, `lastRevalidatedAt` per connection; a missed event therefore cannot keep authorization beyond the revalidation bound.
- No durable bus introduced; if Redis is unavailable, Pub/Sub is down but periodic revalidation still runs (DB authoritative).

### 2.2 WebSocket authentication migration

- **Preferred: first-message authentication.** Client connects without credentials, server accepts a *pending* socket, requires `{type:'auth', token}` within `WS_AUTH_TIMEOUT_MS` (5 s), and only then registers it and sends `ready`. No protected message is processed before auth.
- **Compatibility window:** query `?token=` remains accepted for legacy clients until the next minor release; both paths are documented. Query tokens are never logged (only a boolean `authMode`).
- Pending sockets are capped globally (200) and get no broadcaster registration.
- `web/src/lib/ws.ts` sends the auth frame on open; tests use both modes.

### 2.3 Connection caps and resource limits

- Local per-instance counters: per IP (20), per user (5), per organization (50); release on close/error exactly once. Documented as **local-only** (Redis-leased caps deferred; not required for revocation consistency). Global pending-auth cap 200.
- `maxPayload` 64 KiB; message rate 30 / 10 s per connection (token bucket, close 1008); idle timeout 90 s (heartbeat 30 s); outbound `bufferedAmount` > 1 MiB → close 4008 (reconnect uses durable `after` replay).
- All timers unref'd; shutdown clears timers, closes sockets, unsubscribes.

### 2.4 API rate limiting

- Atomic Lua: `INCR` + `PEXPIRE` (only when key created) in one script; returns count and TTL. Keys namespaced `ac:rl:v1:<policy>:<key>`; identity values are user/org ObjectIds or a **SHA-256 truncated IP** (no raw IP/email/token in keys).
- Policies: auth login/register (log in distributed), refresh, security endpoints, general authenticated mutation, task mutation, approval decisions, WS upgrade. Read-only GETs are not blocked by the mutation limiter.
- **Failure policy:** fail closed (`503 LIMITER_UNAVAILABLE`) for auth, refresh, security, approvals, task mutations and WS upgrade; fail open (documented) for the general read limiter with a warning log.
- Response: `429` + `Retry-After` (seconds) + existing error envelope; no Redis details leaked.
- Trusted proxy: `TRUST_PROXY` config drives `app.set('trust proxy', …)`; IP derives from `req.ip` only (never raw XFF).

### 2.5 Audit + sensitive session guard

- Extend `AuditLog` usage (no new model): `organization.member_*`, `approval.approved|rejected`, `security.rate_limited` (sampled), plus existing session events.
- `GET /organizations/:orgId/audit` admin-only, org-scoped, page/limit bounded (`AUDIT_QUERY_MAX_PAGE_SIZE`), stable sort `createdAt:-1,_id:-1`, no arbitrary queries; user-global events are visible only when `organizationId` matches.
- Sensitive mutations (approval decisions, revoke-all/change-password already generation-bumped, audit read) use `requireActiveSession`: if the access token carries `sid`, the RefreshSession must exist, belong to the user, and not be revoked → 401 `SESSION_REVOKED`. No DB read for ordinary GETs; behavior when Mongo is unavailable is **fail closed** for these endpoints.

### 2.6 Correlation

Reuse P29-1a request context; pass `requestId` into audit metadata; WS logs include `connectionId` (never tokens/messages). Full ALS propagation remains P29-2.

## 3. Failure policy matrix (implemented)

| Failure | Behavior |
|---|---|
| Redis down: auth/refresh/security/approval/task mutation/WS upgrade limiter | 503 `LIMITER_UNAVAILABLE` (fail closed) |
| Redis down: general read limiter | allow + warning (documented) |
| Redis Pub/Sub subscriber down | periodic DB revalidation bounds staleness |
| Subscriber reconnect | immediate `revalidateRealtimeSessions()` |
| Duplicate revocation event | eventId LRU dedupe; close is idempotent |
| Missed event | next revalidation tick (≤60 s) closes |
| Mongo down during revalidate | close connection (fail closed) |
| Audit write timeout | bounded, logged, no rollback |
| Oversized WS frame | `ws` closes 1009 (maxPayload) |
| Slow consumer | close 4008 after 1 MiB buffered; reconnect replays by cursor |
| Malformed Origin | HTTP 403 before upgrade |
| Invalid token | pending socket closed 4001; no registration |
| Shutdown | timers cleared, sockets closed, subscriber quit |

## 4. Rollback

- `WS_AUTH_MODE=query|message|both` (default both) — can force the previous query mode.
- `API_RATE_LIMIT_ENABLED=false` disables the Redis limiter (documented as non-production emergency only; auth limiters then fall back to the in-memory `express-rate-limit`? No — they return 503 only when enabled; disabled = allow, logged).
- `WS_SECURITY_CHANNEL_ENABLED=false` stops Pub/Sub; periodic revalidation remains.
- All additions are additive; no schema migration, no change to Task/Session/Approval/Receipt.
