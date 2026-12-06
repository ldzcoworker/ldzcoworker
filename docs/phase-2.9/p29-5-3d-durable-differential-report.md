# Disabled and enforcing durable executions

The compiled worker compared both sides of each permitted pair in-process with independent fresh tasks and the same provider fixtures. Whole comparable state and physical counts were checked for equality. The final run also checked session-to-task/organization, ordinal-to-session, generation, receipt and owner relationships. Checkpoint IDs were validated against the task pointer before comparison. Receipt lease IDs were linked to the matching durable row. All seven charged and consumed dimensions retained their numbers. Raw timings and independent task IDs naturally vary.

| Pair | Task status | Error | Native fetch | Primary/candidate POSTs | Receipt dispositions |
| --- | --- | --- | --- | --- | --- |
| success | completed | — | 1 | 1/0/0 | actual |
| metered429 | completed | — | 2 | 1/1/0 | actual,actual |
| unavailable | failed | PROVIDER_OUTCOME_UNKNOWN | 1 | 1/0/0 | conservative |
| unknown429 | failed | LEDGER_ACTUAL_USAGE_REQUIRED | 1 | 1/0/0 | conservative |
| storage | failed | LEDGER_STORAGE_UNRESOLVED | 0 | 0/0/0 | none |
| transport | failed | PROVIDER_OUTCOME_UNKNOWN | 1 | 0/0/0 | conservative |
| cancel | failed | PROVIDER_OUTCOME_UNKNOWN | 1 | 1/0/0 | conservative |
| deadline | failed | PROVIDER_OUTCOME_UNKNOWN | 1 | 1/0/0 | conservative |
| shutdown | failed | PROVIDER_OUTCOME_UNKNOWN | 1 | 1/0/0 | conservative |
| rotation | completed | — | 2 | 1/1/0 | actual,actual |

For uncertain recovery, the disabled race.log R3 snapshot was compared to all three accepted enforcing C10-B runs and three fully real-primed runs. The accepted canonicalizer preserves repeated-ID relationships across each snapshot and the full values of all durable fields other than nondeterministic IDs and timestamp literals. Per-run held and after snapshots were byte-value equal without normalization. H23 verified that already admitted requests survive a later OPEN after reservation, intent, dispatch CAS and while HTTP is active. Explicit OPEN rejection remained limited to the approved terminal mapping and left queue counts, ordinal and budget unchanged.
