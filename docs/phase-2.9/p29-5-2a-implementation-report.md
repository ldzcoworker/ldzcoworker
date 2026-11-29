# P29-5.2A — Implementation Report

Prerequisite for PRV-03: fingerprint schema versioning + validated provider-fallback configuration.
**Runtime fallback is NOT implemented** — the AgentLoop still executes only the pinned primary
provider/model; a configured policy has no execution effect until P29-5.2B.

## 1. What changed

| File | Change |
|---|---|
| `packages/database/src/agents/agent-versions.ts` | `CONFIG_KEYS_V1` (original 20 keys) + `CONFIG_KEYS` (v1 + `providerFallback`); `FINGERPRINT_SCHEMA_VERSION = 2`; `normalizeProviderFallback`; `canonicalAgentConfig(_, 1 \| 2)`; `fingerprintAgentConfigFor`; snapshot writes persist `fingerprintSchemaVersion: 2`; `loadActiveAgentVersion` verifies with the snapshot's own version and fails closed on unknown versions; repair accepts a v1 **or** v2 employee `configFingerprint` and writes a v2 snapshot |
| `packages/database/src/models/employee-version.model.ts` | optional `fingerprintSchemaVersion` (`enum [1,2]`, absent = 1) |
| `packages/database/src/models/employee.model.ts` | optional `providerFallback` (Mixed, no default) |
| `packages/database/src/index.ts` | exports for the new helpers/types |
| `packages/shared/src/schemas/index.ts` | `ProviderFallbackPolicySchema` (strict, ≤3, unique identities, provider enum, non-empty modelId) wired into create/update DTOs |
| `apps/api/src/services/employee.service.ts` | service-boundary validation of the policy, persist on create/update, reject a candidate identical to the primary target, v2 fingerprints |
| `apps/api/.../agent-versions.integration.test.ts` | +2 tests (policy versioning/validation, rollback normalization) |
| `packages/shared/src/schemas/agent-fallback.test.ts` | new, 7 schema tests |
| `apps/worker/src/__integration__/p29-5-2a-fingerprint.integration.test.ts` | new, 7 fingerprint tests |

## 2. Legacy compatibility

v1 canonicalization is unchanged (same key order, `undefined → null`), proven by an **independent
reimplementation** of the legacy algorithm in the test that reconstructs the stored fingerprint. Legacy
snapshots load, keep their stored fingerprint, reject corruption, ignore unknown snapshot fields, and are
never rewritten by a read. A raw insert with `fingerprintSchemaVersion: 3` is refused (fail closed).

## 3. Fallback configuration

`{ enabled: boolean, candidates: [{providerType, modelId}] }`, default `{enabled:false, candidates:[]}`.
Validated in the shared schema (strict; unknown fields rejected) **and** at the service boundary; ≤3
candidates; duplicates rejected; primary target duplication rejected; unsupported providers and empty model
ids rejected. Stored on `Employee`, snapshotted into `EmployeeVersion`, included in the v2 fingerprint
(candidate order is significant), and restored by rollback (a v1 source explicitly disables it).
No credential existence is required at write time.

## 4. Migration and deployment

No DB migration: legacy rows are read as v1. New snapshots are v2. Deployment order and the mixed-version
caveat (a pre-5.2A worker refuses v2 snapshots with `AGENT_VERSION_UNAVAILABLE`) are documented in
`p29-5-2a-fingerprint-migration.md`; upgrade workers before enabling fallback configuration.

## 5. Regression

| Gate | Result |
|---|---|
| typecheck / lint / build | 7/7 each |
| unit | **548** (shared 95 · runtime 212 · web 49 · worker 34 · api 158) |
| integration | **312** (api **224** + worker **88**) |
| E2E | **9** |

New tests: 7 shared schema + 7 worker fingerprint + 2 API policy/rollback. No test deleted, skipped or
weakened. Note: `security-channel` (a cross-process child test) is intermittently slow when run alone on a
busy host; it passed in the full API run (224/224), and the full-suite result is the authoritative signal.

## 6. Remaining risks

1. Mixed-version window: v2 snapshots require the new worker (upgrade order documented).
2. Candidate order changes the fingerprint by design (reordering creates a revision).
3. `providerFallback` is inert until P29-5.2B; a policy can be configured and snapshotted but will not be
   executed.
4. Fallback semantics (side-effect boundary, candidate compatibility) remain designed-only; see
   `p29-5-2-architecture-audit.md`.

## P29-5.2B — not implemented (handoff)

Fallback dispatch, the `ProviderAttempt` provenance ledger and the F1–F12 suite are **not started**. The
tree is at the verified P29-5.2A baseline (unit 548 · integration 312 · E2E 9 · static 7/7); no production
code changed in this increment.

Why: the durable per-attempt provenance design (a new `ProviderAttempt` collection with `intent →
dispatched → settled` CAS transitions and a TTL index) and its ten crash windows must be settled before the
first fallback dispatch, and remaining capacity was insufficient to implement, test and regress both. The
crash matrix is written up in `p29-5-2b-fallback-crash-matrix.md` as the entry point for the next session.

Deployment note audited: **any operation that writes a v2 snapshot requires P29-5.2A-compatible workers**
even when fallback is disabled, because older workers refuse v2 fingerprints. Rolling mixed-version
deployments are therefore NOT supported for the v2-snapshot window; upgrade workers first.
