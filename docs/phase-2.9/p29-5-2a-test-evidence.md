# P29-5.2A — Test Evidence

Commands (integration run in isolation):

```
pnpm --filter @ai-coworker/shared test            → 95
pnpm --filter @ai-coworker/worker test:integration → 88 (11 files)
pnpm --filter @ai-coworker/api test:integration    → 224 (25 files)
pnpm typecheck / -r lint / build                  → 7/7 each
pnpm test                                          → 548
pnpm e2e                                           → 9
```

## Fingerprint compatibility (worker integration, 7 tests)
legacy v1 fixture loads with its original fingerprint · corrupted v1 rejected · unknown snapshot fields do
not change v1 hashing · unsupported schema version (raw insert, version 3) fails closed · new snapshots are
v2 and verify · policy content and candidate order change the fingerprint · repair of a legacy employee
fingerprint writes a v2 snapshot and leaves the employee's historical fingerprint untouched.

## Configuration validation (shared unit, 7 tests)
disabled default · one/two/three candidates accepted · four rejected · duplicate identity rejected ·
invalid provider and empty model rejected · malformed/unknown fields rejected · disabled keeps candidates
without enabling fallback.

## Lifecycle (API integration, 2 new tests + existing suites)
create/update persist the policy with v2 snapshots · primary-duplicate and four-candidate chains rejected ·
valid change creates a new revision · rollback to a v2 source restores the historical chain · rollback to a
v1 source disables fallback explicitly · existing publish/rollback/CAS/tenant/session-pinning tests remain
green.

## Not covered (honest)
No runtime fallback dispatch exists, so F1–F12 from the P29-5.2 matrix remain unexecuted by design.
No process-level crash test was added for this increment (no execution behaviour changed).
