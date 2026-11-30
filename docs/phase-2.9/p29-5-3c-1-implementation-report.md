# P29-5.3c.1 • authoritative provider configuration identity

**Complete for the inspected repository writers and tested runtime compositions.** The API now generates a nonsecret revision for each accepted configuration image. A concurrent edit cannot silently replace a newer image read after the original edit began. The worker binds each fresh primary/candidate adapter to the exact image used to obtain its credentials. Existing documents with missing or invalid revision can still execute through their existing rules and provide an explicit unavailable binding.

- [Revision and concurrency contract](p29-5-3c-1-provider-revision-contract.md)
- [Writer inventory and external limitations](p29-5-3c-1-writer-inventory.md)
- [Conditional backfill, deployment and rollback](p29-5-3c-1-migration-and-rollback.md)
- [A–T integration evidence, first failure and distinct counts](p29-5-3c-1-integration-test-evidence.md)
- [Artifact verification and changed-file rationale](p29-5-3c-1-artifact-verification.md)

## Progress against H12 and H13

H12 now has persisted concurrent revision, credential rotation, disable/re-enable, delete/re-create and held-response evidence. H13 now has exact org/config/model identity at the primary and candidate invocation paths and checks for duplicate, absent and disabled configurations. The H01–H30 definitions remain intact. Changing real breaker state on configuration mutation, passive observation attribution, enforcement, cross-process behavior and full PRV-04 sign-off remain deferred. Legacy workers and external writers can invalidate the association without altering the revision. Operations must verify writer coverage before relying on it.

## Proposed 5.3c.2 boundary for review

Start in explicit pinned v2 only. In packages/agent-runtime/src/core/durable-provider-turn.ts the physical invocation is the awaited input.invoke() after the dispatched CAS and repeated ordinary preflight. The selected adapter and binding originate together in AgentLoop.selectFallbackAttempt. Carry that pair through the existing callback. For v1 the same runner invokes the primary wrapper; legacy has a separate callback and must retain its own guard order. A primary-factory-only metric misses the v2 candidate path.

Propose a separate passive recorder with no admission operation. It may produce a bounded, process-local, read-only identity handle, or return unavailable and do nothing. It must never acquire HALF_OPEN, reject, schedule or affect the provider call. Capture confirmed transport entry and typed parsed/transport outcome from the actual adapter invocation. Do not infer a POST from dispatch CAS, an error name, or invocation of a wrapper that might fail before transport. Bind the handle to that invocation's original revision throughout, including late completion. Record local cancellation/shutdown/deadline or uncertain provenance separately. Respect their precedence and the existing post-response checkOwner before publishing attributable observations; if ownership is lost, discard. If execution deadline or caller abort wins a race, separately observe underlying transport finalization before releasing any live tracking slot. Transport expiry does not prove nonexecution. Finalize once on every return/throw, discard stale/duplicate completions and isolate telemetry failure from settlement, durable outcomes and checkpoint CAS. No admission ticket from the existing enforcing API should be minted for this purpose.

Future worker observability/metrics.ts counters may use fixed provider type and sanitized result-class enums. The host's primary failure hook alone cannot represent v2. No tenant, config/revision, model, endpoint, error body or key fingerprint belongs in labels. No API projection, metrics or passive recorder was implemented.

## Gate sign-off

| Gate | Disposition |
|---|---|
| 5.3b baseline / live pre-edit backup | VERIFIED / VERIFIED |
| Writer inventory / external writer coverage | COMPLETE for inspected repository / external tools and old binaries unverified |
| Opaque revision / atomic mutations / concurrent mutation safety / same-millisecond isolation | IMPLEMENTED / VERIFIED / VERIFIED / VERIFIED |
| Legacy compatibility / conditional backfill / both backfill–mutation interleavings | VERIFIED |
| Primary and candidate snapshot binding / cache rotation / cross-tenant security / credential redaction | VERIFIED in integration tests |
| 5.3b regression / compiled smoke | 49 unit cases passed; relocated smoke passed |
| Distinct executions | 718 B.4 + 50 accepted 5.3b + 13 new = 781. Cumulative inventory 1,203. |
| Failures / skipped / pending | One initial new fixture failure, corrected; final zero failed, skipped or pending |
| Typecheck / lint / build | PASS 7/7 each |
| Historical and new compiled artifacts / four protected hashes | VERIFIED / MATCH |
| Breaker consumers / passive observation / admission enforcement / metrics wiring | NONE / NOT STARTED / NOT STARTED / NOT STARTED |
| Post-implementation checkpoint | Verified by individual byte size and SHA-256; see handover manifest |
| 5.3c.1 / 5.3c.2 / 5.3c.3 / 5.3d | COMPLETE / NOT STARTED / NOT STARTED / NOT STARTED |
| PRV-04 reliability / PRV-03 reliability | PENDING / COMPLETE |
| Production ledger default / activation / staging / P29-6 | DISABLED / BLOCKED / NOT VALIDATED / NOT STARTED |
