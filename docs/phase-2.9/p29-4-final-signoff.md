# P29-4 — Final Sign-off (Backend, Complete)

## 1. Status

| Increment | Status | Evidence |
|---|---|---|
| P29-4.1 — structured profiles, legacy resolution, version snapshots, read APIs | **COMPLETE** | `p29-4-1-implementation-report.md` |
| P29-4.2 Gate A — crash-safe version authority, CAS, legacy bootstrap, execution hard gate, session pinning | **COMPLETE** | `p29-4-2-gate-a-report.md` |
| P29-4.2 Gate B — publish lifecycle, rollback, HTTP authorization suite, pinning evidence | **COMPLETE** | `p29-4-2-gate-b-report.md`, `p29-4-2-http-test-matrix.md` |
| Agent Profile UI (AGT-04) | Out of scope | P29-9 |

**Final regression:** typecheck 7/7 · lint 7/7 · build 7/7 · unit **526** · integration **297** (api 216 +
worker 81) · E2E **9**. No test deleted, skipped or weakened.

## 2. P29-4 acceptance criteria

| Criterion | Evidence |
|---|---|
| No execution runs with an unversioned configuration | hard gate; `AGENT_VERSION_UNAVAILABLE` before any dispatch (manager test) |
| Configuration history is authoritative and immutable | CAS + `$setOnInsert` snapshots, fingerprints, provenance, tombstones |
| Rollback to a previous version is possible | `POST …/versions/:version/rollback`, V1→V4 semantics asserted |
| Published configuration immutable; history append-only | snapshots never updated; rollback creates a new revision |
| Concurrent admins cannot lose updates | CAS + `409 VERSION_CONFLICT` (concurrent-update tests) |
| Running/recovered sessions keep their version | manager pinning test (provider used v1 model while employee at v2) + session row assertions |
| Tenant isolation | org-scoped reads/writes; foreign-tenant 403/404 with no data leakage |
| Legacy agents remain supported | bootstrap from current revision (`reconstructed_current`), no fabricated history |

## 3. Residual risks (bounded)

1. Ambiguous retry after a 500/timeout requires the documented re-read procedure; a blind retry with a
   fresh `expectedVersion` can create an extra revision.
2. `expectedVersion` remains optional on `PATCH` for web-client compatibility (CAS still prevents lost
   updates; the client must honour 409).
3. Publish verifies snapshot existence/fingerprint/schema validity, not live tool-registry availability
   (P29-7 scope).
4. Audit write failures are logged, not compensated.

## 4. Sign-off

```
P29-4.2 GATE A SIGN-OFF: COMPLETE
P29-4.2 GATE B SIGN-OFF: COMPLETE
P29-4 BACKEND SIGN-OFF: COMPLETE
P29-3 STAGING READINESS: NOT VALIDATED
```

P29-4 backend scope is closed. Not claimed: agent profile UI (P29-9), staging validation, production
readiness. Staging remains a separate release gate.
