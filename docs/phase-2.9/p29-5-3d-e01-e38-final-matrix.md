# Final worker enforcement matrix

Every row below was exercised on the final compiled implementation. C10 uses separate native workers. Other entries load the compiled worker with explicitly composed pinned-v2, passive, disabled or compatibility protocols as required.

| ID | Expected behavior | Result | Executed identities and logs |
| --- | --- | --- | --- |
| E01 | Explicit enforcing mode starts with fresh state independent of passive observations. | PASS | prior passive observations cannot seed fresh enforcing state (enforcing-links.log) |
| E02 | CLOSED permits otherwise eligible primary execution with unchanged durable accounting. | PASS | permitted differential success (enforcing-links.log) |
| E03 | Confirmed counted failures through real transport reach the accepted opening threshold. | PASS | H30 A single trial in the compiled worker (enforcing-links.log) |
| E04 | OPEN primary rejection produces zero new reserve calls, intents, dispatches and POSTs. | PASS | H30 A single trial in the compiled worker (enforcing-links.log) |
| E05 | OPEN rejection reaches the approved terminal Task mapping without retry or new queue work. | PASS | OPEN terminal task remains terminal through API recovery sweep (enforcing-links.log) |
| E06 | Metered primary 429 followed by an OPEN candidate preserves the primary's actual receipt and durable outcome. | PASS | metered predecessor is preserved when immediate candidate is OPEN (enforcing-links.log) |
| E07 | OPEN candidate does not advance to a later candidate. | PASS | metered predecessor is preserved when immediate candidate is OPEN (enforcing-links.log) |
| E08 | Existing three-attempt ceiling wins at its approved precedence and no fourth invocation is admitted. | PASS | C10-C: cross-generation attempt ceiling with 4th candidate (enforcedrace-final.log) |
| E09 | Cooldown expiry permits exactly the accepted HALF_OPEN trial behavior. | PASS | H30 A single trial in the compiled worker (enforcing-links.log) |
| E10 | Concurrent tasks competing for one HALF_OPEN subject do not produce multiple enforcing trial POSTs. | PASS | H30 C single trial in the compiled worker (enforcing-links.log) |
| E11 | Actual successful owned trial closes the breaker according to the primitive contract. | PASS | current trial outcome success (enforcing-links.log) |
| E12 | Actual counted trial failure reopens the breaker according to the primitive contract. | PASS | current trial outcome unavailable (enforcing-links.log) |
| E13 | Neutral/configuration/local trial outcome follows the canonical primitive semantics. | PASS | current trial outcome forbidden (enforcing-links.log) |
| E14 | Unused trial after budget rejection releases only appropriate local trial authority. | PASS | admitted pre-send unwind reserve-refusal (enforcing-links.log) |
| E15 | Unused trial after intent or dispatch failure does not fabricate provider evidence. | PASS | unused trial retired after beginAttempt (enforcing-links.log) / unused trial retired after markDispatched (enforcing-links.log) |
| E16 | Cancellation or ownership loss before actual transport does not mark the trial started. | PASS | admitted pre-send unwind cancel (enforcing-links.log) / actual recovery before dispatch retires unused original trial (enforcing-links.log) |
| E17 | State change after admission does not introduce a second health veto after reserve. | PASS | one grant survives OPEN after durable reservation (enforcing-links.log) |
| E18 | Started trial remains occupied after ticket expiry while HTTP transport or body reading is outstanding. | PASS | H30 C single trial in the compiled worker (enforcing-links.log) |
| E19 | Runtime-facing cancellation completes without awaiting the held underlying transport. | PASS | H30 B single trial in the compiled worker (enforcing-links.log) / H30 C single trial in the compiled worker (enforcing-links.log) |
| E20 | A competing invocation cannot obtain a second trial while the expired started trial remains outstanding. | PASS | H30 C single trial in the compiled worker (enforcing-links.log) |
| E21 | Actual transport finalization releases the original slot according to the accepted contract. | PASS | H30 C single trial in the compiled worker (enforcing-links.log) |
| E22 | Late finalization cannot publish stale success or failure after cancellation, expiry or ownership loss where prohibited by the canonical contract. | PASS | H30 fetch-entry single trial in the compiled worker (enforcing-links.log) / H30 C single trial in the compiled worker (enforcing-links.log) |
| E23 | Actual late response after legitimate ownership loss preserves existing durable fencing and cannot mutate the breaker through unauthorized evidence. | PASS | C10-B: live stale-worker late response (enforcedrace-final.log) |
| E24 | Credential and endpoint rotation isolate old and new revisions during active enforcing invocations. | PASS | revision rotation while primary trial owns actual response (enforcing-links.log) / credential rotation differential keeps the in-flight adapter snapshot (enforcing-links.log) |
| E25 | Separate organizations, provider configurations and exact models retain isolated breaker subjects. | PASS | OPEN is isolated across exact models on the same configuration (enforcing-links.log) / OPEN is isolated across configurations with the same revision (enforcing-links.log) / OPEN is isolated across organizations in the same worker (enforcing-links.log) |
| E26 | Missing or invalid binding follows the accepted bypass policy without a shared unknown subject. | PASS | advisory bypass missing (enforcing-links.log) / advisory bypass invalid (enforcing-links.log) |
| E27 | Capacity and clock failures follow the accepted unavailable policy. | PASS | advisory bypass clock (enforcing-links.log) / known OPEN cannot claim trial at capacity, then admits after release (enforcing-links.log) / unrelated capacity bypass while original trial stays occupied (enforcing-links.log) |
| E28 | Metric or optional health callback failure preserves the already established admission decision and original runtime behavior. | PASS | worker scrape and throwing sink preserve execution and rejection (enforcing-links.log) |
| E29 | Default host, legacy and pinned v1 do not consult enforcement. | PASS | fresh enforcing instance, disabled v2, legacy and v1 ignore prior OPEN (enforcing-links.log) |
| E30 | Explicit disabled and passive-only compositions preserve their accepted execution behavior. | PASS | prior passive observations cannot seed fresh enforcing state (enforcing-links.log) / fresh enforcing instance, disabled v2, legacy and v1 ignore prior OPEN (enforcing-links.log) |
| E31 | Fresh worker/recorder incarnation does not inherit retired ticket authority or passive state. | PASS | fresh enforcing instance, disabled v2, legacy and v1 ignore prior OPEN (enforcing-links.log) |
| E32 | API recovery remains independent of breaker state and cannot fabricate durable outcome or replay authorization. | PASS | OPEN terminal task remains terminal through API recovery sweep (enforcing-links.log) / C10-B: live stale-worker late response (enforcedrace-final.log) |
| E33 | Real worker metric scrape contains only approved bounded labels. | PASS | worker scrape and throwing sink preserve execution and rejection (enforcing-links.log) |
| E34 | Actual upstream 503 may contribute health evidence but still cannot authorize PRV-03 fallback. | PASS | permitted differential unavailable (enforcing-links.log) |
| E35 | Unmetered 429 retains existing stop behavior. | PASS | permitted differential unknown429 (enforcing-links.log) |
| E36 | Local storage error containing status-like data does not become upstream provider failure. | PASS | permitted differential storage (enforcing-links.log) |
| E37 | OPEN collision with existing cancellation, deadline, ownership, unsafe tool-effect and history guards preserves approved precedence. | PASS | OPEN preserves prior guard history (enforcing-links.log) / OPEN preserves prior guard tool (enforcing-links.log) / OPEN preserves prior guard cancellation (enforcing-links.log) / OPEN preserves prior guard deadline (enforcing-links.log) / OPEN preserves prior guard ownership (enforcing-links.log) |
| E38 | No unexpected durable state differences in permitted enforcing executions compared with disabled execution. | PASS | permitted differential success (enforcing-links.log) / credential rotation differential keeps the in-flight adapter snapshot (enforcing-links.log) / C10-B: live stale-worker late response (enforcedrace-final.log) |
