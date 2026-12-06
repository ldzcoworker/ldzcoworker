# Provider writers and deployment gates

Search results are in writer-references.txt and writer-paths.txt. The audit included provider model imports and aliases, the Mongoose collection name, service entry points, raw collection operations, package scripts, migration, seed and test utilities.

| Path or actor | Verified behavior / open gate |
| --- | --- |
| API create, llm-provider.service.ts | Authorized server creates the document with a fresh UUID and encrypted credentials. User-supplied revision is ignored. |
| API update | Organization-scoped findOneAndUpdate compares the observed revision or its absence and sets changed fields plus a fresh UUID in one document. Lost CAS conflicts. Invalid existing revisions fail closed. |
| API delete | Scoped findOneAndDelete removes the identity. Recreating establishes a fresh binding. |
| provider-config-revision-backfill.ts | Explicit bounded raw collection updateOne matches tenant, document ID and missing revision. Concurrent writes win safely. Existing malformed or stale valid values require separate review. |
| Repository readers | Employee validation, worker ports, fallback resolution and credential reads have no write authority. |
| Test-only writes | API/worker integration fixtures, native admission, revision, crash and benchmark setup create, rotate or remove disposable records. Teardowns drop verified fixture databases. |
| Seed and import | The API package advertises src/scripts/seed.ts. The target file is absent. No implemented production seed/import or additional administrative provider writer was found in the audited tree. |
| External and older binaries | Unknown. Direct database administration, restores and old binaries can preserve a stale valid revision. Repository verification cannot validate their behavior. |

All 13 current revision cases passed, including authorization, fixed-clock rotation, CAS contention, missing-only backfill race, disable/delete/recreate and retained adapter binding. No production migration was executed.

## Deployment gates

Inventory and validate every writer before relying on revisions. Disable revision-dependent observation/enforcement before reverting a writer. Identify, invalidate or regenerate affected stale revisions before re-enabling. Missing-only backfill cannot repair a stale valid revision. Deploy compatible worker/readers first, prove isolated queue routing and drain incompatible consumers before a producer creates immutable pinned-v2 tasks. Disable new production before rollback and retain compatible consumers until queued/in-flight pinned work drains or is reconciled. Test the rollback order in staging.

Standalone MongoDB correctness relies on scoped single-document CAS, idempotent reconciliation and durable leases. Process-local breakers do not coordinate across workers. A non-cooperative continuation can occupy a slot until definitive abandonment, actual completion or process death. Observation expiry alone cannot grant another invocation. The ownership check-to-publication interval and remote-outcome uncertainty remain. Redis 5.0.14.1 passed isolated tests with BullMQ recommending 6.2.0 or later. Deployment Redis/version validation, mixed-worker routing, external writers, rollback rehearsal and staging remain open. Production defaults remain disabled.
