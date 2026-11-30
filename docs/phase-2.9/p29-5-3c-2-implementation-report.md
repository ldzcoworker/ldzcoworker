# P29-5.3c.2 implementation and sign-off

Passive provider health is observable in the explicitly composed pinned v2 worker. Provider execution retains its existing decision and persistence authorities. See the [invocation audit](p29-5-3c-2-invocation-provenance-audit.md), [recorder contract](p29-5-3c-2-passive-observation-contract.md), [metric definitions](p29-5-3c-2-metrics-contract.md), [test evidence](p29-5-3c-2-integration-test-evidence.md) and [artifact verification](p29-5-3c-2-artifact-verification.md).

## Canonical H01–H30 dispositions

These dispositions extend the [primitive evidence matrix](p29-5-3b-acceptance-matrix.md) and [revision report](p29-5-3c-1-implementation-report.md). They retain the original acceptance definitions. “Primitive” refers only to the named library assertion.

| IDs | Verified evidence | Partial or deferred scope |
|---|---|---|
| H01, H02 | Primitive threshold/order/reset and duplicate handling. Repeated actual 503s still permit a later POST. | Runtime opening and recovery deferred. |
| H03 | Accepted classification matrix, actual HTTP/transport mapping, protection against a local status-like exception. | Integration exercises representative provider responses. |
| H04, H05 | Primitive OPEN decision and absence of ticket. | Terminal runtime mapping and zero reserve/intent/POST on OPEN deferred. |
| H06–H09 | Primitive cooldown and trial competition, success, failure and neutral completion. Concurrent passive requests reach endpoint. | No enforcing runtime trial or cooldown evidence. |
| H10 | Primitive ticket safety and separate passive duplicate/foreign/late-handle safety verified. | Cross-process enforcing epochs deferred. |
| H11–H13 | Separate real tenant subjects; revision rotation under held response; exact primary/candidate identity. Prior revision writer tests pass. | External writers, production identity coverage and any future API authorization remain open. |
| H14, H15 | Bounded retained sizes, handles, passive capacity bypass and fresh local instance. | Production sizing and full process restart matrix deferred. |
| H16–H18 | Passive fault isolation, detached snapshots and bounded real registry scrape. | Tenant snapshot API and operational projection deferred. |
| H19–H21 | Compiled v2 preserves selection, fallback accounting proof, retry ownership and ordinal ceiling, including C10-C. | Enforcing-mode interactions deferred. |
| H22, H23 | Existing local-control precedence and budget/receipt differential verified. | Collision with OPEN before or after durable boundaries deferred. |
| H24, H25 | C10-B stale continuation discards; recovery inspector and durable frontier remain independent. | Full crash/fence matrix with enforcement deferred. |
| H26, H27 | Default host, pinned v1 and legacy compatibility exercised. | Staging and mixed-worker deployment validation pending. |
| H28 | Before-send passive failures have no attributable result; primitive unused trial behavior verified. | Enforcing trial plus real budget/intent release deferred. |
| H29 | Local model-storage failure with status-like data produces no upstream failure. | No operational routing conclusion follows from health. |
| H30 | Primitive expired-started slot and late completion verified; passive held-body cancellation tested. | Real started enforcing trial remains deferred. |

## Proposed 5.3c.3 placement for review

In runDurableProviderAttempt, use the single boundary after the second preflight (which repeats tool effects and local guards) and immediately before storage(input.reserve). Selection must already have accepted the exact pinned candidate, history, previous receipt and ordinal ceiling. Preserve existing precedence for cancellation, ownership, deadline and unsafe tool effects. Keep the atomic budget reservation as its own authority. If an existing budget rejection must outrank OPEN but is discoverable only by mutating reserve, stop for contract review before implementing that precedence.

A future optional advisory port could decide once for this specific selected invocation. Terminal OPEN must exit by a local, non-retryable task path with zero reserve, intent, dispatch and POST. It must not advance the ordinal, change candidate or enqueue work. Invalid subject or unavailable optional state follows the reviewed bypass policy. Once reserve starts, later guards may still cancel or fence execution; health must have no second veto.

Bind a permitted trial to the selected attempt. Abandon unused authority on every pre-transport exit, leaving any budget/ledger cleanup to existing owners. Mark a started trial at actual fetch and retain its occupied slot through expiration while its transport is outstanding. Only actual finalization can release that started slot according to the enforcing library contract. Loss of ownership prevents publishing recovery evidence. Never wait for a hung transport on the task termination path. Prove original error propagation, rollback and terminal behavior before considering rollout. Enablement would require fresh independent state, and disabling must bypass new admission while safely retiring existing handles. This proposal makes no changes to enforcement.

## Gate sign-off

| Gate | Result |
|---|---|
| Baseline checkpoint / pre-edit backup | VERIFIED / VERIFIED |
| Actual invocation path audit / passive recorder | COMPLETE / IMPLEMENTED |
| Exact configuration attribution / actual transport provenance | VERIFIED / VERIFIED in scoped nonstreaming v2 |
| Primary / fallback observation | VERIFIED / VERIFIED |
| Revision rotation / tenant isolation | VERIFIED / VERIFIED |
| Ownership-loss discard / cancellation and deadline precedence | VERIFIED / VERIFIED |
| Underlying transport finalization / duplicate and stale observation safety | VERIFIED / VERIFIED for tested paths |
| Bounded memory and handles / telemetry failure isolation | VERIFIED / VERIFIED |
| Prometheus metrics / cardinality and redaction | VERIFIED / VERIFIED |
| Observer disabled/enabled execution equivalence | VERIFIED in differential scenarios |
| PRV-03 invariants / default host, legacy and pinned v1 | PRESERVED / PRESERVED |
| Historical accepted / executed | 1,203 / 787 |
| New distinct units / integrations / cumulative | 17 / 21 / 1,241 |
| First-run failures / reruns | Declaration emit, async sink unit and five initial fixture failures; corrected. See test evidence. Zero final scoped skipped or pending. |
| Typecheck / lint / build | PASS 7/7 each |
| Compiled artifacts / four protected hashes | VERIFIED / MATCH |
| Post-implementation checkpoint | See external manifest and handover for individually verified count and digest. |
| Passive observation / P29-5.3c.2 | COMPLETE for tested explicit composition |
| Admission enforcement / HALF_OPEN runtime enforcement / passive-to-enforcing transfer | NOT STARTED / NOT STARTED / NONE |
| P29-5.3c.3 / 5.3d / P29-6 delegation | NOT STARTED |
| PRV-03 code reliability / PRV-04 reliability sign-off | COMPLETE / PENDING |
| External writer rollout verification / production ledger default | PENDING / DISABLED |
| Production activation / staging readiness | BLOCKED / NOT VALIDATED |
