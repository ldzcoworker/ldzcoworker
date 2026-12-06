# Distinct test identities

The machine-readable final-identities.json under 53d-final-evidence records the suite, full stable identity, command, environment, first result, final result and both evidence locations for each case. Matching used exact case names, per-suite totals and unique membership. The 902 R1 passes and 433 previously outside R1 were all executed again.

| Accepted group | Current passes |
| --- | --- |
| unit-rerun1 | 690 |
| api | 232 |
| controls | 8 |
| race | 6 |
| wiring | 44 |
| compat | 29 |
| v1 | 6 |
| smoke | 1 |
| revision | 13 |
| passive | 21 |
| new | 12 |
| durable | 4 |
| closure | 5 |
| enforcing-rerun5 | 45 |
| worker | 169 |
| compiled | 3 |
| recovery | 23 |
| e2e | 9 |
| R1 compiled adapter | 14 |
| R1 native child | 1 |

Historical PASS 1335, unresolved FAIL 0, SKIP 0, BLOCKED 0, NOT EXECUTED 0. New identities consist of one harness regression, five compiled worker integration cases and four native process cases. Cumulative accepted count 1345. Timer resource processes, repeated H30/C10/kill runs, crash tracing, six worker benchmark processes, three primitive benchmark processes and six exporter diagnostic processes add zero identities.

| New stable identity | First | Final | Log |
| --- | --- | --- | --- |
| 5.3d real HTTP candidate C10-B | PASS | PASS | real-2.log |
| 5.3d real process kill trial-after-dispatch | FAIL | PASS | real-2.log |
| 5.3d real process kill trial-after-post | FAIL | PASS | real-2.log |
| 5.3d real process kill trial-before-reserve | FAIL | PASS | real-2.log |
| QA-53D-01 terminal task fails before an unreachable body barrier | PASS | PASS | qa.log |
| H01 real concurrent completion order, first failure | PASS | PASS | enforcing-links.log |
| H01 real concurrent completion order, first success | PASS | PASS | enforcing-links.log |
| H23 permitted attempt survives later OPEN at HTTP | PASS | PASS | enforcing-links.log |
| H23 permitted attempt survives later OPEN at beginAttempt | PASS | PASS | enforcing-links.log |
| H23 permitted attempt survives later OPEN at markDispatched | PASS | PASS | enforcing-links.log |
