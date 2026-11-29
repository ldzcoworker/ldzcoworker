# P29-5.2B.2b.2 single-provider durable in-loop ledger wiring

## Entry point and activation

The worker processor calls the runtime manager. The manager claims the Task, opens the session, resolves the existing provider and runs AgentLoop. In the loop, `runProviderTurn` passes one physical-attempt closure to `withRetryDeadline`. The protected branch calls `callProvider`, the host's `chatCompletion` wrapper and the configured HTTP adapter. The network boundary for the non-streaming path is the existing adapter's POST to `/chat/completions`. The host sets `maxRetries: 0`; BullMQ execution attempts and provider selection retain their existing configuration.

The earlier design assumed the manager already passed its ownership probe to the loop and that local steps resumed at the durable cursor. The inspected constructor did neither. Legacy recovery could also read a previous session while writing to a fresh one. Using that new session as ledger scope would have allowed a fresh first attempt after a restart.

The v1 marker, `Task.providerLedgerSessionV1`, is an immutable optional session ObjectId set by a trusted creator before the first claim. Its presence selects the protocol and its fixed ceiling of three physical attempts per turn. The API task creation service has an explicit field list and supplies no marker. Worker tests construct the normal worker composition with `createWorkerRuntime(createProviderLedgerProtocol())` and create explicitly marked tasks. The default singleton supplies no ledger capability. This compatibility gate applies on every claim, including takeover, and a pinned task cannot fall through to legacy execution.

A new pinned session records history coverage at creation under the existing verified provider-attempt indexes. Re-entry opens the same tenant, task, employee, version and covered session. A live duplicate session, a missing dependency, a bad checkpoint, an unaccounted message cursor or an unverifiable prior session stops the run. The manager starts its protected loop at the committed step. That makes `sessionId:turnNumber` stable across generations even when there is no checkpoint for the pending turn. An approved continuation also requires a matching suspended session, authoritative approval checkpoint, grant and cursor. The existing approval and tool mechanisms own the approved effect.

**Deployment constraint.** Use marked tasks only in isolated queues served exclusively by marker-aware binaries. Pre-increment binaries cannot recognize the marker. Quiesce workers before downgrade and keep pinned tasks away from older consumers while any can resume. No task backfill, public activation setting or production migration is included. A default worker encountering a pinned task refuses it and can mark it failed. A missing active session after an interrupted first claim may require operator recovery.

## One physical attempt

1. Read the Task fence and cancellation state and check the absolute deadline. Load complete session-scoped, cross-generation turn history. For a settled retryable predecessor, reconcile its exact lease using the predecessor's own generation. Reject foreign model/provider identity or a future generation.
2. Query durable tool receipts by organization and task. An unresolved effect blocks even a first send. Tool receipts lack a reliable logical-turn and effect-class field, so a prior receipt also blocks a retry conservatively. Evaluate the existing decision engine. Only `START_FIRST` or `CONTINUE_RETRY` proceeds, using its ordinal.
3. Check the fence, cancellation and deadline again. Reserve through BudgetPort. An exhausted dimension, an occupied lease or a full receipt array stops here. Persist a new intent carrying the exact returned lease ID. A duplicate begin result supplies no authorization.
4. Revalidate the Task before the intent-to-dispatched CAS. Require an acknowledged transition to `dispatched`. Recheck the fence, cancellation and clock immediately before entering the adapter. A lost CAS response results in zero HTTP sends from that caller.
5. Settle that lease once. Known usage charges the existing actual vector. A confirmed HTTP 429 can carry provider-reported usage on the error body. The adapter retains the same typed exception and retry settings and exposes only validated, nonnegative integer counts with a positive, consistent total. A missing, all-zero or malformed report produces conservative accounting. A transport failure or ambiguous 5xx response leaves provider outcome uncertain.
6. Read the exact budget receipt and check its lease, attempt, disposition and dispatched provenance before finalization. Record success, a confirmed retryable failure or a confirmed permanent rejection independently on the attempt. Storage failure ends dispatch. Only a confirmed metered retryable failure returns to the original backoff owner as retryable. Each subsequent entry repeats the entire durable decision. A settled success without committed progress blocks replay. The manager retains responsibility for messages, checkpoints and Task results.

The budget is the sole accounting authority, ProviderAttempt owns provenance, and the Task owns execution. Their writes remain separate fenced operations on standalone MongoDB. No increment of the process-local counter grants permission to send. The v1 ceiling continues across restarts. A withheld or failed HTTP acknowledgement cannot turn a conservative budget receipt into proof of failure.

## Failure and crash windows for B.2c

| Last known boundary | Evidence and behavior in B.2b.2 |
|---|---|
| Claim or session creation before reservation | Task marker persists. Refuse missing coverage or uncertain session/cursor state. |
| Reservation before acknowledged intent | A provably pre-insert failure can release through the owner's fenced BudgetPort. An ambiguous insert can leave an orphan lease or both a lease and an intent. Stop and retain evidence. |
| Acknowledged intent before dispatch authorization | Preflight cancellation or timeout can release the known-unused lease while ownership holds. The intent survives. A stale caller cannot release the successor's reservation. |
| Dispatch CAS submitted before HTTP | Rejection or lost acknowledgement stops the caller. A dispatched row may exist even with zero remote requests. |
| Ownership check through HTTP response | A Task read, a ledger CAS and an HTTP POST cannot be atomic. Loss of ownership between the final check and remote receipt can still send one request. A newer generation sees the unresolved row. |
| HTTP in flight or returned before settlement | The provider may have acted. Preserve the dispatched attempt and unresolved lease if settlement fails. Task ownership and budget generation fence later writes. |
| Accounting committed before acknowledged ledger finalization | The receipt survives in the budget. The row may still be dispatched or may already be terminal. Reconciliation reads the evidence and does not charge or mutate historical provenance. |
| Ledger success before message, step, authoritative checkpoint or Task result | Durable success alone cannot authorize another send. Uncommitted or inconsistent progress fails closed. |

B.2c still owns actual process termination, orphan resolution, historical mutation authority, the C1–C5 recovery matrix and the C3 SIGKILL barrier at remote receipt. The tests below use controlled failures and ownership transfers.

## HTTP and database evidence

Every case used the real worker runtime, AgentLoop, worker budget primitives, ledger adapter, a local HTTP server and disposable services. Tests intervened at the named boundary and inspected stored provenance, lease state or receipts and consumed accounting. Counts are physical POSTs observed by the fake server over the entire case, including re-entry.

| Case | POSTs | Persisted evidence |
|---|---:|---|
| L1 budget refusal | 0 | No attempt or provider charge |
| L2 intent failure | 0 in each variant | Lost insert acknowledgement retained intent and lease. Confirmed pre-insert read failure released the lease with a zero-charge receipt. |
| L3 ownership loss | 0 | Successor generation kept the reservation. Predecessor intent survived. |
| L4 dispatch CAS acknowledgement lost or contradictory | 0 in each variant | Dispatched row and active lease. A success flag carrying a storage-error reason also blocked HTTP. |
| L5 metered 429 then success | 2 | Two settled ordinals, two distinct exact lease IDs and two actual receipts adding to 10 tokens |
| L6 settlement rejection | 1 | Dispatched row, unresolved lease, zero charges and no receipt |
| L7 ledger finalization failure | 1 | Dispatched row, one authoritative charge and matching receipt |
| L8 Mongo driver disconnected at history read | 0 | No attempt and no charge |
| S1 unresolved prior generation | 1 total | Original dispatched row, one charge, zero additional POSTs after takeover |
| S2 ceiling across two generations | 3 total | Ordinal 1 in generation 1, ordinals 2 and 3 in generation 2, three charges |
| S3 duplicate intent | 0 | One intent and zero charges |
| S4 concurrent same-ordinal contenders | 1 | Two managers observed an empty sequence across takeover. Only generation 2 dispatched and charged ordinal 1. |
| S5 cancellation and S6 deadline | 0 each | Intent retained. Both reservations cleared before HTTP. |
| S7 success before checkpoint | 1 total | Settled success, no checkpoint and zero repeat POSTs |
| S8 unverifiable retry accounting or outcome | 1 for unmetered 429, 0 for released-unused, 1 for malformed usage, 1 for ambiguous 503 | Conservative or released-unused evidence did not authorize retry. The 503 remained uncertain. |
| S9 capacity | 0 | All 512 earlier receipts survived admission refusal. |
| S10, S11, S12 mode | 0, 1, 0 | Missing capability refused. Eligible legacy task completed with one charge and no attempt row. Pinned takeover through default worker refused. |
| S13 wrong tenant | 1 total | The prior actual receipt existed only on a foreign budget in the negative fixture. The original task could not retry. |
| S14 permanent rejection | 1 | Settled permanent failure and one charge |
| S15 tool side effects | 1 in each of three variants | Running, interrupted and completed receipts blocked a repeat request. |
| Positive checkpoint adoption | 2 total | Generation 1 committed a real tool turn. Generation 2 continued at turn 2 on the pinned session, with ordinal 1 for the new logical turn. |

## Integrity, environment and initial runs

Before the first source edit, the 1R-B manifest matched `98b2fea19f7097decf9fee728c741cefa455da99ba09191d96e349a81b19311b`. All 431 entries matched their byte lengths and SHA-256 digests. The 424 project files also matched the live workspace. Their verified pre-edit copies and manifest are in `C:\AICoworker-backup-2B2-pre-20261125-112154`. The pre-edit manifest digest is `109ef71624af29719e3b0901281a13bf609b6a4864531798959c4f0aebb1ad09`.

The budget source was 17,618 bytes with raw SHA-256 `0035d57bb5a64b83d33ec3ae73dd38e27b907279def56dae8537a28ab47ad0f3`. The worker budget JS was 14,589 bytes with raw SHA-256 `6493a233bb3d0fed53ccb7fca40bb7a34eaec9e4af5a10d57fe1184d0168303a`. The protected source, schema and budget executable required no changes. Before editing, TypeScript 5.9.3 Program.emit and the disk file matched the accepted normalized budget digest `f0453de9d89cb8ee92588bb23922b1e0224f42ff9bb39a751f3d2fd69c9b6402`.

The run started a standalone MongoDB server on 127.0.0.1 port 27834 with a new temporary data directory and Redis on loopback port 16384 with persistence disabled. The standalone handshake, server data directory and port, listener owners, selected database name and empty Redis key space were checked before running suites. The common integration database was `b2b2_20261125_112154_integration`. Suites with built-in test database names ran on the same private Mongo server. The new wiring suite and native test selected unique databases, checked the connection identity before cleanup and used local fake credentials. E2E used the harness's timestamped database and the private service URLs.

In the first focused run all 26 original cases stopped during fixture creation because the Task lacked its required description. The first strict check also rejected an afterEach callback returning the Vitest utility object. Adding the fixture description and using a void callback corrected these issues. The 26 behavioral cases passed on their immediate rerun. Subsequent coverage added the confirmed unused lease release, invalid 429 usage, ambiguous 503, positive checkpoint adoption and contradictory CAS acknowledgement cases. Intermediate full worker runs passed 165 and 168 tests as cases were added.

The existing ledger adapter's reason mapper also converted the database's successful `OK` into `STORAGE_ERROR`. The adapter now preserves that positive reason. The protected caller requires the acknowledged state and rejects contradictory results even when the success flag is true. A real committed CAS with a deliberately contradictory acknowledgement exercised this boundary.

## Built artifacts and loader evidence

The normal root build compiles the workspace dependency graph. The worker build runs TypeScript followed by tsc-alias. After that build, each project's own tsconfig drove a strict in-memory TypeScript 5.9.3 Program.emit. The comparison parsed both JavaScript outputs as ES2022 and printed them with comments removed and LF line endings. The executable text matched for all 17 modules inspected, including the loop, manager, durable decision and attempt code, HTTP adapter, worker host, ledger adapter, Task model and budget. The unchanged budget executable retained the accepted normalized digest and its original raw file digest. The checkpoint includes the comparison program and per-module hashes.

Vite's resolver and loader trace for a separate L5 diagnostic run recorded these actual paths. The full worker regression runs all cases without a name filter.

| Import in the worker integration suite | Loaded path |
|---|---|
| Worker host | `F:/AICoworker/apps/worker/src/runtime/host.ts` |
| Worker ledger | `F:/AICoworker/apps/worker/src/runtime/attempt-ledger.ts` |
| Database package | `F:/AICoworker/packages/database/dist/index.js` |
| Runtime package and execution code | `F:/AICoworker/packages/agent-runtime/dist/index.js` and its `core/runtime-manager.js`, `core/agent-loop.js` and `core/durable-provider-turn.js` |

The separate native Node suite resolved and imported `F:/AICoworker/apps/worker/dist/runtime/host.js`, `F:/AICoworker/apps/worker/dist/runtime/attempt-ledger.js` and the built runtime package. The native case observed two local POSTs, independently settled retryable failure and success, distinct exact leases, and a 10-token total. Both existing native cases loaded `F:/AICoworker/apps/worker/dist/runtime/execution-budget.js` and passed.

## Final regression and checkpoint

| Gate | Passed | Coverage |
|---|---:|---|
| Strict typecheck, lint, normal build | 7/7 each | All workspaces defining each script |
| Unit | 576/576 | Shared 95, agent runtime 230, web 49, worker 44, API 158 |
| API integration | 224/224 | Includes both existing process-crash suites (4 and 3 cases) and all three security-channel cases |
| Worker integration | 169/169 | All 138 historical cases and all 31 new wiring cases |
| Browser E2E | 9/9 | Full Chromium suite |
| Native Node | 3/3 | Two historical budget cases and one new provider wiring case |
| **Distinct tests** | **981/981** | **949 historical and 32 new** |

Both complete API runs passed, including security-channel. No retry of a failed historical case was required. The targeted loader trace adds no test to the distinct count. Both dedicated service listeners were confirmed closed after the final run. No production database was used.

The verified local checkpoint is `C:\AICoworker-backup-2B2-verified-20261125-113659`. Its manifest covers source, tests, project configuration, the lockfile, documentation, relevant normal-build output and verification evidence. Verification read back every copied file and checked its byte length and SHA-256. The earlier 1R-B checkpoint also passed a second complete 431-file verification.

```text
P29-5.2B.2b.2 IN-LOOP LEDGER WIRING: COMPLETE
SINGLE-PROVIDER DURABLE EXECUTION PATH: VERIFIED
EXISTING RETRY OWNER PRESERVED: VERIFIED
CROSS-GENERATION RETRY CEILING: VERIFIED
EXACT RESERVATION LINKAGE: VERIFIED
PRE-DISPATCH FENCING: VERIFIED
DUPLICATE DISPATCH AUTHORIZATION SAFETY: VERIFIED
AMBIGUOUS OUTCOME HANDLING: VERIFIED
L1–L8: PASS
ACTIVATION AND DOWNGRADE SAFETY: VERIFIED
BUDGET ACCOUNTING INTEGRITY: VERIFIED
PRODUCTION BUILD ARTIFACT INTEGRITY: VERIFIED
FULL REGRESSION: PASS
VERIFIED LOCAL CHECKPOINT: COMPLETE
PRODUCTION LEDGER DISPATCH: NOT ENABLED BY DEFAULT
B.2c CRASH RECOVERY: NOT STARTED
C3 REAL SIGKILL: NOT IMPLEMENTED
PRV-03 FALLBACK: NOT IMPLEMENTED
```
