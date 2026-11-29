# PRV-04 acceptance and fault plan

All IDs below are proposed tests. U means fake monotonic/wall clocks and pure deterministic transitions. N means Node loading normal worker/runtime dist, dedicated standalone MongoDB and Redis, controlled local HTTP endpoints, recorded module paths and independently counted POSTs. A means authenticated API integration. Use explicit barriers, promise latches, generation CAS and child IPC acknowledgements. Use a timeout only as a watchdog.

| ID | Invariant and failure disposition | Deterministic check | Integration/process evidence |
|---|---|---|---|
| H01 | Threshold under concurrent completions | U serialize N−1, N and N+1; exactly one opening transition | N release concurrent responses in both orders, compare transitions |
| H02 | Success resets current streak | U fail/success/fail, count one | N parsed success after failures |
| H03 | Health classification independent of fallback | U table-drive every classification row including storage errors with status | N metered/unmetered 429, 503, timeout, malformed body, 401 |
| H04 | OPEN veto terminal for this execution | U explicit retry decision; no timer or retry-after | N same task ends with sanitized error, no requeue |
| H05 | No phantom request or ordinal | U spy reserve/begin/invoke all zero | N compare before/after budget, rows, POST count |
| H06 | Cooldown uses monotonic clock | U just before/exactly at/after, wall time jumps both ways | N change injected clock, unchanged durable task deadline |
| H07 | One local half-open trial | U two synchronous admits, exactly one ticket | N concurrent tasks held at admission barrier |
| H08 | Owned current trial success closes | U success once then duplicate | N release real response and inspect transitions/receipt |
| H09 | Trial failure reopens | U full new cooldown, neutral vs counted vs unused | N fail actual trial, subsequent legitimate request vetoed |
| H10 | Stale observations and ABA | U late success after reopening, expiry, eviction, revision change | N return old response after new epoch, no close |
| H11 | Tenant cannot poison another tenant | U equal provider/model with different trusted org | N fail tenant A, tenant B still posts; A cannot supply B's key |
| H12 | Rotation starts fresh | U same ID, new revision, old ticket ignored | N rapid same-millisecond rotations, fresh credential at new endpoint; disable/delete during resolution refuses new admission |
| H13 | Config/model isolation | U same config, different models; two config IDs | N verify exact ModelProfile, deny missing/ambiguous config, no substitution |
| H14 | Bounded cardinality and saturation | U many keys from one tenant, idle TTL, pinned active slots, eviction/recreation | N flood validated subjects; inspect process size, capacity drops and unaffected second tenant |
| H15 | Restart loses local knowledge | U new boot ignores old token, starts unknown | N kill after trial admission and after dispatch; replacement reconstructs from Mongo |
| H16 | Advisory store/Redis/metrics failures | U injected store error bypasses health only; sink throws silently | N independent worker stores diverge; unavailable Redis adds no breaker dependency, existing queue/recovery failures still surface |
| H17 | Tenant ops access and redaction | U serialize allowlist against URL, secrets, key derivatives, body and arbitrary reasons | A owner/admin allowed only in own tenant; wrong org/member/anonymous denied; missing data unknown |
| H18 | Bounded metric series | U arbitrary model/reason collapsed to fixed enums | N compare exported label sets under many tenants/models; readiness unchanged |
| H19 | No candidate skipping | U selected candidate OPEN implies stop | N three-provider chain, eligible predecessor, OPEN first fallback, zero later POSTs |
| H20 | No expanded fallback or retry owner | U reject ambiguous 503/timeout/local veto | N assert adapter maxRetries zero, queue attempts one, actual POST counts |
| H21 | Three physical ordinals survive takeover | U frontier with three prior ordinals stops | N C10-C equivalent, fourth config present, zero fourth reserve/intent/dispatch/POST |
| H22 | Original deadline wins over OPEN | U expired + OPEN selects deadline disposition | N replacement keeps original deadline and pin |
| H23 | No unauthorized accounting at late transitions | U OPEN after admission never releases existing reservation | N force open after reserve/before intent, after intent, after CAS and during HTTP; compare receipts/leases/checkpoint across recovery |
| H24 | Trial ownership loss, old reply | U stale fence/epoch cannot record success | N live stale worker receives real response after ownership loss; no settlement, outcome, checkpoint or close |
| H25 | Unresolved history dominates stale health | U vary health for identical unresolved frontier | N competing API sweeps converge; no replay even on a fresh worker |
| H26 | Default production activation inert | U composition absent, no hooks | N default host plus pinned v1/v2 compatibility fixtures; no new marker/flag |
| H27 | Legacy compatibility | U optional port absent preserves retry contract | N unpinned success/error traces and explicit v1 single-provider ceiling; no substitution |
| H28 | Trial local failures | U pre-dispatch cancellation/reserve failure releases only health slot | N fail model read, reject reserve, cancel before dispatch; compare authoritative budget/intent per original phase |
| H29 | MongoDB unavailable | U storage exception even with 503 is neutral | N cut DB at selection and ambiguous write using isolated fixture; no inferred remote failure or unsafe release |
| H30 | Terminal timing and visibility | U expired live token holds physical slot, duplicate finish harmless, old snapshots stale | N hold HTTP beyond trial window, finish late, assert local concurrency one and no automatic probe |

**Fault ownership and observability.** H01–H10 and H30 use the worker-local transition function as authority solely for health; capture the before/after epoch, bounded reason, trial count and transport entry at barriers. H11–H14 use tenant-scoped resolver/config and verified catalog as identity authority; observe authorization verdict, allocation counts and redacted snapshots. H15/H19–H29 use the existing task owner, ledger, budget and checkpoint as execution authorities; capture original deadline, generation, selected identity, ordered rows, immutable receipts, lease, checkpoint pointer and per-endpoint POST counters. Any authorized disposal of an unused lease must cite the ordinary protocol proof. H16–H18 isolate observability faults from execution; record dropped observation/capacity counters, sanitized HTTP statuses, readiness and exact metric label sets. For disable/delete or rotation a previously admitted in-flight request retains its ordinary lifecycle; new resolution cannot use a disabled/deleted config. A healthy worker continues serving other tenants during endpoint failure. If the configured Mongo or Redis dependency itself fails, existing readiness semantics remain truthful.

After targeted tests pass, run the entire accepted 1,140 identity inventory separately from new H tests, including B.2c process deaths, B.3b compatibility and wiring, B.3c matrix plus C8 control, and Chromium. Preserve first failures and reruns separately. Repeat typecheck/lint/build, verify compiler output, protected hashes and native dist resolution after the final build. H IDs denote properties, not a prediction of distinct test count.
