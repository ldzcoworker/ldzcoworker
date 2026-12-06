# Test identities and coverage

| New cases | Requirements and assertions |
|---|---|
| Unit “attributes ordinary cooldown and time-eligible trial capacity refusal” | A1/A5/A11. Checks exact decision, reason and diagnostic metadata. |
| Two unit “attributes occupied trial across expiry, clock failure and capacity” cases | A2–A4/A6/A7/A10/A11. Pending and started tickets under maxTickets=1, expiry, backward/invalid time, foreign and retired callbacks. |
| Unit “attributes from one clock sample without consulting a snapshot” | A12. Counts samples and makes any snapshot read fail. |
| Compiled “identical OPEN snapshots report the original synchronous rejection branch” | A8/A9/A13. Abandoned and occupied subjects retain identical snapshots but distinct causes. |
| Seven compiled “held pre-fetch continuation terminates after outer …” | B1/B3/B4/B12/B14/B15. USER_REQUESTED, WORKER_SHUTDOWN, DEADLINE_EXCEEDED, OWNERSHIP_LOST, PROVIDER_TIMEOUT, TOOL_TIMEOUT and SYSTEM. Count native calls, callbacks and independent POSTs. Verify terminal mapping and actual termination. |
| Compiled “effective signal is checked after request serialization” | B2. A serialization callback aborts with a specific Error, preserved as cause. Zero calls or observations. |
| Compiled “expired effective timeout preserves normalized error and skips transport” | B5. Real expired timeout signal and default AbortError, both using the actual combined signal. |
| Two compiled “non-aborted HTTP … retains physical transport and evidence” | B6/B7/B13/B15. Real 200 and 503 responses; one native call, one POST and exact callbacks. |
| Four “pre-send cancellation preserves durable behavior in …” | Real legacy, v1, disabled-v2 and passive-v2 compositions; status, receipt, row, usage, lease, checkpoint and endpoint assertions. |
| Existing compiled R1, wiring and passive tests | B8 synchronous throw, B9 native asynchronous refusal, B10 cancellation after entry, B11 held body processing and stale finalization, B14 existing fallback proof. |

Complete unit suite 688 (684 historical + four new). Historical native suites: 5 R1 compiled, one primitive smoke, 13 revision, 21 passive, 29 compatibility, 44 wiring and six pinned v1 recovery. Total 803 historical. Twelve new compiled and four new worker integration cases bring the distinct executed count to 823. Cumulative inventory is 1,273. Replays, baseline diagnostic probes, compatibility comparisons and stability repetitions do not increase that count.

Raw runner JSON records commands, working directory, isolated scopes and exit status. Identity inventory and logs are in the external checkpoint. First service readiness check preceded MongoDB listen; the same owned PID was verified on the designated port before tests. The durable fixture was rerun with explicit expected-state assertions. Full-worker enforcing acceptance and full cumulative regression remain deferred.
