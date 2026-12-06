# Prometheus metrics and overhead

Each real worker HTTP scrape exhibited 14 admission event series, 16 passive provider/outcome series and 8 passive discard series. The admission family carries only event. Passive labels are provider/kind or reason. The test compared every returned label against the finite contract and searched the full scrape for its synthetic private identifiers. Registry process metrics are separate. The three full response bodies are preserved as .prom files. Disabled exporter processes returned port zero.

The decision probe drove actual compiled admission objects to OPEN_COOLDOWN, TRIAL_OCCUPIED and TRIAL_CAPACITY_UNAVAILABLE. Each thrown error retained PROVIDER_ADMISSION_OPEN. An expired started trial produced trial_finalized and discarded once, including after duplicate completion. Synchronous and rejected async sinks were exercised. Worker rejection and passive differential suites cover the runtime result and persisted state.

| Exporter | Sink | Batch means | p50 ns | p95 ns | p99 ns | Max ns |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | noop | 300 | 31.000 | 39.000 | 132.000 | 173.000 |
| 1 | record | 300 | 259.000 | 364.000 | 640.000 | 758.000 |
| 0 | noop | 300 | 31.000 | 62.000 | 130.000 | 252.000 |
| 0 | record | 300 | 259.000 | 473.000 | 513.000 | 693.000 |

Each batch contains 100 emissions after 20 warm-up batches. Recording occurs when a sink is composed even with the HTTP exporter disabled. Three enabled processes issued 2 warm-ups and 30 measured scrapes each.

| Scrapes | p50 ms | p95 ms | p99 ms | Max ms | Min bytes | Max bytes |
| --- | --- | --- | --- | --- | --- | --- |
| 90 | 2.655 | 5.906 | 6.122 | 6.122 | 19066 | 19831 |

The initial standalone metrics diagnostic exited during configuration validation before opening a listener. The final diagnostic loads the established worker test environment and enforces loopback isolation. All six final enabled/disabled runs passed. See provider-metrics-1-1.log and provider-metrics-final-*.
