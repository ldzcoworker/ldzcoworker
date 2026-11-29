# P29-4 — Implementation Audit (Agent Registry & Profiles)

**Source of truth:** `docs/phase-2.9/07-implementation-roadmap.md:170-191` (P29-4) and
`docs/phase-2.9/09-phase-2.9-backlog.md:61-64` (AGT-01…AGT-04). P29-3 code reliability is COMPLETE;
**P29-3 STAGING READINESS: NOT VALIDATED** remains a separate release gate and is unaffected here.

## 1. Exact P29-4 title and official scope

**P29-4 — Agent registry & profiles.** Objective: "first-class agent configuration with version
history." Roadmap scope:

| # | Roadmap item | Backlog id | Status in this increment |
|---|---|---|---|
| 1 | Profile fields `agentType`, `role`, `capabilities`, `delegationPolicy`, `toolPolicy`, `budgets`, `defaultModel` | AGT-01 | **implemented** (P29-4.1) |
| 2 | `EmployeeVersion` snapshots, unique (org+employee+version), backfill | AGT-02 | **implemented** (P29-4.1) |
| 3 | Extended DTOs, `GET …/employees/:id/versions`, `GET …/versions/:version` | AGT-03 (read half) | **implemented** (P29-4.1) |
| 4 | Role-gated writes / publish immutability, rollback-to-previous-version | AGT-03 (write half) | **P29-4.2** |
| 5 | Agent detail UI tabs | AGT-04 | **deferred** — backlog assigns AGT-04 to P29-9; see §5 conflict |
| 6 | Execution binds to a version ("no execution runs with an unversioned config") | acceptance #12 | **implemented** (P29-4.1) |

## 2. Prerequisites (verified present)

| Prerequisite | Evidence |
|---|---|
| P29-3 durable runtime (budget, checkpoint, receipts, deadlines) | `p29-3-final-reliability-signoff.md` |
| `Employee` model + `version` counter | `packages/database/src/models/employee.model.ts:28,130` |
| Employee routes with auth | `apps/api/src/routes/employee.routes.ts:32,77,109,133` |
| `requireOrgRole('owner','admin')` on writes | `employee.routes.ts:79,135,164,198` |
| Employee service read/write paths | `apps/api/src/services/employee.service.ts:89,191,247` |
| Zod input schemas | `packages/shared/src/schemas/index.ts:163,184` |
| Worker employee port (execution snapshot source) | `apps/worker/src/runtime/ports.ts:272` |
| Session records `employeeVersion` | `AgentSession` model (existing, used by runtime manager) |

## 3. Reuse vs. new

**Reused:** `Employee` collection and its `version` counter; employee service/routes and their
authorization middleware; shared zod schemas; `verifyOrgAccess`; the worker `employeePort`; the
`Session.employeeVersion` field.

**New (minimum required):** `packages/database/src/models/employee-version.model.ts` (+ unique index),
`packages/database/src/agents/agent-versions.ts` (snapshot/ensure/list/get/backfill), the structured
schemas + `resolveAgentProfile` in `packages/shared/src/schemas/index.ts`, two read endpoints, and one
idempotent `ensureEmployeeVersionSnapshot` call in the worker's employee port.

## 4. Existing gaps this increment closes

1. `Employee.version` was incremented but **nothing recorded what each version contained** — history was
   unrecoverable, so a run could not be traced to its configuration.
2. Update writes accepted only legacy flat fields; structured agent configuration (type/role/
   capabilities/policies/budgets/default model) had no schema, no defaults and no validation.
3. No execution-time guarantee that a version record exists (acceptance: "no execution runs with an
   unversioned config").

## 5. Documented conflict: frontend

Roadmap §7 lists "Frontend: profile/capabilities/tools/budgets/versions tabs" under P29-4, while the
backlog assigns **AGT-04 (Agent UI) to P29-9**. Resolution: follow the backlog's phasing
(agent-experience/UI work is P29-9), keep P29-4.1 API + model only, and expose version history over the
API so the future UI needs no backend rework. Recorded rather than silently choosing one.

## 6. Dependencies between P29-4 items

`AGT-01 (fields + validation)` → `AGT-02 (snapshot)` → `AGT-03 read APIs` → `AGT-03 write gating +
rollback` → `AGT-04 UI (P29-9)`. P29-4.1 delivers the first three; P29-4.2 delivers rollback + write
gating hardening.

## 7. Acceptance criteria for P29-4.1

1. Structured profile fields are validated, defaulted and persisted; legacy documents resolve
   deterministically (`budgets ?? flat`).
2. Every create/update writes exactly one immutable snapshot for the resulting version; repeated writes
   do not duplicate a version.
3. Version history is readable per organization: list (newest first) and one version.
4. An execution path guarantees a snapshot exists for the current version before running.
5. Cross-tenant reads return not-found; invalid input is rejected before storage.
6. No regression to P29-3 invariants; full regression green.

## 8. Out of scope (explicit)

Rollback endpoint (creates a new version), publish/immutability enforcement beyond write gating, agent
UI, delegation execution itself (P29-6), provider registry (P29-5), staging validation.
