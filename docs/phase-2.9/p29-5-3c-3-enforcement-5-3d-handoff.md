# Read-only handoff for final PRV-04 reliability

5.3d requires separate authorization. Its starting inventory is 1,320 distinct cases. Reconcile the 1,273 accepted identities from the checkpoint chain with the two unit and 45 worker integration additions in test-identities.json before any cumulative count. Do not count schedule repeats as new tests.

| Future verification | Acceptance evidence to collect |
|---|---|
| Full cumulative regression | Complete identity ledger, first-run failures, reruns and unexecuted or skipped identities, with seven-workspace static gates and final disk artifact hashes |
| Historical PRV-03 crash matrix | Native C1–C10 controls with lease, receipt, outcome, checkpoint, Task and physical POST evidence across generations |
| Final H30 and C10-B | Independent final-build repetitions, real original and replacement process identity, actual transport and endpoint counts, late-result fencing |
| Kill during enforcing call | Terminate an actual child after grant and separately after endpoint receipt. Show fresh local breaker state after restart, conservative handling of unresolved remote work and no replay from lost state |
| Capacity and memory | Saturate configured global, tenant and ticket limits with multiple exact subjects, stalled trials and time expiry. Capture retained heap after release and recovery, bounded counts and fairness implications |
| Hot path and metrics | Measure admission and retirement latency distributions near configured limits, with exporter enabled and disabled. Measure scrape overhead and cap distinct application series at the approved vocabulary |
| Production preparation | Independently verify all configuration writers and revision rotation. Validate mixed-version queue routing, observability, rollback, staging isolation and operator activation controls |
| Residual race windows | Exercise the interval between durable ownership check and local observation, and between dispatch CAS and remote receipt. Document what can be proved locally and what still requires durable reconciliation |

The enforcing composition is internal. Production ledger default remains disabled. External writers, staging readiness, rollback, mixed-version routing and final PRV-04 acceptance remain open.
