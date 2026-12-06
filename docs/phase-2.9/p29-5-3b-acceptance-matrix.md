# Scope of H01–H30 at 5.3b

“Verified” below refers to pure or compiled library behavior only. All native task/HTTP, MongoDB, API, multi-worker and process-crash assertions in the canonical 5.3a matrix remain deferred. The compiled smoke instantiates only the library. Identifiers retain their 5.3a definitions.

| ID | Primitive evidence and remaining work |
|---|---|
| H01 | Verified. Completion-order permutations, threshold minus one, exact opening. Concurrent transport releases deferred. |
| H02 | Verified. Current success resets; duplicate success cannot reset later failures. |
| H03 | Verified. Every classification row has a table case. Error/status alone supplies no provenance. Real adapter classification deferred. |
| H04 | Partial. OPEN returns explicit terminal admission reason. Loop termination and absence of requeue deferred. |
| H05 | Partial. REJECT_OPEN carries no ticket; the library has no reserve, intent or transport port. Physical zero counts deferred. |
| H06 | Verified locally. Before/at/after cooldown, large jumps, backward and invalid clock. Durable task time deferred. |
| H07 | Verified. Synchronous claim and competing promise callbacks produce one trial. Multi-task compiled runtime deferred. |
| H08 | Verified. Current trial success closes. Live response/receipt deferred. |
| H09 | Verified. Trial failure and neutral/unknown reopen without successful recovery. |
| H10 | Verified. Duplicate, forged, wrong subject/store, late epoch, expiry and eviction cannot revive authority. |
| H11 | Verified for trusted organization identity. Authentication and malicious client identity rejection deferred. |
| H12 | Partial. Synthetic revision isolates old observation. Atomic rotation, disable/delete and same-millisecond real writes deferred. |
| H13 | Verified for exact config, provider and model keys. Catalog/credential resolution deferred. |
| H14 | Verified. Per-org and total caps, global outstanding cap, bounded stress, eviction and idle cleanup. Production sizing deferred. |
| H15 | Partial. Independent fresh instance starts unknown, rejects foreign tickets. Forced worker death and replacement deferred. |
| H16 | Partial. Missing optional store, invalid input/time and capacity exercise bypass. Infrastructure failures and metrics sink behavior deferred. |
| H17 | Partial. Read-only detached bounded fields, unknown versus healthy, stale and sanitized telemetry. API/RBAC deferred. |
| H18 | Partial. Health reasons drawn from fixed taxonomy. Prometheus series and registry wiring deferred. |
| H19 | Deferred. Library has no target selector. Candidate sequence needs real execution. |
| H20 | Partial. Classifier outputs only health; no retry, accounting or fallback permission. Runtime owner and POST counts deferred. |
| H21 | Deferred. Three-ordinal gate belongs to pinned history. |
| H22 | Deferred. The library sees elapsed health time only. Task deadline precedence requires future admission placement. |
| H23 | Deferred. No budget/lease mutations in library. Force-open after each durable boundary in later native tests. |
| H24 | Partial. Ownership loss is neutral and old tickets cannot close a new epoch. Actual worker fence and settlement deferred. |
| H25 | Deferred. API recovery/frontier remain independent of this library. |
| H26 | Partial. Source and package surface verification establishes zero composition changes; no fresh default-host integration run. |
| H27 | Deferred. Existing legacy code matches accepted bytes. No fresh legacy integration execution. |
| H28 | Verified for the health slot. Before-send abandonment immediately permits competition; started trial finalization without evidence requires cooldown. Budget/intent disposition deferred. |
| H29 | Partial. Local model-storage evidence and status-like errors cannot count as upstream 503. Real DB fault injection deferred. |
| H30 | Verified locally. Expired started trial keeps its slot until finalization; duplicates ignored; snapshot reads do not claim trials. Real held HTTP pending. |

## P29-5.3c.3-R1 primitive amendment

H06/H16 reject an occupied subject during clock failure. H10/H28/H30 retain HALF_OPEN exclusivity from grant through definitive abandonment or actual finalization. Historical H01–H30 definitions and unrelated dispositions remain intact. Full-worker H30, C10-B and E01–E38 await separate integration review. See the [R1 lifecycle amendment](p29-5-3c-3-r1-ticket-lifecycle-amendment.md).
