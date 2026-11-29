# PRV-03 multi-provider durable fallback implementation

B.4 audits the B.3-R checkpoint against a normal pnpm workspace build. Changes in this gate are confined to documentation. The [regression report](p29-5-2b-3c-gate-b4-regression-report.md) records the run disposition and exceptions.

The worker selects the versioned protocol from the immutable task marker and loads the fingerprint-verified EmployeeVersion. The same structural frontier check authenticates committed and open turns in worker execution and API recovery. Admission resolves a fresh, unique, active tenant config for the exact next provider/model and checks the actual request and price. AgentLoop owns the three-attempt limit across generations; adapters have zero retries. Each physical call needs its own successful reservation, newly created intent, confirmed dispatch CAS and final preflight. The single budget document owns atomic settlement and receipts. Independent ledger outcomes and authoritative checkpoint activation determine continuation.

## Fallback contract and evidence

| Gate | Evidence in the B.4 run |
|---|---|
| F1 | Native F1 in wiring.log verifies exact POSTs, distinct leases, selected-model charges and committed output after an actually metered 429. F1-N exercises 503 and uncertain in-flight timeout. |
| F2 | Missing, malformed and mismatched usage/accounting variants stop. A receipt with a missing outcome holds recovery. |
| F3 | Permanent 403 stops with a sanitized Task error and zero candidate POSTs. |
| F4 | Missing, ambiguous and unusable first-candidate configs stop before allocating an ordinal. Later identities remain idle. |
| F5 | A durable running tool receipt inserted during resolution vetoes dispatch. |
| F6 | Selected-model cost exceeds remaining admission capacity; consumed totals retain only the primary charge. |
| F7 | Absolute deadline expires during resolution, preventing another POST. Takeover cases compare the original deadline. |
| F8 | Cancellation during request, resolution and backoff prevents subsequent dispatch. |
| F9 | Ownership loss during resolution, after intent and after dispatch prevents unauthorized send. Native C10-B verifies the separate post-response fence. |
| F10 | Replacement reads the original ordered policy after a live Employee edit. Native checkpoint adoption preserves session and EmployeeVersion. |
| F11 | Deterministic reconstruction and native forced termination exercise resumable and ambiguous state across generations. Native C10-C verifies the shared ceiling. |
| F12 | The rotated config changes endpoint and credential. The fixture checks the received key in memory and persisted evidence for leakage. |

The 29 compatibility cases in compat.log cover legacy single-provider interpretation, immutable projection, unsupported protocols, request capability admission and historical validation independently of current credential rotation. The 44 physical/deterministic cases in wiring.log include the F matrix, committed/open turn checks and default-host refusal. recovery.log and termination.log cover repeated and competing recovery, expired-lease reconciliation, process death and stale-worker fencing. The [native crash matrix](p29-5-2b-3c-crash-execution-plan.md) identifies the boundary exercised in each new case.

## Operational boundary

The default worker composition remains ledger-disabled. Direct compiled execution leaves production BullMQ routing unvalidated. Pre-marker workers can ignore the marker. Compatible producers and consumers require isolation during rollout and rollback. Staging validation is outstanding. The final check and remote send remain separate operations, so remote exactly-once execution cannot be guaranteed. P29-5.3 circuit breaking and health routing remain outstanding.
