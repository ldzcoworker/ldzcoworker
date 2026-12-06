# Real HTTP candidate priming and stale-worker C10-B

The original synthetic priming control passed three separate processes. The additional real schedules executed three legitimate pinned tasks per process, each with an actual predecessor metered 429 and a candidate 503. All six priming POSTs and their receipts belong to those separate tasks. The opened candidate’s organization, provider, configuration ID, revision and model exactly matched the measured trial. The monotonic clock advanced only after the priming acknowledgement.

| Run | Original PID | Replacement PID | Target POSTs | Replacement fetch | Referenced timers |
| --- | --- | --- | --- | --- | --- |
| c10-1 | 6524 | 23244 | 1 / 1 / 0 | 0 | 0 |
| c10-2 | 14384 | 16456 | 1 / 1 / 0 | 0 | 0 |
| c10-3 | 5516 | 21508 | 1 / 1 / 0 | 0 | 0 |
| real-2 | 8972 | 2340 | 1 / 1 / 0 | 0 | 0 |
| real-3 | 14752 | 20904 | 1 / 1 / 0 | 0 | 0 |
| real-4 | 11020 | 22700 | 1 / 1 / 0 | 0 | 0 |

The endpoint held the complete candidate POST. Recovery cleared original ownership while that PID remained alive, reconciled a conservative candidate receipt and blocked replay. A fresh replacement skipped. Only after that exit did the server release its successful response. The original parsed it, failed its post-response ownership check, finalized the trial and discarded the health result. The local OPEN snapshot had zero tickets and no new success. Both target deadlines had retired. Equality of before-release and after-release BSON snapshots includes ledger, task, budget, receipts, session and checkpoints. All three stages also matched the disabled control after accepted relationship-preserving normalization. See REAL_HTTP_PRIMING and R3 in real-2..4.log, race.log and c10-final.json.
