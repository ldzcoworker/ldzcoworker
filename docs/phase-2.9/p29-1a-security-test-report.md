# P29-1a — Security Test Report

**Scope:** Session security increment. Real MongoDB, real HTTP app, real browser (Playwright).
**No mocks stand in for the database.** Redis is not used by these flows.

## 1. Baseline vs final

| Suite | Baseline (before P29-1a) | Final (after P29-1a) |
|---|---|---|
| Typecheck | 7/7 | 7/7 |
| Lint | 7/7 | 7/7 |
| Build | 7/7 | 7/7 |
| Unit | 403 | **444** (shared 88 · runtime 151 · web 48 · worker 16 · api 141) |
| Integration | 115 (api 103 + worker 12) | **149** (api 137 + worker 12) |
| E2E | 6 | **9** |

New tests: 3 API unit files (33 cases), 8 web cases, 34 API integration cases (incl. 5 realtime-revocation), 3 E2E cases.

## 2. Acceptance coverage (real tests)

| Requirement | Test(s) | Result |
|---|---|---|
| Login creates a valid session | `session-security` › login creates exactly one session | PASS |
| Refresh rotates the credential | › refresh rotates… invalidates previous | PASS |
| Old credential cannot rotate again | same test (409 within grace) | PASS |
| Concurrent refresh → at most one successor | › concurrent refresh yields exactly one successor | PASS |
| Concurrent loser cannot issue a valid token | same (rejection has no `tokens`) | PASS |
| Legitimate race not classified as reuse | › does not classify a legitimate race as reuse | PASS |
| Confirmed reuse revokes the family | › confirmed reuse revokes… + audit row | PASS |
| Revoked family cannot refresh | › a revoked family cannot refresh | PASS |
| Logout revokes only the intended session | › logout revokes only the intended session | PASS |
| Revoke-all invalidates all sessions | › revoke-all invalidates every session | PASS |
| Org switching preserves identity | › switching organization preserves identity | PASS |
| Removed membership cannot authorize org | › removed membership cannot mint a token | PASS |
| No membership → 403 + session revoked | › a user without any membership | PASS |
| Foreign/absent Origin rejected | integration HTTP › rejects refresh without/with foreign Origin; unit origin suite | PASS |
| Malformed Origin rejected | unit: malformed Origin even with valid Referer | PASS |
| DB failure never returns false success | › a database failure does not return a false success | PASS |
| Crash between commit and response | › defines a safe outcome… | PASS |
| Legacy session fails safely | › rejects legacy stateless refresh tokens | PASS |
| No plaintext credential stored | › stores no plaintext credential; audit has no secrets | PASS |
| Cookie hardening | HTTP › register sets `HttpOnly; SameSite=Strict; Path=/api/v1/auth` | PASS |
| No token in browser storage | E2E › no token in browser storage; reload restores session | PASS |
| Logout end-to-end | same E2E test | PASS |
| Revoke-all end-to-end (captured cookie) | E2E › revoke-all invalidates a captured refresh cookie | PASS |
| Multi-tab concurrent refresh | E2E › two tabs reload concurrently | PASS |
| WebSocket unaffected | existing realtime E2E | PASS |
| Phase 2.8 regressions | all prior integration + E2E suites | PASS |

## 3. Concurrency & fault-injection evidence

- **Concurrent rotation:** `Promise.allSettled` on two `rotateSession` calls with the *same*
  credential → exactly one fulfilled, one `REFRESH_RACE`, `rotationCount === 1`.
- **HTTP concurrency:** two parallel `POST /auth/refresh` with one cookie → statuses `[200, 409]`;
  only the 200 response contains a token and a rotated cookie.
- **Grace-window policy:** previous credential within grace → 409, **no** `reuse_detected`
  audit; after grace → `SESSION_REUSE_DETECTED`, family revoked, current successor rejected.
- **Crash simulation:** commit a rotation, discard the response, retry with the old cookie →
  409; with grace elapsed → forced re-authentication (no duplicate successor).
- **DB failure:** `findOneAndUpdate` mocked to reject once → `rotateSession` rejects, generation
  and rotation counter unchanged (no false success).
- **Multi-tab:** two browser pages reload simultaneously; both converge to an authenticated
  state (client retries the 409 with exponential backoff, max 3 attempts).

No test uses `sleep` to create races; time is advanced by updating persisted timestamps.

## 4. Sensitive-data inspection

- Database: `refreshsessions` stores only `currentTokenHash`/`previousTokenHash`
  (`^[a-f0-9]{64}$`); a test asserts the refresh JWTs are not substrings of the document.
- Model serialization: `toJSON()` deletes both hashes (asserted).
- Audit rows: sanitizer drops `token|secret|password|authorization|hash|jwt|csrf|credential|apiKey`
  keys at any depth, truncates strings/arrays and caps metadata at 4 KB; test asserts no token
  appears in `auditlogs` for a reuse scenario.
- HTTP: register/login/refresh responses contain `accessToken` only; `refreshToken` is absent
  from bodies (asserted in unit-independent HTTP tests and E2E storage inspection).

## 5. Manual checks

| Check | Evidence |
|---|---|
| No JWT in `localStorage` | E2E enumerates all keys/values; none starts with `eyJ`; `ac.auth` removed |
| Refresh credential unreadable by JS | `httpOnly` assertion on `Set-Cookie` |
| No plaintext refresh token in Mongo | hash-format + substring assertions |
| Origin parser not string-suffix based | unit suite rejects `app.example.com.evil.tld`, `evilapp.example.com`, scheme downgrade, port mismatch, `@`-userinfo |
| No transaction usage | all new code uses single-document `findOneAndUpdate`; no `session.withTransaction` |

## 6. Known residual risks

1. **Active XSS** can still issue authenticated requests from the victim's browser while the
   page is open. Memory-only storage removes *persistent* token theft, not the ability to act
   inside an authenticated session.
2. **Access tokens remain valid ≤15 minutes after single-session logout.** Only revoke-all
   (generation bump) invalidates them immediately. Documented product trade-off.
3. **Audit is not transactional** with the session write; a crash can omit an event. Failures
   are logged as `audit.persist_failed`; the security action still commits.
4. **Grace-window reuse trade-off:** a stolen previous credential presented within 15 s is
   treated as a race (409) rather than reuse. Bounded and configurable; outside the window it is
   treated as compromise.
5. **Per-instance rate limiting** for auth remains in-memory (P29-1b moves limits to Redis).
5a. **Realtime revocation is immediate only on the process that handles the revocation.** Other API instances close the socket on the next revalidation tick (≤60 s, `WS_SESSION_REVALIDATE_MS`). A Redis control channel is P29-1b.
5b. **Audit writes can time out** (2 s default); a timed-out row may still be written later, but the caller is told it was not confirmed.
6. **Login CSRF:** login/register accept requests without Origin so non-browser clients can sign
   in; the cookie is `SameSite=Strict`. A cross-site login would require a browser form POST to
   this API and does not expose the attacker's session to the victim.
7. **Origin allowlist must be configured** for non-local deployments (`TRUSTED_ORIGINS`);
   a missing entry yields 403 on refresh.

## 7. Post-implementation security & crash-consistency audit (2026-11-23)

Scope: refresh grace, audit ordering, access-token/WebSocket revocation.

| ID | Finding | Severity | Evidence (file:line) | Reproduction | Correction |
|---|---|---|---|---|---|
| A1 | **Live WebSocket connections survived session revocation.** `registerClient` stored only a membership snapshot; no route closed sockets on logout/revoke-all/password change, and membership removal never revalidated. | **HIGH** | `apps/api/src/realtime/ws-server.ts:105-140` (old), `auth.routes.ts:200-245` | Connect WS → revoke-all (or remove membership) → socket stayed open and continued receiving org events. | Local session registry + `closeRealtimeSessions()` called from logout (family), revoke-all/password (user); periodic `revalidateRealtimeSessions()` (60 s) re-checks token gen/expiry and memberships, dropping removed rooms and closing sockets with code 4001. Tests: 5 in `realtime-session.integration.test.ts`. |
| A2 | **Audit persistence could stall a security action.** `recordAuditEvent` awaited `AuditLogModel.create` with no bound; `createSession` awaits it before returning tokens, so a hung DB write delayed login up to the socket timeout. | MEDIUM | `apps/api/src/services/audit.service.ts:76`, `session.service.ts:312` | Mock `AuditLogModel.create` to never resolve → login stalls until Mongo socket timeout. | Bounded write (`AUDIT_WRITE_TIMEOUT_MS`, default 2000 ms, min 50) via `Promise.race`; timeout logs `audit.persist_failed` and returns `false`; the session remains valid. Tests: unit timeout + integration "audit write failure cannot strand a session". |
| A3 | **Client treated an unresolved concurrent-refresh race as authentication failure.** `request()` only classified `network|error` as transient, so `race_unresolved` cleared auth state although the session was valid. | MEDIUM | `apps/web/src/lib/api.ts:206-222` | Two tabs refresh; both lose/retry until the cap → one tab logs out with a valid refresh family. | `race_unresolved` now maps to `503 AUTH_REFRESH_UNAVAILABLE` without `onUnauthorized`; boot distinguishes `unauthorized` from transient/busy; race retries raised to 4 with exponential backoff. Tests: unit + existing multi-tab E2E. |
| A4 | **After-grace previous-token presentation revokes the family** (e.g. lost response never recovered before the 15 s window). | LOW (documented trade-off) | `session.service.ts:478-505`, `classifyRotationFailure` | Commit a rotation, discard the response, wait > grace, present the old cookie → `SESSION_REUSE_DETECTED`, family revoked. | Not changed: bounded policy is required for reuse detection. Behavior is deterministic and tested ("defines a safe outcome…"); recovery is forced reauthentication, never a duplicate successor. |
| A5 | **Access tokens remain valid ≤15 min after logout-current-session.** | Documented limitation (not a vulnerability) | `verifyAccessToken` checks generation only; logout does not bump it | Logout with token+cookie, call `/auth/me` with the old access token → 200; refresh → 401. | Intentional product trade-off; revoke-all and password change invalidate access tokens immediately (tested). |
| A6 | New WebSocket connections after logout-current can still authenticate with the unexpired access token. | Documented limitation (same window as A5) | `ws-server.ts` upgrade path → `verifyAccessToken` | Logout, then connect a new WS with the old access token → accepted until expiry. | Consistent with A5; revoke-all/password/membership-removal paths reject or close. Must be removed if immediate session-wide access revocation becomes a requirement (requires session check in `requireAuth`). |

**Audit ordering (verified):** CAS → successor token minted → `session.refreshed` audit (sampled, fire-and-forget) → access token → HTTP 200 + `Set-Cookie`. Security-critical events (`session.created|revoked|reuse_detected|sessions.revoked_all|security_failure`) are awaited with the bounded write. A failed or timed-out audit never rolls back or blocks the CAS; it returns `false` and logs. Durable accountability for reuse also exists in the authoritative document itself (`revokedReason='refresh_reuse_detected'`), so losing the audit row does not lose the revocation evidence.

**Grace/concurrency verification:** lost-response retry inside grace → `409 REFRESH_RACE`, no revocation, reuse audit count 0, winner successor still rotates; after grace → family revoked, scoped to that family only (second device unaffected); concurrent refresh → one successor, loser gets no token; multi-tab E2E both tabs converge authenticated.

## 8. Deferred to P29-1b

General API rate limits, WebSocket origin/payload/connection limits, audit of admin actions,
and any CSRF double-submit token (not required by the selected same-site policy).
