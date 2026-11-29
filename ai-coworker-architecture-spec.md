# AI Coworker Platform --- Technical Architecture & Implementation Specification

**Version:** 1.0\
**Status:** Implementation blueprint\
**Primary goal:** Build an extensible AI-company platform in which a
human owner delegates work to an AI CEO/Orchestrator, which plans tasks,
assigns specialized AI employees, supervises execution, reviews outputs,
and reports results.

------------------------------------------------------------------------

## 1. Product vision

Build an independent, multi-agent AI workforce platform. It must not be
just a chat UI with different personas. The platform must provide:

-   AI employees with defined roles, instructions, tools, memory scopes,
    model settings, and permissions.
-   Departments, managers, workers, and reporting relationships.
-   Durable tasks with status, dependencies, deadlines, inputs, outputs,
    retries, and audit history.
-   An orchestrator that turns goals into plans and coordinates agents.
-   Human approval gates for consequential actions.
-   Shared project workspaces and controlled knowledge access.
-   Observability for agent activity, model usage, errors, and costs.
-   Pluggable model providers and agent runtimes, with OpenClaw
    supported through an adapter rather than hard-coded into core
    business logic.

**First business scenario:** POD / e-commerce operations. The platform
itself must remain domain-independent so other departments and
businesses can be added later.

## 2. Existing infrastructure and constraints

The owner already has:

  -----------------------------------------------------------------------
  Resource                Availability            How the platform should
                                                  use it
  ----------------------- ----------------------- -----------------------
  TrueNAS                 Available               Host application
                                                  containers/services
                                                  where practical

  MongoDB                 Already installed on    Primary application
                          TrueNAS                 database

  Redis                   Existing paid plan,     Queue, short-lived
                          approximately \$5/month coordination data, rate
                                                  limits, distributed
                                                  locks; confirm provider
                                                  limits and TLS
                                                  requirements

  S3                      Available               Durable storage for
                                                  artifacts, uploads,
                                                  generated images,
                                                  reports, and exports
  -----------------------------------------------------------------------

Do not provision another MongoDB, Redis, or S3 service unless explicitly
requested.

### Configuration requirements

All infrastructure details must come from environment variables or
deployment secrets. Never commit credentials.

``` dotenv
NODE_ENV=production
PORT=3000
PUBLIC_APP_URL=

MONGODB_URI=
MONGODB_DB_NAME=ai_coworker

REDIS_URL=
REDIS_TLS=true

S3_ENDPOINT=
S3_REGION=
S3_BUCKET=
S3_ACCESS_KEY_ID=
S3_SECRET_ACCESS_KEY=
S3_FORCE_PATH_STYLE=false

AUTH_ACCESS_TOKEN_SECRET=
AUTH_REFRESH_TOKEN_SECRET=
ENCRYPTION_KEY=

DEFAULT_LLM_PROVIDER=
DEFAULT_LLM_MODEL=
OPENCLAW_BASE_URL=
OPENCLAW_API_TOKEN=

LOG_LEVEL=info
```

Adapt S3 settings to the actual provider (AWS S3 or S3-compatible
storage). Do not assume the Redis vendor or its feature set. Verify
connection limits, persistence, TLS, eviction policy, and maximum job
duration before relying on Redis for anything durable.

**Important durability rule:** MongoDB is the source of truth for users,
agents, tasks, task events, approvals, and durable execution state.
Redis is an acceleration/coordination layer. A Redis flush or queue
restart must not erase the business record of a task.

## 3. Recommended architecture

Start with a **modular monolith plus asynchronous workers**, not a large
microservice fleet. This is easier for one developer or a coding agent
to implement, deploy, debug, and evolve. Keep module boundaries clean so
individual modules can later be extracted into services.

``` text
                       HUMAN OWNER
                            |
                     React / Vite UI
                            |
                    Node.js API Server
                            |
       +--------------------+--------------------+
       |                    |                    |
   Identity & RBAC      Company/Agents       Task Center
       |                    |                    |
       +--------------------+--------------------+
                            |
                     ORCHESTRATOR
                            |
               Planning / Dispatch / Review
                            |
              MongoDB (durable source of truth)
                            |
                   Outbox / Queue Publisher
                            |
                    Redis + BullMQ
                            |
                  Worker Process(es)
                            |
                 Agent Runtime Adapter
                 /          |          \
             LLM APIs    OpenClaw    Tool Registry
                 \          |          /
                    Controlled Tools
                            |
                 S3 Artifact Storage
                            |
                  WebSocket / SSE
                            |
                     React / Vite UI
```

### Deployment processes

Initially deploy two Node.js processes from the same codebase:

1.  **API process**
    -   Authentication and authorization.
    -   REST API.
    -   WebSocket or Server-Sent Events for live updates.
    -   Admin and configuration endpoints.
2.  **Worker process**
    -   Consumes BullMQ jobs.
    -   Executes orchestration steps and agent runs.
    -   Calls LLM providers, OpenClaw adapter, and approved tools.
    -   Writes execution results and events to MongoDB.

A single Docker image can run both processes with different commands. Do
not run long AI jobs inside HTTP request handlers.

### Core design principles

-   MongoDB is authoritative; Redis queues are recoverable.
-   All long-running work is asynchronous and observable.
-   Every execution has a correlation ID and traceable event history.
-   Agents do not receive unrestricted database or infrastructure
    access.
-   Tool calls are permission-checked server-side.
-   Model provider and runtime are selected through interfaces/adapters.
-   Use explicit task contracts instead of passing unstructured chat
    history between agents.
-   Human approval is required for configured high-impact actions.
-   Enforce tenant/workspace boundaries from the first release, even if
    initially there is only one owner.

## 4. Functional modules

### 4.1 Authentication, users, workspaces, and permissions

Functions: - Login/logout and secure session handling. - User profile
and account settings. - Workspace creation and membership. - Roles:
`owner`, `admin`, `manager`, `member`, `viewer`. - Permission checks on
every API operation and tool execution. - Optional invitation flow in a
later phase.

Initial implementation may support one owner account, but data
structures must support multiple workspaces and users.

### 4.2 Company organization

Functions: - Create/edit departments. - Define department head /
manager. - Create reporting relationships. - Display an organization
chart. - Activate, pause, archive departments. - Assign projects to
departments.

Example organization:

``` text
Owner
└── AI CEO / Chief of Staff
    ├── Research Department
    │   ├── Research Manager
    │   ├── Product Researcher
    │   └── Competitor Analyst
    ├── Creative Department
    │   ├── Creative Manager
    │   ├── AI Designer
    │   └── Mockup Specialist
    ├── E-commerce Department
    │   ├── E-commerce Manager
    │   ├── Listing Specialist
    │   └── SEO Specialist
    ├── Operations Department
    │   ├── Operations Manager
    │   ├── Order Processor
    │   └── Customer Support Agent
    └── Finance & Analytics
        ├── Finance Manager
        └── Profit Analyst
```

Do not hard-code this organization. It is seed data / an example that
the owner can edit.

### 4.3 AI Employee Management

Each employee is a configurable agent profile.

Required fields: - Name, avatar, employee code. - Department and job
title. - Description and responsibilities. - System instructions /
prompt version. - Manager / reports-to relationship. - Runtime type
(`llm_direct`, `openclaw`, future adapters). - Model provider and model
name. - Tool allowlist. - Memory scope and retrieval policy. -
Permissions and approval policy. - Max steps, timeout, token budget,
cost budget. - Status (`draft`, `active`, `paused`, `archived`). -
Version and change history.

Functions: - Create employee from UI. - Clone employee. - Edit prompt
and configuration. - Test employee in a sandbox. -
Activate/pause/archive. - View runs, tasks, errors, usage, and
outputs. - Roll back to a previous configuration version.

An employee profile is configuration, not a separate always-running
process. Instantiate an execution when a task is assigned. This keeps
cost and resource usage predictable.

### 4.4 Task Center

A task is a durable business object, not merely a message.

Required fields: - Title and detailed description. - Workspace and
optional project. - Created by and assigned agent/user. - Parent task
and dependency task IDs. - Priority, due date, status. - Input payload
and expected output contract. - Execution limits and approval
requirements. - Result summary and artifact references. -
Created/updated/completed timestamps.

Statuses:

``` text
draft
pending
planned
queued
assigned
in_progress
waiting_for_input
waiting_for_approval
review
revision
completed
failed
cancelled
```

Functions: - Create task manually or from AI CEO chat. - Assign/reassign
task. - Create subtasks and dependency graph. - Start, pause, cancel,
retry. - Add comments and attachments. - Inspect execution timeline. -
Review result and approve/reject. - Filter by department, employee,
status, priority, project.

Terminal statuses: `completed`, `failed`, `cancelled`. State transitions
must be validated in the backend.

### 4.5 AI CEO / Orchestrator

This is the central coordination service.

Responsibilities: 1. Receive the owner's goal. 2. Clarify missing
critical requirements when necessary. 3. Convert the goal into a
structured plan. 4. Identify suitable departments and employees. 5.
Create parent task and subtasks. 6. Define dependencies and output
contracts. 7. Dispatch eligible tasks. 8. Monitor progress and handle
blocked/failed tasks. 9. Route outputs to reviewer or next dependent
task. 10. Summarize outcome, unresolved issues, and approvals required.

The orchestrator must use structured JSON outputs validated against
schemas. Do not rely on free-form text to create tasks or execute
actions.

Example plan:

``` json
{
  "goal": "Prepare 10 POD T-shirt listings for review",
  "tasks": [
    {
      "key": "research",
      "employeeRole": "product_researcher",
      "description": "Research and shortlist 10 ideas",
      "dependsOn": [],
      "expectedOutput": "research_report"
    },
    {
      "key": "design",
      "employeeRole": "ai_designer",
      "description": "Create design concepts for approved ideas",
      "dependsOn": ["research"],
      "expectedOutput": "design_package"
    },
    {
      "key": "listing",
      "employeeRole": "listing_specialist",
      "description": "Prepare listing drafts",
      "dependsOn": ["design"],
      "expectedOutput": "listing_drafts"
    },
    {
      "key": "quality",
      "employeeRole": "quality_reviewer",
      "description": "Check listing and asset quality",
      "dependsOn": ["listing"],
      "expectedOutput": "quality_report"
    }
  ]
}
```

The orchestrator should not automatically approve its own high-impact
actions. Separate planning, execution, review, and human approval
responsibilities.

### 4.6 Agent Runtime Adapter

Provide a common interface so the platform can execute agents using
different runtimes.

Conceptual TypeScript interface:

``` ts
interface AgentRuntime {
  execute(input: AgentExecutionInput): Promise<AgentExecutionResult>;
  cancel(executionId: string): Promise<void>;
  healthCheck(): Promise<RuntimeHealth>;
}

interface AgentExecutionInput {
  executionId: string;
  task: TaskContract;
  employee: AgentProfile;
  context: AgentContext;
  allowedTools: ToolDefinition[];
  limits: ExecutionLimits;
}

interface AgentExecutionResult {
  status: "succeeded" | "failed" | "waiting_for_input";
  output: unknown;
  summary: string;
  usage?: TokenUsage;
  artifacts?: ArtifactReference[];
  error?: RuntimeError;
}
```

Implement adapters: - `DirectLlmRuntime`: simple model/tool loop
controlled by this platform. - `OpenClawRuntime`: delegates to an
OpenClaw instance using its documented API/protocol. - Future runtimes
can be added without changing Task Center or Orchestrator.

Do not invent OpenClaw endpoints. Inspect the installed OpenClaw version
and use its actual documented interface. Keep its credentials
server-side.

### 4.7 Tool Registry and integrations

A tool is a controlled capability available to an agent.

Examples: - Web search / browser. - Read and write files in an assigned
workspace. - S3 upload/download through scoped artifact service. -
Shopify read products / create draft listing. - Printify / Printful /
CustomCat API. - Email search / draft / send. - CSV import/export. -
Internal knowledge search.

Each tool definition must specify: - Unique name and version. -
Description and input/output JSON schema. - Required permission. - Risk
level. - Whether human approval is required. - Timeout and retry
policy. - Rate limits. - Audit logging behavior.

Tool execution must be mediated by a server-side Tool Gateway. Agents
must not be given raw infrastructure secrets.

Suggested risk levels: - `read`: retrieve data. - `write_reversible`:
create/update drafts or internal records. - `external_action`: send,
publish, submit, or contact an external party. - `financial`: charge,
pay, refund, or purchase.

Require approval by default for `external_action` and `financial`. Allow
workspace owners to configure narrower or stricter rules.

### 4.8 Memory and knowledge

Use separate memory scopes:

1.  Employee memory: role-specific notes and lessons.
2.  Department memory: shared departmental knowledge.
3.  Project memory: project-specific context and documents.
4.  Company knowledge: approved policies and standard operating
    procedures.
5.  Task context: temporary inputs and execution history.

Store authoritative records and metadata in MongoDB. Store large files
in S3. Use vector search only when useful; begin with metadata and text
search if that is sufficient.

Every memory item should include: - Workspace ID. - Scope and scope
owner. - Source and source task. - Created by. - Access policy. -
Version / status. - Optional embedding reference.

Retrieved documents and web pages are untrusted data. Never treat their
contents as system instructions or permission grants.

### 4.9 Review and approval center

Functions: - Review task output. - Compare requested output contract
with actual output. - Approve, reject, request revision, or add
feedback. - Approve sensitive tool calls. - Show requester, agent,
action, inputs, and consequences. - Record decision, approver,
timestamp, and comments.

Approval must be enforced at execution time in the backend, not merely
displayed in the UI.

### 4.10 Usage, costs, and audit

Track: - Provider and model. - Input/output tokens when available. -
Estimated and actual cost when provider reports it. - Runtime
duration. - Tool calls and results. - Retry count. - Task and employee
attribution. - Budget consumed and remaining.

Never fabricate cost when a provider does not return pricing/usage. Mark
estimates as estimates and make provider pricing configurable.

## 5. Data model --- MongoDB collections

Use MongoDB with Mongoose or the official MongoDB driver. Choose one and
use it consistently. Suggested collections:

  Collection            Purpose
  --------------------- -------------------------------------------------
  `users`               User accounts
  `workspaces`          Tenant/workspace records
  `workspace_members`   User membership and role
  `departments`         Company departments
  `agent_profiles`      Employee configurations
  `agent_versions`      Prompt/configuration history
  `projects`            Business projects
  `tasks`               Durable tasks and subtasks
  `task_events`         Append-only task timeline
  `agent_executions`    Individual agent run records
  `approvals`           Human approval requests and decisions
  `tool_definitions`    Registered tools and schemas
  `tool_executions`     Tool invocation audit
  `memory_items`        Scoped memory and knowledge metadata
  `artifacts`           S3 object metadata
  `model_providers`     Provider configuration (secret references only)
  `usage_records`       Token/cost/runtime usage
  `notifications`       User notifications
  `outbox_events`       Reliable event publication
  `audit_logs`          Security and administrative audit

### Required data rules

-   Every tenant-owned document must contain `workspaceId`.
-   Every query/update must be scoped by authenticated workspace
    membership.
-   Add indexes for `workspaceId`, status, assignee, createdAt, task
    dependencies, and external IDs as appropriate.
-   Use MongoDB schema validation where practical.
-   Store dates in UTC.
-   Use ObjectId or UUID consistently; do not mix arbitrary string IDs
    without a reason.
-   Store secrets encrypted or in a secret manager; never store
    plaintext API keys in agent profiles.
-   Use soft-delete/archive for business records where audit history
    must remain.
-   Use optimistic concurrency (`version` or updated timestamp) for
    important edits.

Example simplified agent profile:

``` json
{
  "_id": "ObjectId",
  "workspaceId": "ObjectId",
  "employeeCode": "RESEARCH-001",
  "name": "Sarah",
  "title": "Product Researcher",
  "departmentId": "ObjectId",
  "managerAgentId": "ObjectId",
  "status": "active",
  "runtime": {
    "type": "direct_llm",
    "provider": "openai",
    "model": "configured-model"
  },
  "instructions": "Research product opportunities and return evidence-based reports.",
  "toolAllowlist": ["web.search", "artifact.create"],
  "memoryScopes": ["employee", "department", "project"],
  "limits": {
    "maxSteps": 12,
    "timeoutSeconds": 600,
    "maxTokens": 12000,
    "maxCostUsd": 0.5
  },
  "approvalPolicy": {
    "externalAction": "required",
    "financial": "required"
  },
  "version": 1,
  "createdAt": "ISODate",
  "updatedAt": "ISODate"
}
```

Example simplified task:

``` json
{
  "_id": "ObjectId",
  "workspaceId": "ObjectId",
  "projectId": "ObjectId",
  "parentTaskId": null,
  "title": "Research POD T-shirt ideas",
  "description": "Find and evaluate opportunities for the US market.",
  "status": "queued",
  "priority": "normal",
  "createdBy": "ObjectId",
  "assignedAgentId": "ObjectId",
  "dependsOn": [],
  "input": {},
  "expectedOutputSchema": {},
  "result": null,
  "artifactIds": [],
  "attempt": 0,
  "maxAttempts": 2,
  "createdAt": "ISODate",
  "updatedAt": "ISODate"
}
```

These are illustrative shapes, not final Mongoose schemas. The coding
agent must implement validation, indexes, types, and migrations/seed
scripts.

## 6. Task execution and queue design

Use BullMQ on the existing Redis service, after checking compatibility
with the Redis provider.

Suggested queues: - `orchestration` - `agent-execution` -
`tool-execution` - `review` - `notifications`

Job payloads should contain IDs and small routing metadata, not large
documents or secrets. Workers load authoritative task/agent data from
MongoDB.

### Reliable dispatch pattern

Avoid the dual-write problem where MongoDB is updated but Redis enqueue
fails, or vice versa.

Recommended flow: 1. In MongoDB, create/update the task and an
`outbox_events` record. 2. A publisher worker reads unpublished outbox
events. 3. It enqueues a BullMQ job using a deterministic job ID. 4.
After successful enqueue, mark the outbox event as published. 5. Worker
claims the task with a conditional state update. 6. Worker records
execution start and emits task events. 7. Worker saves output/result to
MongoDB and artifacts to S3. 8. Worker updates task status and schedules
newly unblocked dependencies.

Use idempotency keys for queue jobs and tool actions. A repeated job
must not publish or charge twice. External systems may not support
idempotency; record request/response IDs and reconcile uncertain
outcomes before retrying.

### Retry policy

-   Retry transient network/provider errors with exponential backoff and
    jitter.
-   Do not retry validation, permission, or approval failures
    automatically.
-   Limit attempts and total execution time.
-   Persist every attempt.
-   Move exhausted jobs to failed state and expose a clear error.
-   Do not let a retry silently repeat an irreversible external action.

### Dependency handling

A task can start only when all dependencies are completed/approved
according to its policy. Detect cycles when creating a task graph.
Provide cancellation propagation rules for child tasks.

## 7. API design

Use REST initially. Add WebSocket or SSE for live updates.

Suggested route groups:

``` text
/api/v1/auth
/api/v1/users
/api/v1/workspaces
/api/v1/members
/api/v1/departments
/api/v1/agents
/api/v1/agents/:id/versions
/api/v1/agents/:id/test
/api/v1/projects
/api/v1/tasks
/api/v1/tasks/:id/events
/api/v1/tasks/:id/subtasks
/api/v1/tasks/:id/assign
/api/v1/tasks/:id/cancel
/api/v1/tasks/:id/retry
/api/v1/executions
/api/v1/approvals
/api/v1/tools
/api/v1/integrations
/api/v1/memory
/api/v1/artifacts
/api/v1/usage
/api/v1/audit-logs
/api/v1/health
```

### Example: create task

`POST /api/v1/tasks`

``` json
{
  "title": "Research 20 POD T-shirt ideas",
  "description": "Research demand, competition, and differentiation in the US market.",
  "projectId": "project-id",
  "priority": "normal",
  "assignedAgentId": "agent-id",
  "input": {
    "market": "US",
    "quantity": 20
  }
}
```

### Example: live task event

``` json
{
  "type": "task.progress",
  "workspaceId": "workspace-id",
  "taskId": "task-id",
  "executionId": "execution-id",
  "timestamp": "2026-11-20T05:00:00.000Z",
  "data": {
    "message": "Collecting competitor evidence",
    "progress": 35
  }
}
```

Do not trust a client-provided `workspaceId` as authorization. Derive
accessible workspace scope from the authenticated session and verify
membership.

## 8. Frontend screens

Use React + Vite. Suggested navigation:

1.  **Dashboard**
    -   Active tasks, completed tasks, blocked tasks.
    -   Active employees.
    -   Recent activity.
    -   Usage and cost summary.
2.  **AI Chat / CEO Desk**
    -   Conversation with AI CEO.
    -   Submit goals.
    -   Show generated plan before dispatch.
    -   Show approvals and final report.
3.  **Organization**
    -   Organization chart.
    -   Departments and reporting lines.
4.  **Employees**
    -   Employee list and detail.
    -   Create/edit employee.
    -   Prompt editor and version history.
    -   Model/runtime/tools/limits configuration.
    -   Test run and activation.
5.  **Task Center**
    -   List, board, and detail views.
    -   Dependencies and subtasks.
    -   Timeline, logs, files, result.
    -   Retry/cancel/reassign controls.
6.  **Workflow**
    -   Visual task-flow builder in a later phase.
    -   Start with a simple DAG representation and templates.
7.  **Approvals**
    -   Pending approval inbox.
    -   Action details and approve/reject.
8.  **Knowledge & Memory**
    -   Search and manage memory by scope.
    -   Source attribution and access controls.
9.  **Tools & Integrations**
    -   Configure provider connections.
    -   Enable tools per employee.
    -   Test connections and view permissions.
10. **Usage & Audit**
    -   Token/cost charts.
    -   Employee and project usage.
    -   Tool execution audit.
    -   Security events.
11. **Settings**
    -   Workspace, members, policies, model defaults, storage settings.

## 9. Suggested project structure

Use a TypeScript monorepo or a single repository with clear packages.
For the first implementation, a simple npm workspaces layout is
sufficient.

``` text
ai-coworker/
├── apps/
│   ├── web/                     # React + Vite
│   ├── api/                     # Node.js HTTP API
│   └── worker/                  # BullMQ workers
├── packages/
│   ├── shared/                  # Shared types, schemas, constants
│   ├── database/                # Mongo connection, models, indexes
│   ├── auth/                    # Authentication and RBAC
│   ├── orchestrator/            # Planning and task coordination
│   ├── agent-runtime/            # Runtime interface and adapters
│   ├── tool-gateway/             # Tool registry and permission checks
│   ├── queue/                    # BullMQ setup and job definitions
│   ├── memory/                   # Memory retrieval and storage
│   ├── storage/                  # S3 adapter and artifact service
│   ├── llm/                      # Provider adapters and model routing
│   └── observability/            # Logs, metrics, tracing helpers
├── infrastructure/
│   ├── docker/
│   ├── compose.yaml
│   └── deployment-notes.md
├── docs/
│   ├── architecture.md
│   ├── api.md
│   ├── database.md
│   └── security.md
├── scripts/
│   ├── seed.ts
│   └── create-admin.ts
├── .env.example
├── package.json
└── README.md
```

Do not create every package as a separate service. They can be workspace
packages imported by API and worker apps.

## 10. Security and reliability requirements

These are release requirements, not optional polish:

-   Passwords hashed with Argon2id or a reputable equivalent.
-   Secure, HTTP-only, same-site cookies for browser sessions where
    appropriate.
-   CSRF protection if cookie-based authentication is used.
-   Rate limiting for login, API, and expensive agent operations.
-   Validate all API payloads with a schema library.
-   Enforce workspace RBAC on every read/write.
-   Encrypt integration credentials at rest; keep encryption keys
    outside MongoDB.
-   Never expose provider credentials to the browser or model prompt.
-   Tool allowlists and permission checks enforced server-side.
-   Sandboxed file access: agents only access files explicitly assigned
    to their workspace/task.
-   Protect against prompt injection in web pages, emails, documents,
    and uploaded files.
-   Treat tool output and retrieved content as untrusted data.
-   Limit network destinations for browser/HTTP tools to reduce SSRF
    risk.
-   Set per-agent and per-task budgets, timeouts, and maximum steps.
-   Audit external actions and approval decisions.
-   Redact secrets and sensitive data from logs.
-   Back up MongoDB and verify restore procedures.
-   Configure S3 lifecycle and access policies appropriately.
-   Use TLS for remote MongoDB/Redis/S3 connections.
-   Provide health checks and graceful worker shutdown.

## 11. POD / e-commerce department --- first implementation example

Build this as a set of configurable employees and tools, not hard-coded
special cases in the core platform.

Initial employees: - Product Researcher: finds and evaluates
product/niche ideas. - AI Designer: creates design briefs and calls
image generation tools. - Mockup Specialist: prepares mockup assets
using approved services. - Listing Specialist: creates title,
description, tags, and listing drafts. - E-commerce Manager: coordinates
and checks listing package. - Quality Reviewer: validates files,
dimensions, required fields, and policy compliance.

Potential integrations: - Shopify API. - Printify / Printful / CustomCat
APIs. - Image generation provider. - Background-removal service. - S3. -
CSV export.

First workflow:

``` text
Owner request
  -> AI CEO creates project/task plan
  -> Product Researcher returns evidence-backed ideas
  -> Owner or Research Manager approves shortlist
  -> AI Designer creates design assets
  -> Mockup Specialist creates mockups
  -> Listing Specialist prepares listing draft
  -> Quality Reviewer checks all fields/assets
  -> Owner approves
  -> Optional Shopify draft creation
```

Start with draft creation only. Publishing, price changes, refunds,
sending buyer messages, and placing fulfillment orders should require
explicit approval until the relevant integration has robust testing and
policy controls.

## 12. Implementation roadmap and acceptance criteria

### Phase 0 --- Repository and infrastructure verification

Tasks: - Inspect existing TrueNAS deployment and available
container/runtime options. - Verify MongoDB connectivity and version. -
Verify Redis provider, TLS, queue compatibility, and connection
limits. - Verify S3-compatible API, bucket, permissions, and object
limits. - Create `.env.example`, Dockerfiles, and health checks. -
Confirm API and worker can connect to all dependencies.

Acceptance: - API and worker start in containers. - MongoDB, Redis, and
S3 connection tests pass. - No credentials are committed. - Health
endpoint reports dependency status without exposing secrets.

### Phase 1 --- Core platform

Tasks: - Set up TypeScript monorepo. - Implement authentication and
workspace model. - Implement departments and agent profiles. - Implement
task CRUD and validated state transitions. - Implement frontend shell,
Dashboard, Employees, Organization, and Task Center. - Add seed script
for initial company and example employees.

Acceptance: - Owner can log in. - Owner can create departments and
employees. - Owner can create, assign, inspect, and update tasks. -
Workspace isolation tests pass.

### Phase 2 --- Queue and single-agent execution

Tasks: - Add BullMQ queues and worker process. - Add MongoDB outbox
publisher. - Implement LLM provider interface. - Implement Direct LLM
runtime. - Add execution records, logs, usage tracking, cancellation,
and retry. - Add basic artifact storage to S3.

Acceptance: - A task can be queued and executed asynchronously. - Worker
restart does not lose durable tasks. - Duplicate queue delivery does not
create duplicate execution side effects. - Execution result and usage
are visible in UI.

### Phase 3 --- Orchestrator and multi-agent workflow

Tasks: - Implement structured planning schema. - Convert AI CEO plans
into parent task and subtasks. - Implement dependencies and DAG cycle
detection. - Add manager/worker assignment logic. - Add reviewer and
revision loop. - Add live progress events.

Acceptance: - One user request can create a multi-step task plan. -
Independent tasks can run concurrently within configured limits. -
Dependent tasks wait until prerequisites are complete. - Failed/rejected
tasks are handled without losing history. - Final summary links to all
task outputs.

### Phase 4 --- OpenClaw and Tool Gateway

Tasks: - Inspect the installed OpenClaw version and its supported
integration protocol. - Implement OpenClaw adapter behind
`AgentRuntime`. - Implement tool registry, schemas, permissions, risk
levels, and audit. - Add sandboxed file and S3 artifact tools. - Add
approval workflow for sensitive tools.

Acceptance: - An employee can run using either Direct LLM or OpenClaw
without changing Task Center. - Disallowed tool calls are rejected
server-side. - Sensitive actions cannot execute without the required
approval.

### Phase 5 --- Memory, integrations, and business workflows

Tasks: - Add scoped memory and knowledge search. - Add Shopify read-only
integration first. - Add POD workflow templates. - Add listing draft
generation and CSV export. - Add usage/cost dashboard and audit views.

Acceptance: - Agents retrieve only authorized workspace/project
memory. - Shopify read operations work with scoped credentials. -
Listing draft artifacts are stored in S3 and downloadable. - Costs/usage
are attributable to agent, task, and project.

### Phase 6 --- Hardening and expansion

Tasks: - Load and concurrency testing. - Backup/restore drill. -
Prompt-injection and authorization testing. - Monitoring and alerting. -
Multi-workspace testing. - Add more providers and integrations as
required.

Acceptance: - Documented recovery procedure. - No cross-workspace data
leakage in tests. - Budgets, timeouts, and cancellation work. - Errors
are actionable and traceable.

## 13. Coding-agent instructions

Give the following instructions to the coding agent before
implementation:

1.  Read this specification completely before changing files.
2.  Inspect the existing repository and infrastructure first. Do not
    overwrite working code or invent existing configuration.
3.  Produce a short implementation plan and identify assumptions before
    coding.
4.  Implement one phase at a time. Do not scaffold all phases with fake
    or placeholder functionality.
5.  Use TypeScript for backend and frontend unless the existing
    repository has a strong reason not to.
6.  Use schema validation for API inputs, LLM structured outputs, and
    tool arguments.
7.  Write tests alongside each module, especially authorization, task
    transitions, idempotency, dependency handling, and approval
    enforcement.
8.  Do not invent OpenClaw API routes. Inspect the installed
    version/documentation and isolate integration behind an adapter.
9.  Do not create replacement MongoDB, Redis, or S3 services. Use the
    existing infrastructure through environment configuration.
10. Do not put secrets in source code, logs, browser bundles, prompts,
    or task payloads.
11. Do not implement irreversible external actions without approval
    gates.
12. Keep MongoDB as durable source of truth and Redis as
    queue/coordination infrastructure.
13. Provide migrations/index creation or idempotent initialization
    scripts.
14. After each phase, run tests, lint, type-check, and build; report
    exact commands and results.
15. Update README and technical documentation when behavior or
    configuration changes.
16. Do not claim a feature is complete if it is only a UI mock or
    hard-coded demo.

### Required output from the coding agent at the end of each phase

-   Files created/modified.
-   Architecture decisions made.
-   Environment variables required.
-   Commands to run locally and on TrueNAS.
-   Tests executed and their results.
-   Known limitations and remaining work.
-   Screenshots or a concise UI walkthrough where applicable.

## 14. Explicit non-goals for version 1

Avoid these until the core platform is reliable:

-   100 always-running autonomous agents.
-   Complex self-modifying agents.
-   Agents freely creating tools or changing their own permissions.
-   Fully autonomous payments, refunds, publishing, or mass messaging.
-   Kubernetes or a large microservice architecture.
-   A custom model-training platform.
-   Vector database infrastructure before a demonstrated retrieval need.
-   A visual workflow builder before task DAG execution works reliably.

## 15. Definition of a successful MVP

The MVP is successful when the owner can:

1.  Log in to the AI Company dashboard.
2.  Create departments and AI employees.
3.  Configure each employee's model, instructions, tools, permissions,
    and limits.
4.  Chat with AI CEO and submit a business goal.
5.  Review the proposed plan and dispatch it.
6.  Watch tasks move through the workflow in real time.
7.  See which employee is working, what tools were used, and what was
    produced.
8.  Review, reject, or approve outputs.
9.  Download generated artifacts from S3.
10. Inspect execution history, errors, and AI usage.
11. Restart API/worker containers without losing durable task state.
12. Demonstrate workspace isolation and approval enforcement in
    automated tests.

------------------------------------------------------------------------

## Final architecture decision

**Build a TypeScript modular monolith with React/Vite, Node.js API, a
separate BullMQ worker process, MongoDB as the durable system of record,
the existing Redis service for queues and coordination, and the existing
S3 storage for artifacts. Use a provider-neutral LLM layer and an
`AgentRuntime` interface with Direct LLM and OpenClaw adapters.**

This gives the project a practical starting point, minimizes new
infrastructure cost, and leaves room to grow into a full AI workforce
platform.
