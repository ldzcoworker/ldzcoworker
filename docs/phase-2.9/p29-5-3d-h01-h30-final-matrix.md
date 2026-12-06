# Final provider health matrix

Results use the accepted primitive, API, worker and OS-process evidence levels. The R1 exclusive-ticket amendment applies from grant. Only definitive abandonment or actual finalization retires that slot. R2 records the original rejection decision. The adapter clears the deadline on headers or exit while retaining original body ownership.

| ID | Expected behavior | Result | Evidence | Boundary or limitation |
| --- | --- | --- | --- | --- |
| H01 | Threshold under concurrent completions | PASS | H01 real concurrent completion order, first failure (enforcing-links.log) | Both release orders, actual HTTP. Failure-first invalidates the late CLOSED success. |
| H02 | Success resets current streak | PASS | H01/H02 applies concurrent CLOSED observations in completion order (unit.log) | Primitive completion order and current HTTP success reset in H01 success-first. |
| H03 | Health classification independent of fallback | PASS | I01-I04/I15 differential unavailable (passive.log) | Typed classifier tables plus native metered/unmetered 429, 503 and transport refusal. |
| H04 | OPEN veto terminal for this execution | PASS | OPEN terminal task remains terminal through API recovery sweep (enforcing-links.log) | Compiled task failure and API recovery sweep. |
| H05 | No phantom request or ordinal | PASS | H30 A single trial in the compiled worker (enforcing-links.log) | Competitor leaves reserve, intent, dispatch, fetch, POST and queue counts unchanged. |
| H06 | Cooldown uses monotonic clock | PASS | H01/H04/H06 opens exactly at threshold and vetoes without extending cooldown (unit.log) | Monotonic edge tests, invalid and backward clock, compiled H30 uses injected elapsed time. |
| H07 | One local half-open trial | PASS | H30 A single trial in the compiled worker (enforcing-links.log) | Exclusive from grant at the real awaited reserve boundary. |
| H08 | Owned current trial success closes | PASS | current trial outcome success (enforcing-links.log) | Physical response and current owned completion. |
| H09 | Trial failure reopens | PASS | current trial outcome unavailable (enforcing-links.log) | Actual failure reopens. Neutral HTTP 403 preserves the amended lifecycle. |
| H10 | Stale observations and ABA | PASS | H10 rejects duplicate, forged, wrong-subject, cross-store and stale epoch observations (unit.log) | Primitive epoch tests plus live stale candidate result at the post-response fence. |
| H11 | Tenant cannot poison another tenant | PASS | OPEN is isolated across organizations in the same worker (enforcing-links.log) | Two tenant scopes on one worker. Revision suite separately tests malicious inputs and permissions. |
| H12 | Rotation starts fresh | PASS | revision rotation while primary trial owns actual response (enforcing-links.log) | Held response and worker config binding. Revision suite covers same-clock CAS, disable and delete. |
| H13 | Config/model isolation | PASS | OPEN is isolated across exact models on the same configuration (enforcing-links.log) | Separate compiled config-ID, model and organization probes. |
| H14 | Bounded cardinality and saturation | PASS | H14 bounds pending tickets and does not evict open or occupied tenant entries (unit.log) | Primitive plus default/max pressure and tenant churning in provider-health-final. |
| H15 | Restart loses local knowledge | PASS | 5.3d real process kill trial-before-reserve (real-2.log) | Separate OS workers and durable restart with fresh local state. |
| H16 | Advisory store/Redis/metrics failures | PASS | worker scrape and throwing sink preserve execution and rejection (enforcing-links.log) | Compiled sink fault and clock/capacity bypass. Breaker has no Redis port. Existing queue readiness remains separate. |
| H17 | Tenant ops access and redaction | PASS | enforces RBAC and tenant isolation on operations endpoints (api.log) | Existing operations API, bounded snapshot and redaction. Tenant health projection remains outside the approved API. |
| H18 | Bounded metric series | PASS | I20/I21 default composition and v1 lack observer; real scrape permits bounded labels only (passive.log) | Actual worker scrape. provider-metrics-final covers all 38 approved application series. |
| H19 | No candidate skipping | PASS | metered predecessor is preserved when immediate candidate is OPEN (enforcing-links.log) | Selected OPEN candidate stops before reserve. Third endpoint stays idle. |
| H20 | No expanded fallback or retry owner | PASS | permitted differential unavailable (enforcing-links.log) | HTTP 503 and unmetered 429, no extra fallback or physical retry. |
| H21 | Three physical ordinals survive takeover | PASS | C10-C: cross-generation attempt ceiling with 4th candidate (race.log) | Three physical ordinals. Fourth independently eligible candidate has zero POST. |
| H22 | Original deadline wins over OPEN | PASS | OPEN preserves prior guard deadline (enforcing-links.log) | Real task deadline and immutable pin precede health admission. |
| H23 | No unauthorized accounting at late transitions | PASS | H23 permitted attempt survives later OPEN at HTTP (enforcing-links.log) | Held at reserve, persisted intent, dispatch CAS and HTTP. Admitted original settles exactly once. |
| H24 | Trial ownership loss, old reply | PASS | 5.3d real HTTP candidate C10-B (real-2.log) | Real held candidate, live owner loss, post-response check and unchanged durable state. |
| H25 | Unresolved history dominates stale health | PASS | C1 deterministic recovery, two sweepers and repeated accounting (A1/A2/A4/A8/A9) (recovery.log) | Competing sweepers plus fresh replacement of an uncertain dispatch in the native kill matrix. |
| H26 | Default production activation inert | PASS | fresh enforcing instance, disabled v2, legacy and v1 ignore prior OPEN (enforcing-links.log) | Default host and existing pinned protocols. |
| H27 | Legacy compatibility | PASS | I20 legacy and pinned v1 do not consume an injected v2 recorder (passive.log) | Compiled unpinned and explicit v1 compatibility. |
| H28 | Trial local failures | PASS | admitted pre-send unwind reserve-refusal (enforcing-links.log) | Reserve refusal, cancellation, deadline and later pre-send failures leave existing cleanup authoritative. |
| H29 | MongoDB unavailable | PASS | dispatch safety ambiguous dispatch acknowledgement (wiring.log) | Injected storage exceptions and ambiguous acknowledgements in compiled paths. No physical database outage simulation claimed. |
| H30 | Terminal timing and visibility | PASS | H30 fetch-entry single trial in the compiled worker (enforcing-links.log) | Four independent boundary variants, including expired occupied and detached continuations. |
