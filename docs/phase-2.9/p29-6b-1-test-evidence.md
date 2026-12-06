# Foundation verification and acceptance mapping

The accepted ledger contains 1,345 distinct historical test identities. D01–D50 are design acceptance rows. The two ledgers have separate purposes. test-identities.json lists historical and new executable test identities once each, with runs and disposition. The standalone source scan in inertness.test.py is a supplementary verification outside the repository test count.

| Foundation evidence | Partial association |
|---|---|
| Golden cursor, distinct tenant/root/parent/session/message/slot, immutable request, deterministic replay | D01, D02 and D42. No concurrent issuance, budget, winner adoption or child insertion. |
| Structural depth and retained void rows, per-parent and global cardinality | D04–D07. Pure bounded snapshot validation. Competing last-slot CAS is pending. |
| Request target/EmployeeVersion pin shape and key/content conflict | D33 and D42. Live snapshot selection and pin reuse after restart remain pending. |
| Distinct tenant in cursor plus actual HTTP field filtering | D08 in part. No cross-tenant delegation admission, target lookup or child read exists. |
| Rooted Task path and self-parent rejection | D41 in part. Live Employee self/ancestor denial requires trusted records. |
| Legacy Task raw BSON, round trip, indexes, typed DTO, absence of a production producer | Compatibility prerequisites for D38. No mixed-version delivery test. |

Remaining D03, D09–D32, D34–D37, D39–D40 and D43–D50 have no delegation execution claim. Every D01–D50 full acceptance remains pending, including those mapped to partial coverage. Existing worker/recovery tests exercise their ordinary protocol independently.

The isolated fixture ran a standalone mongod on 127.0.0.1:27964 and dedicated Redis on 127.0.0.1:16424. The harness recorded PID, command line, database path, standalone hello and effective database names before integration cleanup. Public HTTP tests used a disposable organization and manual draft. New tests cover raw BSON absence vs explicit malformed values, actual standalone index behavior, reserved-field spoofing and round trips. Repository harnesses may produce their own test database names on these same dedicated listeners. Raw test command/environment and exit status accompany each log.

## Iteration history

| Snapshot | Units | API integration | Worker integration | E2E | Static checks |
|---|---:|---:|---:|---:|---|
| First full run | 705 passed | 237 passed | 169 passed | 9 passed | Typecheck and build passed. Shared lint failed on the control-character regex. |
| Reviewed run | 706 passed | 238 passed | 169 passed | 9 passed | All seven workspaces passed each static gate. |
| Never-armed issuer counterexample | One new targeted case failed against the prior decoder | — | — | — | The fixture exhibited an impossible parent/child relationship. |

During the final unfiltered unit run, all 707 tests passed, including the never-armed issuer case. The extra test counts across snapshots reflect added coverage. bson-observations.json captures Extended JSON from the actual standalone collection, including legacy key absence before and after save, marked root ObjectId type, rejected markers and the live index list.

## Verified results

| Run | Historical passed | New passed |
|---|---:|---:|
| unit-seal | 690 | 17 |
| api-seal | 232 | 6 |
| worker-seal | 169 | 0 |
| e2e-seal | 9 | 0 |
| compiled-reviewed | 3 | 0 |
| recovery-reviewed | 23 | 0 |
| v1 | 6 | 0 |
| compat | 29 | 0 |
| durable | 4 | 0 |
| wiring | 44 | 0 |
| enforcing | 50 | 0 |

1,259 historical identities and 23 new cases passed. The cumulative accepted inventory is 1,368. All 86 unexecuted historical identities are individually recorded as deferred to 6h in test-identities.json. These groups account for them: controls (8), revision (13), passive (21), new (12), new native (4), race (6), R1 compiled adapter (14), closure (5), R1 native child (1), new harness (1), smoke (1). The source-surface unittest is supplemental and excluded from these totals.

The first lint run rejected a control-character regex. Unicode categories replaced it without a rule suppression. The later negative test against a never-armed parent failed on the prior decoder; it now passes on the final source. Its focused red run is separate from every unfiltered unit run. All initial and subsequent raw logs remain in the external checkpoint. Nonzero repository suite/static command records: lint.
