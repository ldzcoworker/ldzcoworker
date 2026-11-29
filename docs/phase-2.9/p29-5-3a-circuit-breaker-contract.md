# PRV-04 proposed circuit breaker contract

**Decision for review.** A worker may decline one otherwise authorized physical request to its exact selected target. Return a sanitized local PROVIDER_ADMISSION_OPEN disposition (also covers a busy trial), classified explicitly as terminal/non-retryable by the existing loop. Use existing fenced task-failure handling. No wait, alternate target, queue job, outcome row, new task status or accounting operation follows this veto. Legacy production remains inert. This trades availability on a locally unhealthy target for bounded load. It neither proves a request reached a remote server nor authorizes fallback.

## Identity and storage

| Candidate identity | Consequence |
|---|---|
| Provider type | A single tenant could deny everyone. Appropriate only for aggregate counts. |
| Org + type | Separates tenants but conflates different configs/models and rotations. |
| Org + config ID | Separates installations but retains old failures on rotation. |
| Org + config ID + revision | Correctly invalidates rotations but conflates models. |
| Org + config + model | Separates model-specific outages but still retains old credential failures. |

Use server-verified **org ID, provider type, config ID, opaque nonsecret config revision and exact pinned catalog model**. Caller-supplied identifiers, URL, ciphertext and key fingerprints cannot construct a subject. Rotation, endpoint change, disable/delete and model change invalidate membership in the old subject. Replacement config gets a new identity. Old observations can update only an extant matching incarnation. Purge superseded subjects lazily, with old in-flight tokens tombstoned until cleanup. Resolve the active config before health admission every time for v2. A revision must change on every relevant config write, including same-millisecond concurrent writes. updatedAt alone, ordinary Mongoose __v and the internal credential-cache fingerprint do not establish that guarantee. Approve a nonsecret revision and writer coverage before enforcement; defer if that needs a schema decision. Never infer availability of other models, configs or tenants from an aggregate.

| Storage | Coordination, lifecycle and cost | Failure behavior |
|---|---|---|
| **Bounded process-local Map, recommended** | Synchronous get/transition before any await serializes one worker's half-open slot. Constant-time hot path, quotas per tenant and process. Restart clears observations. | Another worker may call the same target while this worker is OPEN. No Redis/Mongo requirement or distributed consistency claim. |
| Shared Redis advisory state | Single-key script with epoch/token, server time, expiring lease, atomic compare-and-transition and bounded key TTL. Needs quotas, authenticated tenant namespace and extra network round trips. | Outage, partitions and failover can lose observations or grant overlapping trials. An approved degraded policy would be needed. This coordination is unnecessary for local acceptance. |
| MongoDB document per subject | Single-document atomic trial acquisition is possible on standalone, with conditional epoch writes and TTL cleanup. Cluster-wide observation writes add latency, contention and cleanup load. | Health would compete with task accounting during storage stress. No justification for durable outage history in admission. |

## Interface and transition rules

Proposed pure functions take explicit time and prior state. The store calls them synchronously. Inputs are a verified subject, a monotonic instant, a bounded health class, and an opaque ticket. Outputs are admit(ticket), local stop(reason), or ignore-stale. Suggested port methods are admit(subject, now), observe(ticket, classification, now), abandon(ticket, reason, now), finish(ticket) and snapshot(org, now). Record only one accepted observation per started invocation. Tokens belong to one worker boot, key incarnation, epoch and operation; consume once. Use a per-invocation closure with a consumed bit, bounded by worker concurrency. Do not retain an ever-growing set of completed request IDs.

| Starting condition | Event | Atomic transition |
|---|---|---|
| Absent/CLOSED | Eligible physical admission | Admit a ticket; absent has unknown health and zero consecutive failures. |
| CLOSED | Current-epoch confirmed success / counted failure / neutral | Reset to zero / saturating increment / leave count unchanged. At threshold enter OPEN, increment epoch and set openUntil. |
| OPEN before openUntil | Admission or old observation | Reject admission. Ignore stale observations, including prior successes. Rejection never counts as another failure. |
| OPEN at or after openUntil | First eligible admission with slot available | In the same critical section enter HALF_OPEN, advance epoch and issue exactly one trial token. No background wakeup. |
| HALF_OPEN | Another request | Reject locally; no ordinal or queued retry. |
| HALF_OPEN | Current owned trial succeeds / counted failure | Close and reset / reopen for full cooldown. Advance epoch in either case. |
| HALF_OPEN | Pre-send validation, reservation failure or cancellation | Abandon unused ticket. Reopen with eligibility at now; a subsequent legitimate request may compete. |
| HALF_OPEN | Neutral response, crash uncertainty, expiry, post-send cancellation or lost ownership | No close or failure credit. In surviving worker reopen for cooldown. Discard late results. Worker death clears the process store. |

Use injectable monotonic time for deadlines internal to the breaker and a separate wall clock for display. Preserve the task's durable wall-clock deadline. Evaluate expiry before applying observations, using the same greater-than-or-equal boundary as admission. Serialize current-epoch observations in local completion order. Example: a success before threshold crossing resets the streak; a success arriving after opening belongs to the old epoch and cannot close it. An expired trial's live local invocation keeps its per-key slot until transport finalization, even if its result no longer counts. Release it in finally. This bounds simultaneous local trials; remote completion after disconnect or process death is unknowable. The token is never an execution lease.

| Proposed parameter | Default and validation | Reason |
|---|---|---|
| Consecutive counted failures | 3, integer 2–10 | Tolerates an isolated failure, avoids long sustained sequences. |
| Cooldown | 30 s, 1–300 s | Bounded pause with traffic-driven reevaluation. |
| Trial window | 30 s, 1–120 s | Limits how long a silent trial can affect health. It never extends the provider/task deadline. |
| Concurrent trial tickets | 1, fixed per subject/process | Clear deterministic ownership and bounded probe cost. |
| Idle retention | 15 min, 2–60 min, longer than cooldown + trial combined | Retains recent useful evidence; old views become unknown. |
| Capacity | 1,024 subjects/process (64–4,096), 64/org (4–256, at most process cap) | Bounds memory and one tenant's footprint. |

Reject invalid configuration before enabling the optional port. Proposed values require approval. Evict expired idle entries, then least-recently-used quiescent CLOSED entries subject to tenant quotas. Keep OPEN until cooldown ends, protect live slots, and evict eligible idle OPEN entries only after retention. At saturation bypass health for an otherwise eligible **new** subject, increment a bounded capacity counter and allocate nothing. A missing/unavailable optional advisory store similarly bypasses health only. Never bypass durable eligibility, ownership or budget. Update existing entries without allocating. Use boot-unique, never-reused incarnation tokens to prevent eviction/reinsertion ABA.

## Where the veto applies

| Window | Required behavior |
|---|---|
| A. OPEN primary before first attempt | Run existing admission prerequisites, veto before reserve. Zero POSTs, reservations, intents or consumed ordinals. No fallback. |
| B. OPEN immediate candidate | Preserve the predecessor receipt/outcome. Stop on the selected candidate. No later candidate or replacement model. |
| C. Opens between selection and reservation | Evaluate once after selection and final ordinary preflight, synchronously immediately before invoking reserve. Opening before that decision vetoes. Opening after it has no retroactive effect. |
| D. Opens after reservation before intent | Existing admitted pipeline continues subject to ordinary guards. Breaker never releases the lease. Unsubmitted vs ambiguous writes keep their current distinct handling. |
| E. Opens after intent or dispatch CAS | No late health veto. Preserve writer fences, ambiguous dispatch handling, conservative settlement and recovery. |
| F. In-flight HTTP | Opening never aborts the request. Existing cancellation/deadline/fence rules apply. Only an owned, matching nonexpired ticket may affect health. |
| G. Reconstructed frontier | Recovery inspector decides from durable history. Unresolved or expired stays blocked. An eligible replacement applies its own local admission after reconstruction, with original deadline, budget, ordinals, pin and session. |
| H. Trial loses ownership | Leave authoritative state to fenced execution/recovery. Discard success or failure for health and retire token. No fresh call on behalf of the lost generation. |

Admission runs outside the retried transport classifier and outside adapter catches but inside the single physical-iteration callback. For durable code, do not insert it into the repeated preflight closure. Pass local stop through storage wrappers without reclassifying as storage/HTTP failure. Invoke the explicit non-retryable mapping even if an error happens to carry an HTTP-looking status. Preserve cancellation, unsafe side effects, unresolved history, ceiling, and deadline precedence; recheck existing immediate preconditions before reserve. For a valid trial, normal ownership, cancellation, deadline, reservation, intent, dispatch CAS, transport, settlement, outcome and checkpoint rules still apply. Stage a sanitized observation at invoke; publish after authoritative post-response ownership checks, discarding it on lost ownership or indeterminate provenance. No health feedback may throw into task completion. Purely local failures never manufacture a response. No trial calls testConnection.

## Operations

Return scoped records with allowlisted provider type, opaque config ID, validated model ID, state, saturating failure count, last confirmed success/failure wall times, observed-at, projected open-until, sanitized reason, instance scope and freshness. Null timestamps mean no evidence. Never observed is unknown; recent success with zero streak is healthy; nonzero subthreshold streak is degraded; OPEN and HALF_OPEN report the actual admission state. Mark stale after a proposed 2 min of no observations, independently of state; missing or evicted records are unknown. Tenant credential/configuration errors are separately typed diagnostics, not service outages. Wall-time projection is display only.

Reuse authenticated owner/admin organization operations patterns. The API cannot read another process's Map. First expose bounded worker metrics only; a tenant snapshot API needs a separately approved, ephemeral read-only projection with source instance, timestamp, expiry and tenant filtering at collection and read. Missing workers report unknown. Do not aggregate multiple workers into an authoritative cluster state. Limit reads to 64 authorized records per page; verify tenant membership before lookup, redact endpoints, secrets, fingerprints, prompts and raw messages. No user-facing UI or readiness changes.

Use fixed-enum counters provider_breaker_transitions_total(provider,from,to), provider_admission_rejections_total(provider,reason), provider_health_observations_total(provider,class), provider_half_open_trials_total(provider,outcome). Map unknown enum values to other. Never label with org, config, revision, model, worker ID, URL or free text. Telemetry failures drop observations and cannot abort execution. Preserve API/worker liveness under provider outage.
