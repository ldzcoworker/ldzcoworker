# P29-5.2A — Fingerprint Migration

## 1. Schema changes

| Layer | Change |
|---|---|
| `EmployeeVersion` (Mongo) | new optional `fingerprintSchemaVersion: 1 \| 2` (absent ⇒ **1**). No existing field changed; no index change. |
| `Employee` (Mongo) | new optional `providerFallback: { enabled, candidates[] }` (absent ⇒ disabled default at canonicalization). |
| Canonicalization (`agent-versions.ts`) | `CONFIG_KEYS_V1` = the original 20 keys; `CONFIG_KEYS` = v1 + `providerFallback`. `FINGERPRINT_SCHEMA_VERSION = 2`. |
| Verification (`loadActiveAgentVersion`) | verifies with the snapshot's own version (`doc.fingerprintSchemaVersion ?? 1`); any version other than 1 or 2 returns `null` (fail closed). |
| Repair (`repairAgentVersionGap`) | identity proof accepts a **v1 or v2** `configFingerprint` on the employee document; the reconstructed snapshot is written as v2 with `providerFallback` normalized to the disabled default. |

**No database migration is required.** Legacy documents are read as v1 and are never rewritten.

## 2. Legacy compatibility guarantees

1. **Byte-for-byte v1 canonicalization.** `canonicalAgentConfig(_, 1)` iterates `CONFIG_KEYS_V1` in the
   original order and maps `undefined → null`, producing the identical JSON string that the pre-change code
   produced. Verified by an independent reimplementation of the legacy algorithm in the test, which builds
   the fingerprint from scratch and matches the stored one.
2. **Stored fingerprints are untouched.** No read path writes; the test asserts the document is identical
   after `loadActiveAgentVersion`.
3. **Legacy snapshots still pass the execution gate.** The hard gate keeps working (worker suite green).
4. **Corruption is still rejected.** A legacy fingerprint that does not match its payload is refused.
5. **Unknown snapshot fields do not change v1 hashing** (an extra `providerFallback`/future key in an old
   snapshot is ignored by v1 canonicalization).
6. **A future schema version fails closed** rather than being treated as v1 or v2.
7. **No fabrication.** A missing snapshot is repaired only when revision identity is provable, and the
   repaired snapshot records `providerFallback: {enabled:false, candidates:[]}` — a default, explicitly not
   a historical claim.

## 3. How new snapshots are versioned

Every write path (`create`, `update`, `status`, `rollback`, `repair`/`backfill`) goes through
`snapshotEmployeeVersion`, which computes the fingerprint with v2 canonicalization and persists
`fingerprintSchemaVersion: 2` in the same `$setOnInsert`. Snapshots remain immutable (`$setOnInsert` only).

## 4. Rollback and deployment ordering

* Rollback to a **v2** source restores the historical fallback policy (copied from the source snapshot).
* Rollback to a **v1** source yields a new revision with `providerFallback: {enabled:false, candidates:[]}`
  (explicitly disabled — never inherited by accident).
* Source snapshots are never modified; the new revision's fingerprint is recomputed.

Deployment order: deploy the new code first (it reads v1 and writes v2), then optionally enable
`providerFallback` on selected agents. Rolling back the application is safe: the previous version ignores
`providerFallback` and continues to verify v1 snapshots; v2 snapshots written by the newer version would be
refused by the *older* code (it would treat `fingerprintSchemaVersion` as unknown and compare against a v1
hash) — therefore a rollback after new snapshots exist requires re-deploying forward rather than operating
old code against a v2-history agent. Documented, not hidden.

## 5. Remaining risks

1. **Mixed-version window**: agents whose latest snapshot is v2 cannot be executed by a pre-P29-5.2A
   worker (fingerprint mismatch → `AGENT_VERSION_UNAVAILABLE`). A staged rollout should upgrade workers
   before enabling fallback configuration.
2. **Fingerprint covers configuration only**, not lifecycle (`status`, `publishedVersion`) — unchanged from
   P29-4.2.
3. `providerFallback` is **inactive**: the runtime still executes only the pinned primary provider/model
   until P29-5.2B. A configured policy has no execution effect today.
4. Candidate ordering is fingerprint-significant by design; reordering a chain creates a new revision.
