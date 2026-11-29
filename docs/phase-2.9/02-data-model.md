# Phase 2.9 — 02 Data Model

**Status:** Proposed. No production code changed.
**Constraint:** Standalone MongoDB 8.0.3 — **no multi-document transactions**. All lifecycle
changes must be single-document CAS + idempotent recovery. Replica set would be an
infrastructure upgrade, not an assumption (ADR-007).

## 1. Tenancy invariants

1. Every collection that stores organization data has `organizationId` as a required,
   indexed field — no exceptions.
2. Every query filters by `organizationId`; services re-verify membership rather than
   trusting a JWT claim.
3. Unique indexes are **per organization** unless the entity is genuinely global
   (User email, global model metadata). Never `{name: 1}` unique globally for tenant data.
4. Cross-tenant references are stored as ObjectIds but resolved only within the tenant.
5. Audit and metric records carry `organizationId` and never secrets.

## 2. Existing models (verified against source)

| Model | Purpose | Key fields | Indexes / uniqueness | Lifecycle | Verdict |
|---|---|---|---|---|---|
| `User` | human identity | email, passwordHash, tokenGeneration, isActive | email unique | active/disabled | reuse |
| `Organization` | tenant | name, slug, ownerId, settings | slug unique, ownerId | active | reuse |
| `OrgMembership` | user↔org role | organizationId, userId, role | (org,user) unique; user; org | invite→active | reuse |
| `Employee` | **the Agent** | providerType, modelName, systemPrompt, allowedTools, maxSteps, timeoutSeconds, maxCostUsd, maxTokens, version, status, memoryScopes | org+status (see model) | active/disabled; `version` counter | **extend** (ADR-001) |
| `LLMProviderConfig` | per-org provider + encrypted key | providerType, apiKeyEncrypted, baseUrl, defaultModel, isActive | per org/provider | create/rotate/disable | reuse |
| `OrgToolConfig` | per-org tool enablement | toolName, enabled, overrides | (org,tool) unique | enable/disable | reuse |
| `Task` | unit of work | status, priority, executionMode, assignedEmployeeId, executionGeneration, executionOwner, executionLockedUntil, idempotencyKey, metadata, result | org+status; idempotency unique sparse; status+generation | draft→…→terminal | **extend** with delegation fields |
| `TaskEvent` | per-task audit timeline | eventType, actorType, payload | task+time; org+time | append-only | reuse |
| `AgentSession` | one execution attempt | taskId, employeeId, employeeVersion, status, currentStep, metadata(workerId) | task+status | active/suspended/completed/failed/cancelled | reuse |
| `AgentMessage` | conversation | role, content, toolCalls, step | session+step+time | append-only | reuse |
| `AgentExecutionStep` | LLM/tool steps | stepType, status, input/output/error | session+step; task+time | append-only | reuse |
| `Approval` | human authorization **and grant** | status, arguments, expiresAt, consumedAt, claimedAt/Generation/SessionId/ToolCallId | task+status; org+status | pending→approved/rejected/expired→(claim)→consumed | reuse; **no separate grant model** |
| `ToolExecutionReceipt` | idempotency + audit | idempotencyKey unique, status, executionGeneration, uncertain, reconciliation | key unique; status+age; org+status | running→completed/failed/interrupted→reconciled | reuse |
| `WorkerHeartbeat` | worker liveness | workerId, status, activeJobs, lastHeartbeatAt | workerId unique; status+time | starting→ready→draining→stopped | reuse |
| `RealtimeEvent` | durable outbox+replay | eventId unique, organizationId+sequence unique, type, payload, publishedAt | (org,sequence) unique; unpublished | append→publish→prune | reuse |
| `EventSequence` | per-org counter | organizationId, sequence | org unique | monotonic | reuse |

## 3. Proposed models

Only models with a concrete Phase 2.9 capability are proposed.

### 3.1 `EmployeeVersion` (agent version history) — NEEDED

**Why:** `Employee.version` is only a counter. Approvals, receipts and audit need the exact
configuration an execution ran with; editing an agent must not rewrite history.
**Reuse:** do not duplicate Employee; store immutable snapshots.

| Field | Type | Notes |
|---|---|---|
| organizationId | ObjectId, required | tenant |
| employeeId | ObjectId, required | ref Employee |
| version | number, required | equals Employee.version at creation |
| snapshot | object, required | providerType, modelName, temperature, maxTokens, allowedTools, budgets, systemPrompt hash + prompt, capabilities |
| changeSummary | string, optional | human note |
| createdBy | ObjectId | actor |
| createdAt | Date | |

**Indexes:** `{organizationId, employeeId, version}` unique.
**Lifecycle:** created on every Employee update; never updated/deleted (retention policy: keep all, or prune > N versions with audit).
**Write path:** API `updateEmployee` writes snapshot then bumps `version` — two documents, **not atomic**. Acceptable: snapshot written before the bump; if the bump fails, a duplicate snapshot version can collide → retry with CAS on `{employeeId, version}`. Document the ordering.

### 3.2 Delegation fields on `Task` — NEEDED (no new model)

Child tasks are ordinary tasks. Add:

| Field | Type | Default | Purpose |
|---|---|---|---|
| `parentTaskId` | ObjectId, nullable | null | delegation edge |
| `rootTaskId` | ObjectId | self | human-initiated root |
| `delegationDepth` | number | 0 | 0 = human task; cap 3 |
| `delegatedBySessionId` | ObjectId, nullable | null | parent execution that created it |
| `delegationRole` | string, nullable | null | child role label (e.g. `researcher`) |
| `delegationContext` | object (bounded, ≤8 KB) | null | approved context slice |
| `delegationBudget` | object | null | steps/tokens/cost/toolCalls/wallClock |
| `deadlineAt` | Date, nullable | null | absolute deadline propagated from parent |

**Indexes:** `{organizationId, parentTaskId}`, `{organizationId, rootTaskId, delegationDepth}`.
**Cycle prevention:** depth cap + ancestor walk (≤3 reads) + root equality check; no recursive
graph structure, so cycles are impossible beyond the depth check.
**Rejected:** a `TaskDelegation` edge collection. The edge count is tiny (≤3 deep), fields on
Task keep listing and recovery simple.

### 3.3 `ToolInstallation` — NEEDED for external tools

**Why:** `OrgToolConfig` only toggles compiled tools. External tools need per-org configuration,
credential reference, version pin and health.

| Field | Type | Notes |
|---|---|---|
| organizationId | ObjectId, required | tenant |
| toolKey | string | stable id, e.g. `github.create_issue` |
| displayName | string | |
| adapterId | string | first-party adapter id (`github`, `http-json`, …) |
| version | string | pinned adapter schema version |
| config | object | non-secret settings (base URL allowlisted, defaults) |
| credentialId | ObjectId, nullable | ref CredentialReference |
| enabled | boolean | |
| riskLevel | enum | mirrors tool permission spec |
| idempotencyMode | enum | `idempotent` / `at_most_once` / `uncertain_requires_review` |
| health | object | `{status, checkedAt, message}` |
| createdBy | ObjectId | |
| createdAt/updatedAt | Date | |

**Indexes:** `{organizationId, toolKey, version}` unique; `{organizationId, enabled}`.
**Lifecycle:** created by admin → enabled → disabled/revoked; deletion soft (`enabled=false`) to
preserve receipt references.

### 3.4 `CredentialReference` — NEEDED

| Field | Type | Notes |
|---|---|---|
| organizationId | ObjectId, required | |
| name | string | unique per org |
| kind | enum | `api_key` / `bearer` / `basic` / `oauth_refresh` |
| ciphertext | string | AES-256-GCM `iv:tag:data`, same envelope scheme as provider keys |
| fingerprint | string | SHA-256 prefix for display/rotation checks (never reversible) |
| lastRotatedAt | Date | |
| expiresAt | Date, nullable | |
| createdBy | ObjectId | |
| createdAt/updatedAt | Date | |

**Indexes:** `{organizationId, name}` unique.
**Security:** never returned by API (only `name`, `kind`, fingerprint, lastRotatedAt);
decryption happens in the worker at execution time, never in list endpoints. Rotation writes a
new ciphertext and bumps `lastRotatedAt`; old receipts stay valid because they store only the
reference.

### 3.5 `Integration` — NEEDED only if multiple tools share an account

| Field | Type | Notes |
|---|---|---|
| organizationId | ObjectId | |
| providerKey | string | `github`, `slack`, `generic-http` |
| displayName | string | |
| status | enum | `connected` / `error` / `revoked` |
| accountLabel | string | e.g. workspace name |
| credentialId | ObjectId | |
| config | object | base URL, scopes (non-secret) |
| health | object | |
| createdAt/updatedAt | Date | |

**Indexes:** `{organizationId, providerKey, accountLabel}` unique.
**Decision point:** if Phase 2.9 ships only one credential per tool (no shared accounts), this
model can be dropped and `ToolInstallation.credentialId` suffices. Do not build both blindly.

### 3.6 `AuditLog` — NEEDED (security/governance)

| Field | Type | Notes |
|---|---|---|
| organizationId | ObjectId, required | |
| actorType | enum | `user` / `system` / `worker` |
| actorId | ObjectId / string | |
| action | string | `approval.approved`, `agent.updated`, `credential.rotated`, `tool.disabled`, `admin.reconciled` |
| targetType / targetId | string / ObjectId | |
| metadata | object | sanitized, bounded (≤4 KB) |
| ip / userAgent | string | optional |
| createdAt | Date | |

**Indexes:** `{organizationId, createdAt:-1}`, `{organizationId, action, createdAt:-1}`; TTL 180 days.
**Rule:** audit writes are best-effort but must never block the primary operation; failures are
logged loudly.

### 3.7 `ModelProfile` — OPTIONAL / recommended

DB-backed model registry replacing the static-only table:

| Field | Type | Notes |
|---|---|---|
| providerType | string | |
| modelId | string | |
| displayName | string | |
| contextWindow | number | |
| pricing | object | inputPer1M/outputPer1M |
| supportsTools / supportsStreaming | boolean | |
| status | enum | `active` / `deprecated` |
| createdAt/updatedAt | Date | |

**Indexes:** `{providerType, modelId}` unique. **Global**, not tenant-owned (admin-managed).
**Fallback:** static table remains the compile-time default so a fresh deployment works.

### 3.8 `ExecutionMetricDaily` — OPTIONAL (only if the console needs history)

Metrics are primarily Prometheus (ADR-006). Add this only if the UI needs per-day rollups
without Prometheus:

| Field | Type | Notes |
|---|---|---|
| organizationId | ObjectId | |
| day | string `YYYY-MM-DD` | |
| tasksStarted/Completed/Failed/Cancelled | number | |
| toolCalls, toolFailures | number | |
| approvalCount, approvalWaitMsTotal | number | |
| tokensIn/tokensOut/costUsd | number | |

**Indexes:** `{organizationId, day}` unique. Written by a rollup job, not hot-path.

## 4. Relationships

```mermaid
erDiagram
  USER ||--o{ ORG_MEMBERSHIP : joins
  ORGANIZATION ||--o{ ORG_MEMBERSHIP : has
  ORGANIZATION ||--o{ EMPLOYEE : owns
  EMPLOYEE ||--o{ EMPLOYEE_VERSION : history
  ORGANIZATION ||--o{ TASK : owns
  TASK ||--o{ TASK : parent
  TASK ||--o{ AGENT_SESSION : attempts
  AGENT_SESSION ||--o{ AGENT_MESSAGE : messages
  AGENT_SESSION ||--o{ AGENT_EXECUTION_STEP : steps
  TASK ||--o{ APPROVAL : requests
  TASK ||--o{ TOOL_EXECUTION_RECEIPT : receipts
  ORGANIZATION ||--o{ LLM_PROVIDER_CONFIG : providers
  ORGANIZATION ||--o{ ORG_TOOL_CONFIG : tool_toggles
  ORGANIZATION ||--o{ TOOL_INSTALLATION : installs
  TOOL_INSTALLATION }o--|| CREDENTIAL_REFERENCE : uses
  ORGANIZATION ||--o{ INTEGRATION : connects
  ORGANIZATION ||--o{ AUDIT_LOG : audits
  ORGANIZATION ||--o{ REALTIME_EVENT : events
  WORKER_HEARTBEAT }o--o{ AGENT_SESSION : owns
```

## 5. Migration strategy (standalone MongoDB, no transactions)

Principles: additive only, nullable/defaulted, idempotent, resumable, observable.

1. **Write path first.** Ship code that tolerates missing fields before backfilling.
2. **Backfill with aggregation-pipeline updates** (`updateMany` with `$set` reading own fields),
   batched by `_id > lastId`, `limit 1000`, exponential backoff on errors, progress logged with
   counts. Idempotent by construction (setting a deterministic value).
3. **Delegation backfill:**
   ```js
   db.tasks.updateMany(
     { rootTaskId: { $exists: false } },
     [{ $set: { rootTaskId: '$_id', delegationDepth: 0, parentTaskId: null } }]
   )
   ```
4. **Indexes:** create non-unique indexes online; create unique indexes only after a dedupe
   check. For `EmployeeVersion` uniqueness, insert path uses CAS on `(employeeId, version)` and
   retries on duplicate key.
5. **EmployeeVersion backfill:** one snapshot per existing Employee at current version (marked
   `changeSummary: 'backfilled'`). Run before enabling history UI.
6. **Rollback:** additive fields are ignored by old code; new code must treat absent fields as
   defaults (`delegationDepth ?? 0`). Never drop a field in the same release that adds it.
7. **Verification queries per migration:** counts before/after, sample invariants, index build
   status, zero documents with invalid references.

## 6. Models deliberately NOT created

| Rejected | Reason |
|---|---|
| `Agent` separate from `Employee` | duplicate entity; renaming is an API alias, not a new collection (ADR-001) |
| `AgentExecution` | `Task` + `AgentSession` already model execution attempts |
| `ApprovalGrant` collection | claim/consume fields on `Approval` are sufficient and already tested |
| `TaskAssignment` | `assignedEmployeeId` + delegation fields cover it |
| `EventLog` | `TaskEvent` + `RealtimeEvent` already cover audit and delivery |
| `Memory` / `MemoryEntry` | capability deferred; `memoryScopes` should be removed or implemented deliberately (ADR-013) |
| `SessionSnapshot` | checkpointing can be a field on `AgentSession` unless proven otherwise |

## 7. Data integrity rules

1. Terminal task states are immutable (policy in `packages/shared/src/task-transitions.ts`).
2. Receipts are unique per idempotency key; terminal receipts never change status.
3. Approval `consumedAt` is set at most once per claim generation.
4. Realtime `(organizationId, sequence)` is unique; pruning only published events.
5. Deleting an organization must be a soft-delete cascade job, not a multi-collection delete
   (no transactions): mark org inactive → revoke credentials → stop workers → retain audit.
