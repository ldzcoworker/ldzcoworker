# P29-1a — Migration & Rollback Instructions

**Scope:** Session security (memory-only access token, session-family refresh rotation,
Origin policy, audit foundation).
**Database:** MongoDB standalone — additive documents only, no transactions.

## 1. Preconditions

- MongoDB and Redis reachable; `MONGODB_DB_NAME` points at the target database.
- Secrets present: `AUTH_ACCESS_TOKEN_SECRET`, `AUTH_REFRESH_TOKEN_SECRET` (≥32 chars).
- Optional but recommended: `TRUSTED_ORIGINS` (comma-separated absolute origins) when the
  console is served from more than `PUBLIC_APP_URL`.
- Server clocks reasonably synchronized (JWT `iat/exp`, grace windows).

## 2. Deployment order

1. **API first.** It accepts legacy access tokens (no `sid`) and rejects legacy stateless
   refresh tokens (`SESSION_LEGACY_INVALIDATED`).
2. **Web second.** It stops reading/writing `ac.auth`, signs in via `/auth/refresh`, and
   removes the legacy key.
3. **Workers** require no change; WS authentication is unchanged.

Deploying API first is safe: old web clients refresh once, receive 401
`SESSION_LEGACY_INVALIDATED`, and are sent to login. This is the intended controlled
invalidation of stateless refresh tokens (they cannot be migrated — no server-side record exists).

## 3. Database changes

New collections (created automatically by Mongoose model init):

| Collection | Indexes |
|---|---|
| `refreshsessions` | `familyId` unique; `currentTokenHash` unique; `{userId, revokedAt, lastUsedAt}`; TTL `expiresAt` |
| `auditlogs` | `{organizationId, createdAt:-1}`; `{userId, createdAt:-1}`; `{action, createdAt:-1}`; TTL `createdAt` 180 d |

Explicit index creation (recommended for production instead of relying on autoIndex):

```js
// Run once with the API stopped or during a maintenance window.
db.refreshsessions.createIndex({ familyId: 1 }, { unique: true });
db.refreshsessions.createIndex({ currentTokenHash: 1 }, { unique: true });
db.refreshsessions.createIndex({ userId: 1, revokedAt: 1, lastUsedAt: -1 });
db.refreshsessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });

db.auditlogs.createIndex({ organizationId: 1, createdAt: -1 });
db.auditlogs.createIndex({ userId: 1, createdAt: -1 });
db.auditlogs.createIndex({ action: 1, createdAt: -1 });
db.auditlogs.createIndex({ createdAt: 1 }, { expireAfterSeconds: 15552000 });
```

Verify uniqueness before creating the indexes on an existing deployment:

```js
db.refreshsessions.aggregate([
  { $group: { _id: '$familyId', n: { $sum: 1 } } },
  { $match: { n: { $gt: 1 } } },
]);
```

## 4. Verification after deploy

1. Register/login → response contains `accessToken`, **no** `refreshToken`; `Set-Cookie`
   has `HttpOnly; SameSite=Strict; Path=/api/v1/auth`.
2. Reload the console → still authenticated (silent refresh).
3. `localStorage` contains no `ac.auth` and no JWT-like value.
4. Refresh twice quickly from two tabs → both tabs stay authenticated (409 race handled).
5. Logout → current device only; other devices remain signed in.
6. Revoke-all → all devices redirected to login; old refresh cookie returns 401.
7. `db.refreshsessions.findOne()` shows only SHA-256 hashes (`currentTokenHash`), no plaintext.

## 5. Rollback

**Permitted:** revert the API image to the previous release. Stateless refresh tokens become
valid again for 7 days; the new `refreshsessions`/`auditlogs` collections are ignored (safe to
leave in place; TTL cleans them up).

**Forbidden:** rolling the web app back to persisting access tokens in `localStorage`
(or any other browser storage). The previous client behavior is a known vulnerability and must
not be reintroduced. If the web release must be reverted for an unrelated reason, cherry-pick
the memory-only token change forward.

**Compatibility notes:**

- New access tokens carry `sid`. Old API code ignores unknown claims — safe to roll back API.
- Old access tokens (no `sid`) remain valid until expiry after a forward deploy; logout falls
  back to the refresh cookie for revocation.
- If both deployments must be rolled back, users simply re-login; no data migration is needed.

## 6. Operational cleanup

- `refreshsessions` rows expire via TTL after inactivity; revoked rows remain until TTL for
  audit correlation. To purge immediately on a security incident:
  `db.refreshsessions.updateMany({}, { $set: { revokedAt: new Date(), revokedReason: 'incident' } })`.
- `auditlogs` are retained 180 days. Export before changing the TTL if compliance requires it.
- After an incident: rotate `AUTH_ACCESS_TOKEN_SECRET` + `AUTH_REFRESH_TOKEN_SECRET`, bump all
  users' `tokenGeneration`, and revoke all sessions (all three together invalidate every token).

## 7. Known deployment caveats

- `AUTH_REFRESH_RACE_GRACE_MS` default 15 s. Values above 120 s are rejected by config validation.
- Cookie `Secure` is enabled when `NODE_ENV=production`; TLS termination must forward
  `X-Forwarded-Proto` and the app must trust the proxy if cookies appear missing.
- Origin allowlist must include the exact browser origin (scheme + host + port). A mismatch
  yields `403 ORIGIN_FORBIDDEN` on refresh/logout/switch/revoke-all.
