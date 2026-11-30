# Passive observation contract

Only callers that explicitly supply a PassiveProviderRecorder to createFallbackProviderProtocol install the bridge. Each selected nonstreaming v2 invocation keeps its own bridge, created alongside its adapter from the verified ProviderConfigBinding. Its subject contains organizationId, providerType, providerConfigId, UUID-v4 configRevision and exact modelId. Missing identity cannot create a shared bucket. A cache hit alone supplies no revision authority. No post-invocation document lookup occurs.

A handle is a unique symbol in one recorder's map. Capture classifies evidence using the accepted provider-health classifier. The adapter marks transport settlement independently of the outer promise. Finish requires a current handle, recognized evidence, actual settlement and the runner's post-response ownership check. Discard retires the bridge on local control or fence failure. A late callback cannot reopen it. Ownership can change between the successful check and synchronous publication. There is no atomic cross-process telemetry guarantee.

| Resource | Default maximum or lifecycle |
|---|---|
| Retained subjects | 1,024 per recorder, 64 per organization |
| Outstanding handles | 1,024 per recorder, 30 seconds per handle |
| Inactive subject retention | Eligible for eviction after 15 minutes |
| Maintenance | On begin, finish and snapshot. Bounded linear scans over handles and subjects. Idle memory stays bounded until next maintenance. |
| Clock | Monotonic performance clock. Invalid or backward readings suppress attribution. |
| Aggregate | Last kind, last monotonic time, count saturated at Number.MAX_SAFE_INTEGER. Snapshot is a frozen detached copy. |

Expiry releases observer capacity even if a transport still runs. It carries no conclusion about remote work. Exhausted capacity, unknown binding and telemetry exceptions preserve the original provider path. Synchronous telemetry boundaries catch callback exceptions and absorb rejected thenables without awaiting them. Faulty cleanup may retain a slot until expiry. Core execution exceptions continue through their existing handling.

No state leaves the worker except fixed aggregate metrics. Each process restart and each new recorder starts empty. The enforcing library has a separate lifetime and owns its own tickets. No enforcing ticket, trial or state migration is involved.

Old binaries and external administrative writers can change adapter inputs without advancing revision. Before rollout, inventory and verify all such writers, backfill through the reviewed conditional procedure, and verify compatible pinned routing across mixed workers. Production default and staging readiness remain as recorded in the implementation report.
