# Full regression on the accepted timer-remediated baseline

Unit 690 (shared 95, runtime 343, worker 45, web 49, API 158). API integration 232, worker integration 169, Chromium E2E 9. The remaining 235 historical identities are compiled/native suites, including all fifteen timer cases. Every historical identity passed. Typecheck, lint and normal pnpm build each completed all seven workspaces.

All three security-channel integration identities passed on the first current run. They cover cross-process delivery, duplicate publication and malformed events. The historical timing symptom did not reproduce. Its original cause remains unverified. Chromium logged ECONNRESET on Vite proxy teardown and all nine scenarios passed.

Each named .log has a matching JSON command and timestamp record. The native fixtures create and verify their own disposable suffixed databases. Dedicated loopback standalone MongoDB 8.0.3 and Redis 5.0.14.1 ran on 27963 and 16423. services.json, pids.txt and shutdown.log record process identities, command lines and listener closure. All HTTP traffic used fixture endpoints. No deployment was exercised.

| Run | First result | Final result and explanation |
| --- | --- | --- |
| enforcing / h30-1..3 | H30-B failed the new timer-allocation assertion | enforcing-final, h30-4..6 and enforcing-links passed. Adapter allocates then clears one deadline on pre-abort. Referenced timers, fetches and POSTs all zero. |
| enforcedrace / real-1 | Three new process-kill checks expected an empty receipt array | The uninitialized optional BSON field is absent before settlement. real-2..4 passed all four new identities. enforcedrace-final passed historical and new cases together. Receipt linkage and conservative accounting checked after recovery. |
| provider-metrics-1-1 | Worker configuration rejected missing synthetic test settings | Existing worker env bootstrap loaded. Six final processes verified both exporter modes. |
| Historical security channel | 3/3 passed | No timeout changes or retries. |
| Deadline differential | Completed with matching terminal projections | The hardened barrier records early task termination or watchdog expiration. No increase to the runtime deadline. |

Additional observations include the existing Mongoose duplicate-index warnings and BullMQ Redis version recommendation. The first reconciliation attempt preceded completion of changed.json. Repeating the read-only verifier after all emit records arrived confirmed 44/44. Full historical and new case mapping is in the identity reconciliation.
