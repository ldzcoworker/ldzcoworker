# P29-3g.6 — Bounded Performance Benchmarks

**These are local microbenchmarks, not capacity guarantees.** No repository SLO exists for these
operations, so results are reported without pass/fail thresholds.

## Environment

| Item | Value |
|---|---|
| Node.js | v26.12.1 |
| MongoDB | 8.0.3 (local standalone) |
| Redis | local (BullMQ used only by the crash suites, not by these loops) |
| CPU | Intel Core i5-8250U @ 1.60 GHz × 8 logical |
| RAM | 15.9 GB |
| OS | Windows 11 (win32) |
| Dataset | 30–50 tasks per profile, 1 budget/checkpoint document per task |
| Warmup | 10 iterations before each measured loop |

Harnesses: `apps/worker/src/__integration__/p29-3g-6-lease-and-bench.integration.test.ts` (budget CAS),
`apps/api/src/__integration__/p29-3g-6-benchmark.integration.test.ts` (claim, checkpoint, recovery).
Reproduce with `pnpm --filter <pkg> test:integration -- p29-3g-6`.

## Results

| Operation | Samples | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) |
|---|---|---|---|---|---|
| Budget reservation CAS (acquire lease) | 100 | 2.20 | 3.37 | 3.81 | 2.32 |
| Budget settlement CAS | 100 | 3.13 | 4.79 | 6.77 | 3.37 |
| Task claim (atomic claim) | 30 | 1.89 | 4.78 | 8.42 | 2.35 |
| Checkpoint commit + activation (two writes) | 30 | 4.70 | 7.20 | 11.85 | 4.96 |

| Contention / sweep | Workload | Throughput | Outcome |
|---|---|---|---|
| Concurrent claims | 20 tasks × 2 claimants (40 claims) | 1558 claims/s | exactly 20 winners, 20 `null` (no duplicate ownership), 25.7 ms total |
| Recovery sweep | 50 stuck running tasks, batch 50 | 71.3 tasks/s | 700.9 ms; 50 failed; 0 errors |

## Observations (no thresholds)

* Single-document CAS operations are in the low single-digit milliseconds on this laptop-class host;
  checkpoint commit costs roughly 2× a claim because it performs a document write plus an activation CAS.
* Contention is resolved by the claim CAS: two claimants never both win, independent of latency.
* One recovery sweep of 50 tasks takes ~0.7 s; a batch of 100 (default) should be expected to take
  roughly twice as long on the same host. The sweep duration grows with per-task receipt/budget reads.
* p99 values rest on 30–100 samples and are indicative only.

## Not measured / limitations

* No Redis/BullMQ throughput benchmark (queue behaviour is exercised functionally, not measured).
* No memory profiling of long-running worker processes.
* No multi-worker, multi-node or SSD-vs-network-storage comparison; results are one laptop, standalone
  MongoDB, idle host.
* Recovery sweep includes the existing per-task receipt and budget queries; a deployment with a remote
  database will be slower.
