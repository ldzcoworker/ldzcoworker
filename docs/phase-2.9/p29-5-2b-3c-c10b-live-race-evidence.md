# C10-B live delayed HTTP response evidence

Timestamps below are UTC. Each row represents a fresh database, pinned execution and worker. The parent-owned endpoint holds the complete second POST. Worker B receives skipped while the operator hold is active. Both owner liveness observations precede HTTP release.

| Run | Task | Worker PID | Lease expiry | Ownerless/live observation | HTTP release | Parsed response | First negative fence | Exit code |
|---|---|---:|---|---|---|---|---|---:|
| 1 | 6b0aea430ef9c42e8076729a | 13888 | 2026-11-28T14:50:48.516Z | 2026-11-28T14:50:48.620Z | 2026-11-28T14:50:50.131Z | 2026-11-28T14:50:50.133Z | 2026-11-28T14:50:50.136Z | 0 |
| 2 | 6b0aea4ceeefe209210ae089 | 18704 | 2026-11-28T14:50:57.456Z | 2026-11-28T14:50:57.554Z | 2026-11-28T14:50:59.044Z | 2026-11-28T14:50:59.045Z | 2026-11-28T14:50:59.048Z | 0 |
| 3 | 6b0aea563209d07ecfb541c4 | 11568 | 2026-11-28T14:51:07.101Z | 2026-11-28T14:51:07.197Z | 2026-11-28T14:51:08.606Z | 2026-11-28T14:51:08.609Z | 2026-11-28T14:51:08.611Z | 0 |

All three original generations retained exactly two attempt rows. Ordinal 1 had a settled retryable outcome and actual accounting. Ordinal 2 remained dispatched with its original lease identity, a single conservative receipt and no durable provider outcome. No third POST occurred. The captured adapter response had valid usage and an unaborted signal. The first negative ownership probe prevented entry to settlement. Snapshot equality covers receipts, budget version and totals, attempts, task status/error/result, session and checkpoints.

The checkpoint includes r3-1.log through r3-3.log and the final native matrix runs. Each R3 record contains timestamps, compiled module URLs, owner and PID, original deadline, pin, logical turn, heartbeat snapshots, observed cancel polls, recovery results, HTTP closure, adapter return, fence stack, replacement status, and before/held/after documents.
