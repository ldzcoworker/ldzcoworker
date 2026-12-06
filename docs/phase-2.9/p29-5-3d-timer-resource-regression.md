# Attempt timer verification

All fifteen historical timer regressions passed on the final normal build. The same accepted native R1 harness ran in twelve new OS processes. Each reached beforeExit naturally. The independent normal-build and short-reset runs used separate processes on the same rebuilt module. The 60,000 ms default was selected by omitting the timeout override.

| Identity | Result |
| --- | --- |
| T01 parsed success retires the physical deadline | PASS |
| T02 complete POST reset before headers retires its deadline | PASS |
| T03 native loopback refusal retains classification and retires deadline | PASS |
| T04 synchronous fetch throw has no transport entry | PASS |
| T05 pre-aborted external signal retires timer without invoking fetch | PASS |
| T06 external abort during header wait settles actual transport | PASS |
| T07 physical deadline fires before headers and preserves timeout classification | PASS |
| T08 header receipt clears timer while original body continuation is pending | PASS |
| T09 malformed response body retains parsing error and releases timer | PASS |
| T10 failed attempt releases deadline before real retry backoff | PASS |
| T11 repeated failures release each deadline before the next retry | PASS |
| T12 a failed concurrent attempt cannot clear a held sibling deadline | PASS |
| T13 supported observation bridge isolates throwing and rejecting settlement callbacks | PASS |
| T14 default deadline does not retain a native child after resets | PASS |
| T15 independent mixed batches retain no completed physical deadlines | PASS |

## Native results

| Schedule | Run | PID | Timeout ms | POSTs = entries = settlements | Resets | Retained timers | Natural idle ms |
| --- | --- | --- | --- | --- | --- | --- | --- |
| success | 1 | 19496 | 1800 | 12 | 0 | 0 | 0.987 |
| success | 2 | 23024 | 1800 | 12 | 0 | 0 | 0.959 |
| success | 3 | 21576 | 1800 | 12 | 0 | 0 | 0.736 |
| short | 1 | 10784 | 1800 | 12 | 6 | 0 | 0.819 |
| short | 2 | 16344 | 1800 | 12 | 6 | 0 | 2.280 |
| short | 3 | 7464 | 1800 | 12 | 6 | 0 | 2.914 |
| normal | 1 | 23680 | 1800 | 12 | 6 | 0 | 0.988 |
| normal | 2 | 23884 | 1800 | 12 | 6 | 0 | 1.170 |
| normal | 3 | 2412 | 1800 | 12 | 6 | 0 | 1.022 |
| default | 1 | 12172 | 60000 | 24 | 12 | 0 | 0.751 |
| default | 2 | 25128 | 60000 | 24 | 12 | 0 | 0.896 |
| default | 3 | 18492 | 60000 | 24 | 12 | 0 | 0.981 |

Logs retain adapter URI, digest, active resources and beforeExit measurement. T08 proves header-time cleanup while the body continues, T10/T11 cover backoff, T12 covers independent siblings. The observed natural exits give no production shutdown SLA.
