# P29-4.2 — HTTP Test Matrix (Gate B)

Harness: `apps/api/src/__integration__/p29-4-2-gate-b-http.integration.test.ts` — real Express server
(`startTestHttpServer`), real routes and auth middleware, real MongoDB, real `register`/login tokens.
**Authorization is never mocked.** Run: `pnpm --filter @ai-coworker/api test:integration -- p29-4-2-gate-b-http`
→ **11 passed**.

| # | Case | Actor | Request | Expected | Result |
|---|---|---|---|---|---|
| 1 | Authenticated version listing | owner | `GET …/versions` | 200, newest-first `[2,1]`, `snapshotStatus:'active'` | pass |
| 2 | Historical version detail | owner | `GET …/versions/1` | 200, v1 config (`name`, model) | pass |
| 3 | Unauthenticated access | none | `GET …/versions` | 401 | pass |
| 4 | Cross-tenant read | other org owner | `GET /orgs/<other>/employees/<id>/versions` | 403/404, no agent data in body | pass |
| 5 | Owner publish | owner | `POST …/publish {expectedVersion:1}` | 200, `status:'active'`, `version:1` (no new revision) | pass |
| 6 | Member publish denied | member | `POST …/publish` | 403 | pass |
| 7 | Owner rollback | owner | `POST …/versions/1/rollback {expectedVersion:2}` | 200, new `version:3`, model restored to v1 | pass |
| 8 | Member rollback denied | member | same | 403 | pass |
| 9 | Stale `expectedVersion` | owner | publish with stale version | 409, `error.code='CONFLICT'`, message starts `VERSION_CONFLICT:` | pass |
| 10 | Publish missing `expectedVersion` | owner | `POST …/publish {}` | 400 | pass |
| 11 | Archived agent publish | owner | publish after status→`archived` | 400, message mentions archived | pass |
| 12 | Invalid rollback source | owner | `…/versions/99/rollback` | 404 | pass |
| 13 | Unavailable rollback source | owner | source snapshot marked `unavailable` | 409 containing `AGENT_VERSION_UNAVAILABLE` | pass |
| 14 | Publish idempotency | owner | publish twice with same version | second 200, still `version:1`, exactly 1 snapshot | pass |
| 15 | Rollback history preserved | owner | after rollback | snapshots `[1,2,3]`; v1/v2 configs unchanged; v3 `changeType:'rollback'`, `sourceVersion:1` | pass |
| 16 | Repeated rollback (same expectedVersion) | owner | rollback twice with `{expectedVersion:2}` | first 200, second 409, exactly 3 revisions | pass |
| 17 | Session pinning | owner | publish v1 → update to v2 | session row still `employeeVersion:1`; v1 snapshot unchanged; employee `version:2`, `publishedVersion:2` | pass |
| 18 | Foreign-tenant rollback | other org owner | `POST /orgs/<other>/…/versions/1/rollback` | 403/404 (no source-version disclosure) | pass |

## Covered by service/CAS tests (not HTTP)

| Case | Where | Result |
|---|---|---|
| Two concurrent updates, one winner | `agent-versions.integration.test.ts` | pass |
| Update racing rollback (stale CAS) | shared CAS semantics + rollback retry test | pass |
| Snapshot persistence failure after CAS | `AGENT_VERSION_SNAPSHOT_FAILED` path; Gate A crash-window repair tests | pass |
| Concurrent rollback requests | rollback retry → 409 (CAS) | pass |

## Authoritative final states asserted

* Any successful publish/rollback leaves `Employee.version` and its `configFingerprint` consistent, with
  exactly one `active` snapshot per revision.
* A rejected mutation (400/403/404/409/500) leaves `Employee` and `EmployeeVersion` unchanged.
* Sessions are never mutated by publish, update or rollback.
* Historical snapshots are byte-stable across rollback (asserted per-revision snapshots).

## Correction (P29-5.1)

The row *"snapshot persistence failure after successful CAS"* is **not** an HTTP-verified case: the route returns HTTP 500 only because AGENT_VERSION_SNAPSHOT_FAILED is surfaced through the generic error handler, and no HTTP test forces that path. The behaviour is covered at service level by the Gate A crash-window tests (epairAgentVersionGap / loadActiveAgentVersion). Do not read that row as end-to-end evidence.

### Clarification (P29-5.2)

The blanket statement that failed mutations leave `Employee` unchanged has one acknowledged exception: a request that returns HTTP 500 with `AGENT_VERSION_SNAPSHOT_FAILED` follows a **committed** CAS, so the Employee revision HAS advanced while its snapshot could not be verified. Clients must reconcile via `GET …/versions` before retrying; this is not a rollback and not evidence that the write failed.
