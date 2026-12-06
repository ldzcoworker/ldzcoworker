# Enforcement acceptance at controlled stop

All 38 canonical worker assertions remain BLOCKED before implementation. No enforcing worker test identity, durable snapshot or observed passing result exists in this increment. Each row retains its original expected behavior. The two external diagnostics exercise compiled lower-level interfaces only.

| ID | Canonical requirement | Worker result |
|---|---|---|
| E01 | Explicit enforcing mode starts with fresh state independent of passive observations. | BLOCKED |
| E02 | CLOSED permits otherwise eligible primary execution with unchanged durable accounting. | BLOCKED |
| E03 | Confirmed counted failures through real transport reach the accepted opening threshold. | BLOCKED |
| E04 | OPEN primary rejection produces zero new reserve calls, intents, dispatches and POSTs. | BLOCKED |
| E05 | OPEN rejection reaches the approved terminal Task mapping without retry or new queue work. | BLOCKED |
| E06 | Metered primary 429 followed by an OPEN candidate preserves the primary's actual receipt and durable outcome. | BLOCKED |
| E07 | OPEN candidate does not advance to a later candidate. | BLOCKED |
| E08 | Existing three-attempt ceiling wins at its approved precedence and no fourth invocation is admitted. | BLOCKED |
| E09 | Cooldown expiry permits exactly the accepted HALF_OPEN trial behavior. | BLOCKED |
| E10 | Concurrent tasks competing for one HALF_OPEN subject do not produce multiple enforcing trial POSTs. | BLOCKED |
| E11 | Actual successful owned trial closes the breaker according to the primitive contract. | BLOCKED |
| E12 | Actual counted trial failure reopens the breaker according to the primitive contract. | BLOCKED |
| E13 | Neutral/configuration/local trial outcome follows the canonical primitive semantics. | BLOCKED |
| E14 | Unused trial after budget rejection releases only appropriate local trial authority. | BLOCKED |
| E15 | Unused trial after intent or dispatch failure does not fabricate provider evidence. | BLOCKED |
| E16 | Cancellation or ownership loss before actual transport does not mark the trial started. | BLOCKED |
| E17 | State change after admission does not introduce a second health veto after reserve. | BLOCKED |
| E18 | Started trial remains occupied after ticket expiry while HTTP transport or body reading is outstanding. | BLOCKED |
| E19 | Runtime-facing cancellation completes without awaiting the held underlying transport. | BLOCKED |
| E20 | A competing invocation cannot obtain a second trial while the expired started trial remains outstanding. | BLOCKED |
| E21 | Actual transport finalization releases the original slot according to the accepted contract. | BLOCKED |
| E22 | Late finalization cannot publish stale success or failure after cancellation, expiry or ownership loss where prohibited by the canonical contract. | BLOCKED |
| E23 | Actual late response after legitimate ownership loss preserves existing durable fencing and cannot mutate the breaker through unauthorized evidence. | BLOCKED |
| E24 | Credential and endpoint rotation isolate old and new revisions during active enforcing invocations. | BLOCKED |
| E25 | Separate organizations, provider configurations and exact models retain isolated breaker subjects. | BLOCKED |
| E26 | Missing or invalid binding follows the accepted bypass policy without a shared unknown subject. | BLOCKED |
| E27 | Capacity and clock failures follow the accepted unavailable policy. | BLOCKED |
| E28 | Metric or optional health callback failure preserves the already established admission decision and original runtime behavior. | BLOCKED |
| E29 | Default host, legacy and pinned v1 do not consult enforcement. | BLOCKED |
| E30 | Explicit disabled and passive-only compositions preserve their accepted execution behavior. | BLOCKED |
| E31 | Fresh worker/recorder incarnation does not inherit retired ticket authority or passive state. | BLOCKED |
| E32 | API recovery remains independent of breaker state and cannot fabricate durable outcome or replay authorization. | BLOCKED |
| E33 | Real worker metric scrape contains only approved bounded labels. | BLOCKED |
| E34 | Actual upstream 503 may contribute health evidence but still cannot authorize PRV-03 fallback. | BLOCKED |
| E35 | Unmetered 429 retains existing stop behavior. | BLOCKED |
| E36 | Local storage error containing status-like data does not become upstream provider failure. | BLOCKED |
| E37 | OPEN collision with existing cancellation, deadline, ownership, unsafe tool-effect and history guards preserves approved precedence. | BLOCKED |
| E38 | No unexpected durable state differences in permitted enforcing executions compared with disabled execution. | BLOCKED |


## Post-R2 worker acceptance, 3 December 2026

The definitions and controlled-stop results above are historical. The rows below report the compiled worker results for this implementation. Native test names resolve to `provider-admission.test.mjs` or `multi-provider-c9-c10-crash.test.mjs`. The latter ran with explicit enforcing composition. E37 isolates individual guard responses, including an injected fence denial. E16 and E23 also exercised real API recovery. E38 includes every paired schedule in the differential report.

| ID | Result | Executed worker cases |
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
