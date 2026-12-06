# Targeted regression and accepted identities

Accepted starting inventory was 1,320. R1 executed 887 historical identities, all passing in completed suites. New stable identities are T01–T15, comprising 14 compiled adapter cases in Node's runner and one separate native child-process case (T14). New source-only unit and persisted-worker integration identities are zero. Cumulative inventory after R1 is 1,335. Repeated diagnostics, H30/C10-B repetitions, the repeated enforcement suite and E01–E38 do not increase that total.

| Historical suite | Distinct passing identities in suite |
|---|---:|
| compat | 29 |
| wiring | 44 |
| v1 | 6 |
| closure | 5 |
| smoke | 1 |
| new | 12 |
| durable | 4 |
| revision | 13 |
| passive | 21 |
| enforcing-serial | 45 |
| enforcedrace | 6 |
| unit | 690 |
| retry | 11 |

All final groups had zero skips. The full unit run includes the accepted breaker, classifier, retry, adapter, passive bridge and R2 rejection-attribution cases. The inventory records every name. Targeted worker Vitest ran the deadline/retry and pipeline suites. E08 used the enforcing native C10-C control.

**Initial outcomes.** The original reset diagnostics failed their intended zero-retention assertion. The first enforcement suite completed 20 cases and then stalled during the deadline differential under concurrent local workloads. The disabled task reached its body and ended PROVIDER_OUTCOME_UNKNOWN. The enforcing task exceeded its existing deadline before reaching the body barrier and persisted EXECUTION_DEADLINE_EXCEEDED. The test waited unconditionally for body.entered after the task had terminated. Only the identified stalled test child was stopped. The unchanged 45-case suite then passed in an isolated serial rerun. The logs and persisted task projections are retained. The fixture's unbounded wait is a remaining test-harness limitation. This run does not establish a new durable execution defect.

| Timer ID | Result | Executable assertion |
|---|---|---|
| T01 | PASS | parsed success retires the physical deadline |
| T02 | PASS | complete POST reset before headers retires its deadline |
| T03 | PASS | native loopback refusal retains classification and retires deadline |
| T04 | PASS | synchronous fetch throw has no transport entry |
| T05 | PASS | pre-aborted external signal retires timer without invoking fetch |
| T06 | PASS | external abort during header wait settles actual transport |
| T07 | PASS | physical deadline fires before headers and preserves timeout classification |
| T08 | PASS | header receipt clears timer while original body continuation is pending |
| T09 | PASS | malformed response body retains parsing error and releases timer |
| T10 | PASS | failed attempt releases deadline before real retry backoff |
| T11 | PASS | repeated failures release each deadline before the next retry |
| T12 | PASS | a failed concurrent attempt cannot clear a held sibling deadline |
| T13 | PASS | supported observation bridge isolates throwing and rejecting settlement callbacks |
| T14 | PASS | default deadline does not retain a native child after resets |
| T15 | PASS | independent mixed batches retain no completed physical deadlines |

| Worker requirement | Final result | Executed identities |
|---|---|---|
| E01 | PASS | prior passive observations cannot seed fresh enforcing state |
| E02 | PASS | permitted differential success |
| E03 | PASS | H30 A single trial in the compiled worker |
| E04 | PASS | H30 A single trial in the compiled worker |
| E05 | PASS | OPEN terminal task remains terminal through API recovery sweep |
| E06 | PASS | metered predecessor is preserved when immediate candidate is OPEN |
| E07 | PASS | metered predecessor is preserved when immediate candidate is OPEN |
| E08 | PASS | C10-C: cross-generation attempt ceiling with 4th candidate |
| E09 | PASS | H30 A single trial in the compiled worker |
| E10 | PASS | H30 C single trial in the compiled worker |
| E11 | PASS | current trial outcome success |
| E12 | PASS | current trial outcome unavailable |
| E13 | PASS | current trial outcome forbidden |
| E14 | PASS | admitted pre-send unwind reserve-refusal |
| E15 | PASS | unused trial retired after beginAttempt / unused trial retired after markDispatched |
| E16 | PASS | admitted pre-send unwind cancel / actual recovery before dispatch retires unused original trial |
| E17 | PASS | one grant survives OPEN after durable reservation |
| E18 | PASS | H30 C single trial in the compiled worker |
| E19 | PASS | H30 B single trial in the compiled worker / H30 C single trial in the compiled worker |
| E20 | PASS | H30 C single trial in the compiled worker |
| E21 | PASS | H30 C single trial in the compiled worker |
| E22 | PASS | H30 fetch-entry single trial in the compiled worker / H30 C single trial in the compiled worker |
| E23 | PASS | C10-B: live stale-worker late response |
| E24 | PASS | revision rotation while primary trial owns actual response / credential rotation differential keeps the in-flight adapter snapshot |
| E25 | PASS | OPEN is isolated across exact models on the same configuration / OPEN is isolated across configurations with the same revision / OPEN is isolated across organizations in the same worker |
| E26 | PASS | advisory bypass missing / advisory bypass invalid |
| E27 | PASS | advisory bypass clock / known OPEN cannot claim trial at capacity, then admits after release / unrelated capacity bypass while original trial stays occupied |
| E28 | PASS | worker scrape and throwing sink preserve execution and rejection |
| E29 | PASS | fresh enforcing instance, disabled v2, legacy and v1 ignore prior OPEN |
| E30 | PASS | prior passive observations cannot seed fresh enforcing state / fresh enforcing instance, disabled v2, legacy and v1 ignore prior OPEN |
| E31 | PASS | fresh enforcing instance, disabled v2, legacy and v1 ignore prior OPEN |
| E32 | PASS | OPEN terminal task remains terminal through API recovery sweep / C10-B: live stale-worker late response |
| E33 | PASS | worker scrape and throwing sink preserve execution and rejection |
| E34 | PASS | permitted differential unavailable |
| E35 | PASS | permitted differential unknown429 |
| E36 | PASS | permitted differential storage |
| E37 | PASS | OPEN preserves prior guard history / OPEN preserves prior guard tool / OPEN preserves prior guard cancellation / OPEN preserves prior guard deadline / OPEN preserves prior guard ownership |
| E38 | PASS | permitted differential success / credential rotation differential keeps the in-flight adapter snapshot / C10-B: live stale-worker late response |

| Disabled/enforcing pair | Task | Error | Fetches | Complete POST counts | Receipt dispositions |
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

Each pair also checked the accepted provider/model sequence, ordinal, durable row states, usage and charge dimensions, lease linkage, Task output, checkpoint version, generation and cursors. Raw pairs and queue checks are in the final enforcement suite log. The original timing bounds and assertion semantics were used throughout.
