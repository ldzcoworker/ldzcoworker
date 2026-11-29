# C10-B exit diagnosis

The later Qwen report attributes an early exit to a three-second lease and transport timeout. The inherited case reproduced with a different ordering. The diagnostic loader read the two archived test modules into their original module URLs and recorded snapshots, child completion and parent cleanup. All production operations used the installed dist modules. The raw original-race.log and original-result.log preserve the observations.

| UTC on 2026-11-28 | Reproduction observation |
|---|---|
| 14:49:38 | Candidate POST held, Task running, owner worker-57b9581e. |
| 14:49:41 | After expiry, the compiled API sweep left a failed, ownerless Task. The child had neither an exit code nor a termination signal. |
| 14:49:41 | Parent released HTTP success. Runtime returned failed with EXECUTION_FENCE_LOST. Child cleanup completed and it exited with code 0. |
| 14:49:43 | Parent sampled the already-exited child and called stop. |

**Exit category F, legitimate ownership fencing.** The inherited diagnostic sampled workerAliveBefore after awaiting stop, and compared an unset owner to literal null. Both fields could print false on a successful race. This is a fixture reporting defect. The captured reproduction provides no evidence of an early transport timeout. Historical runs without a timestamped trace cannot be reconstructed.

The native child starts the real WorkerRegistry and the existing runtime claims generation 1. The 3,000 ms test reservation uses the normal budget CAS. A valid lease protects the Task during the first sweep. The harness uses the existing recovery timeout option of 1 ms, with natural wall-clock expiry and recorded heartbeat observations. The registered worker normally beats every 5 seconds. The late sweep evaluates both worker liveness and the exact lease, removes ownership with the ordinary Task predicate, and reconciles the expired candidate lease conservatively. The original Task deadline remains later than the sweep. Native direct execution does not run the BullMQ job heartbeat/renewal layer.

The corrected test records cancellation polls and observes the real adapter's AbortSignal. It confirms a live PID after ownership loss and again after replacement admission. Releasing the response returns real parsed usage from the adapter. In the compiled durable-provider-turn module, the first ownership check after invoke calls AgentLoop.checkOwner, then AgentRuntimeManager.ownsExecution and the actual database fence. It returns false before input.settle. Accounting finalization, provider outcome finalization and checkpoint advancement on that continuation were never reached. The final durable snapshot equals the snapshot taken after recovery. The local failed execution result leaves the Task's recovery failure intact.

The original TTL, deadline, AbortSignal and ownership checks sufficed. No alternative response-delivery barrier or production change was needed.
