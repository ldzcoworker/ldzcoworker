# P29-4.2 — Gate A Report (Version Authority & Execution Safety)

**Scope:** Gate A of P29-4.2 — crash-safe version authority, optimistic concurrency, legacy
bootstrap, execution hard gate, session pinning.
**Gate B (publish lifecycle, rollback, HTTP suite): NOT STARTED** in this session.

---

## 1. Exact changed files

**Created**
| File | Purpose |
|---|---|
| `apps/worker/src/__integration__/p29-4-2-gate-a.integration.test.ts` | 10 authority/gate tests (real MongoDB) |
| `docs/phase-2.9/p29-4-2-gate-a-report.md` | this report |

**Modified**
| File | Change |
|---|---|
| `packages/database/src/models/employee-version.model.ts` | `snapshotStatus` (`active|pending|unavailable`), `source` (`write|reconstructed_current|unavailable|rollback`), `sourceVersion`, required `fingerprint`, `publish` change type |
| `packages/database/src/models/employee.model.ts` | `configFingerprint` — revision identity written atomically with the configuration |
| `packages/database/src/agents/agent-versions.ts` | canonical config, fingerprint, `$setOnInsert` snapshots, `loadActiveAgentVersion`, `repairAgentVersionGap` (identity proof + tombstone), rewritten `ensureEmployeeVersionSnapshot`, provenance-aware list/get/backfill |
| `packages/database/src/index.ts` | exports |
| `packages/shared/src/schemas/index.ts` | `expectedVersion` on employee writes; `resolveAgentProfile` accepts canonical `null`s |
| `packages/agent-runtime/src/core/errors.ts` | `AgentVersionUnavailableError` (`AGENT_VERSION_UNAVAILABLE`, `reason`, non-retryable) |
| `packages/agent-runtime/src/core/ports.ts` | `EmployeePort.loadEmployee(..., version?)`, `SessionPort.getById?` |
| `packages/agent-runtime/src/core/runtime-manager.ts` | hard-gate failure path; adoption-ordered session pinning |
| `packages/agent-runtime/src/index.ts` | export the new error |
| `apps/api/src/services/employee.service.ts` | CAS-based create/update/status, `expectedVersion`, snapshot verification, `VERSION_CONFLICT` (409) |
| `apps/worker/src/runtime/ports.ts` | execution config built from the authoritative snapshot, one-shot legacy repair, machine-readable refusal, `sessions.getById` |
| `apps/api/src/__integration__/agent-versions.integration.test.ts` | +2 CAS tests (stale conflict, concurrent race) |

## 2. CAS protocol (version authority)

```
write:   read employee (org-scoped)
         → (optional) expectedVersion != current ⇒ 409 VERSION_CONFLICT
         → merge patch, canonicalize CONFIG_KEYS, fingerprint the RESULT
         → findOneAndUpdate({_id, org, version: current.version},
                            {$set: patch + configFingerprint, $inc: {version: 1}}, {new:true})
           null ⇒ 409 (someone else committed; never retried with their revision)
         → snapshotEmployeeVersion(updated)      // $setOnInsert, active, source=write
         → loadActiveAgentVersion(updated.version) // INV-08: fail the request if unverifiable
```

* **One winner** per revision (single-document CAS); the loser gets a machine-readable conflict and its
  change is not applied (INV-04). Verified: concurrent-update test + `casAdvance` race test.
* **Snapshot immutability**: `$setOnInsert` only, unique `(org, employee, version)` — history is
  append-only (INV-03/INV-05).
* **Version/config correspondence**: the snapshot is built from the document returned by the CAS, and the
  document carries `configFingerprint` written in the same `$set` (INV-02).
* **Standalone MongoDB**: no transactions; single-document CAS + unique index (INV-11).

## 3. Crash-window analysis

| Crash point | Durable state | Resolution |
|---|---|---|
| Before the CAS | old revision | nothing happened; retry is safe |
| **After the CAS, before the snapshot** | `Employee@N+1` (+fingerprint), no snapshot | `repairAgentVersionGap(N+1)`: a single atomic read shows `version === N+1` and a matching fingerprint ⇒ the config *is* revision N+1 ⇒ snapshot with `source: reconstructed_current` |
| After the CAS **and** a later revision N+2 | `Employee@N+2` | N+1 is unrecoverable ⇒ `unavailable` tombstone; execution for N+1 refuses. History never fabricates |
| Snapshot insert fails (no crash) | `Employee@N+1`, no snapshot | the API throws `AGENT_VERSION_SNAPSHOT_FAILED` (no false success) and leaves the durable state for repair (INV-08) |
| Concurrent repair | — | unique index + `$setOnInsert`: exactly one snapshot, identical fingerprint |

**Identity proof** is deliberately *not* the fingerprint alone: the proof is the atomic
`version === N` read **plus** (when present) a matching fingerprint. The fingerprint detects corruption;
the version equality establishes authority.

## 4. Legacy bootstrap

* Only the **current** revision is reconstructed (`source: reconstructed_current`, `changeType: backfill`).
* Documents written before the fingerprint existed are still bootstrapped: one atomic read reporting
  `version === N` is revision N by construction (all writers CAS the version).
* Historical versions that no longer exist are recorded as `unavailable` tombstones — never invented.
* Concurrent bootstrap is safe (unique index + `$setOnInsert`).

## 5. Execution hard gate

`employeePort.loadEmployee(employeeId, orgId, version?)`:

1. intended version = argument (pinned) ?? employee's current version;
2. `loadActiveAgentVersion` — requires `snapshotStatus:'active'` and a matching fingerprint;
3. one-shot legacy repair, then re-read (never falls back to a *different* revision);
4. builds `EmployeeSnapshot` **from the snapshot payload** (name, prompts, provider, model, limits, tools);
5. otherwise throws `AgentVersionUnavailableError` with `reason ∈ {not_found, unavailable, fingerprint_mismatch, storage_error}`.

The manager catches it, fails the task with `AGENT_VERSION_UNAVAILABLE: <reason>` and emits
`task.failed { reason: 'AGENT_VERSION_UNAVAILABLE', vendorReason }` — **before** session creation, budget
reservation, provider dispatch or tool dispatch. A permanent invalid revision is not retried; a storage
error is reported as `storage_error` and not misclassified as invalid configuration.

## 6. Session version pinning

* New session: `employeeVersion` = the **snapshot's** version (label and executed config agree).
* Resumed session: after checkpoint adoption, the manager reads the adopted session
  (`sessions.getById`, org-scoped) and, if its `employeeVersion` differs from the current one, reloads
  that exact version and executes its snapshot. If that revision is unavailable (e.g. an old legacy
  config was tombstoned) the task fails with `AGENT_VERSION_UNAVAILABLE` rather than silently switching
  configuration.
* Verified at the port level (pinned v1 returns v1's name/temperature while the employee is at v2); the
  manager pass-through is typechecked and exercised by the existing recovery suite (which now runs
  against the gate).

## 7. Tests

**New — Gate A (real MongoDB):** 10 tests
legacy bootstrap provenance · snapshot-pinned config vs current document · unavailable snapshot refuses
dispatch · fingerprint mismatch refuses dispatch · missing revision never fabricated · crash-window
repair vs tombstone · one CAS winner · concurrent repair idempotent · cross-tenant denial · normal path
performs no snapshot writes.

**Extended:** `agent-versions.integration.test.ts` +2 (stale `expectedVersion` → 409; two concurrent
updates → exactly one winner, both versions snapshotted) ⇒ 8 tests.

**Targeted runs:** Gate A 10/10 · agent-versions 8/8 · **full worker integration suite 71/71** (the gate
is live for every existing runtime test).

**Full regression:** see §8.

## 8. Full regression

| Gate | Result |
|---|---|
| `pnpm typecheck` | 7/7 |
| `pnpm -r lint` | 7/7 |
| `pnpm build` | 7/7 |
| `pnpm test` | **524** |
| `pnpm test:integration` | **286** (api 205 + worker 81) |
| `pnpm e2e` | **9** |

## 9. Remaining risks (Gate A scope)

1. `expectedVersion` is **optional** for backward compatibility with the existing web client; without it
   the write still CASes on the revision it read, so a concurrent change produces 409 instead of a lost
   update — but the client must re-read and retry. (Gate B may make it mandatory for publish/rollback.)
2. A failed snapshot write returns HTTP 500 after the Employee CAS succeeded; the client discovers the
   committed version via `GET …/employees/:id/versions` and retries idempotently. Documented, not hidden.
3. Recovery pinning depends on the adopted session row remaining readable; if a session document were
   deleted, the runtime fails closed (`AGENT_VERSION_UNAVAILABLE`) rather than guessing.
4. Cross-session non-idempotent tool retry remains an explicit human decision (P29-3g.6 limitation).
5. Gate B (publish lifecycle, rollback endpoint, 15 HTTP cases) is not implemented.

## 10. Sign-off

```
P29-4.2 GATE A SIGN-OFF: COMPLETE
P29-4.2 GATE B SIGN-OFF: BLOCKED (not started)
P29-4 BACKEND SIGN-OFF: CONDITIONAL
P29-3 STAGING READINESS: NOT VALIDATED
```

Gate A is complete and verified; Gate B (publish + rollback + HTTP suite) remains, so the P29-4 backend
cannot be called COMPLETE yet.
