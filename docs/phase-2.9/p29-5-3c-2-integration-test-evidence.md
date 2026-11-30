# Passive observation verification

The external checkpoint stores the exact commands, working directories, per-suite environment scopes, timestamps, exit codes, raw output and distinct case names in passive-evidence. Native tests exercise compiled modules. Disposable standalone MongoDB used 127.0.0.1:27948, PID 14136. Redis used a dedicated 127.0.0.1:16408 listener, PID 12624, with suite-specific logical DBs. The runner supplies c2_20261130_011219_<suite>_integration names and native bootstrap rejects non-loopback, default ports or missing test suffixes. Native fixtures use synthetic credentials and independent local HTTP endpoints. Service identities were checked before shutdown and both listeners closed.

| Final distinct suite | Cases |
|---|---:|
| Complete monorepo units | 677 = shared 95 + runtime 330 + web 49 + worker 45 + API 158 |
| Selected API integration including provider configuration and crash inspection | 28 |
| Native compatibility / wiring / pinned v1 | 29 / 44 / 6 |
| C9 and C10 process controls | 6 |
| Primitive native smoke / revision integration | 1 / 13 |
| New native passive cases | 21 |
| Total distinct passing | 825 |

Historical execution was 724 B.4 + 50 primitive (49 units and smoke) + 13 revision = 787 of 1,203. The 17 new units and 21 compiled integration cases bring cumulative inventory to 1,241. Repeated C10-B and reruns do not add historical identities. The remaining 416 historical cases await 5.3d. The scoped run omits the previously reported security-channel timing suite.

| Requirements | Evidence |
|---|---|
| P01–P08, P14–P15, P18 | Exact five-field identity; absent/invalid bindings; separated subjects; detached snapshots; duplicate, foreign and expired handles; real retained sizes, capacity pressure and clock boundaries. |
| P09–P13, P16–P17 | Untrusted evidence, local control, capture/cleanup failures and rejected async sink; worker metric enums; repeated failures and independent fresh enforcing state. |
| I01–I04, I15 | Separate differential fixtures for success, metered fallback, unknown-usage 429 and 503. Compare endpoint POST counts, selected model/order, turn/ordinal, attempt identity relationships, generation, outcome, actual/conservative receipts, budget state, task output/usage and active checkpoint. Synthetic identifiers are compared by their relationships. |
| I05–I09 | Actual refused connection; missing config and model storage throwing status-like data; failure after dispatch before fetch; absent and invalid revisions. |
| I10–I14 | Rotate credentials and endpoint with real request held; separate tenant subjects; saturated telemetry and repeated counted failures; two independent tasks enter the same provider concurrently. |
| I16 | Faults injected into begin, capture, settled, finish and sink during fallback. Compare against observer-disabled execution through settlement and checkpoint. Cleanup failure additionally exercised in P12. |
| I17, I19 | User cancellation, shutdown and deadline with held endpoint. A separate barrier inside an actual Response body reader proves local cancellation can retire a handle while adapter completion is pending. Releasing the reader cannot publish a stale result. |
| I18, I22 | Native C10-B actor remains live after legitimate takeover. Confirm first provider failure, stale response delivery, ownership discard, and identical blocked recovery inspection before and after late continuation. Existing API and process controls also pass. |
| I20, I21 | Legacy and pinned v1 run with injected v2 infrastructure. Default composition stays inert. Actual worker scrape has only approved aggregate labels. |

First declaration build failed TS2527 on an inferred unique symbol. An explicit symbol-or-undefined return annotation restored declaration emission. Initial unit run exposed an async metric test failure; the first rerun still sampled before rejection notification. The final test awaits the actual sink notification and the boundary handles rejected thenables across realms. Final unit run 677/677. Initial native passive run passed 14/19. Four failures came from a fixture update filtering a Task by taskId instead of _id. A nested node:test process inherited NODE_TEST_CONTEXT and hid the C10-B evidence line. Both harness issues were corrected, and coverage expanded to 21/21. Historical assertions remain intact. Final scoped runs had zero failures, skips or pending cases.
