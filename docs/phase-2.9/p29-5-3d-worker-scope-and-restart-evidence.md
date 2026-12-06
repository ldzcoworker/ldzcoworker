# Native kills, worker scope and restart

Each original worker first opened the exact primary subject using independent, genuinely eligible candidate HTTP 503 priming tasks. The child reported the grant and persisted state. The parent checked original PID death and started a fresh enforcing process. The endpoint counted complete POSTs independently. Repeated sweeps preserved the final snapshot.

| Run | Kill boundary | Original PID | Replacement PID | Original POST | Replacement POST | Replacement result | Final generation | Receipt |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| real-2 | trial-before-reserve | 21216 | 22992 | 0 | 1 | completed | 2 | actual |
| real-2 | trial-after-dispatch | 18628 | 23028 | 0 | 0 | skipped | 1 | conservative |
| real-2 | trial-after-post | 26136 | 9932 | 1 | 0 | skipped | 1 | conservative |
| real-3 | trial-before-reserve | 26116 | 13328 | 0 | 1 | completed | 2 | actual |
| real-3 | trial-after-dispatch | 14636 | 22736 | 0 | 0 | skipped | 1 | conservative |
| real-3 | trial-after-post | 2380 | 22004 | 1 | 0 | skipped | 1 | conservative |
| real-4 | trial-before-reserve | 23632 | 26528 | 0 | 1 | completed | 2 | actual |
| real-4 | trial-after-dispatch | 11088 | 20152 | 0 | 0 | skipped | 1 | conservative |
| real-4 | trial-after-post | 16532 | 26092 | 1 | 0 | skipped | 1 | conservative |

At pre-reservation there was no lease, attempt or receipt. A separate worker skipped the same owned task. Another legitimate task with the exact subject succeeded on an independent breaker. Its POST was counted separately. After original death, a fresh owner in generation two safely ran the target once. At persisted dispatch and after POST, the early sweep deferred to the lease. After expiry it held the task with DISPATCHED_CONSERVATIVE. Replacements sent no POSTs and offered no fabricated success. Before and after send have the same conservative durable disposition despite different physical counts.

INDEPENDENT_PROCESS and TRIAL_KILL in real-2..4.log contain worker IDs, IPC times, exact original/held/recovered/final state and actual module paths. Admission is process-local. Independent workers can both admit a subject on separate tasks. Durable ownership still constrains work on the same task. Killing a client leaves the remote operation’s ultimate outcome uncertain.
