# Worker passive metrics

createWorkerPassiveRecorder connects a process-local recorder to the existing prom-client registry. Registration is lazy. The metrics use the existing worker scrape endpoint.

| Counter | Allowed labels | Maximum label combinations |
|---|---|---:|
| ai_coworker_provider_health_observations_total | provider ∈ {qwen, openai, openai-compatible, deepseek}; kind ∈ {success, service_failure, configuration, local} | 16 |
| ai_coworker_provider_health_discarded_total | reason ∈ {binding, capacity, expired, clock, unknown, control, ownership, telemetry} | 8 |

Only allowed values can increment these counters. Unknown evidence goes to discard. Identifiers, models, revisions, URLs, credentials, error text and payloads are excluded. P13 exercises invalid labels. I21 scrapes the actual worker endpoint.

An observation counts an attributable owned outcome. A physical request may produce zero observations. Discards include unavailable tracking, so these counters cannot reconstruct request totals. Counters restart with the process. Aggregate rates across workers by provider and kind or by reason, handling worker counter resets. Readiness, liveness, API surface and storage are unchanged.
