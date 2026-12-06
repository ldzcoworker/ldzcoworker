# Materialization and queue publication

**P29-6a · Proposed pending architecture review · 4 December 2026.**

Trust the fenced checkpoint decision, never an LLM-supplied identity. Validate user/organization/pin and bounded request first. If approval is required, complete the purpose-bound grant protocol before an execution wave may arm. Persisting parent wait before child publication removes a lost-completion window. Pending children are explicitly nonclaimable. After a crash use the following evidence, scoped by org/root/wave/member and exact immutable content.

| Last write or gap | Safe next action | Duplicate, cancellation or conflict |
|---|---|---|
| No activated parent wait | Only current owner can prepare/recover the same confirmed logical action. | Superseded owner cannot activate candidate. No child or funds. |
| Parent wait, no slots | Validate pin, permissions, approval, depth, path, limits. Root CAS all member slots. | Cancelled ancestor rejects root CAS. Capacity denial recorded once for this wait. |
| Root slots only | Fund the identical batch on issuer budget or record denial and void the roster. | No blind refund. Permanent slot history persists. |
| Funds present, stage lags | Verify funding certificate and repair root stage. | Late revoke races arm at root. Reconciliation installs voids when unarmed. |
| Some shells exist | Upsert by preselected child ID plus org/operation, insert-only pins/input. Check both unique keys on duplicate. | On content mismatch quarantine; never attach a different task. |
| Shell, no child budget | Insert initial budget with fixed cap/funding ID and generation for first claim; reread on lost ack. | Bootstrap denies normal claim, user queue, retry and new funding. |
| Every shell and budget ready | Recheck live authority and deadline, CAS one root revision to arm wave. | Failure before arm yields inert shells and compensating voids. No partial publication. |
| Armed, unpublished | For each member CAS pending→queued with exact operation and publication generation. Deliver same task job on agent-execution. | Stopped branch projects cancellation. Delayed publish is filtered at claim. |
| Redis accepted, Mongo ack missing | Read Task and queue state. Repeat enqueue only while current publication matches and task still eligible. | Duplicate job does not grant work. Ack means attempted delivery, never durable execution. |
| Job active under old task ID | Wait for its return, recheck queued state and matching wake version, retry with bounded backoff. | enqueueTaskExecution may return existing active ID without creating a new delivery. A queue acknowledgment alone must never clear outstanding demand. |
| Child started or finished | Status/generation/result prove progress; reconcile projection and join. | No extra enqueue for a terminal task. No recreation on missing history. |

Keep the current task job ID and attempts=1. Include optional protocol version, expected operation or resume ID and expected publication generation in job payload. Validate against Mongo on claim. A durable pending-publication marker lives on Task until the intended claim wins, then clears in that claim CAS. Sweeper may repair a lost or removed job, handle stalled jobs and observe retention/deletion of completed jobs. Cap per-root outstanding jobs by admitted members, rate-limit recovery per tenant, round-robin roots, apply bounded exponential backoff and preserve ordinary task priorities. Review operations counters for starvation. Do not use the logging-only orchestration consumer for coordination. Its later removal is an independent topology change requiring approval.

Worker restart loses no admission state. A child finishing before any scanner updates a parent projection is found by the committed wait manifest. An apparent running child predating authoritative wait/arm is an inconsistency to quarantine. Delivery compatibility requires a uniformly capable consumer pool or proven isolated routing on the existing topology; immutable job markers alone cannot protect against old consumers.

