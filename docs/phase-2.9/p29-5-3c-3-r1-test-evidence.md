# Test evidence and inventory

The checkpoint records exact native and Vitest identities, runner commands, raw output, isolation environment and exit codes. MongoDB standalone and Redis used dedicated loopback listeners 27950 and 16410 with isolated test scopes. Provider requests used synthetic credentials and independent local endpoints.

| Suite | Historical | New |
|---|---:|---:|
| Monorepo unit, including 49 primitive and 17 passive units | 677 | 7 |
| Native primitive smoke | 1 | 0 |
| Revision and passive native | 13 + 21 | 0 |
| Native compatibility and wiring | 29 + 44 | 0 |
| Pinned single-provider recovery and C9/C10 | 6 + 6 | 0 |
| Compiled adapter/primitive | 0 | 5 |
| Total | 797 | 12 |

New unit identities share the R1 exclusive invocation authority suite. The two pressure cases cover pending and started grants, 100 competing admissions, capacity bypass on another model, expiry, bounds and bad clocks (R01–R04, R11, R22–R25, R32). The abandonment case covers correct incarnation and phase, foreign/duplicate callbacks and original health timestamps (R06–R10, R26, R30). The two early/expired outcome cases cover success and failure, generic finish, duplicate finalization, cooldown and replacement (R12–R16, R20, R27). The failing-clock case verifies rejected competition, late unobservable entry and actual release (R25). The revision/eviction case checks definitive retirement, stale callback replay and zero retained history after 500 repeats (R21, R28, R29, R31). Existing H07/H08 and H09 retain successful, failed and neutral outcomes with explicit actual-finalization semantics (R17–R19). R05 uses the real fetch boundary in compiled schedule B.

Both original diagnostic reproductions are excluded. The compiled closure suite contains five distinct cases. The three fresh final-build critical schedule runs each have two passing identities; repetitions add zero to inventory. The initial unit run had 683 passes, before adding the throwing-clock test. The final unit run had 684. The intermediate artifact mismatch and correction are described in the artifact report. Historical identity amendments are listed in the lifecycle amendment.

Full-worker enforcement and the cumulative 5.3d suite remain pending. The accepted 1,241-case inventory plus 12 new cases yields 1,253. This increment executes 809 distinct cases.
