# Phase 2.9 — 04 Tool Platform Design

**Status:** Proposed. No production code changed.
**Preserve:** Tool Registry → PermissionEngine → Approval Gate → Receipt → Sandbox pipeline,
Docker fail-closed behaviour, uncertain-receipt reconciliation.

## 1. Trust tiers

| Tier | Examples | Execution | Approval | Credentials | Failure blast radius |
|---|---|---|---|---|---|
| **T1 Native (trusted)** | `datetime.now`, `json.parse`, `text.transform`, `filesystem.*` | in-process + Docker sandbox for FS | policy (FS write: yes) | none | bounded by permissions |
| **T2 First-party integrations (reviewed)** | HTTP JSON adapter, GitHub, Slack | worker process + HTTP client, allowlisted domains | yes by default | org-scoped `CredentialReference` | external API + rate limits |
| **T3 Third-party / untrusted** | customer-supplied HTTP endpoints, future MCP servers | containerized sidecar or restricted adapter, no host FS, network allowlist | yes + admin install approval | per-install credential | must not reach control plane |

Rule: **the tier is a property of the tool definition, not of the call.** The model cannot
request a higher tier.

## 2. Registry & versioning

Current: code-only registry keyed by name+version, one active version.

Proposed additive changes:

- Registry holds `IToolDefinition` with `tier`, `permissions`, `inputSchema`, `outputSchema`,
  `idempotency`, `timeoutMs`, `adapterId`, `enabledByDefault`.
- Resolution order: `(name, requestedVersion?)` → agent allowlist → org installation enabled →
  registered version. Only one **active** version per name unless an agent pins one.
- **Pinning:** `Employee.toolPolicy.pins = { "filesystem.write": "1.0.0" }`; unpinned resolves
  to latest active. Pinned version remains available for at least one deprecation window.
- **Schema compatibility:** minor versions must be backwards compatible; a breaking change is a
  new major version and requires re-approval of installations.

## 3. Tool installations (external tools)

`ToolInstallation` (02-data-model) is the tenant-scoped binding:

```
Adapter (code)  +  Installation (config + credential)  →  Tool (exposed to agents)
```

- Adapters are compiled first-party modules (`adapters/tools/<provider>/`), each declaring:
  tool keys, JSON schemas, required credential kind, allowed hosts, risk level, idempotency.
- Installation stores no secrets — only `credentialId` and non-secret config.
- Disabling an installation immediately blocks execution (`enabled=false` checked in the
  executor before the approval gate) but never deletes receipts.

## 4. Adapter contract (proposed)

```ts
interface ToolAdapter {
  readonly id: string;                 // 'github', 'http-json'
  readonly version: string;
  listTools(): ToolAdapterDefinition[]; // key, schemas, risk, idempotency
  execute(input: {
    toolKey: string;
    args: unknown;                     // already schema-validated
    credential?: ResolvedCredential;   // decrypted, in-memory only
    config: Record<string, unknown>;
    signal: AbortSignal;
    timeoutMs: number;
  }): Promise<{ content: string; isError?: boolean; metadata?: Record<string, unknown> }>;
  healthCheck(config: Record<string, unknown>, credential?: ResolvedCredential): Promise<{ ok: boolean; message?: string }>;
}
```

Constraints: adapters never write to MongoDB directly, never log credentials, must honour
`signal` and `timeoutMs`, and must return bounded output (executor truncates anyway).

## 5. HTTP/JSON generic adapter (first external capability)

Scope: one reviewed adapter that can call an allowlisted HTTPS endpoint with a templated
request. This covers most SaaS needs without a per-provider integration.

- Config: `baseUrl` (must pass the existing URL guard), method, path template, headers
  (non-secret), body template with `{{args.x}}` placeholders.
- Credential: `api_key` header or bearer.
- SSRF: reuse `assertSafeUrl` + DNS/IP re-check at execution time; **document the DNS
  rebinding limitation** (resolve-then-connect gap) and mitigate by disabling redirects and
  optionally pinning resolved IPs via a custom agent (future).
- Idempotency: caller-declared `idempotencyMode`; default `at_most_once` (approval + receipt
  blocks retry after uncertainty).

## 6. MCP evaluation

**Recommendation: do not implement MCP in Phase 2.9 core.** Prepare the adapter boundary.

| Criterion | Assessment |
|---|---|
| Fit with current model | MCP servers expose tools over JSON-RPC; mapping to `IToolDefinition` is feasible, but adds a long-lived session, discovery, and its own auth model |
| Security | Third-party servers are untrusted code with network access; sandboxing and credential isolation are a prerequisite (T3) |
| Need | No concrete customer requirement in the repository; the generic HTTP adapter covers most cases |
| Cost | New transport, lifecycle, health, and approval semantics; duplicate of registry concerns |
| Decision | Defer to a dedicated increment **after** T3 sandboxing, credential vault and audit are shipped. When built: MCP client only (platform is the host), per-org allowlisted servers, tools mapped to T3 with mandatory approval, no host FS, network egress allowlist, and server health state. |

## 7. Permissions & approvals

- PermissionEngine stays default-deny.
- `ToolPolicy` (existing) gains: `tierCeiling` per agent, `riskCeiling`, `requireApprovalAbove`.
- Approval policy resolution order:
  1. Tool definition hard requirement (`requiresApproval`).
  2. Organization policy (`settings.approvalPolicy`).
  3. Agent policy (can tighten, never loosen).
- Approval record already stores tool, version, arguments, risk, session, toolCallId, generation
  binding. No schema change needed; add `policySource` for audit (proposed).

## 8. Timeouts & cancellation

- Per-tool `timeoutMs` enforced by the executor (`runWithTimeout`) — exists.
- `AbortSignal` propagation: runtime aborts → executor → adapter; adapters must abort HTTP
  requests. A timed-out tool leaves an `interrupted`/`uncertain` receipt (exists).
- Cancel semantics: cancellation never claims the side effect did not happen.

## 9. Idempotency & retry policy (tool level)

| Mode | Meaning | Retry after uncertain? |
|---|---|---|
| `idempotent` | safe to repeat (GET, read, parse) | yes |
| `at_most_once` | side effect must not repeat | **no** — requires reconciliation |
| `uncertain_requires_review` | external system may have applied it | no; operator resolves |

- Idempotency key stays deterministic per (org, task, session, tool@version, args). Document the
  known limitation: two identical calls with identical args in one session replay the first
  result (accepted trade-off; do not add `toolCallId` without a migration plan).
- Retry is allowed only for `idempotent` tools and only when the receipt state permits it.
- Non-idempotent uncertain outcomes surface to operators (reconciliation endpoint).

## 10. Receipts & audit

- One receipt per execution attempt; terminal states immutable; uncertain flag +
  reconciliation record.
- Every external call records: tool key, version, adapter id, installation id (proposed field
  `installationId`), credential fingerprint (never secret), latency bucket, outcome.
- Audit log entry for admin actions on installations/credentials.

## 11. Tool health & availability

- Adapter `healthCheck` invoked by an ops job (every 5 min) and on demand from the console.
- Health stored on `ToolInstallation.health` and exposed via API; unhealthy installations are
  skipped by resolution with a clear error to the agent (`TOOL_UNAVAILABLE`), never silently
  routed elsewhere.
- Circuit breaker: consecutive failures open the breaker per installation for `cooldownMs`;
  executor returns `TOOL_UNAVAILABLE` immediately.

## 12. Sandbox for untrusted tools

- T1 FS tools: existing Docker sandbox (unchanged, fail-closed).
- T2 adapters: no host filesystem; network allowlist; run in the worker process but with no
  credential logging.
- T3: separate container per invocation or per installation session, `--network` restricted to
  an egress proxy, read-only rootfs, no mounts, hard limits. **Prerequisite for MCP.**

## 13. Threat notes specific to tools

| Threat | Control |
|---|---|
| Prompt injection asks for a privileged tool | authorization from agent profile, never from model output |
| Tool argument injection (shell/SQL/URL) | typed schemas, no shell interpolation, URL guard, adapter-owned request templates |
| Credential exfiltration via tool output | output truncation + redaction of resolved secrets in logs/receipts |
| Malicious third-party adapter | tier T3 sandbox, installation approval, network allowlist, audit |
| Sandbox escape | Docker hardening unchanged; no host mounts beyond workspace; fail closed |
| Denial of wallet | per-tool timeout, budget enforcement, rate limits per installation |

## 14. Migration path

1. Add `tier`/`idempotency`/`adapterId` to code tool definitions (additive; defaults `native`).
2. Add `ToolInstallation` + `CredentialReference` models and admin APIs (no runtime change yet).
3. Add the generic HTTP adapter behind a feature flag; executions require approval.
4. Add installation resolution in the executor (after permission check, before receipt).
5. Add health/breaker.
6. T3 sandboxing and MCP only after 1–5 are proven.
