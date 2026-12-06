# Differential worker compatibility

The prefetch-compatibility native fixture executes compiled worker modes on standalone MongoDB and a dedicated Redis listener. At entry to the actual shared adapter method the fixture calls the runtime manager's cancel(taskId), confirms the supplied signal is aborted and delegates to the original method. The same workload ran on R1 disk output and the normal R2 build. Only the assertion on native fetch invocation count was changed for the R1 run. The external comparison checks all four logged projections. Nondeterministic IDs and wall-clock timestamps are excluded.

| Composition | R1 and R2 task result | R1 and R2 durable accounting |
|---|---|---|
| Legacy | cancelled | One conservatively charged receipt, no attempt row |
| Pinned v1 | failed, PROVIDER_OUTCOME_UNKNOWN | One uncertain ordinal-1 row, unknown outcome and conservative receipt |
| Pinned v2, observer absent | failed, PROVIDER_OUTCOME_UNKNOWN | Same uncertain row and conservative receipt |
| Pinned v2, passive-only | failed, PROVIDER_OUTCOME_UNKNOWN | Same accounting; no attributable health event |

Every run entered the adapter method once. R1 invoked native fetch once per mode; R2 invoked it zero times. The independent endpoints received zero POSTs in both builds. Each used one provider-call budget unit, had no active lease or new checkpoint and charged the same dimension totals. The existing uncertain disposition follows from cancellation after durable dispatch. R2 never rewrites that history. Historical compatibility, wiring, revision, v1 recovery and passive cases exercise the unmodified success, fallback, rejection and fencing paths.
