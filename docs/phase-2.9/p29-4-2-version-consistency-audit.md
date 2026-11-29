# P29-4.2 — Version Consistency Audit & Design (HANDOFF, NOT IMPLEMENTED)

**Status: BLOCKED for implementation this session.** No production behaviour was changed. The
working tree is back at the verified P29-4.1 baseline (static 7/7 · unit 524 · integration 274 ·
E2E 9). This document records the audit and the complete design so the increment can be implemented
without re-deriving it.

**P29-3 STAGING READINESS: NOT VALIDATED** (unchanged, separate release gate).

---

## 1. Audit findings (file/line evidence)

### DEFECT A — Snapshot is not a hard gate (confirmed)

`apps/worker/src/runtime/ports.ts:275-279` reads the **latest** `Employee` document, then calls
`ensureEmployeeVersionSnapshot(...).catch(() => null)` (line ~282, added in P29-4.1). The call is
swallowed, so if snapshot persistence fails the run proceeds with the just-read Employee — a
configuration that has no authoritative version record. `EmployeePort.loadEmployee` returns
`EmployeeSnapshot | null` and the runtime treats `null` as "employee not found"
(`packages/agent-runtime/src/core/runtime-manager.ts:282-290`). There is no path that refuses a run
because the *version* is unverifiable. → INV-01, INV-08 violated.

### DEFECT B — Employee/EmployeeVersion divergence window (confirmed)

`apps/api/src/services/employee.service.ts:234-254`: `employee.save()` (which increments `version`)
happens **before** `snapshotEmployeeVersion(...)`. The snapshot is built from the in-memory document
after `save()`, so version and config come from the same revision *in the happy path*. But:

* a crash between `save()` and the snapshot write leaves `Employee.version = n+1` with no snapshot;
* `ensureEmployeeVersionSnapshot` then rebuilds the snapshot from the **current** employee. If another
  update has already advanced the employee to `n+2`, the rebuild *cannot* recover the `n+1`
  configuration — and the current implementation would silently create a snapshot from the `n+2`
  revision labelled as `n+1` (no status/provenance field exists to distinguish this).
* `packages/database/src/agents/agent-versions.ts` has no fingerprint, no status and no
  `unavailable` tombstone, so a mismatched or reconstructed snapshot is indistinguishable from an
  authentic one. → INV-02 violated in the crash window; INV-08 violated.

### DEFECT C — Execution is not pinned to the session version (confirmed)

`runtime-manager.ts:282` loads the employee **before** checkpoint adoption (`:325-340`), and
`:391,400` record `employeeVersion: employee.version` into the session/step from that same read. On a
resume after an admin publishes N+1:

* the manager loads the **current** employee (N+1), records N+1 on the *new* session row, and executes
  the N+1 configuration, while the adopted checkpoint/history belongs to the old session (N);
* `AgentSession.employeeVersion` on the old session is therefore only a label, not a binding.

→ INV-06 violated. Note the ordering constraint: the pinned version can only be honoured after the
adoption block runs, so the fix requires either (a) moving adoption before the employee load, or
(b) a second, version-pinned load after adoption. Option (b) is smaller.

### Additional findings

* `UpdateEmployeeInputSchema` has no `expectedVersion`; `updateEmployee` is read-modify-write on a
  Mongoose document → two concurrent updates both succeed and the later `save()` silently overwrites
  the earlier one (INV-04 violated; the version counter increments twice but one config is lost).
* No rollback or publish endpoint exists (`employee.routes.ts` has list/create/get/patch/status/delete).
* `Employee.status` already exists with `draft|active|paused|archived`
  (`employee.model.ts:119-123`) — reuse instead of inventing states.
* The undo/inventory of version authority is single-document CAS + a unique index
  (`employee-version.model.ts`), which is compatible with standalone MongoDB (INV-11).

---

## 2. Design (ready to implement)

### 2.1 Version authority protocol (smallest crash-safe protocol)

Add to `EmployeeVersion`: `status: 'active'|'pending'|'unavailable'`,
`source: 'write'|'reconstructed_current'|'unavailable'|'rollback'`, `sourceVersion?: number`,
`fingerprint: string`.

1. **Write path** (per mutation): CAS the Employee *first* —
   `findOneAndUpdate({_id, organizationId, version: n}, {$set: config, $inc: {version: 1}}, {new: true})`.
   Only one writer can win (INV-04). The returned document is the authoritative revision.
2. **Snapshot**: `snapshotEmployeeVersion({employee: casResult})` with `$setOnInsert`, `status:'active'`,
   `source:'write'`, `fingerprint = sha256(canonicalJson(CONFIG_KEYS))`. Because it is built from the
   CAS result, version and config are the same revision (INV-02); `$setOnInsert` keeps history
   immutable (INV-03).
3. **Crash window** (Employee at n+1, no snapshot): `repairAgentVersionGap(employeeId, orgId, n+1)`:
   * `employee.version === n+1` → the current document *is* that revision → create the snapshot with
     `source:'reconstructed_current'` (honest, not "verified history");
   * `employee.version > n+1` → the configuration is lost → write a tombstone
     `status:'unavailable', snapshot:null` and refuse execution for that version forever.
4. **Snapshot write failure** after a successful Employee write: the service **throws** (the API returns
   an error, not success); the next write/repair fixes the gap deterministically. A failed snapshot is
   never reported as success (INV-08).
5. **Fingerprint** is a corruption detector, not the authority: authority is `status:'active'` +
   `(org, employee, version)` uniqueness + the CAS. Canonical serialization = fixed key order over
   `CONFIG_KEYS`, `undefined → null`.

### 2.2 Execution hard gate

* `EmployeePort.loadEmployee(employeeId, organizationId, version?)`:
  1. resolve the intended version (argument, else the Employee's current version — never a config
     without a version);
  2. `loadActiveAgentVersion({org, employee, version})` — requires `status:'active'` + fingerprint match;
  3. build `EmployeeSnapshot` **from the snapshot payload**, never from the current Employee document;
  4. if missing/unavailable/mismatched → throw `AgentVersionUnavailableError { code: 'AGENT_VERSION_UNAVAILABLE', employeeId, version, reason }`.
* Manager: wrap the load; on that error mark the task failed with the machine-readable reason
  (`AGENT_VERSION_UNAVAILABLE`) and do not create a session, dispatch a provider call or a tool. It is a
  **permanent** configuration error (no retry); transient Mongo errors keep the existing failure path.
* **Pinning**: after checkpoint adoption, re-load with `version = adoptedSession.employeeVersion`
  (needs a session-by-id read; the sessions port currently exposes `findActiveByTask` only). On resume,
  execute that snapshot; a newly published N+1 must not change a running/recovered session (INV-06).
* Session creation records the **snapshot's** version, so the label and the executed config always agree.

### 2.3 Publish lifecycle (reuse existing status)

* States: `draft` (editable, executable only by an explicit test run), `active` (editable → each edit
  creates a new version; new tasks use the current version), `paused` (not executable by new tasks;
  running sessions continue), `archived` (read-only).
* `POST …/employees/:id/publish` (owner/admin): requires `status in {draft, paused}`, a valid config and
  an `active` snapshot for the current version, `expectedVersion` matches the CAS; sets
  `status:'active'`, `publishedAt`, `publishedVersion = version`; does not create a version and does not
  mutate the snapshot. Idempotent when already published for that version (204/200, no state change).
* Published snapshots are immutable by construction (`$setOnInsert`); editing an active agent creates a
  *new* version, leaving the published snapshot untouched.

### 2.4 Rollback

`POST …/employees/:id/versions/:version/rollback` (owner/admin, body `{expectedVersion}`):
1. load the source snapshot (`status:'active'`, same org/employee) → else 404/409;
2. CAS Employee `{version: expectedVersion}` → apply the source's **canonical config** and
   `$inc: {version: 1}` → new version Nk;
3. `snapshotEmployeeVersion({employee: casResult, changeType:'rollback', sourceVersion: src})`;
4. audit event `task.updated`-style record with `{sourceVersion, newVersion, employeeId}` — no secrets;
5. never touch sessions/checkpoints: a running session stays on its pinned version.

### 2.5 Write gating (optimistic concurrency)

* `expectedVersion` (optional but recommended) on update/status/publish/rollback: CAS filter includes it;
  a mismatch returns `409 VERSION_CONFLICT` with `{currentVersion, expectedVersion}` (machine-readable).
* Rollback always requires it. No automatic retry on conflict (would overwrite another admin's change).
* All mutation paths route through the same CAS + snapshot helper; legacy update paths keep working
  (fields optional) but gain versioning.

### 2.6 Legacy bootstrap

* Only the **current** configuration can be reconstructed → `source:'reconstructed_current'`
  (`changeType:'backfill'`). Older versions that are absent are **not** invented; if an execution ever
  requests one, `repairAgentVersionGap` writes an `unavailable` tombstone and the gate refuses the run.
* History reads expose `status`/`source`, so operators can distinguish verified, reconstructed and
  unavailable revisions.

### 2.7 Observability

Counters (bounded labels only): `agent_version_events_total{event="published"|"rollback"|"conflict"|"bootstrap"|"validation_failed"}`, `agent_execution_rejections_total{reason="version_unavailable"|"fingerprint_mismatch"|"version_not_found"}`. Audit log fields: `organizationId`, `employeeId`, `sourceVersion`, `newVersion`, `actorId` — never configuration payloads or secrets.

---

## 3. Test plan (not executed)

HTTP (real middleware, real Mongo): version list/detail, 401/403, cross-tenant 404, owner rollback
success, member rollback 403, invalid version 400, publish auth 403, stale `expectedVersion` 409,
concurrent publish+update (one 200, one 409).

Worker/runtime (real Mongo, deterministic barriers): snapshot unavailable → no dispatch; version
mismatch → refused; concurrent update during claim → consistent version; publish during execution →
session keeps N; publish during recovery → recovery keeps N; rollback during execution → pinned;
legacy bootstrap; concurrent repair → one authoritative snapshot; crash between mutation and snapshot →
deterministic repair/tombstone (reuse the P29-3g.6 crash seam).

---

## 4. Why this session could not complete it

The remaining context budget was insufficient to implement, test and regress the protocol (database
schema + service CAS + runtime hard gate + two endpoints + nine worker scenarios + HTTP suite) without
leaving unverified production code. Per the execution directive, the work was stopped at a verified
boundary instead of presenting partial changes as complete.

**Resume point (in order):**
1. `employee-version.model.ts` + `agent-versions.ts`: status/source/fingerprint, `loadActiveAgentVersion`,
   `repairAgentVersionGap`, rewritten `ensureEmployeeVersionSnapshot` (the design in §2.1 is ready).
2. `employee.service.ts`: CAS-based create/update, snapshot-after-CAS, throw on snapshot failure.
3. Worker port hard gate + manager error handling (§2.2), then adoption-ordered pinning.
4. Publish + rollback endpoints and `expectedVersion` (§2.3/2.4/2.5).
5. HTTP + worker tests (§3), then docs and full regression.
