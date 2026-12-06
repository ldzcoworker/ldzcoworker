# Phase 2.9 — 09 Engineering Backlog

**Status:** Proposed. No production code changed.
Severity: **C** critical (security/data integrity) · **H** high · **M** medium · **L** low.
Status column: `OPEN` (not started), `BLOCKED` (dependency/decision), `DEFERRED`.

## 1. Mandatory production-readiness

### Security

| ID | Item | Sev | Depends on | Increment | Acceptance |
|---|---|---|---|---|---|
| SEC-01 | Access token memory-only (remove `ac.auth`) | C | — | P29-1a | localStorage holds no token; reload re-authenticates via refresh; E2E covers it |
| SEC-02 | `RefreshToken` model + rotation with reuse detection | C | SEC-01 | P29-1a | reuse revokes family, bumps `tokenGeneration`, audit row; concurrent refresh yields one valid token |
| SEC-03 | Origin/CSRF validation on cookie endpoints | C | SEC-01 | P29-1a | foreign Origin → 403; refresh/logout protected |
| SEC-04 | Revoke-all-sessions API + UI | H | SEC-02 | P29-1a | all sessions invalidated; user sees login |
| SEC-05 | Redis-backed API rate limits (global/task/approval/upload) | H | — | P29-1b | 429 with `Retry-After`; limits configurable; read-only fail-open documented |
| SEC-06 | WS origin allowlist + `maxPayload` + connection caps | H | — | P29-1b | foreign origin rejected before upgrade; >64 KB frame closed; caps enforced |
| SEC-07 | WS message rate + idle timeout + ping/pong | H | SEC-06 | P29-1b | abuse closes with 1008; dead sockets reaped |
| SEC-08 | `AuditLog` + audit service | H | — | P29-1a (session events) / P29-1b (admin events) | session security events persisted, sanitized; TTL 180 d |
| SEC-09 | Credential vault (`CredentialReference`) | H | SEC-08 | P29-7 | secrets never returned/logged; rotation audited |
| SEC-10 | SSRF hardening for HTTP tools (redirects off, re-resolve) | H | P29-7 | P29-7 | guard tests for metadata IPs, redirects, rebinding note documented |
| SEC-11 | Delegation permission boundary tests | H | P29-6 | P29-6 | child cannot exceed parent tools/tier/role |
| SEC-12 | Security regression suite per new route (cross-tenant) | H | each increment | continuous | every new org-scoped route has a cross-org test |

### Observability

| ID | Item | Sev | Depends on | Increment | Acceptance |
|---|---|---|---|---|---|
| OBS-01 | Correlation context (AsyncLocalStorage) API→queue→worker→runtime→tool | H | — | P29-2 | one request ID visible in all log lines of an execution |
| OBS-02 | Logger child context (module+ids) | H | OBS-01 | P29-2 | no ad-hoc re-declared fields on hot paths |
| OBS-03 | Metrics registry + `/ops/metrics` | H | — | P29-2 | Prometheus scrape returns documented metrics |
| OBS-04 | Worker health server + `/ops/workers` | H | OBS-03 | P29-2 | dead worker visible; heartbeat age reported |
| OBS-05 | `/ops/queues` backlog/oldest job | H | OBS-03 | P29-2 | counts match BullMQ; oldest age correct |
| OBS-06 | `/ops/health` (API+worker+queue+recovery+uncertain) | H | OBS-04/05 | P29-2 | single endpoint answers operational status |
| OBS-07 | Task/tool/approval metrics (latency, wait, outcomes) | H | OBS-03 | P29-2/3 | dashboard can chart p95 and approval wait |
| OBS-08 | Uncertain receipts gauge + ops listing | H | OBS-03 | P29-2 | >0 visible and alertable |
| OBS-09 | Alerts defined in deployment config | M | OBS-06 | P29-8 | alert rules documented and loadable |
| OBS-10 | Log redaction extended (credential/ciphertext headers) | M | — | P29-2 | secret values absent in captured logs |

### Runtime reliability

| ID | Item | Sev | Depends on | Increment | Acceptance |
|---|---|---|---|---|---|
| RT-01 | Persist usage on `AgentSession` + rollup to Task | H | — | P29-3 | usage survives restart; budget cannot reset |
| RT-02 | Task budget overrides (steps/tokens/cost/toolCalls/time) | H | RT-01 | P29-3 | validation + enforcement; over-budget fails cleanly |
| RT-03 | Wire retry policy (classification + backoff) | H | RT-01 | P29-3 | retryable retried, permanent not; no retry after side-effect start |
| RT-04 | Job lock renewal for long executions | H | — | P29-3 | provider call > lock duration does not lose the job |
| RT-05 | Checkpoint + restore (step/usage) | M | RT-01 | P29-3 | crash mid-loop resumes without budget reset || RT-06 | Org monthly soft quota | M | OBS-07 | P29-3 | pre-flight check; documented advisory semantics |
| RT-07 | Cascade cancellation for delegation | H | P29-6 | P29-6 | cancel policy honoured; orphans swept |
| RT-08 | Delegation depth/fan-out/budget enforcement | C | P29-6 | P29-6 | limits rejected at service level with tests |
| RT-09 | Delegation result contract + inspection API | H | P29-6 | P29-6 | parent reads bounded structured result |
| RT-10 | Delegation idempotency key | M | P29-6 | P29-6 | duplicate delegation does not create two children |
| RT-11 | Recovery rule: cancel children of cancelled parent | H | RT-07 | P29-6 | sweeper cancels orphans; no terminal-less children |
| RT-12 | Long-running task product pattern (split into child tasks) | M | P29-6 | P29-6 | documented + example |

### Agent & provider

| ID | Item | Sev | Depends on | Increment | Acceptance |
|---|---|---|---|---|---|
| AGT-01 | Agent profile fields (type/role/capabilities/policies/budgets) | H | RT-02 | **DONE (4.1)** | validated, defaulted, versioned |
| AGT-02 | `EmployeeVersion` history + backfill | H | AGT-01 | **DONE (4.1/4.2A)** | immutable snapshots, provenance + fingerprint, tombstoned gaps |
| AGT-03 | Agent APIs + role gating | H | AGT-01 | **DONE (4.2B)** | version read APIs, CAS writes, publish lifecycle, rollback; owner/admin enforced |
| AGT-04 | Agent UI (profile/tools/budgets/versions) | M | AGT-03 | P29-9 | no fake data; version diff visible |
| PRV-01 | `ModelProfile` + static fallback | M | — | **DONE (5.1)** | global registry, explicit unknown, registry/static/mixed provenance |
| PRV-02 | Provider resolver (per-execution credentials, cache invalidation) | H | PRV-01 | **FOUNDATION (5.1)** | deterministic selection + fingerprint/TTL cache; fallback in PRV-03 |
| PRV-03 | Fallback chain (retryable only) + record provider used | H | PRV-02 | Code reliability COMPLETE ([B.4 sign-off](p29-5-2-prv03-reliability-signoff.md)). Production activation BLOCKED. | Approved v2 advances only after confirmed metered 429 with matching durable proof. Earlier B.3a pending status is historical. |
| PRV-04 | Circuit breaker + provider health | M | PRV-03 | Internal primitives, revision binding, passive observations and explicit pinned-v2 admission verified ([5.3c.3 worker evidence](p29-5-3c-3-enforcement-implementation-report.md)). 5.3d reliability, external writers, mixed-version routing, rollback and staging remain open. Production activation blocked. |

### Tool platform

| ID | Item | Sev | Depends on | Increment | Acceptance |
|---|---|---|---|---|---|
| TOOL-01 | Tool tier/idempotency metadata on definitions | M | — | P29-7 | defaults preserve current behaviour |
| TOOL-02 | `ToolInstallation` + admin CRUD | H | SEC-09 | P29-7 | disable blocks execution immediately |
| TOOL-03 | Generic HTTP adapter (allowlisted, approval) | H | TOOL-02 | P29-7 | fake server integration; SSRF tests |
| TOOL-04 | Executor installation resolution + `installationId` on receipts | H | TOOL-02 | P29-7 | receipt records installation |
| TOOL-05 | Tool health + breaker | M | TOOL-04 | P29-7 | unhealthy tool returns `TOOL_UNAVAILABLE` |
| TOOL-06 | Per-installation rate limits | M | SEC-05 | P29-7 | 429 mapped to a clear tool error |
| TOOL-07 | Credential rotation API (fingerprint only) | H | SEC-09 | P29-7 | no plaintext responses; audit |
| TOOL-08 | T3 sandbox profile | M | TOOL-03 | P29-10 (deferred) | untrusted tool cannot reach host |
| TOOL-09 | MCP client evaluation | L | TOOL-08 | P29-10 (deferred) | ADR updated with evidence |

### Operations frontend

| ID | Item | Sev | Depends on | Increment | Acceptance |
|---|---|---|---|---|---|
| FE-01 | Error boundary + shared loading/empty/error/forbidden | H | — | P29-9 | render error contained; no blank screens |
| FE-02 | `/settings` route (or remove dead sidebar link) | H | — | P29-9 | no dead link; org settings read-only first |
| FE-03 | Dashboard real data | H | OBS-06 | P29-9 | KPI tiles from statistics + ops, no placeholders |
| FE-04 | Task step-based progress + accurate states | H | RT-01 | P29-9 | progress from step counts; all 8 states rendered |
| FE-05 | Uncertain execution banner + reconcile action | H | OBS-08 | P29-9 | admin can reconcile with note; audited |
| FE-06 | Approval center polish (countdown, 409 handling) | M | SEC-05 | P29-9 | duplicate decision shows current state |
| FE-07 | Operations console (workers/queues/recovery) | H | OBS-04/05 | P29-9 | data matches `/ops` endpoints |
| FE-08 | Agent management UI | M | AGT-03 | P29-9 | profile/tools/budgets/versions |
| FE-09 | Tool & integration management UI | M | TOOL-02 | P29-9 | install/rotate/disable with role gating |
| FE-10 | Delegation panel | M | RT-09 | P29-9 | parent/children/result/cancel |
| FE-11 | Logs/event timeline in execution inspector | M | OBS-01 | P29-9 | correlated timeline |
| FE-12 | Accessibility pass (keyboard/ARIA/contrast) | L | FE-01 | P29-9 | axe checks pass on core pages |

### Deployment

| ID | Item | Sev | Depends on | Increment | Acceptance |
|---|---|---|---|---|---|
| OPS-01 | Dockerfiles (api/worker/web) + compose | H | — | P29-8 | compose up yields ready stack |
| OPS-02 | Healthchecks + graceful shutdown wired | H | OBS-06 | P29-8 | restart drains jobs |
| OPS-03 | Backup/restore scripts | H | — | P29-8 | documented restore drill |
| OPS-04 | CI pipeline (typecheck/lint/build/unit/integration/e2e) | H | — | P29-8 | PR gate green |
| OPS-05 | Runbooks (uncertain, dead worker, queue, provider outage, incident) | M | OBS-06 | P29-8 | linked from README |
| OPS-06 | Replica-set upgrade guide (optional) | L | — | P29-8 | documented, not required |

## 1a. Implementation evidence (2026-11-23)

| ID | Status | Evidence |
|---|---|---|
| SEC-01 | **DONE** | Memory-only `tokenStore`; `ac.auth` removed and deleted on boot; E2E asserts no JWT in storage |
| SEC-02 | **DONE** | `RefreshSession` single-doc CAS rotation; reuse detection; 21 integration cases |
| SEC-03 | **DONE** | `requireTrustedOrigin` on refresh/logout/switch/revoke-all/change-password; unit + HTTP tests |
| SEC-04 | **DONE** | `POST /auth/sessions/revoke-all` (generation bump + family revoke); E2E captured-cookie test |
| SEC-08 | **PARTIAL (foundation)** | `AuditLog` + sanitizer + session events; admin-action audit remains in P29-1b |

Verification: typecheck 7/7 · lint 7/7 · build 7/7 · unit 444 · integration 149 (api 137 + worker 12) · E2E 9.

## 1b. Implementation evidence — P29-1b (2026-11-23)

| ID | Status | Evidence |
|---|---|---|
| SEC-05 | **DONE** | Redis Lua atomic limiter; auth/task/approval/refresh/security/WS-upgrade policies; 7 integration + 5 unit cases |
| SEC-06 | **DONE** | WS Origin allowlist (pre-upgrade 403), 64 KiB payload, per-IP/user/org caps, first-message auth |
| SEC-07 | **DONE** | 30 msg/10 s (1008), idle timeout, ping/pong heartbeat, backpressure 4008 |
| SEC-08 | **PARTIAL (extended)** | Audit query API + approval decision audit; membership/admin config actions still pending |
| SEC-02 (distributed) | **DONE** | Redis security channel; cross-process delivery/dedupe/malformed tests; reconnect revalidation |

Verification: typecheck 7/7 · lint 7/7 · build 7/7 · unit 453 · integration 170 (api 158 + worker 12) · E2E 9.

## 1c. Implementation evidence — P29-2 (2026-11-23)

| Capability | Status | Evidence |
|---|---|---|
| Correlation HTTP→queue→worker→runtime | **DONE** | ALS modules; job data serialization; worker restore; pino mixin; queue payload test |
| Structured lifecycle logs | **DONE** | task.queued/claimed/started/completed/failed/cancelled; tool.started/completed; approval; recovery |
| Prometheus metrics | **DONE** | API + worker registries; route-template labels; queue gauges; task/tool/provider/recovery/security metrics |
| Secure metrics endpoints | **DONE** | API /metrics token-or-loopback; worker local /metrics; scrape example |
| Health/readiness | **DONE** | API readiness incl. security subscriber + timeouts; worker readiness; liveness independent |
| Worker heartbeat ops surface | **DONE** | age metric, operations workers alive/stale with WORKER_HEARTBEAT_STALE_MS |
| Operations API | **DONE** | overview/queues/workers/timeline/receipts; owner/admin; read-only |
| Alerts/dashboard/runbook | **DONE** | infrastructure/observability/*; p29-2-operations-runbook.md |

Verification: static 7/7 · unit 462 · integration 177 (api 165 + worker 12) · E2E 9.
Known gaps: per-task recovery ALS, unbenchmarked overhead, alert thresholds are defaults.

## 1d. Implementation evidence — P29-3 (2026-11-23)

| Item | Status | Evidence |
|---|---|---|
| Durable budget CAS (lease/settle/uncertainty) | DONE (primitive) | execution-budget.ts + model; 6 integration cases |
| Retry taxonomy + deadline retry | DONE (module) | retry-policy.ts additions; 10 unit cases |
| Fenced versioned checkpoints | DONE (primitive) | checkpoint.ts + model; 3 integration cases |
| Runtime/recovery integration | **NOT DONE** | no AgentLoop/RuntimeManager/recovery wiring |

Sign-off: CONDITIONAL. Next: wire budget lease + checkpoint writes into AgentLoop/RuntimeManager and reconcile expired leases in recovery.

## 1e. Implementation evidence — P29-3g.1 / 3g.2 / 3g.3 (2026-11-23)

| Item | Status | Evidence |
|---|---|---|
| Durable budget wired into real AgentLoop (turns/provider/tokens/cost/tools) | **DONE** | `core/budget.ts`, `agent-loop.ts` reserve/settle, `tools/executor.ts` tool reservation; p29-3g-1 report |
| Real Mongo/fenced budget adapter + worker host wiring | **DONE** | `apps/worker/src/runtime/budget-port.ts`, `host.ts` |
| Authoritative checkpoint commit (Task pointer CAS) + generation fencing | **DONE** | `packages/database/src/execution/checkpoints.ts`, `task.model.ts#activeCheckpoint`; p29-3g-2 report |
| Checkpoint writes in the production runtime + resume adoption | **DONE** | `runtime-manager.ts` per-step/suspend/complete commits + `getResumeState` adoption; worker host wires `checkpointPort` |
| Recovery decisions (resume / wait for approval / reconcile / fail) | **DONE** | `recovery.service.ts#decideStuckRecovery` + resume chain; p29-3g-3 report |
| Expired budget lease reconciliation (conservative) | **DONE** | `packages/database/src/execution/budget-leases.ts`, `reconcileExpiredBudgetLease`, `lastReconciled` audit |
| Startup recovery defers resumable tasks instead of failing them | **DONE** | `AgentRuntimeManager.recoverInterrupted` (deferredForResume) |
| Crash-window matrix (A–J) | **DONE** | `p29-3g-checkpoint-recovery-crash-matrix.md` + integration tests |
| Durable absolute deadline (`EXECUTION_DEADLINE_EXCEEDED`) | **DONE (3g.4)** | `Task.deadlineAt`, `ensureTaskDeadline`/`extendTaskDeadline`, deadline-aware recovery |
| Cancellation reasons (`USER_REQUESTED`/`WORKER_SHUTDOWN`/…) | **DONE (3g.4)** | `CancellationReason`, reason-carrying aborts, shutdown no longer cancels tasks |
| One retry layer + per-attempt provider accounting | **DONE (3g.4)** | runtime `withRetryDeadline`, host `maxRetries: 0`, 429→success charges 2 provider calls |
| Deadline/cancel/retry/abort metrics | **DONE (3g.4)** | six bounded worker counters |

Verification: static 7/7 · unit 524 · integration 249 (api 180 + worker 69) · E2E 9.
| Recovery convergence (intermediate transitions) | **DONE (3g.5)** | dvanceResumeChain + sweepResumeContinuation; 7 convergence tests |
| Side-effect lease safety for non-cooperative handlers | **DONE (3g.5)** | lease retained while the handler may run; receipt uncertain |
| Orphan checkpoint cleanup | **DONE (3g.5)** | conservative, terminal-task-only pruning |
| Process-level crash tests | **DONE (3g.6)** | C1, C3/C4, C7, C8 (3g.5) + C2, C4-strict, C5 (3g.6) as real SIGKILL crashes |
| Bounded performance benchmarks | **DONE (3g.6)** | budget CAS/settle, claim, checkpoint, recovery sweep, contention; p29-3g-6-performance-benchmarks.md |

Verification: static 7/7 · unit 524 · integration 260 (api 191 + worker 69) · E2E 9.
Sign-off: P29-3g.1–3g.6 implemented; **P29-3 CODE RELIABILITY: COMPLETE**, staging readiness **NOT VALIDATED** (release gate).

## 2. Deferred / optional

| ID | Item | Reason |
|---|---|---|
| DEF-01 | Provider streaming into UI | needs budget + observability maturity |
| DEF-02 | MCP client | needs T3 sandbox + vault + audit (ADR-003) |
| DEF-03 | Shared memory / `memoryScopes` | product decision (ADR-013) |
| DEF-04 | Multi-region HA | infrastructure phase |
| DEF-05 | Billing/metering export | after metrics rollups |
| DEF-06 | Workflow engine | ADR-016 |

## 3. Implementation order

1. **P29-1a** SEC-01…04
2. **P29-1b** SEC-05…08, SEC-12
3. **P29-2** OBS-01…08, OBS-10
4. **P29-3** RT-01…06
5. **P29-4** AGT-01…03
6. **P29-5** PRV-01…04
7. **P29-6** RT-07…12, SEC-11
8. **P29-7** TOOL-01…07, SEC-09/10
9. **P29-8** OPS-01…06, OBS-09
10. **P29-9** FE-01…12
11. **P29-10** deferred items, gated by ADR updates

## 4. Definition of done (backlog-wide)

- Implementation + tests at the correct layer (unit/integration/E2E).
- No weakened tests, no silent skips; missing infrastructure fails loudly.
- Metrics/logs/audit updated for lifecycle changes.
- Migration idempotent and verified.
- Debt matrix and this backlog updated with evidence.
- Rollback path exercised or documented.

## PRV-03 after B.3b

The internal v2 composition supports immediate ordered advance after authenticated, actually metered rejection. Track B.3c real multi-provider termination separately. Production rollout still needs a compatible producer namespace, exclusive consumer pool and rollback isolation. Broader retry evidence and candidate skipping each need a durable protocol decision. Circuit-breaker work remains a separate increment. See [B.3b evidence](p29-5-2b-3b-integration-test-evidence.md).

## PRV-03 Gate B.4 • 29 November 2026

Close the B.3c crash-verification and PRV-03 code reliability items. Keep producer/consumer isolation, mixed-version rollback, staging validation and investigation of intermittent Redis security-channel timing open. The B.4 run observed no security-channel failure. Provider health routing and circuit breakers remain future work. See the [PRV-03 reliability sign-off](p29-5-2-prv03-reliability-signoff.md).

Open follow-ups remain separately tracked: production queue isolation, mixed-version consumer safety, rollback validation, staging validation, Redis security-channel root cause, and ModelProfile validation/error-classification hardening.

## PRV-04 after P29-5.3c.2

Passive observation and aggregate metrics are complete in explicit pinned v2. Admission, full crash regression, external writer verification and staging remain open. Production ledger default remains disabled. See the [verification report](p29-5-3c-2-implementation-report.md).

## P29-5.3c.3-R1 primitive amendment

H06/H16 reject an occupied subject during clock failure. H10/H28/H30 retain HALF_OPEN exclusivity from grant through definitive abandonment or actual finalization. Historical H01–H30 definitions and unrelated dispositions remain intact. Full-worker H30, C10-B and E01–E38 await separate integration review. See the [R1 lifecycle amendment](p29-5-3c-3-r1-ticket-lifecycle-amendment.md).

## R2 remediation

Both audit blockers are closed at their tested boundaries. E01–E38, enforcing H30 and C10-B remain pending. [R2 handoff](p29-5-3c-3-r2-enforcement-handoff.md)

## PRV-04 after internal admission verification

5.3c.3 worker acceptance is complete, including E01–E38. PRV-04 final reliability, external writers, mixed-version queue routing, staging and rollback validation stay open. [Implementation evidence](p29-5-3c-3-enforcement-implementation-report.md)


## 4 December 2026 — HTTP attempt timer remediation

The verified R1 build retires each nonstreaming attempt deadline before retry backoff and preserves the header and actual settlement boundaries. The original 5.3d stop remains historical evidence. Full 5.3d verification awaits review of the new protected adapter hashes and 1,335-case inventory. PRV-04 final code sign-off remains pending. [R1 results](p29-5-3d-r1-implementation-report.md)


## 4 December 2026 — Final verification of the timer-remediated build

P29-5.3d completed code-level verification of the explicitly composed pinned-v2 worker. All 1,335 accepted historical cases and ten new cases passed. The R1 ticket lifecycle, R2 attribution, R1 adapter timer repair and standalone recovery contract remain authoritative. Production activation stays blocked pending operational gates. P29-6 remains an architecture handoff only. [Final sign-off](p29-5-3d-final-reliability-signoff.md)

## 5 December 2026 — Delegation design disposition

P29-6a delivered proposals for RT-07–12 and SEC-11. These implementation items remain open. Gate 6b may start only after architecture review and separate authorization. The 21 invariants and 50 planned acceptance cases add zero executed test identities. The verified historical inventory remains 1,345.

| Backlog item | Proposed implementation and acceptance |
|---|---|
| RT-07, RT-11 | Subtree stop and recovery in 6f. D27–31, D39, D45 cover cancellation races and uncertain effects. |
| RT-08 | Root lifetime quotas and per-issuer escrow in 6b/6c. Require a certified bound or decline the effect. D03–12, D39–43. |
| RT-09, RT-12 | Bounded typed results, ordered join-all, serial waves and task inspection in 6e/6g. D21–24, D32, D35–36, D47–48. |
| RT-10 | Trusted message/action identity and unique child binding in 6b/6d. D01–02, D13–18, D42. |
| SEC-11 | Attenuated grants and live revocation in 6c/6f/6g. D08–09, D34, D36–38, D44–46. |

[Proposed acceptance matrix](p29-6a-crash-and-concurrency-matrix.md) · [Review and handoff](p29-6a-6b-handoff.md)

## 5 December 2026 — Delegation foundation and separate authority review

The 6b.1 foundation covers structural validation, replay binding and legacy compatibility. Independently review 6b.2 issuance and roster CAS before 6c accounting. RT-07–12 and SEC-11 remain open. I01–I21 and D01–D50 retain their original identities. [Foundation test mapping](p29-6b-1-test-evidence.md) · [6b.2 handoff](p29-6b-1-6b-2-handoff.md)
