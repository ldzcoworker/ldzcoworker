# Mutation and serialization inventory

| Entry point | What can be written or disclosed |
|---|---|
| task.routes.ts POST /organizations/:orgId/tasks | requireAuth and org role, CreateTaskInputSchema parses the body. task.service.ts createTask explicitly supplies business fields and actor/org. Realtime payload selects title/status/priority. An immediate assigned task can be queued by the legacy route. |
| PATCH on the same task resource | UpdateTaskInputSchema and updateTask allow title, description, priority and metadata while editable. Assign, queue, cancel, retry and delete have separate scoped service paths and status checks. |
| Task input/metadata/results | input and metadata accept arbitrary user data. In HTTP tests identical marker, pin, root, op and revision supplied at top level and in metadata remain untrusted inside data. toSafeTask selects business fields and can echo metadata. A marked internal fixture also passes through this projection. Raw model toJSON is an internal serialization surface. |
| Task events / approval | recordEvent and realtime buildEvent project facts. Approval resolution updates a waiting Task through its own guarded status transition; purpose-bound delegation authorization does not exist. |
| Worker / recovery | execution/fencing.ts claim uses org, Task, queued and absent providerLedgerRecovery. It increments generation. Fenced writers compare owner/generation. Recovery handles existing status, checkpoints, active leases, deadlines, provider markers and attempts. None tests a delegation arm. |
| Provider and Employee | providerLedgerSessionV1 has an independent immutable setter. Agent version loading verifies the snapshot fingerprint for a tenant/Employee/version. It does not grant the caller permission to delegate to that Employee. |

The app-facing create/patch path cannot select the top-level authority fields. Direct database administrators can insert arbitrary documents. A hypothetical manually queued marked Task can satisfy the legacy worker's existing predicate. Keep production writers disabled; before rollout prove compatibility for all claim, cancellation, retry, recovery, publication, provider and operator paths. The import and writer audit covers this repository only.
