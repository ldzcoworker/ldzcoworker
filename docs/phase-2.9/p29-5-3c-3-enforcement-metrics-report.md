# Audit of admission rejection attribution

The protected R1 implementation routes three branches through the same reject() (circuit-breaker.ts:65,175,183,185). An occupied trial, an ordinary OPEN cooldown and an OPEN subject unable to claim a trial under capacity pressure share the public terminal reason PROVIDER_ADMISSION_OPEN. snapshot (line 288 onward) exposes health state and openUntil. sizes exposes instance totals.

The checkpoint probe used two subjects in the same compiled breaker. Both crossed threshold with three typed 503 observations at time 0. Both claimed a trial at 30,000. At 60,000 both tickets expired; only B was definitively abandoned. A still occupied a slot. Both snapshots had identical OPEN state, three failures, lastFailure 0 and openUntil 90,000. Both admission decisions were identical. The instance had two entries and one ticket. At 90,000 A still rejected and B admitted, confirming the distinction.

The prospective worker receives insufficient information in an individual admission decision to emit the two required rejection causes. Re-reading snapshots adds a clock sample and still gives the same values in this schedule. A map reconstructing outstanding ticket ownership per subject would duplicate primitive-owned state. Guessing from cooldown time can mislabel occupied rejections.

Requested review under section 25: expose a bounded diagnostic cause on the original synchronous REJECT_OPEN result while retaining its terminal mapping, or authorize one aggregated rejection category. The former changes the protected R1 artifact; the latter changes the requested metric contract. No counters or scrape claims were added.


## Post-R2 enforcing metric and scrape, 3 December 2026

The worker lazily registers one counter in its existing Prometheus registry, `ai_coworker_provider_admission_events_total`. Its only label is `event`. The fixed vocabulary has 14 values. Admission emits allowed, bypass, trial_granted or one of the three R2 rejection causes. Transport and retirement emit trial_started, trial_abandoned or trial_finalized. Attributable outcomes are success, service_failure, configuration, local or discarded. The metric has at most 14 series per registry. Exporter and process labels applied outside this registry are outside that bound.

Cooldown, occupied and unavailable trial capacity use the original synchronous decision. Bypass carries no success attribution. Retiring a stale ticket emits no accepted health event. H30 recorded occupied directly through its test sink. The following final scrape sampled real worker HTTP endpoints during cooldown and capacity tests. It shows only the series exercised in those registries.

```text
ai_coworker_provider_admission_events_total{event="allowed"} 8
ai_coworker_provider_admission_events_total{event="service_failure"} 6
ai_coworker_provider_admission_events_total{event="OPEN_COOLDOWN"} 1
ai_coworker_provider_admission_events_total{event="success"} 3
ai_coworker_provider_admission_events_total{event="TRIAL_CAPACITY_UNAVAILABLE"} 1
ai_coworker_provider_admission_events_total{event="trial_granted"} 1
ai_coworker_provider_admission_events_total{event="trial_started"} 1
ai_coworker_provider_admission_events_total{event="trial_finalized"} 1
```

The throwing-sink case records to the registry and then throws on every event. Three actual failed POSTs still open the subject and its next task still fails before reservation. The unit test also exercised an asynchronous sink rejection. The passive counters retain their previous labels and meaning.
