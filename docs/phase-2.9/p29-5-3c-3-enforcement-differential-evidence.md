# Disabled and enforcing execution comparisons

Each row uses two fresh pinned tasks and the same loopback fixture. Assertions compare provider/model sequence, physical ordinals, dispatch state, usage, charge dimensions, receipt disposition and lease linkage, Task outcome, checkpoint reference/cursors and physical request counts. Queue counts were read from the dedicated Redis queue. Independent task, session, checkpoint and lease IDs differ by construction. Receipt-to-attempt linkage uses its actual row index. Wall-clock result duration is excluded. Checkpoint generation, version, step, message cursor, budget version and status are retained.

| Schedule | Task | Error | Native fetch | Complete POSTs | Receipt dispositions |
|---|---|---|---:|---|---|
| success | completed | — | 1 | 1 / 0 / 0 | actual |
| metered429 | completed | — | 2 | 1 / 1 / 0 | actual, actual |
| unavailable | failed | PROVIDER_OUTCOME_UNKNOWN | 1 | 1 / 0 / 0 | conservative |
| unknown429 | failed | LEDGER_ACTUAL_USAGE_REQUIRED | 1 | 1 / 0 / 0 | conservative |
| storage | failed | LEDGER_STORAGE_UNRESOLVED | 0 | 0 / 0 / 0 | none |
| transport | failed | PROVIDER_OUTCOME_UNKNOWN | 1 | 0 / 0 / 0 | conservative |
| cancel | failed | PROVIDER_OUTCOME_UNKNOWN | 1 | 1 / 0 / 0 | conservative |
| deadline | failed | PROVIDER_OUTCOME_UNKNOWN | 1 | 1 / 0 / 0 | conservative |
| shutdown | failed | PROVIDER_OUTCOME_UNKNOWN | 1 | 1 / 0 / 0 | conservative |
| rotation | completed | — | 2 | 1 / 1 / 0 | actual, actual |

Credential rotation was performed between candidate resolution and use. The old adapter still sent with the original credential. A separate active-trial rotation used a new revision and changed endpoint while the old response was held. C10-B provides the ownership-loss differential with full raw task, session, budget, attempt and checkpoint snapshots in both modes. Its verifier consistently substitutes generated identities while retaining cross-document identity relationships. Timestamp ordering and actual lease expiry are asserted in the native schedule before the cross-run comparison.
