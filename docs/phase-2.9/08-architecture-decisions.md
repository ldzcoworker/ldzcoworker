# Phase 2.9 — 08 Architecture Decisions (ADR)

**Status:** Proposed. No production code changed.
Format: Context → Decision → Alternatives → Consequences → Status.

---

## ADR-001 — `Employee` remains the Agent entity

**Context:** The domain calls agents "employees"; `Employee` already holds provider, model,
prompt, tools, budgets and version. Phase 2.9 needs roles/capabilities.
**Decision:** Extend `Employee` with `agentType`, `role`, `capabilities`, `delegationPolicy`,
`toolPolicy`, `budgets`, `defaultModel`. Keep an API alias (`/agents` → employees) if product
wants the word "agent".
**Alternatives:** (a) new `Agent` collection duplicating Employee — rejected: duplicate entity,
dual writes, migration churn; (b) rename collection — rejected: risky, no functional gain.
**Consequences:** no duplicate model; existing routes/tests remain valid; naming inconsistency
is handled at the API layer.
**Status:** Accepted (proposed).

---

## ADR-002 — Delegation is implemented as child tasks

**Context:** Requirements include agent-to-agent delegation with depth/fan-out limits and
recovery. The platform already has one task orchestrator with fencing, approvals and receipts.
**Decision:** A delegation creates a normal `Task` with `parentTaskId`, `rootTaskId`,
`delegationDepth`, `delegatedBySessionId`, `delegationContext`, `delegationBudget`,
`deadlineAt`, plus a `DelegationService` for validation and a runtime port for creation.
**Alternatives:** (a) in-process recursive agent calls — rejected: no durable recovery, no
independent cancellation, blocking parent; (b) a separate orchestration engine — rejected:
duplicate scheduler, violates constraints; (c) an edge collection — rejected: depth ≤ 3 makes
fields sufficient.
**Consequences:** delegation inherits all reliability guarantees; parent/child are visible as
tasks; cancellation cascade must be implemented deliberately.
**Status:** Accepted (proposed).

---

## ADR-003 — No MCP in Phase 2.9 core

**Context:** MCP is popular but not required by any current repository capability. The tool
system is code-registry based with approvals, receipts and a Docker sandbox.
**Decision:** Do not implement MCP in 2.9. Build the adapter boundary (`ToolAdapter`,
`ToolInstallation`) and revisit MCP only after T3 sandboxing, credential vault and audit exist.
**Alternatives:** (a) MCP now — rejected: untrusted third-party servers, long-lived sessions,
credential exposure, new transport, no concrete demand; (b) ignore external tools entirely —
rejected: the generic HTTP adapter covers real needs.
**Consequences:** external integration is limited to reviewed adapters in 2.9; MCP remains a
planned, gated capability.
**Status:** Accepted (proposed).

---

## ADR-004 — Queue topology: keep `agent-execution`; decide `orchestration`

**Context:** The worker consumes `orchestration`, but no producer enqueues it.
**Decision:** `agent-execution` is the only execution queue. `orchestration` is either
(a) used by the delegation planner in P29-6, or (b) deleted in P29-2 if delegation is
task-queue-only. No third queue is introduced.
**Alternatives:** separate delegation queue — rejected: same semantics, more ops surface.
**Consequences:** fewer moving parts; a dead queue must not remain confusing ops.
**Status:** Open decision (must be resolved in P29-2/P29-6).

---

## ADR-005 — Keep the durable event outbox and Redis fan-out

**Context:** Phase 2.8 delivers durable sequencing + cursor replay + Redis pub/sub.
**Decision:** Keep it. New observability uses metrics/logs, not a new event bus. Console replay
uses the existing `after` cursor.
**Alternatives:** Kafka/NATS — rejected: operational cost without a demonstrated need at this
scale.
**Consequences:** at-least-once delivery with dedupe (exists); clients must remain idempotent.
**Status:** Accepted.

---

## ADR-006 — Metrics via Prometheus endpoint, not MongoDB rows

**Context:** The platform needs counters/histograms; writing each metric to Mongo adds hot-path
writes and cardinality risk.
**Decision:** In-process metric registry exposed at `/ops/metrics` in Prometheus text format;
optional daily rollups in Mongo only for UI history.
**Alternatives:** (a) Mongo-only metrics — rejected: write amplification, TTL complexity;
(b) external SaaS — rejected: new dependency.
**Consequences:** metrics are per-instance unless aggregated by the scraper; document
per-instance semantics for gauges (workers, WS connections).
**Status:** Accepted (proposed).

---

## ADR-007 — No MongoDB transactions; replica set optional

**Context:** Deployment is standalone MongoDB 8.0.3; transactions require a replica set.
**Decision:** Keep single-document CAS + idempotent recovery as the correctness model. Document
the replica-set upgrade as optional, with named operations that would become atomic
(approval-expire + task-cancel; claim + first step).
**Alternatives:** require replica set now — rejected: infrastructure change not justified by
current consistency needs; the design already recovers.
**Consequences:** a crash between two related writes leaves an intermediate state that the next
sweep resolves; tests must assert recovery, not assume atomicity.
**Status:** Accepted.

---

## ADR-008 — Access token memory-only

**Context:** The access token is stored in `localStorage`, exposing it to XSS.
**Decision:** Keep the access token in memory (module token store); obtain it via
`/auth/refresh` on boot using the HttpOnly refresh cookie. Rolling back to localStorage tokens
is explicitly forbidden.
**Alternatives:** sessionStorage — rejected: still XSS-readable; cookie-only access tokens —
rejected: CSRF surface on every API call.
**Consequences:** reload requires a refresh round-trip; tests must cover boot-refresh and
failure.
**Status:** Accepted (proposed).

---

## ADR-009 — Refresh-token families with reuse detection

**Context:** Rotation exists but reuse is undetected; a stolen refresh token works until expiry.
**Decision (amended by `p29-1a-security-amendment.md`):** Persist **one authoritative session
document** per login family holding the current token hash + generation and a bounded previous
hash. Rotation is a single-document CAS. A losing concurrent request presenting the previous
hash within a bounded grace window gets `409 REFRESH_RACE` (no token, no revocation); outside
the window it is confirmed reuse and the family is revoked. Reuse does not bump
`tokenGeneration` (only that session is compromised); revoke-all and password change bump it.
**Alternatives:** (a) per-token documents + family pointer — rejected: two documents per
rotation, cannot make "current" atomic without transactions; (b) stateless rotation — rejected:
no reuse detection; (c) unlimited grace — rejected: weakens reuse detection.
**Consequences:** one extra DB write per refresh; TTL cleanup; legacy stateless tokens are
invalidated once (controlled re-login).
**Status:** Accepted (proposed).

---

## ADR-010 — Fencing + side-effect lease, with an explicit residual window

**Context:** A DB ownership check cannot make an external side effect atomic.
**Decision:** Keep generation/owner fencing and the side-effect lease; recovery skips locked
tasks; the executor re-checks ownership before and after the handler and refuses to commit
after loss. Document the residual window and require downstream idempotency/reconciliation.
**Alternatives:** distributed lock service (Redis Redlock) — rejected: same check-then-act
window, additional failure mode; exactly-once claims — rejected: impossible.
**Consequences:** stale workers can still perform an effect in the residual window; the outcome
is recorded as uncertain and never auto-retried.
**Status:** Accepted.

---

## ADR-011 — Receipt semantics: at-most-once for non-idempotent tools

**Context:** External APIs may or may not support idempotency keys.
**Decision:** Unique idempotency key per (org, task, session, tool@version, args); completed
receipts replay cached results; interrupted receipts are `uncertain` and never auto-retried for
non-idempotent tools; operators reconcile.
**Alternatives:** retry all interrupted tools — rejected: duplicates side effects; exactly-once —
rejected.
**Consequences:** identical calls with identical args in one session replay the first result
(known trade-off).
**Status:** Accepted.

---

## ADR-012 — Provider fallback only for retryable pre-effect failures

**Context:** Provider outages should not fail tasks when another provider is configured.
**Historical proposal, superseded for pinned execution by [B.4 sign-off](p29-5-2-prv03-reliability-signoff.md) and the ADR-012 amendment below.** Fallback chain applies only to timeout/429/5xx **before** any tool side effect;
the session records the provider actually used; no fallback after a tool call started.
**Alternatives:** fallback anytime — rejected: model switch mid-execution alters behavior and
may duplicate work.
**Consequences:** more complex resolver; testable with fake providers.
**Status:** Accepted (proposed).

---

## ADR-013 — `memoryScopes` is removed or explicitly deferred

**Context:** The field exists in `Employee` and shared types but runtime never reads it.
**Decision:** Either delete the field in a dedicated migration (preferred if no memory phase is
funded) or mark it clearly as reserved and exclude it from the UI. Do not ship a UI toggle that
implies memory support.
**Alternatives:** implement memory now — rejected: large capability, no design.
**Consequences:** schema honesty; avoids user confusion.
**Status:** Open decision.

---

## ADR-014 — Redis-backed rate limiting

**Context:** Rate limits must be shared across API instances.
**Decision:** Use the existing Redis with an `express-rate-limit` store. Auth endpoints fail
closed when Redis is unavailable; read-only GETs fail open with a warning.
**Alternatives:** in-memory — rejected: per-instance bypass.
**Consequences:** Redis becomes a hard dependency for auth availability (already true for
sessions/queue).
**Status:** Accepted (proposed).

---

## ADR-015 — Ops endpoints are admin-only

**Context:** `/ops/*` exposes worker, queue and reconciliation data.
**Decision:** Require an authenticated `owner|admin` member of the organization, except
`/ops/metrics` which may be loopback/bearer-protected for scraping.
**Alternatives:** public health only — rejected: operators need backlog visibility.
**Consequences:** scraping requires network policy or a token.
**Status:** Accepted (proposed).

---

## ADR-016 — No second orchestration system

**Context:** Phase 2.9 adds delegation, budgets and retries.
**Decision:** All execution flows through Task + Queue + RuntimeManager. Delegation creates
tasks; retries reuse the queue; no new scheduler or workflow engine.
**Alternatives:** workflow engine (Temporal etc.) — rejected for this phase: migration cost,
duplicate state.
**Consequences:** constraints on delegation design (child tasks, bounded depth).
**Status:** Accepted.

---

## ADR-017 — Tool installations are tenant-scoped, adapters are platform code

**Context:** External tools need per-tenant configuration while code must remain reviewed.
**Decision:** `ToolInstallation` + `CredentialReference` are tenant data; adapters are compiled
platform modules with declared schemas; organizations cannot upload code in 2.9.
**Alternatives:** user-provided scripts — rejected: code execution risk; per-tenant adapters —
rejected: unreviewable.
**Consequences:** adding a provider requires a platform release; generic HTTP adapter covers the
long tail.
**Status:** Accepted (proposed).


## ADR-018 — Observability is side-effect free and bounded

**Decision:** correlation uses per-process AsyncLocalStorage serialized explicitly into
BullMQ job data; structured logs embed correlation fields; Prometheus metrics use bounded
labels (route templates, queue/state, status, tool name) and never tenant identifiers;
queue metrics refresh on a timer, not per scrape; the API metrics endpoint is
token-protected or loopback-only and each worker exposes its own metrics port.

**Rationale:** observability must not alter execution semantics or create unbounded
cardinality/DB load; AsyncLocalStorage cannot cross Redis, so the boundary is explicit.

**Consequences:** recovery logs currently keep aggregate context (per-task ALS restore
deferred); deployments must scrape every process and configure a metrics token behind
proxies.


## ADR-019 — Durable budgets use an exclusive single-document lease

**Decision:** one ExecutionBudget per task with an atomic CAS lease and conservative settlement. Limits only tighten; expired leases are uncertain, not stolen; unknown usage charges the reservation.

**Rationale:** MongoDB standalone cannot transact across documents; a single document is the only atomic boundary. This prevents concurrent attempts from overspending without claiming exact accounting when provider responses are lost.

**Consequences:** execution integration must bind leases to the task execution generation; recovery must reconcile expired leases before retrying.


## ADR-020 — Checkpoint authority is a Task-side pointer, not the checkpoint row

**Decision:** a runtime checkpoint becomes authoritative only when the Task document's `activeCheckpoint` pointer is advanced by a single-document CAS that requires the caller's execution generation, the recorded owner and a strictly newer (generation, version). Checkpoint versions are monotonic across generations. Recovery reads progress exclusively through that pointer (`loadAuthoritativeCheckpoint`), validates the referenced session/messages/receipts/approvals, and refuses to resume rather than guessing. Expired budget leases are reconciled by charging the full reservation, flagging `uncertain` and recording an audit row — never by releasing or stealing them.

**Rationale:** MongoDB standalone has no multi-document transactions, so the previous "validate generation, then CAS the checkpoint" sequence had a TOCTOU window in which a stale worker's write could be selected. A pointer CAS on one document makes authority atomic, and generation-tagged monotonic versions remove ABA ambiguity on takeover. Conservative settlement is the only direction that cannot under-charge when a provider response is lost.

**Consequences:** resuming a stuck task uses the documented `running → failed → pending → queued` retry chain (the state machine has no `running → queued` edge), leaving a small, safe window where a crash requires an explicit retry. Dangling tool calls and in-flight receipts block automatic resume permanently until reconciled. Orphan checkpoint candidates written by losing writers are inert and need a future cleanup job. Durable deadlines remain deferred to P29-3g.4.


## ADR-021 — One durable deadline, one retry layer, explicit cancellation reasons

**Decision:** each task carries a durable absolute `deadlineAt`, established once before execution (CAS on "absent") from the employee timeout, and never reset by a retry, takeover or checkpoint restore. Every turn, provider attempt, retry sleep, tool call and recovery resume is bounded by it. Cancellation is reason-carrying (`USER_REQUESTED`, `WORKER_SHUTDOWN`, `DEADLINE_EXCEEDED`, `OWNERSHIP_LOST`, …) and an abort is never treated as proof that a remote operation did not execute. Provider adapters run with `maxRetries: 0`; the Agent Loop owns the single retry layer via `withRetryDeadline`, reserving and settling durable budget per physical attempt. Deadline expiry maps to the existing `failed` transition with `EXECUTION_DEADLINE_EXCEEDED` — no new task status.

**Rationale:** attempt-local timeouts gave every recovery a fresh execution window (INV-01 violation), reason-less aborts permanently cancelled tasks on graceful shutdown, adapter-internal retries could issue three billable requests against one durable reservation, and the retry taxonomy existed but was unused in production. Absolute timestamps are the only representation that survives process restarts; one retry layer above the budget port is the only way to make retry accounting exact.

**Consequences:** clock skew between nodes can stop work early/late but never reset the deadline. Aborted dispatches remain conservatively charged and `uncertain`; non-cooperative tool handlers cannot be force-stopped, only their outcome handled safely. BullMQ stays at `attempts: 1` because queue delivery, agent execution, provider attempts and tool invocations are distinct retry concepts. Per-task deadline overrides must go through the fenced `extendTaskDeadline` primitive.

## ADR-022 — Recovery converges through a durable resume marker

**Decision:** the recovery resume chain (`running → failed → pending → queued` → enqueue) is driven by a durable marker (`Task.metadata.recoveryResumeCheckpoint`) and a re-entrant `advanceResumeChain`. A continuation sweep finishes a chain that a crashed recovery process left between transitions, revalidating the deadline and checkpoint adoptability first; the marker clear is the unique claim that reports/records convergence. Orphan checkpoint candidates are pruned only for terminal tasks, never the authoritative document, never a running task.

**Rationale:** the previous straight-line chain required manual intervention if the recovery process died between CAS steps (an INV-09 violation). The marker makes intermediate states recognisable without a new queue mechanism; the deterministic job id makes publication idempotent.

**Consequences:** abandoned resumes are terminal and recorded (expired deadline / unadoptable checkpoint). Non-cooperative tool handlers keep their side-effect lease until TTL, so recovery may be delayed by up to the lease duration. Cleanup retention is 7 days by default and must not be lowered below the maximum recovery window.

## ADR-023 — Agent configuration is versioned append-only, with legacy fallback

**Decision:** an agent's configuration lives on `Employee` (structured optional fields plus the legacy flat fields) and every resulting version gets one immutable `EmployeeVersion` snapshot keyed (organizationId, employeeId, version), written idempotently with `$setOnInsert`. The effective configuration is computed by `resolveAgentProfile` (structured wins, flat is the fallback), and the worker guarantees a snapshot exists for the version it executes. History is never mutated; "restore" will create a new version.

**Rationale:** the version counter existed without any record of what each version contained, so a run could not be traced to its configuration and rollback was impossible. Append-only snapshots provide that audit trail without multi-document transactions, and the resolver keeps every pre-existing document and running task valid.

**Consequences:** snapshots duplicate configuration (one small document per version). Writes gain one indexed upsert; execution gains one indexed existence check. A failed snapshot write does not block a run (repaired on the next load); a hard execution gate would require a runtime port contract change and is deferred to P29-4.2.

## ADR-024 — Agent revisions are committed by single-document CAS and execute from immutable snapshots

**Decision:** a configuration write is one atomic `findOneAndUpdate` on `Employee` filtered by the expected revision; the document carries a `configFingerprint` written in the same `$set`. The immutable `EmployeeVersion` snapshot is built from the CAS result and inserted with `$setOnInsert` (unique `organizationId+employeeId+version`). Execution loads the snapshot of the intended revision — pinned to `AgentSession.employeeVersion` when resuming — and refuses with `AGENT_VERSION_UNAVAILABLE` when the revision is missing, tombstoned or fingerprint-mismatched. A crash between the CAS and the snapshot is repaired only when a single atomic read proves `version === N` (plus a matching fingerprint if present); otherwise an `unavailable` tombstone records the loss.

**Rationale:** two independent writes (document then snapshot) cannot be atomic on standalone MongoDB, and the previous code could label a newer configuration as an older revision, or execute the latest configuration while recording an old version number. The CAS gives a single authoritative revision; the fingerprint makes corruption and divergence detectable; the snapshot makes execution reproducible and pinnable; the tombstone keeps history honest instead of fabricating it.

**Consequences:** every configuration write costs one extra insert; every execution claim costs one indexed snapshot read; legacy agents are bootstrapped from their current revision on first use (explicitly labelled `reconstructed_current`); historical revisions that were lost before versioning are permanently `unavailable`. `expectedVersion` is accepted but optional for backward compatibility — without it the write still CASes on the revision it read and returns 409 instead of losing an update.

## ADR-025 — Publishing is an operational transition; rollback copies into a new revision

**Decision:** publishing sets `status:'active'` and advances `publishedVersion` to the current revision without creating a revision or touching any snapshot; an update to an active agent advances `publishedVersion` in the same CAS that creates the new revision, so the pointer can never lag the executable revision. Rolling back copies only the execution-relevant configuration of a historical snapshot into a NEW revision (`changeType:'rollback'`, `sourceVersion`), guarded by `expectedVersion`; snapshots are never mutated. Archived agents cannot be published and require an explicit restore. `v1`/`v2` client compatibility is preserved by keeping `expectedVersion` optional on `PATCH` while every mutation is still CAS-guarded.

**Rationale:** lifecycle changes (publish, pause, archive) are not configuration, so bumping the revision would create meaningless history and break the "one snapshot per configuration" invariant. Rollback that rewrote history would destroy the audit trail and invalidate pinned sessions. The CAS guard makes a retried mutation fail loudly instead of silently duplicating a revision.

**Consequences:** an ambiguous retry (timeout/500) must be reconciled by re-reading the employee and its versions before retrying, because exactly-once is not guaranteed across two documents. Publishing does not re-validate live tool availability. Audit writes are best-effort and logged on failure.

## ADR-026 — Model metadata is a global registry with an explicit static fallback

**Decision:** supported models live in a global `ModelProfile` collection (unique `(providerType, modelId)`, public metadata only, explicit `null` for unknown facts, pricing with `source` and `updatedAt`, per-entry `registryRevision`). The compiled `MODEL_REGISTRY` remains the fallback and supplies only identities the registry does not contain, so the catalog is usable with an empty or partial registry. `GET /models` reports `source: registry | static | mixed`. Model selection is a pure function that refuses unsupported/disabled/deprecated models and never substitutes another model. The provider instance cache is keyed by organization, provider and a non-reversible credential fingerprint, with a 5-minute TTL, so credential rotation cannot be served stale.

**Rationale:** model knowledge was compiled-in, so pricing/deprecation changes required a release; provider caches keyed only on organization+provider could serve a rotated credential indefinitely; and nothing validated an explicitly configured model before dispatch. Keeping the registry global avoids mixing tenant state into public metadata.

**Consequences:** the catalog does not prove that an organization has a credential (that is tenant data and stays out of the global response). Rotation is immediate when the credential changes and bounded by the TTL otherwise. There is no registry write API; seeding is an operations/database path. Fallback chains and circuit breaking remain separate increments (PRV-03/PRV-04).

## ADR-027 — Fingerprints are schema-versioned; fallback policy is configuration, not execution

**Decision:** every agent snapshot records `fingerprintSchemaVersion` (absent = 1). v1 canonicalizes the original 20 execution keys exactly as before; v2 appends the normalized `providerFallback` policy. Verification always uses the version the snapshot was written with, and an unknown version fails closed. The fallback policy itself (`{enabled, candidates[]}`, ≤3, unique, not the primary) is validated in shared schemas and at the service boundary, stored on `Employee`, snapshotted, included in the v2 fingerprint, and restored by rollback; it is not consumed by the runtime until P29-5.2B.

**Rationale:** adding a key to the canonical configuration naively would have invalidated every stored fingerprint and made the P29-4.2 hard gate refuse every existing agent. Schema versioning keeps legacy snapshots byte-identical while allowing the canonical shape to evolve, and separating configuration from execution keeps this change reversible and behaviour-neutral.

**Consequences:** a mixed-version deployment window exists — v2 snapshots are refused by pre-5.2A workers, so workers must be upgraded before fallback is configured. Candidate order is fingerprint-significant. Configuring a fallback policy has no execution effect yet.

## ADR-028 — Provider attempts have their own ledger; budget stays the accounting authority

B.3a applies the same actual-accounting and three-ordinal gates to advisory provider selection. Ordered progression uses the fingerprint-verified employee version. An unresolved request at any provider blocks the turn. Credential and capability eligibility must be proved separately. The original unmetered 503 advance and skipping a candidate without durable evidence remain policy decisions. [Architecture audit](./p29-5-2b-3a-fallback-architecture-audit.md)

B.2b.1R-B records the seven charged dimensions and the disposition of each finalized lease inside its owning ExecutionBudget. Acquisition reserves receipt capacity under the exclusive lease. Ordinary settlement, release and expiry recovery append evidence in the same CAS that clears the lease. Historical receipts survive takeover. A full budget refuses new reservations. The ledger reads exact receipts; provider outcomes and current Task ownership remain independent requirements. [Receipt contract and deployment constraints](./p29-5-2b-1r-b-implementation-report.md)

B.2b.2 pins the v1 protocol and its session at Task creation using an immutable optional ObjectId. Controlled workers supply the Mongo ledger and side-effect reader. A pinned task claimed by a worker lacking those capabilities fails closed. The existing deadline-aware retry closure owns all physical calls and the durable decision limits a logical turn to three ordinals across generations. B.2c must verify termination and recovery before production activation. [Dispatch protocol, evidence and downgrade constraints](./p29-5-2b-2b-2-implementation-report.md)

Each physical attempt has an immutable identity and a generation-bound CAS lifecycle. The original generation-inclusive hash and identity index remain in place. A second unique index reserves each ordinal across generations of the same organization, task, session and turn. Recovery can inspect all generations. Task ownership and the attempt's original generation still govern mutation. ExecutionBudget owns accounting.

B.2c gives the existing API dead-owner sweep authority to revoke the pinned Task owner and reconcile an expired exact budget lease. Its access to historical ProviderAttempt rows is read-only. Missing durable outcomes and uncommitted successes require an operator. An eligible fresh claim uses the same pinned session, committed cursor and three-ordinal ceiling. A shared BullMQ queue leaves pre-marker consumers a deployment risk. [Recovery decisions and deployment boundary](./p29-5-2b-2c-implementation-report.md)

**Rationale:** no existing structure could serve as a per-attempt provenance ledger (`AgentExecutionStep` is per logical step, `TaskEvent` is an append-only timeline without state transitions, `RuntimeCheckpoint` is a single cursor, `ExecutionBudget` is accounting only). Without it, a crash during a provider request erases the knowledge that a dispatch may have occurred, making fallback and recovery unsafe. Keeping accounting and provenance separate avoids turning the ledger into a second accounting authority.

**B.2b.1R-A retention decision.** A settled attempt can still prevent replay after a takeover. The offline index migration retires the legacy TTL index. All surviving rows are retained indefinitely until an authoritative turn-retirement mechanism exists. A new session can explicitly attest coverage at creation under the protected index policy. Legacy or uninstrumented sessions supply provenance only. The worker currently opts in no production sessions. Partial history, storage failure and overflow cannot authorize dispatch. Reconciliation still needs authoritative budget evidence. [Migration, bounds and tests](./p29-5-2b-1r-a-implementation-report.md)

## ADR-012 amendment for the B.3b execution protocol

The original decision above describes the design-stage policy. For tasks created with the immutable v2 execution marker, a confirmed metered HTTP 429 can advance immediately to the next ordered identity. The worker requires independently classified settled retryable provenance and an exact actual budget receipt for each predecessor. A timeout, 503, malformed usage or unmetered 429 cannot establish those facts. A missing outcome remains ambiguous even after actual settlement.

Exactly one active config must match the organization and provider type. The runtime admits the actual model, request and price at each attempt. The first ineligible candidate terminates the turn. Three physical attempts span the entire turn, including earlier generations. A disabled policy retains primary retries within that ceiling. Broader failure evidence and durable candidate skipping require separate decisions.

Existing pinned single-provider tasks keep their protocol and the default host has no v2 capability. Producer, compatible consumer and downgrade routing isolation remain production prerequisites. See [protocol compatibility](p29-5-2b-3b-protocol-compatibility.md).

## PRV-03 Gate B.4 • 29 November 2026

ADR-012 evidence update. The compiled direct RuntimeManager harness verified authoritative checkpoint adoption, post-response ownership fencing and the three-attempt ceiling across legitimate generations. The ceiling case rejected the fourth eligible candidate before reservation and recorded zero fourth POSTs. Production BullMQ consumption and mixed-version rollback remain separate activation decisions. See the [PRV-03 reliability sign-off](p29-5-2-prv03-reliability-signoff.md).

## Provider config revision and exact adapter binding (5.3c.1)

The API creates a random UUID v4 with each accepted config image. Updates compare the observed revision in a single tenant-scoped write. Missing legacy revisions can be initialized conditionally. Workers bind adapter identity from the same lean image used for credentials. The credential cache retains its private fingerprint. No change to execution pins, ordinals, accounting, provider selection or health admission. See [5.3c.1 revision report](p29-5-3c-1-implementation-report.md) and the [migration contract](p29-5-3c-1-migration-and-rollback.md).

## Passive health observation in pinned v2

Bind observation to the selected adapter image, establish provenance at actual transport, and publish only after the existing ownership check. A bounded process-local recorder has no admission or accounting authority. Future enforcement starts fresh. See the [passive observation contract](p29-5-3c-2-passive-observation-contract.md).

## P29-5.3c.3-R1 primitive amendment

H06/H16 reject an occupied subject during clock failure. H10/H28/H30 retain HALF_OPEN exclusivity from grant through definitive abandonment or actual finalization. Historical H01–H30 definitions and unrelated dispositions remain intact. Full-worker H30, C10-B and E01–E38 await separate integration review. See the [R1 lifecycle amendment](p29-5-3c-3-r1-ticket-lifecycle-amendment.md).

## R2 admission diagnostics and pre-fetch cancellation

The rejecting R1 branch supplies a fixed cause alongside the existing terminal reason. The nonstreaming adapter checks the effective signal after request preparation, immediately before native fetch. Definitive abandonment belongs to the original continuation. [Contract](p29-5-3c-3-r2-enforcement-handoff.md)

## Explicit worker admission after R2

The explicit pinned-v2 composition gives each protocol instance a fresh local breaker. One decision follows durable preflight and precedes reserve. The original selected transport owns ticket retirement, and existing durable fences govern writes. C10-B reproduced late success after legitimate owner loss. [Implementation evidence](p29-5-3c-3-enforcement-implementation-report.md)


## 4 December 2026 — HTTP attempt timer remediation

The verified R1 build retires each nonstreaming attempt deadline before retry backoff and preserves the header and actual settlement boundaries. The original 5.3d stop remains historical evidence. Full 5.3d verification awaits review of the new protected adapter hashes and 1,335-case inventory. PRV-04 final code sign-off remains pending. [R1 results](p29-5-3d-r1-implementation-report.md)


## 4 December 2026 — Final verification of the timer-remediated build

P29-5.3d completed code-level verification of the explicitly composed pinned-v2 worker. All 1,335 accepted historical cases and ten new cases passed. The R1 ticket lifecycle, R2 attribution, R1 adapter timer repair and standalone recovery contract remain authoritative. Production activation stays blocked pending operational gates. P29-6 remains an architecture handoff only. [Final sign-off](p29-5-3d-final-reliability-signoff.md)

## Proposed amendment to ADR-002, ADR-004, ADR-007, ADR-010, ADR-011 and ADR-016 — 5 December 2026

**Status: proposed pending architecture review.** Run child work as an ordinary durable Task on agent-execution. Keep a bounded roster on the root Task for lifetime admission. Keep financial transfers on the issuing ExecutionBudget. Commit the parent wait by activating its prepared checkpoint and releasing ownership in one Task CAS. Return the worker slot. Reconcile child creation, publication and ordered join from committed state. Each Task keeps its existing execution and provider fences. The control action has its own replay identity anchored in a confirmed message and slot. Ordinary child effects retain their existing tool receipt and approval checks.

For delegation, leave the orchestration stub unused. Consider its removal in a separate topology decision. The earlier public create endpoint, count-before-create, system-role context injection and child insert as sole commit point are historical proposals. Accepting any marked-tree write requires review of the checkpoint layout, budget bounds and revocation model. [State and consistency](p29-6a-state-machine-and-consistency.md) · [Budget comparison](p29-6a-hierarchical-budget-design.md)

## 5 December 2026 — Delegation foundation and separate authority review

Retain ordinary Tasks and Employee as the Agent. Root depth is zero, depth is capped at three, and five direct children and twenty lifetime descendants include voided slots. The issuer budget owns escrow. The parent wait and ownership release must share one parent Task CAS. Task.activeCheckpoint remains the sole activation pointer. Separate operation identity from immutable request content. Accept a single-child initial runtime, inline results, live attenuated grants and explicit denial of unbounded billing. This gate adds inert optional fields. Future rollout requires proof of authenticated cursors and stop-vs-arm ordering. [Authority counterexample](p29-6b-1-root-authority-counterexample-audit.md)
