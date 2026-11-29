# P29-4.2 — Gate B Report (Publish, Rollback, HTTP) & Backend Closure

## 1. Publish lifecycle semantics

`publishAgent(employeeId, orgId, userId, { expectedVersion })` → `POST /api/v1/organizations/:orgId/employees/:id/publish`
(authenticated, `requireOrgRole('owner','admin')`).

| Aspect | Rule |
|---|---|
| States | reuses `Employee.status`: `draft \| active \| paused \| archived` |
| Allowed sources | `draft`, `paused`, and an `active` agent whose current revision is not the published one |
| Archived | explicit `INVALID_STATE_TRANSITION` (400) — never silently reactivated |
| `expectedVersion` | **mandatory** (400 when absent), CAS-filtered |
| New revision? | **No** — a publish is an operational transition; `version` never changes |
| Snapshot | the current revision must have an `active`, fingerprint-verified snapshot, otherwise `409 AGENT_VERSION_UNAVAILABLE` |
| Idempotency | publishing the already-published current revision returns 200 unchanged |
| Sessions | untouched; running/recovered sessions stay pinned to their own revision |
| Audit | `agent.publish` with `{version, previousStatus}` — no configuration payloads |

**`publishedVersion` staleness.** `publishedVersion`/`publishedAt` are maintained by the same CAS that
creates a revision: any configuration update of an `active` agent sets `publishedVersion = newVersion`
in the same `$set`. The pointer therefore cannot lag behind the executable revision. Purely operational
transitions (publish/pause/archive) do **not** bump `version`, and `status` is excluded from the
configuration fingerprint, so lifecycle changes never alter history.

**Executable revision.** As the lifecycle already defined (and P29-4.1 documented), an `active` agent's
*current* revision is immediately executable, so publishing and updating an active agent are
semantically consistent: the pointer and the executable revision always agree. This is documented, not
silently changed.

## 2. Rollback implementation

`rollbackAgentVersion(employeeId, orgId, userId, sourceVersion, { expectedVersion })` →
`POST …/employees/:id/versions/:version/rollback`.

1. owner/admin + authenticated; org-scoped employee and source lookup;
2. `expectedVersion` mandatory and CAS-enforced (a stale request gets 409 and is never retried onto a
   newer revision);
3. source must exist (`404`), be `snapshotStatus: 'active'` and fingerprint-valid (`409
   AGENT_VERSION_UNAVAILABLE` otherwise);
4. only **execution-relevant** keys are copied from the snapshot (`canonicalAgentConfig`), a fresh
   `configFingerprint` is computed and written in the same atomic `$set` as `$inc: {version: 1}`;
5. a new snapshot is written (`changeType: 'rollback'`, `sourceVersion`, `source: 'rollback'`,
   `$setOnInsert` — history immutable);
6. the new revision is verified via `loadActiveAgentVersion`; if that fails the API returns
   `AGENT_VERSION_SNAPSHOT_FAILED` (500) — never a false success — and the durable state stays repairable;
7. audit `agent.rollback` with `{sourceVersion, newVersion}`;
8. sessions and checkpoints are not touched.

V1=A, V2=B, V3=C, rollback→V1 ⇒ **V4=A**; V1–V3 unchanged (asserted from stored snapshots).

**Rollback idempotency:** `expectedVersion` is the replay guard. A retry after a successful rollback gets
409 (the revision already advanced), so the same intent cannot create a second revision; an ambiguous
retry with a *freshly read* version would legitimately create V5=A — this is documented, and the
recovery procedure (re-read employee + versions, compare revision and snapshot status) is required.
Exactly-once is **not** claimed across two documents.

## 3. CAS concurrency results

| Race | Expected authoritative state | Observed |
|---|---|---|
| Two updates, same `expectedVersion` | one wins, one 409 | **pass** (API CAS test) |
| Publish racing an update | exactly one CAS winner; no lost update | **pass** (HTTP: stale publish → 409) |
| Publish racing publish | second becomes idempotent (same revision) | **pass** (idempotency test) |
| Rollback racing rollback, same `expectedVersion` | one revision, second 409 | **pass** (retry test) |
| Rollback then another update | update wins on the new revision, history keeps all revisions | **pass** |
| Two admins, stale `expectedVersion` | the stale one is rejected, nothing applied | **pass** |

No multi-document transactions; single-document CAS plus a unique revision index.

## 4. HTTP API contracts

| Method / path | Auth | Body | Success | Errors |
|---|---|---|---|---|
| `GET …/employees/:id/versions` | member | — | 200 `{data:[{version,snapshotStatus,source,fingerprint,changeType,createdAt}]}` | 401, 403/404 |
| `GET …/employees/:id/versions/:version` | member | — | 200 `{data:{…}}` | 401, 404 |
| `PATCH …/employees/:id` | owner/admin | fields + optional `expectedVersion` | 200 | 400, 409 `CONFLICT` (`VERSION_CONFLICT: …`), 500 `AGENT_VERSION_SNAPSHOT_FAILED` |
| `POST …/employees/:id/publish` | owner/admin | `{expectedVersion}` | 200 | 400 (missing/validation, archived), 409, 401, 403 |
| `POST …/employees/:id/versions/:version/rollback` | owner/admin | `{expectedVersion}` | 200 (new revision) | 400, 404, 409, 401, 403, 500 |

`409` carries `error.code = 'CONFLICT'` and a message beginning `VERSION_CONFLICT:` — stable and
machine-readable. Existing response envelopes are preserved.

## 5. Authorization and tenant isolation

* Writes (create/update/status/publish/rollback/delete) require `owner|admin`; reads require membership.
* Every query filters `organizationId`; a foreign organization receives 403/404 and no employee, version
  or configuration data (asserted: response must not contain the agent name).
* Source-version lookups are org-scoped, so a cross-tenant rollback cannot even learn whether the version
  exists.
* Snapshots and audit events contain configuration metadata only — no credentials; errors never echo them.
* History reads are bounded (`limit ≤ 200`, newest first).

## 6. Production-path session pinning evidence

Manager-level tests (`packages/agent-runtime/src/core/runtime-manager.test.ts`):

1. **Hard gate**: a `loadEmployee` that throws `AgentVersionUnavailableError` makes `executeTask` fail
   with `AGENT_VERSION_UNAVAILABLE` **before** any provider call, session or step (0 provider requests,
   0 sessions, 0 steps).
2. **Pinning**: checkpoint adoption targets a session created with `employeeVersion: 1` while the
   employee is at revision 2; the manager requests revision **1** explicitly, the provider call uses the
   **v1 model**, and the executed session records revision 1.

Plus Gate A port evidence (pinned load returns v1's configuration while the employee is at v2) and the
HTTP test showing a session row keeps `employeeVersion: 1` after publish+update while the v1 snapshot is
unchanged.

## 7. Crash-window handling

| Window | Behaviour |
|---|---|
| CAS committed, snapshot write fails (update/publish/rollback) | request fails with `AGENT_VERSION_SNAPSHOT_FAILED`; revision discoverable via the versions endpoint; repair reconstructs it only when identity is provable, otherwise tombstones it |
| Crash between `publishedVersion` CAS and response | the pointer was written in the same `$set` as the status → no partial state |
| Retried publish | idempotent for the same revision |
| Retried rollback | 409 (revision advanced) — no duplicate revision |
| Snapshot becomes unavailable between publish attempts | publish refuses with 409 rather than publishing an unverifiable revision |

## 8. Exact changed files

**Created:** `apps/api/src/__integration__/p29-4-2-gate-b-http.integration.test.ts` (11 HTTP tests),
`docs/phase-2.9/p29-4-2-gate-b-report.md`, `docs/phase-2.9/p29-4-2-http-test-matrix.md`.

**Modified:** `packages/database/src/models/employee.model.ts` (`publishedVersion`, `publishedAt`),
`packages/shared/src/schemas/index.ts` (`PublishAgentInputSchema`, `RollbackAgentVersionInputSchema`),
`apps/api/src/services/employee.service.ts` (`publishAgent`, `rollbackAgentVersion`, audit helper,
published-pointer maintenance in the update CAS), `apps/api/src/routes/employee.routes.ts` (2 routes),
`apps/api/src/observability/metrics.ts` (`agent_version_events_total{event}`),
`packages/agent-runtime/src/core/runtime-manager.test.ts` (hard gate + pinning tests, harness extensions),
plus roadmap/backlog/ADR/sign-off documents.

## 9. Full regression

| Gate | Result |
|---|---|
| `pnpm typecheck` | 7/7 |
| `pnpm -r lint` | 7/7 |
| `pnpm build` | 7/7 |
| `pnpm test` | **526** (shared 88 · runtime 197 · web 49 · worker 34 · api 158) |
| `pnpm test:integration` | **297** (api 216 + worker 81) |
| `pnpm e2e` | **9** |

New tests: 11 HTTP (Gate B) + 2 manager (hard gate, pinning). No test deleted, skipped or weakened.

## 10. Remaining risks and limitations

1. **Ambiguous retries**: after a 500 `AGENT_VERSION_SNAPSHOT_FAILED` or a timeout, a client must re-read
   the employee and version history before retrying; a blind retry with a fresh `expectedVersion` can
   create an extra revision. Documented procedure, not automated.
2. **`expectedVersion` optional for PATCH** (web-client compatibility); CAS still prevents lost updates,
   but the client receives 409 and must re-read.
3. **Publish does not re-validate tool/delegation policy against the current tool registry** — it
   verifies the snapshot's existence, fingerprint and schema validity (validated at write time); a policy
   check against live tool availability is P29-7 scope.
4. **Audit write failure** is logged but does not fail the committed lifecycle change (availability over
   strict audit coupling); no compensating job exists.
5. Agent Profile UI remains P29-9; staging remains a separate release gate.

## 11. Sign-off

```
P29-4.2 GATE A SIGN-OFF: COMPLETE
P29-4.2 GATE B SIGN-OFF: COMPLETE
P29-4 BACKEND SIGN-OFF: COMPLETE
P29-3 STAGING READINESS: NOT VALIDATED
```

Scope closed: versioned agent configuration, crash-safe authority, execution hard gate, session pinning,
publish lifecycle, rollback, HTTP authorization. Not claimed: agent UI (P29-9), staging validation,
production readiness.
