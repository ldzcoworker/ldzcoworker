# B.3a advisory selection contract

`packages/agent-runtime/src/core/fallback-decision.ts` has no production caller. Its result is an exact pair and next ordinal, or a stop reason. It performs no I/O. The caller must supply a verified pinned snapshot, one scoped complete history with authentic IDs, verified per-attempt accounting, current ownership, cancellation, remaining-deadline status, budget admission and positive request-specific eligibility. The current port cannot yet supply that full bundle. Never treat an arbitrary request DTO as evidence.

1. Parse the raw, versioned policy. Use its normalized order and the pinned primary. An empty covered history can propose only the primary.
2. Match every history row to organization, task, session and logical turn. Require unique IDs and reservation links, original generations in nondecreasing order bounded by the current generation, and the exact target expected at each position. The ledger reader authenticates the existing generation-bound attempt hash. Each retryable predecessor requires its own verified actual receipt matching attempt, lease, tenant, task, session, original generation and one charged provider call. Reject extraneous accounting. Recovery still owns orphan reservations.
3. Invoke decideDurableAttempt with the v1 constant of three. Its ordinal, ambiguity, settled-success, permanent, retry accounting, completeness, cancellation, deadline, ownership and side-effect rules apply across provider identities. Multiple simultaneous blockers need not produce the same diagnostic priority as the single-provider execution path. Every stop prohibits a proposal.
4. Refuse a target unless budget admission is positive and a tenant-scoped exact match exists in the eligibility set. Recheck these volatile facts before eventual dispatch. A local refusal consumes no ordinal. Never restart from primary after the frontier reaches another pair.
5. With fallback disabled, the existing eligible retry stays on the primary. With fallback enabled, advance exactly one configured position per eligible retryable rejection. Each candidate receives at most one call per turn. There is no revisit or retry of the last candidate. An empty enabled chain is exhausted after primary. This chooses immediate advance over consuming part of the shared ceiling on a same-provider retry. The ceiling covers every generation, so primary plus three configured candidates can reach at most three identities in one turn.

**Candidate skipping.** The original design skips unavailable candidates. Today's history records sends but no durable reason for skipping an intermediate candidate. Re-evaluating a rotated credential after restart could retroactively change which transition appears legal. B.3a stops at the first ineligible candidate. For B.3b either approve this conservative stop or specify scoped durable skip evidence that can reconstruct a forward jump. A mutable eligibility list alone cannot authorize one. Local availability never changes attempt counts.

## Integration gates for B.3b and B.3c

First project the verified policy and schema from the intended EmployeeVersion and validate the raw Mixed value. Bind compatible interpretation to the pinned task/session for its lifetime. Extend scoped history reads with authenticated identities, per-row reservation IDs and exact receipts. Resolve tenant credentials uniquely and prove endpoint/request compatibility. Use the same frontier validation in the worker and API inspector before changing either single-provider restriction. Preserve the committed checkpoint cursor and operator hold on ambiguous history. Only then could the existing retry closure propose, recheck ownership/deadline/cancellation, reserve, persist intent, perform dispatch CAS, preflight again and send through one adapter. Preserve one BullMQ attempt. A final MongoDB ownership read cannot make an external HTTP call atomic.

| Canonical acceptance | B.3a disposition and later evidence needed |
|---|---|
| F1 primary 503 | Blocked by outcome uncertainty. Policy review or a metered confirmed rejection as a replacement acceptance scenario. |
| F2 429 | Metered rejection can advance in the pure selector. B.3b needs physical POST counts, leases and actual receipts. |
| F3 401 | Permanent stop. Verify sanitized adapter errors and zero fallback POSTs in integration. |
| F4 missing credential | Local refusal at the ordered frontier. Cross-tenant resolution and any approved durable-skip design need integration. |
| F5 tool effect | Durable effect veto. Verify actual tool receipt and HTTP counts together. |
| F6 budget | Admission veto. Preserve charge, test reservation contention. |
| F7 deadline | Deadline veto. Verify remaining time again after backoff. |
| F8 cancellation | Cancellation veto. Verify lifecycle and shutdown separately during calls and backoff. |
| F9 ownership | Fence veto and future-generation rejection. Verify competing owners at the dispatch boundary. |
| F10 snapshot | Selection accepts only pinned input. Verify the extended worker projection against persisted versions after a live edit. |
| F11 restart | Same durable inputs yield the same target. Verify crash and cross-collection windows with the compiled multi-provider worker. |
| F12 rotation | Re-resolve exact tenant/target credentials per attempt. Verify with two real endpoints and rotation without secret exposure. |

| Crash window | Future multi-provider gate |
|---|---|
| C6 primary failure before selection | Advance only from finalized retryable provenance with its exact actual receipt. |
| C7 proposal before send | Reconstruct from durable history. A proposal confers no dispatch authority. Once a reservation or intent exists, apply B.2c orphan and ambiguity rules. |
| C8 fallback request in flight | Original lease and unresolved candidate row block every further provider. Require real termination after remote receipt. |
| C9 success before checkpoint | Settled candidate success cannot be replayed. Adopt only authoritative committed progress. |
| C10 takeover | Preserve scoped original identities, global ceiling, read-only recovery and generation-fenced writes. Verify late-response and stale-worker races. |

B.2c's single-provider crash suite remains regression coverage. It cannot verify C8 for a second provider. Production activation also requires queue isolation from pre-marker and incompatible workers. The existing shared queue does not enforce that deployment condition.


## Integration amendment for B.3b

The worker and API inspector now share structural validation of the authenticated turn and its committed predecessors. A structural proposal can identify the next tenant credential lookup. Physical admission additionally needs live credential and request eligibility, selected-model budget coverage, the original lease/intent/dispatch protocol and final ownership, deadline, cancellation and tool-effect checks. Every retry reads the pinned revision and fresh durable frontier. The B.3a selector executable and its physical ceiling retain their accepted hashes and behavior. See [the B.3b integration report](p29-5-2b-3b-implementation-report.md).
