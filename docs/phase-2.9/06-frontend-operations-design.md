# Phase 2.9 — 06 Frontend Operations Design

**Status:** Proposed. No production code changed.
**Reuse:** React 18 + Vite + Tailwind + TanStack Query + React Router; existing pages and
`RealtimeClient`; polling fallback for convergence.

## 1. Information architecture

```
/login, /register
/                       Dashboard (real data)
/tasks                  Task Center (filters, live status, step progress)
/tasks/:id              Task detail: overview, timeline, execution inspector, delegation
/employees              Agent roster
/employees/:id          Agent detail: profile, tools, budgets, versions
/approvals              Approval Center (pending/approved/rejected/expired/cancelled)
/tools                  Tool catalog + installations (enabled, health, risk)
/integrations           External integrations + credentials (admin)
/operations             Ops console: workers, queues, recovery, uncertain receipts
/settings               Organization settings, members, security, budgets
```

Route guard: `ProtectedRoute`; admin-only routes (`/integrations`, `/operations`,
`/settings` sections) check org role and render a forbidden state rather than redirect loops.
Add a real `/settings` route (currently the sidebar links to a non-existent path).

## 2. Screen design

### 2.1 Dashboard

| Block | Data | Source |
|---|---|---|
| Health banner | dependencies + status | `GET /health` |
| Task KPIs | counts by status, 7-day completions | `GET /organizations/:orgId/tasks/statistics` |
| Active executions | running/waiting tasks | tasks list (`status=running`, `waiting_for_input`) |
| Pending approvals | count + oldest age | `GET /organizations/:orgId/approvals?status=pending` |
| Workers | alive/total, active jobs | `GET /ops/workers` (proposed) |
| Uncertain executions | count + link | `GET /organizations/:orgId/receipts?status=interrupted` (proposed) |
| Recent activity | last events | reusable `/events?after` + task events (replace placeholder) |

States: skeleton KPIs; degraded banner when a dependency is down; empty state "No executions
yet" with a CTA.

### 2.2 Task Center

- Columns: title, status, agent, priority, step progress (`stepsCompleted / maxSteps` when
  available), duration, last update.
- Filters: status (all 8 states incl. `waiting_for_input`), agent, date, search.
- Live updates: WS events with sequence cursor; polling every 4 s while any row is active
  (exists); explicit "last updated" indicator.
- Step progress: derive from execution API (`steps.length` vs agent `maxSteps`), never from a
  fabricated percentage. Show `—` when unknown.

### 2.3 Task detail

Tabs/sections:
1. **Overview** — status, agent, timing, error, budget usage (tokens/cost/steps).
2. **Timeline** — durable events (task + runtime) in sequence order.
3. **Execution** — sessions, messages, steps, receipts (existing inspector).
4. **Approvals** — requests for this task with claim/consume state.
5. **Delegation** — parent/children with depth, status, result, cascade cancel (proposed).

Uncertain state: a distinct banner "Outcome uncertain — reconciliation required" with the
receipt list and an admin reconcile action (role-gated).

### 2.4 Approval Center

- List grouped: pending (default), decided, expired/cancelled.
- Detail: tool, arguments (sanitized preview), risk, requester agent, task link, expires-in
  countdown, approve/reject with note.
- Idempotent actions: disable buttons while pending; on 409 show current state.
- Expiry: countdown from `expiresAt`; refresh on focus and via polling (exists).

### 2.5 Agent roster & detail

- Roster: name, role, status, model, tools count, last run.
- Detail tabs: Profile (prompt, model, temperature, maxTokens), Capabilities (role,
  capabilities, delegation policy), Tools (allowlist, risk ceiling), Budgets (steps, timeout,
  cost), Versions (snapshot history, diff view), Executions (recent tasks).
- Editing an active agent warns that in-flight runs use the previous version.

### 2.6 Tools & integrations

- Tools: native tools with risk level and org enablement toggle (`OrgToolConfig`).
- Installations (proposed): adapter, version, credential (fingerprint only), health, enabled,
  risk, last used; install wizard validates URL allowlist and credential.
- Integrations (proposed): connected accounts, status, re-auth, revoke.
- Admin-only actions gated by role.

### 2.7 Operations console (proposed)

- Workers table: workerId, status, host, activeJobs, last heartbeat age.
- Queues: waiting/active/failed/delayed, oldest job age, retry/failed job drill-down.
- Recovery: last sweep time, skipped live leases, uncertain executions.
- Receipts needing reconciliation with a resolution form.
- Read-only for admins; destructive actions require confirmation + audit.

### 2.8 Settings (proposed)

- Organization: name, slug, default provider/model, monthly budget.
- Members: invite, role change, remove (owner/admin only).
- Security: session list (refresh families), "revoke all sessions" (tokenGeneration bump).
- Retention: message/receipt retention policy (proposed fields).
- Danger zone: archive organization (soft delete).

## 3. State, data and realtime architecture

### 3.1 Query keys (TanStack)

```
['health']
['tasks', orgId, filters, page]
['task', orgId, taskId]
['task-execution', orgId, taskId]
['approvals', orgId, status]
['employees', orgId]
['employee', orgId, employeeId]
['tools', orgId]
['installations', orgId]
['ops', 'workers' | 'queues' | 'uncertain']
['org-settings', orgId]
```

Invalidation: WS event → invalidate affected keys (`task`, `tasks`, `approvals`); polling covers
missed events; `refetchInterval` only while data is active.

### 3.2 Loading / empty / error / forbidden

Shared components (proposed):
- `<PageState kind="loading" />` — skeleton.
- `<EmptyState title action />`.
- `<ErrorState error onRetry />` — maps API error codes to human text.
- `<Forbidden />` — role-gated routes.
- `<ErrorBoundary>` at router root + per route section (currently missing).

Rules: every query renders exactly one of loading/empty/error/content; never a blank screen;
never fake data.

### 3.3 Realtime UX

- Connection badge: Live / Reconnecting / Offline (exists).
- Sequence-aware dedupe (exists); reconnect sends `after` cursor (exists).
- On reconnection, invalidate active queries (already) + show "resynced" toast.
- Polling fallback remains for tasks/approvals while active (exists).

## 4. API dependencies

| Screen | Endpoint | Status |
|---|---|---|
| Dashboard health | `GET /health` | EXISTS |
| Dashboard KPIs | `GET /organizations/:orgId/tasks/statistics` | EXISTS |
| Tasks | `GET/POST /organizations/:orgId/tasks` | EXISTS |
| Task detail | `GET/PATCH /…/tasks/:id` | EXISTS |
| Queue/retry/cancel | `POST /…/tasks/:id/{queue,retry,cancel}` | EXISTS |
| Execution inspector | `GET /…/tasks/:id/execution` | EXISTS |
| Task events | `GET /…/tasks/:id/events` | EXISTS |
| Approvals | `GET/POST /…/approvals` | EXISTS |
| Events replay | `GET /…/events?after=` | EXISTS |
| Employees | `GET/POST/PATCH/DELETE /…/employees` | EXISTS |
| Tools | `GET/PATCH /…/tools` | EXISTS |
| Ops workers/queues | `GET /ops/{workers,queues}` | PROPOSED |
| Metrics | `GET /ops/metrics` | PROPOSED |
| Uncertain receipts | `GET /…/receipts?status=interrupted` | PROPOSED |
| Reconcile | `POST /…/receipts/:id/reconcile` | PROPOSED |
| Delegations | `GET/POST /…/tasks/:id/delegations` | PROPOSED |
| Installations | `GET/POST/PATCH /…/installations` | PROPOSED |
| Integrations | `GET/POST/DELETE /…/integrations` | PROPOSED |
| Settings | `GET/PATCH /…/settings`, `/…/members` | PROPOSED |

## 5. Accessibility & responsiveness

- Keyboard: all actions reachable; modal focus trap; escape closes.
- ARIA: status badges have text; progress uses `aria-valuenow` only with real values.
- Contrast: follow Tailwind palette; test dark mode if introduced.
- Responsive: tables collapse into cards < 768 px; execution inspector uses tabs.

## 6. Security UX

- Never render tokens, credentials or full tool arguments containing secrets.
- Approval detail shows sanitized arguments (mask `apiKey|token|password|secret` keys).
- Destructive admin actions require typing the resource name (or a confirmation dialog) and are
  audited.
- Memory-only token: reload triggers a silent refresh; if refresh fails, redirect to login with
  a clear message (no infinite redirect).

## 7. Rollout

1. Shared state/error components + error boundary (no API change).
2. Dashboard real data (existing endpoints only).
3. Settings route + org settings read-only.
4. Task step progress + uncertain banner.
5. Approvals polish (countdown, conflict handling).
6. Ops console + reconciliation (depends on P29-3 API).
7. Agents management (depends on P29-2 agent fields).
8. Integrations UI (depends on P29-7 tool platform).
