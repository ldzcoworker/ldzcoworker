# P29-5.3c.3-R1 primitive sign-off

R1 closes the two accepted counterexamples at the compiled adapter/primitive boundary. A single bounded ticket retains invocation exclusivity across expiry, including when native fetch has returned but entered has yet to run. The caller can separately lose its right to publish health. Only definitive pre-send abandonment or actual transport finalization releases the trial. The production change is confined to CircuitBreaker.

| Gate | Result |
|---|---|
| Blocked-audit baseline / pre-edit backup | VERIFIED / VERIFIED |
| Original schedules A / B | REPRODUCED / REPRODUCED |
| Ticket amendment / authority separation | IMPLEMENTED / VERIFIED |
| Exclusive occupancy from grant / expired pending / expired started | VERIFIED / VERIFIED / VERIFIED |
| Late start without restoring evidence / definitive abandonment / actual finalization | VERIFIED / VERIFIED / VERIFIED at the primitive boundary |
| Expired outcome / duplicate, foreign, retired tickets | VERIFIED / VERIFIED |
| Capacity / eviction / clock failure / memory bounds | VERIFIED |
| Closure of A and B / stability | VERIFIED. Three fresh final-build runs of each critical schedule. One POST per schedule per run. |
| Compiled adapter/primitive | Five distinct cases passed; actual native module URLs and endpoint evidence in raw logs |
| Full-worker H30 / full-worker enforcing C10-B | NOT STARTED / NOT STARTED |
| Passive behavior / PRV-03 invariants | PRESERVED in scoped regression |
| Historical inventory / executed | 1,241 / 797 |
| New units / new compiled / cumulative inventory | 7 / 5 / 1,253 |
| Final distinct pass count / skips / pending in scoped suites | 809 / 0 / 0 |
| First runs | No behavioral test failures. An intermediate emit comparison detected stale build output after a further clock-hardening edit. Final rebuild and repeat comparisons passed. |
| Typecheck / lint / build | PASS 7/7 each |
| Disk artifacts / four protected hashes | VERIFIED / MATCH |
| Post-implementation checkpoint | Individually verified external manifest; path and digest in handover |
| P29-5.3c.3-R1 | COMPLETE at authorized primitive scope |
| P29-5.3c.3 full enforcement / 5.3d | NOT STARTED / NOT STARTED |
| PRV-03 code reliability / PRV-04 final sign-off | COMPLETE / PENDING |
| External writer verification / ledger default | PENDING / DISABLED |
| Production activation / staging / P29-6 | BLOCKED / NOT VALIDATED / NOT STARTED |

Implementation details and limits are in the [lifecycle amendment](p29-5-3c-3-r1-ticket-lifecycle-amendment.md), [transition matrix](p29-5-3c-3-r1-state-transition-matrix.md), [capacity audit](p29-5-3c-3-r1-capacity-and-retirement-audit.md), [native experiments](p29-5-3c-3-r1-counterexample-closure-evidence.md), [test inventory](p29-5-3c-3-r1-test-evidence.md), [artifact verification](p29-5-3c-3-r1-artifact-verification.md) and [integration handoff](p29-5-3c-3-r1-runtime-integration-handoff.md).

The primitive trusts the caller's proof that no future fetch can occur after abandonment, or that transport actually finalized. Full-worker integration must establish this at every exit, using the original owner fence. No cross-process exclusivity or remote exactly-once guarantee is claimed.
