# Review handoff for 6b

**P29-6a · Proposed pending architecture review · 4 December 2026.**

**Decision requested.** Approve or amend the durable cursor and hierarchy identity, dedicated child wait, bounded root roster, hierarchical escrow and explicit rollout constraints. The 6b authorization would cover inert identity/hierarchy foundations only. It would not authorize the protected budget changes described for 6c.

**Entry evidence.** Verify this increment's external manifest and changed-file inventory. Keep the 1,345 accepted identities unchanged. Read the repository audit, schema/index proposal, invariants I01–I21 and the D01–D50 matrix. None of those D rows has an execution result. Inspect normal source and fixtures before coding.

**First proposed patch under future authorization.** Introduce versioned, strict request/cursor/value types and pure canonical identity construction with golden byte vectors. Cover two equal requests at different logical positions, replay of the same action across generations, Unicode/key-order normalization, changed digest conflict and missing trusted cursor. Add optional marker fields and uniqueness only after reviewed schemas/index preflight. Keep producer and runtime composition inert. Preserve compatibility with unmarked tasks and the existing sparse idempotency key. Stop if a durable assistant message/action ordinal cannot be proved from verified persisted data. A model call ID is insufficient.

**Decisions to resolve before the dependent gate**

- Product/security owners must approve initiating principal lifetime, org target-ID grants, revocation acknowledgment, purpose-bound approval and artifact authorization. Start inline-only until a tenant-aware asset catalog is approved.
- Capacity owner must approve absolute maxDepth semantics, lifetime counting of cancelled issued slots, batch rejection behavior and capped failed waves.
- Accounting owner must approve escrow and exact worst-case billing bounds, control-action charging and the protected reserve/settle/tighten integration. Restrict unsupported workloads when a hard upper bound cannot be established.
- Runtime owner must approve unique cursor/message persistence and the bounded two-image checkpoint layout with the existing Task pointer. Confirm how legacy and pinned provider history interact under marked adoption.
- Operations must approve tombstone/audit retention, fairness quotas, capability inventory, recovery enablement order and rollback. Existing PRV-03/04 production gates remain independent.

Review outcomes can narrow initial rollout to a single child per wave with inline results and provably bounded effects. Preserve the same identity, commit, escrow and join rules. P29-6b has not started.

