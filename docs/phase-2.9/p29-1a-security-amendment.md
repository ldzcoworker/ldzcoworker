# P29-1a — Session Security Architecture Amendment

**Status:** Implemented (see final report). Supersedes the corresponding P29-1a sketch in
`07-implementation-roadmap.md` wherever they differ.
**Constraint:** No multi-document transactions (standalone MongoDB). No new auth system.

## 1. Audit of actual source (before changes)

| # | Behavior | Finding | Class | Source |
|---|---|---|---|---|
| 1 | Register/login | Creates user/org, issues access + refresh JWTs, refresh cookie set, refresh token **not** in body | VERIFIED | `auth.service.ts`, `auth.routes.ts` |
| 2 | Access token | JWT `{sub,email,orgId,role,gen,type:'access'}`, 15 m default; verification loads user and compares `gen` + `isActive` | VERIFIED | `auth.service.ts` |
| 3 | Refresh issuance | Stateless JWT `{sub,email,gen,type:'refresh'}`, 7 d; **no `jti`, no family, no persistence** | VERIFIED | `auth.service.ts` |
| 4 | Refresh rotation | The route issues a new refresh token, but the old token **remains valid** until expiry (no server-side state to invalidate it) | VERIFIED (defect) | `auth.routes.ts` `/refresh` |
| 5 | Reuse detection | Impossible (no persisted credential) | MISSING | — |
| 6 | Refresh org context | Refresh queries `OrgMembership.findOne().sort({joinedAt:-1})`, ignoring the currently selected organization | VERIFIED (defect) | `auth.service.ts#refreshAccessToken` |
| 7 | Logout | Increments global `tokenGeneration` (revokes **all** sessions for the user) and clears cookie | VERIFIED (over-broad) | `auth.routes.ts` `/logout`, `logoutAllSessions` |
| 8 | Change password | Bumps `tokenGeneration` (all sessions) | VERIFIED | `auth.service.ts#changePassword` |
| 9 | Cookie | `httpOnly`, `secure` in production, `sameSite=strict`, path `/api/v1/auth`, 7 d, no domain | VERIFIED | `auth.routes.ts` |
| 10 | Client token storage | Access token persisted in `localStorage` under `ac.auth`; boot requires it | VERIFIED (risk) | `AuthContext.tsx` |
| 11 | Refresh single-flight | In-tab promise only; no cross-tab coordination | VERIFIED | `lib/api.ts#refresh` |
| 12 | WS auth | `?token=` at upgrade, membership checked, no Origin validation | VERIFIED | `realtime/ws-server.ts` |
| 13 | Origin/CSRF | No Origin or Referer validation on cookie endpoints | MISSING | — |
| 14 | Audit | Only pino logs; no durable security audit | MISSING | — |
| 15 | Session listing | None | MISSING | — |

## 2. Session persistence model — decision

**Chosen: Option B — one authoritative session-family document with a bounded previous-token
record.** Option A (a document per token with a family pointer) needs two documents per rotation
and cannot make "which token is current" atomic without a transaction.

`RefreshSession` (one document per login session):

```
_id, userId, familyId (uuid, unique),
currentTokenHash (sha256, unique), currentGeneration (number),
previousTokenHash?, previousGeneration?, previousUsedAt?,
rotationCount, createdAt, lastUsedAt, expiresAt, absoluteExpiresAt,
revokedAt?, revokedReason?, ip?, userAgent?, lastOrganizationId?
```

Indexes: `familyId` unique, `currentTokenHash` unique, `{userId, revokedAt}`,
TTL on `expiresAt`.

Refresh JWT additions: `sid` (= familyId), `rgen` (= currentGeneration), `jti` (random).
Only the SHA-256 hash is stored; the JWT is never persisted.

## 3. Rotation state machine

```
valid(current, gen) ──CAS──► rotate (current → new, gen+1, previous = old)
        │
        ├─ CAS lost & presented == previous within grace ─► 409 REFRESH_RACE (no token, no revoke)
        ├─ CAS lost & presented == previous after grace  ─► confirmed reuse → revoke family
        ├─ CAS lost & presented generation < current-1   ─► suspected reuse → revoke family
        ├─ revoked / expired / absolute-expired          ─► 401, no token
        └─ unknown family (legacy stateless token)       ─► 401 SESSION_LEGACY_INVALIDATED
```

CAS predicate (single document, atomic):

```
{ familyId, currentTokenHash: sha256(presented), currentGeneration: rgen,
  revokedAt: { $exists: false }, expiresAt: { $gt: now }, absoluteExpiresAt: { $gt: now } }
$set: { currentTokenHash: sha256(new), currentGeneration: rgen+1,
        previousTokenHash: sha256(presented), previousGeneration: rgen,
        previousUsedAt: now, lastUsedAt: now, expiresAt: now+ttl,
        ip, userAgent, lastOrganizationId }
$inc: { rotationCount: 1 }
```

**Race policy.** Concurrent requests presenting the *same current* credential: exactly one CAS
wins. The loser presents `previousTokenHash` within `AUTH_REFRESH_RACE_GRACE_MS` (default 15 s,
max 120 s) → `409 REFRESH_RACE`, no token, no revocation; the client retries once after a short
delay and the winner's `Set-Cookie` is already in the jar. Presenting the previous token after
the grace window is treated as reuse (bounded policy, not unlimited grace) → family revoked.

**Crash after commit, before response.** The client keeps the old cookie. It presents the
previous token: within grace it receives 409 and retries; if the cookie is never updated (crash
lost the response repeatedly), after grace it is classified as reuse and the family is revoked →
the defined outcome is **forced reauthentication**, never a silently duplicated successor.

**No transactions.** Only the single CAS document decides correctness; audit rows are
best-effort and cannot invalidate the session state.

## 4. Organization context

- The session family is **user/device scoped**, not organization scoped.
- Access tokens remain org-scoped (`orgId` + `role`) for existing authorization semantics.
- On refresh, the organization is `session.lastOrganizationId` **if the user is still a member**;
  otherwise the oldest remaining membership; if none → 403 and the session is revoked.
- `switch-organization` mints a new access token only, updates `lastOrganizationId`, and does
  **not** rotate the refresh credential (no cross-tab conflict).
- Removing membership therefore blocks new access tokens for that organization; existing access
  tokens expire within 15 minutes (documented window).
- `lastOrganizationId` is informational selection state, never an authorization source.

## 5. Logout / revocation semantics

| Operation | Behavior |
|---|---|
| Logout current session | Revoke the family identified by the access token's `sid` (or the refresh cookie); clear cookie; **no** global `tokenGeneration` bump |
| Revoke all sessions | Bump `tokenGeneration` (invalidates access tokens + any legacy refresh) **and** revoke all families; clear cookie; audit |
| Reuse detected | Revoke family; **no** generation bump (other sessions unaffected); audit `session.reuse_detected` |
| Change password | Bump generation + revoke all families (existing product behavior) |
| Switch organization | No revocation; new access token |
| Realtime sockets | Closed on logout (family), revoke-all/password change (user); revalidated every 60 s for token generation and memberships (removed rooms dropped, no memberships → closed) |
| Legacy stateless refresh | Rejected (`SESSION_LEGACY_INVALIDATED`) → re-login; no silent upgrade |

Access tokens remain valid until expiry after a single-session logout (≤15 min). This is
explicit: revocation of access tokens is only immediate via revoke-all (generation bump).

## 6. Origin / CSRF policy

- Applies to cookie-reading/state-changing endpoints: `POST /auth/{refresh,logout,
  switch-organization,sessions/revoke-all,change-password}`.
- `POST /auth/{login,register}` are not cookie-authenticated and accept requests without an
  Origin header so non-browser API clients can sign in; the cookie they set is `SameSite=Strict`.
- Allowlist from `TRUSTED_ORIGINS` (comma-separated absolute origins) + `PUBLIC_APP_URL`; in
  non-production, `http://localhost:5173` and `http://127.0.0.1:5173` are added.
- Parsing uses `URL` and compares **scheme + hostname + port exactly**. No suffix or
  `startsWith` matching.
- If `Origin` is absent: use `Referer`; if both absent → **403 `ORIGIN_REQUIRED`** for these
  cookie endpoints. Non-browser clients authenticate with `Authorization: Bearer` on the normal
  API and must not use cookie refresh; password login is available for them.
- No double-submit CSRF token: `SameSite=Strict` + strict Origin allowlist + rejection of
  missing Origin covers the browser threat model for this same-site SPA. Revisit if the console
  is ever served cross-site.
- WebSocket Origin hardening is P29-1b (out of scope).

## 7. Audit foundation

Minimal `AuditLog` (extended in P29-1b): `organizationId?`, `userId?`, `action`, `targetType?`,
`targetId?`, `metadata?` (sanitized, ≤4 KB, secret keys dropped), `ip?`, `userAgent?`,
`createdAt` (TTL 180 d).

Events: `session.created`, `session.refreshed` (aggregated: at most one row per session per
hour), `session.revoked`, `session.reuse_detected`, `sessions.revoked_all`,
`session.security_failure`.

Failure handling: audit writes never throw to the caller; they are bounded by
`AUDIT_WRITE_TIMEOUT_MS` (default 2000 ms), and failures/timeouts emit a structured
`audit.persist_failed` error log and return `false`. Security-critical events are awaited;
a failure never rolls back the CAS, and the revocation reason on the session document is the
durable evidence if the audit row is lost. Security actions (revocation) still commit.
Limitation documented: audit is not transactional with the operation; a crash can omit an event,
which is visible as a log error, not silent success.

## 8. Migration & rollback

- **Migration:** additive model + optional `sid`/`rgen` claims. On deploy, existing stateless
  refresh tokens have no family → rejected once (`SESSION_LEGACY_INVALIDATED`); users re-login.
  This is the controlled invalidation. No data backfill is possible (tokens are not stored).
- **Compatibility:** access-token verification unchanged (`gen` still checked); WS unchanged;
  login/register response shape unchanged; refresh rotates the cookie as before.
- **Rollback:** revert the API image (stateless refresh accepts again); `RefreshSession` rows
  become unused. **Never** roll back the frontend to localStorage tokens. The frontend change is
  independently reversible only to "refresh on boot" behavior, which is the forward design.
- Deployment order: API first (accepts both access token shapes; rejects legacy refresh), then
  web. Old web clients will refresh once and be forced to re-login — acceptable, documented.

## 9. Acceptance mapping

| Requirement | Mechanism |
|---|---|
| One authoritative credential | single session document, unique `currentTokenHash` |
| Credential cannot rotate twice | CAS on `currentTokenHash` + `currentGeneration` |
| Concurrent refresh → one successor | CAS winner only; loser 409/no token |
| Loser never mints a valid successor | token minted but discarded; response is 409 |
| Legitimate race not malicious | previous-token + grace window policy |
| Confirmed reuse revokes family | atomic revoke + audit, bounded grace |
| Crash between commit and response | defined: 409 retry then forced reauth |
| No plaintext refresh storage | SHA-256 hash only |
| No transaction assumption | single-document CAS; audit best-effort |
| Memory-only client token | token store in module memory, boot via refresh |
