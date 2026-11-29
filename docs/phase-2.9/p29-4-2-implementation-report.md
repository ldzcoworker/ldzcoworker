# P29-4.2 — Implementation Report (Gate A)

Gate A of P29-4.2 is implemented and verified. Gate B (publish lifecycle, rollback, HTTP suite) is not
started; see `p29-4-2-gate-a-report.md` for the detailed gate evidence and
`p29-4-2-version-consistency-audit.md` for the Gate B design.

## 1. Version authority protocol

Single-document CAS commits a revision; the immutable `EmployeeVersion` snapshot is derived from the CAS
result and inserted with `$setOnInsert` under a unique `(organizationId, employeeId, version)` index.
`Employee.configFingerprint` records the canonical sha256 of the execution-relevant configuration
(`CONFIG_KEYS`, fixed order, `undefined → null`) and is written in the same atomic update, so
version ↔ configuration correspondence is provable rather than assumed. Lifecycle fields (`status`) are
excluded from the fingerprint and from snapshots.

## 2. CAS and concurrency guarantees

* One winner per revision: `findOneAndUpdate({_id, org, version: expected}, …)` — the loser gets
  `409 VERSION_CONFLICT` and its change is not applied (no silent lost update, no retry onto another
  admin's revision).
* Snapshot immutability: `$setOnInsert` only; concurrent repair produces exactly one document.
* Standalone MongoDB: no transactions; a unique index enforces revision identity.
* Observed: two concurrent updates → exactly one fulfillment, one `CONFLICT`, versions `[1, 2]` and one
  snapshot each; three concurrent repairs → one `created`, one document.

## 3. Legacy migration

Only the current revision is reconstructed, labelled `source: reconstructed_current` /
`changeType: backfill`. A single atomic read reporting `version === N` (plus a matching fingerprint when
present) proves identity. Lost historical revisions become `unavailable` tombstones — never fabricated.
Concurrent bootstrap is safe.

## 4. Execution hard gate

`employeePort.loadEmployee(employeeId, orgId, version?)` builds the runtime profile **from the snapshot**
and throws `AgentVersionUnavailableError` (`not_found | unavailable | fingerprint_mismatch |
storage_error`) when the revision cannot be verified. The manager fails the task with
`AGENT_VERSION_UNAVAILABLE: <reason>` before session creation, budget reservation, provider or tool
dispatch, and emits a `task.failed` event carrying the machine-readable reason. Storage errors are kept
distinct from invalid configuration and are not blindly retried.

## 5. Session version pinning

After checkpoint adoption the manager reads the adopted session (org-scoped `sessions.getById`) and, when
its `employeeVersion` differs from the current revision, reloads and executes that exact snapshot; if that
revision is unavailable the task fails closed. New sessions record the snapshot's version, so the label
and the executed configuration always agree. Publishing or rolling back therefore cannot silently change
a running or recovered session.

## 6. Publish lifecycle

**Not implemented (Gate B).** Design: reuse `draft|active|paused|archived`, owner/admin only,
`expectedVersion` mandatory, CAS transition, no version bump for purely operational transitions, published
snapshots immutable by construction, archived agents never silently reactivated.

## 7. Rollback semantics

**Not implemented (Gate B).** Design: `POST …/employees/:id/versions/:version/rollback` with
`{expectedVersion}`, org-scoped source snapshot that must be `active`, copy of the canonical configuration
into a CAS'd new revision with `changeType: rollback` / `sourceVersion: N`, audit event, running sessions
untouched.

## 8. HTTP API contracts

Existing: `GET …/employees/:id/versions`, `GET …/versions/:version` (auth + org scope).
Changed: employee `PATCH` accepts optional `expectedVersion` and returns `409 VERSION_CONFLICT`
(`{ code: 'CONFLICT', message: 'VERSION_CONFLICT: agent is at version N, expected M; …' }`).
Missing (Gate B): `POST …/publish`, `POST …/versions/:version/rollback`.

## 9. Security and tenant isolation

Every query filters `organizationId`; version reads require authentication and org membership; writes keep
`requireOrgRole('owner','admin')`; a foreign organization sees `null`/`NOT_FOUND` (verified). Snapshots
contain configuration only — no credentials. The hard gate refuses cross-tenant and mismatched revisions.

## 10. Crash and concurrency matrix

| Scenario | Outcome |
|---|---|
| Crash before CAS | nothing committed |
| Crash after CAS, before snapshot (same revision) | repaired from the current revision, `reconstructed_current` |
| Crash after CAS + a later revision | `unavailable` tombstone, execution refused |
| Snapshot write fails without crash | request fails (`AGENT_VERSION_SNAPSHOT_FAILED`), no false success |
| Concurrent update | one winner, one 409 |
| Concurrent repair | one snapshot |
| Concurrent claim vs publish | claim reads the current revision's snapshot; a pinned resume reads its own |
| Revision unavailable / mismatch | no dispatch, `AGENT_VERSION_UNAVAILABLE` |

## 11. Exact changed files

See `p29-4-2-gate-a-report.md` §1 (twelve modified files, one new test file, one new report).

## 12. Full regression

`typecheck` 7/7 · `lint` 7/7 (one irregular-whitespace finding in a new doc comment was fixed) · `build`
7/7 · unit **524** · integration **286** (api 205 + worker 81) · E2E **9**. No test deleted, skipped or
weakened.

## 13. Remaining risks

1. `expectedVersion` optional for client compatibility (CAS still prevents lost updates).
2. A post-CAS snapshot failure surfaces as HTTP 500; the committed revision is discoverable via the
   versions endpoint, and retrying is idempotent.
3. Pinning depends on the adopted session row; if it is missing the runtime fails closed.
4. Gate B (publish/rollback/HTTP suite) outstanding — the reason the backend sign-off is CONDITIONAL.

---

## Gate B closure (P29-4.2)

Gate B is implemented and verified: `publishAgent` (+ `POST …/employees/:id/publish`), `rollbackAgentVersion`
(+ `POST …/employees/:id/versions/:version/rollback`), mandatory `expectedVersion`, safe audit events,
`publishedVersion` maintained in the same CAS as the revision, and 11 real-HTTP authorization tests.
Rollback creates a new revision and preserves history; running sessions are never touched. The manager now
selects and executes the pinned session revision (manager test: provider called with the v1 model while the
employee is at v2) and refuses with `AGENT_VERSION_UNAVAILABLE` before any dispatch when the revision is
unverifiable.

Final regression: typecheck/lint/build 7/7 · unit 526 · integration 297 (api 216 + worker 81) · E2E 9.
See `p29-4-2-gate-b-report.md` and `p29-4-2-http-test-matrix.md`.
