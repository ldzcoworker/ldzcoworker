# Phase 2.9 — 01 Target Architecture

**Status:** Proposed. No production code changed.
**Inputs:** `00-architecture-audit.md`, Phase 2.8 guarantees, existing package boundaries.

## 1. Design principles

1. **One orchestration system.** The existing Task + queue + RuntimeManager remains the only
   execution path. Delegation is expressed as child tasks, never a second scheduler.
2. **Database state is authoritative.** No in-memory timer or cache decides lifecycle.
   Standalone MongoDB → single-document CAS + idempotent recovery (no transactions assumed).
3. **Fail closed.** Sandbox, permissions, approvals and fencing keep their current
   fail-closed semantics; new features may not add permissive fallbacks.
4. **Everything tenant-scoped.** Every model, query and event carries `organizationId`;
   authorization is re-verified server-side against the URL organization.
5. **Trust tiers are explicit.** Native tools (trusted code), first-party integrations
   (reviewed adapters), third-party tools (untrusted, sandboxed + approved).
6. **Observability is a feature.** Every execution stage emits correlated logs, metrics
   and durable events; operators can inspect without database access.
7. **Compatibility first.** Reuse Employee, Task, Session, Approval, Receipt,
   WorkerHeartbeat, RealtimeEvent. Add models only where a concrete capability requires them.

## 2. System context

```mermaid
flowchart LR
  Human[Human owner / operator]
  subgraph Platform[AI Coworker Platform]
    Web[Operations Console<br/>React]
    API[API Gateway<br/>REST + WS]
    Worker[Agent Workers]
    Mongo[(MongoDB)]
    Redis[(Redis)]
    Docker[[Docker sandbox]]
  end
  LLM[LLM Providers<br/>DeepSeek/Qwen/OpenAI/compatible]
  Ext[External integration APIs]
  S3[(S3 artifacts)]

  Human --> Web --> API
  API --> Mongo
  API --> Redis
  API <-->|jobs| Worker
  Worker --> Mongo
  Worker --> Redis
  Worker --> LLM
  Worker --> Docker
  Worker --> Ext
  API --> S3
  Worker --> S3
  API -->|durable events| Web
```

## 3. Containers / components

```mermaid
flowchart TB
  subgraph apps/api
    GW[API Gateway<br/>helmet, CORS, rate limits]
    AUTH[AuthN/AuthZ<br/>JWT + org RBAC]
    TR[Task Routes]
    AR[Approval Routes]
    ER[Employee/Agent Routes]
    TLR[Tool Routes]
    EVR[Event Routes]
    WSS[WS Gateway<br/>rooms + replay]
    REC[Recovery Scheduler<br/>stuck tasks + approvals]
    QP[Queue Producer]
    OBS[Ops API<br/>health + metrics]
  end
  subgraph apps/worker
    WR[Worker Registry<br/>heartbeat]
    EW[Execution Worker]
    OW[Orchestration Worker<br/>reserved]
    HOST[Runtime Host<br/>ports + wiring]
  end
  subgraph packages/agent-runtime
    RM[Runtime Manager]
    AL[Agent Loop]
    EX[Tool Executor]
    PM[Permission Engine]
    AP[Approval Port]
    RC[Receipt Port]
    REG[Tool Registry]
    SBX[Sandbox Manager]
    PR[Provider Registry]
    META[Model Metadata]
  end
  subgraph packages/database
    MODELS[(Models)]
    OUTBOX[Event Outbox]
    FENCE[Fencing + Leases]
    GRANT[Grant Lifecycle]
  end
  subgraph apps/web
    CONSOLE[Operations Console]
  end

  GW --> AUTH --> TR & AR & ER & TLR & EVR & OBS
  TR --> QP --> Redis[(Redis)]
  Redis --> EW --> HOST --> RM --> AL
  AL --> EX --> PM --> AP --> RC --> MODELS
  EX --> REG
  EX --> SBX
  RM --> PR --> META
  RM --> MODELS
  RM --> FENCE
  REC --> MODELS
  REC --> QP
  RM --> OUTBOX --> WSS
  CONSOLE --> GW
  CONSOLE <--> WSS
  WR --> MODELS
```

**Existing vs proposed**

| Component | Status | Note |
|---|---|---|
| API Gateway, Auth, Task/Approval/Employee/Tool/Event routes, WS gateway | EXISTS | hardened in P29-1 |
| Recovery scheduler | EXISTS | extended for delegation and budgets |
| RuntimeManager, AgentLoop, ToolExecutor, PermissionEngine | EXISTS | extended, not rewritten |
| Worker registry / execution worker | EXISTS | health + metrics added |
| Orchestration worker | EXISTS but unused | decision required (ADR-004) |
| Agent Registry / Profiles | **PROPOSED** | extends Employee; adds roles/capabilities/version history |
| Delegation service | **PROPOSED** | child tasks + context handoff |
| Tool Integration Layer | **PROPOSED** | ToolInstallation + adapters + credentials |
| Credential Vault | **PROPOSED** | envelope encryption, per-org |
| Metrics/Ops API | **PROPOSED** | Prometheus + `/ops/health` |
| Reconciliation console | **PROPOSED** | uncertain receipts + admin actions |
| Audit log | **PROPOSED** | security/admin events |

## 4. Agent execution sequence (current + budgets)

```mermaid
sequenceDiagram
  autonumber
  participant API
  participant Q as Redis/BullMQ
  participant W as Worker
  participant DB as MongoDB
  participant RM as RuntimeManager
  participant AL as AgentLoop
  participant LLM as Provider
  participant EX as ToolExecutor

  API->>DB: task queued (CAS)
  API->>Q: enqueue task-<id>
  Q->>W: deliver job
  W->>DB: claimTaskExecution → generation+1, owner
  W->>DB: load employee (agent profile)
  W->>RM: executeTask
  RM->>DB: find/create session
  RM->>AL: run(messages, limits)
  loop until terminal
    AL->>LLM: chat completion (budget check first)
    alt tool call
      AL->>EX: execute(tool, fence)
      EX->>DB: ownership + receipt + lease
      EX->>DB: receipt completed/failed/uncertain
    end
  end
  RM->>DB: fenced markCompleted / markFailed / waiting
  RM->>DB: append durable event
  W->>Q: ack job
```

## 5. Delegation sequence (proposed)

```mermaid
sequenceDiagram
  autonumber
  participant P as Parent Agent (Runtime)
  participant SVC as DelegationService
  participant DB as MongoDB
  participant Q as Queue
  participant C as Child Worker
  participant CP as Child Runtime

  P->>SVC: delegate(role, goal, contextSlice, budget)
  SVC->>DB: validate policy (depth, fan-out, tools, org)
  SVC->>DB: create child Task (parentTaskId, depth+1, budget)
  SVC->>DB: link parent/child execution edge
  SVC->>Q: enqueue child task
  SVC-->>P: childTaskId
  Q->>C: deliver
  C->>CP: execute child with child-scoped tools
  CP->>DB: child terminal + structured result
  CP->>DB: durable event (child.completed)
  P->>SVC: inspect(childTaskId) / await result
  SVC-->>P: status + result (sanitized)
```

## 6. Tool execution sequence (proposed external tools)

```mermaid
sequenceDiagram
  autonumber
  participant AL as AgentLoop
  participant EX as ToolExecutor
  participant REG as ToolRegistry
  participant PM as PermissionEngine
  participant AP as ApprovalEngine
  participant V as CredentialVault
  participant AD as IntegrationAdapter
  participant DB as Receipts

  AL->>EX: execute(call, fence)
  EX->>REG: resolve(name, version, agent scope)
  EX->>PM: evaluate(tool, agent, policy)
  alt requires approval
    EX->>AP: createOrGetPending
    EX-->>AL: approval_required (suspend)
  end
  EX->>DB: receipt begin (idempotency key)
  EX->>DB: acquire side-effect lease
  EX->>V: resolve credential (org-scoped, audited)
  EX->>AD: invoke with timeout/cancellation
  AD-->>EX: result
  EX->>DB: receipt complete (or uncertain)
  EX->>DB: release lease
```

## 7. Approval & recovery sequence

```mermaid
sequenceDiagram
  autonumber
  participant U as User
  participant API
  participant DB
  participant REC as Recovery
  participant W as Worker

  Note over DB: approval pending (expiresAt)
  U->>API: approve
  API->>DB: CAS pending→approved
  API->>DB: task queued (if waiting)
  API->>W: enqueue
  alt crashed before resume
    REC->>DB: find approved+unconsumed
    REC->>DB: if receipt interrupted → cancel + uncertain
    REC->>DB: else requeue task
  end
  W->>DB: claim generation
  W->>DB: claim grant (session+toolCall+gen)
  W->>DB: execute tool (fenced, leased)
  W->>DB: consume grant once
```

## 8. Event & observability flow

```mermaid
flowchart LR
  R[Runtime events] --> P[Publisher]
  T[Task/Approval services] --> P
  P --> O[(RealtimeEvent outbox<br/>sequence per org)]
  P --> RS[(Redis channel)]
  O --> REPLAY[GET /events?after]
  RS --> WS[WS gateway]
  REPLAY --> WS
  WS --> UI[Console live view]
  O --> SWEEP[Outbox sweeper<br/>retry unpublished]
  R --> LOG[Structured logs<br/>correlationId]
  R --> MET[Metrics registry]
  MET --> OPS[/ops/metrics]
```

## 9. Component responsibilities & boundaries

| Component | Responsibility | Must not |
|---|---|---|
| API Gateway | HTTP surface, validation, auth, rate limits, request context | execute agent logic |
| AuthN/AuthZ | JWT verification, org RBAC, agent-scoped principal | trust client-provided org/role |
| Agent Registry | CRUD for agent profiles (Employee), versions, capabilities | run executions |
| Runtime Manager | claim, session, context, limits, terminal writes, approval resume | call tools directly |
| Agent Loop | model/tool iteration, budget enforcement | decide authorization |
| Tool Executor | registry→permission→approval→receipt→sandbox pipeline | bypass approval/permission |
| Permission Engine | default-deny policy evaluation | read LLM output as authority |
| Approval Engine | pending/claimed/consumed lifecycle, expiry | auto-grant |
| Tool Integration Layer | external adapters, credential resolution, health | store plaintext secrets |
| Sandbox Manager | isolated execution, fail-closed | fall back to host silently |
| Receipt/Reconciliation | idempotency, uncertain outcomes, operator resolution | auto-retry uncertain non-idempotent |
| Event Outbox | durable sequencing + replay | lose events on crash |
| Observability | logs/metrics/health/audit | contain secrets |
| Console | operations UX | be the source of truth |

## 10. Architectural decisions introduced here

| Decision | Rationale | ADR |
|---|---|---|
| Employee remains the Agent entity; extend with role/capabilities/version history | Avoid renaming churn and duplicate models | ADR-001 |
| Delegation = child Task with parent/depth/budget fields + service | Reuses one orchestrator and existing recovery | ADR-002 |
| No MCP in 2.9 core; adapter boundary prepared | No concrete demand; MCP adds attack surface and session state | ADR-003 |
| Two queues kept; orchestration queue either used for delegation or removed | Dead queue confuses ops | ADR-004 |
| Metrics via Prometheus text endpoint, not MongoDB rows | Cheap, standard, no write amplification | ADR-006 |
| Replica set optional, not required | CAS design already works standalone | ADR-007 |
| Memory scopes removed or explicitly deferred | Unused schema misleads | ADR-013 |

See `08-architecture-decisions.md` for alternatives and trade-offs.
