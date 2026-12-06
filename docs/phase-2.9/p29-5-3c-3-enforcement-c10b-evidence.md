# C10-B live ownership loss with enforcing admission

The native child instrumented the accepted breaker once to prime the candidate with three typed 503 observations and advance its local clock to trial eligibility. This is fixture setup. H30 separately proved opening from three real POSTs. The primary and candidate transports in C10-B both used actual HTTP. After the endpoint accepted the candidate POST, the early recovery sweep respected its lease. The later sweep after real expiry removed execution ownership. The original child stayed alive, received the released late success, and its existing post-response fence denied publication and durable writes.

| Final run | Original PID | Replacement PID | Original fetches | Replacement fetches | Endpoint POSTs, primary / candidate 1 / candidate 2 |
|---|---:|---:|---:|---:|---|
| c10-rerun4 | 22264 | 23476 | 2 | 0 | 1 / 1 / 0 |
| c10-rerun5 | 23904 | 24780 | 2 | 0 | 1 / 1 / 0 |
| c10-rerun6 | 24984 | 4000 | 2 | 0 | 1 / 1 / 0 |

Each run recorded allowed, service_failure, trial_granted, trial_started, trial_finalized and discarded in order. The candidate ended OPEN with zero outstanding tickets. Its last failure and observation time stayed at the priming time, with no success timestamp. Replacement execution skipped the held task. MongoDB snapshots immediately before releasing the late result and after the stale child exited matched exactly within every run. The same three durable snapshots in each run matched the disabled C10-B control after consistent ID substitution and normalization of wall-clock timestamps. The raw records retain all IDs, timestamps, receipts and IPC events in the R3 line.
