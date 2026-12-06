# PRV-03 final native crash matrix

All 13 canonical rows passed. controls.log and race.log are the independent original runs. controls-trace.log and race-trace.log repeat the schedules with IPC tracing. child-processes.ndjson joins job, ready, boundary, result and OS exit by PID and task. A single PID means the authoritative sweep handled that row without starting a replacement child.

| Case | Original → subsequent worker PIDs in traced run | Held boundary | Observed disposition |
| --- | --- | --- | --- |
| C6-A | 13028 → 17344 | Primary finalized | Replacement alone posts candidate. Two settled rows and two receipts. |
| C6-B | 2520 | Primary actual receipt, outcome missing | Blocked. One primary POST, zero candidate POSTs. |
| C7-A | 16376 → 15600 | Candidate proposed before reserve | Replacement reserves and sends candidate once. |
| C7-B | 8928 | Reservation exists before candidate intent | Orphan lease reconciles conservatively. Zero candidate POSTs. |
| C7-C | 24044 | Candidate intent before dispatch CAS | Intent holds recovery. Zero candidate POSTs. |
| C7-D | 25812 → 11640 | Dispatch CAS persisted before native fetch | Zero candidate POSTs. Conservative receipt and recovery hold. |
| C8 | 24020 → 9788 | Endpoint received complete candidate POST | One candidate POST. Held response, killed original, conservative recovery and no replay. |
| C9-A | 10072 | Parsed candidate response before accounting | Actual primary plus conservative candidate receipt. Candidate remains dispatched. |
| C9-B | 20388 | Candidate durable success before checkpoint | Actual receipts for both attempts. Zero authoritative checkpoints. Recovery holds. |
| C9-Control | 14212 → 17104 | Checkpoint active before original exit | Replacement adopts checkpoint and executes a later logical turn. POSTs 2/1/0. |
| C10-A | 9248 → 10960 | Generation takeover following metered primary | Replacement sends candidate as ordinal two in generation two. |
| C10-B | 21364 → 9536 | Live stale original releases held response | Replacement skips. Original fails post-response fence. POSTs 1/1/0. |
| C10-C | 1628 → 22976 | Eligible fourth provider across generations | Three ordered physical attempts and three actual receipts. Fourth candidate gets zero POSTs. |

C8 also passed an uninterrupted control. C9-A has two evidence levels. The native kill happened before candidate accounting. Deterministic post-accounting/pre-outcome recovery remains a separate accepted fault injection exercised by the actual without outcome case in wiring.log. C10-B intentionally keeps the original alive through the post-response fence. The crash harness directly invokes compiled RuntimeManager with standalone persistence and actual local HTTP. Remote exactly-once execution and BullMQ end-to-end delivery remain outside these process cases.
