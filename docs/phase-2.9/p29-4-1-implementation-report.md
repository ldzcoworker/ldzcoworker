# P29-4.1 — Implementation Report (Versioned Agent Profiles)

**Scope:** P29-4 (Agent registry & profiles) → first increment **P29-4.1**: AGT-01 (profile fields),
AGT-02 (`EmployeeVersion` history + backfill) and the read half of AGT-03 (version APIs).
**Sign-off:** see the final section. P29-3 staging remains **NOT VALIDATED**.

## 1. Architecture and integration flow

```
Employee create/update (API, owner/admin-gated)
   → employee.service (validates provider, applies fields, version += 1)
   → snapshotEmployeeVersion()            ← append-only EmployeeVersion(org, employee, version)
   → GET …/employees/:id/versions[/:version]   (org-scoped reads)

Worker execution
   → employeePort.loadEmployee()          ← reads the Employee document
   → ensureEmployeeVersionSnapshot()      ← idempotent: guarantees the executed config
   → AgentSession.employeeVersion         ← existing binding, now always backed by a snapshot
```

Design rules:
* **Additive only.** Structured fields are optional; `resolveAgentProfile()` gives every field a
  deterministic value, with legacy flat fields as the fallback (`budgets ?? flat`), so pre-existing
  documents and running tasks are unaffected.
* **Append-only history.** A snapshot is keyed `(organizationId, employeeId, version)` with a unique
  index and written with `$setOnInsert`, so a retried write cannot create two snapshots for one version.
* **Self-contained snapshots.** Each snapshot stores the raw configuration *and* the resolved profile, so
  historical reads do not depend on future fallback-rule changes.

## 2. Files changed

**Created**
| File | Purpose |
|---|---|
| `packages/database/src/models/employee-version.model.ts` | immutable version snapshots + unique index |
| `packages/database/src/agents/agent-versions.ts` | snapshot / ensure / list / get / backfill |
| `apps/api/src/__integration__/agent-versions.integration.test.ts` | 6 integration tests |

**Modified**
| File | Change |
|---|---|
| `packages/shared/src/schemas/index.ts` | agent profile schemas, `resolveAgentProfile`, extended Create/Update employee DTOs |
| `packages/database/src/models/employee.model.ts` | additive `agentType`/`role`/`capabilities`/`delegationPolicy`/`toolPolicy`/`budgets`/`defaultModel` |
| `packages/database/src/index.ts` | exports for the version model and module |
| `apps/api/src/services/employee.service.ts` | persist structured fields on create/update; snapshot on create/update; version read services |
| `apps/api/src/routes/employee.routes.ts` | `GET …/employees/:id/versions`, `GET …/versions/:version` (auth + org scope) |
| `apps/worker/src/runtime/ports.ts` | `ensureEmployeeVersionSnapshot` before a run |

## 3. Security controls

* **Authorization:** version reads require authentication and `verifyOrgAccess`; employee writes keep
  the existing `requireOrgRole('owner','admin')`.
* **Tenant isolation:** every query filters `organizationId`; the foreign-tenant test asserts a
  non-member cannot list or read versions (`NOT_FOUND`/authorization error).
* **Input validation:** the new fields are zod-validated at the API boundary (enums for agent type,
  role, capability, risk level; bounded ints for delegation/limits). Service-level creation also honours
  model enums.
* **Secrets:** snapshots contain configuration only — no API keys or credentials.
* **No new execution path:** the runtime still owns execution; the worker change is a read-path repair,
  not a second executor.

## 4. Tests

```
Integration: 6 new (agent-versions)  →  api 197 → 203
Full: static 7/7 · unit 524 · integration 274 (api 203 + worker 71) · E2E 9
```

See `p29-4-1-test-evidence.md`.

## 5. Known limitations

1. **No rollback endpoint yet** (P29-4.2): history is readable but "restore" requires an update call with
   the historical values (which correctly creates a *new* version).
2. **No publish/immutability workflow yet**: writes remain ordinary admin updates; the roadmap's
   "published agents immutable per version" needs an explicit publish state (P29-4.2).
3. **Execution binding is a repair, not a hard gate**: if the snapshot write fails, the run proceeds and
   the next load repairs it. A hard failure mode would need a runtime port contract change (P29-4.2
   candidate).
4. **Backfill is exposed as a function but not scheduled**; it can be run by an operator or the next
   startup integration. No cron was added (avoiding an unrequested background job).
5. **UI deferred to P29-9** per backlog AGT-04 (roadmap §7 conflict documented in the audit).

## 6. Remaining P29-4 backlog

| Item | Increment |
|---|---|
| Rollback to a previous version (creates a new version) | P29-4.2 |
| Publish/immutable-version lifecycle + write gating hardening | P29-4.2 |
| Scheduled backfill / startup wiring | P29-4.2 (optional) |
| Agent detail UI (profile/tools/budgets/versions tabs) | P29-9 (AGT-04) |

**Recommended next increment:** **P29-4.2** — rollback + publish lifecycle, then P29-5 (provider
registry) per the dependency graph.

## 7. Sign-off

`P29-4.1 SIGN-OFF: COMPLETE`

Working production-path functionality (create/update → snapshot, execution binding, version APIs),
tenant isolation and validation verified, targeted tests and full regression pass, and no P29-3
invariant was touched.
