# P29-3g — Checkpoint & Recovery Crash-Window Matrix

Supersedes the P29-3 matrix (`p29-3-crash-window-matrix.md`). Legend:
**Authoritative** = the record that decides the outcome; **Recovery** = decision taken by
`apps/api/src/services/recovery.service.ts`; **Budget** = durable `ExecutionBudget` state.

| # | Crash window | Authoritative state | Recovery decision | Budget | Retry | Residual uncertainty |
|---|---|---|---|---|---|---|
| 1 | Before provider dispatch, after reservation | lease active (expired), no provider effect | reconcile → resume / fail | charged reservation, `uncertain` | safe within budget | none (over-charge possible) |
| 2 | Provider response received, before settlement | provider may have charged; no persisted response | reconcile on next sweep; the loop itself settles conservatively if it is alive | reservation charged, `uncertain` | only after reconciliation | usage unknown |
| 3 | Settlement done, before checkpoint commit | `consumed` authoritative, step/message persisted | **RESUME_FROM_CHECKPOINT** (checkpoint from the previous step) or fail if none | preserved | safe | previous step's cursor is used, not the settled one |
| 4 | Checkpoint doc written, before Task pointer CAS | candidate checkpoint (not authoritative) | pointer absent ⇒ `NONE`/`FAILED_PERMANENTLY`; candidate ignored | preserved | safe | orphan candidate row |
| 5 | Receipt created, before handler dispatch | `ToolExecutionReceipt{running}` | `WAIT_FOR_RECONCILIATION` → task failed | preserved + reservation charged | **no auto-retry** | side effect may or may not have happened |
| 6 | During external side effect | receipt `running`, side-effect lease held | recovery skips while `executionLockedUntil` is in the future; after expiry `WAIT_FOR_RECONCILIATION` | preserved | **no** | yes |
| 7 | After side effect, before receipt completion | receipt `running` | mark `interrupted` + `uncertain`; `WAIT_FOR_RECONCILIATION` | preserved | **no** | yes |
| 8 | Receipt completed, before tool message/checkpoint | receipt `completed`, dangling assistant tool-call in history | `UNRESOLVED_RECEIPT` → refuse auto-resume, fail with reconciliation required | preserved | **no auto** | tool result already durable, message missing |
| 9 | Checkpoint committed, before worker acknowledgement | pointer authoritative | **RESUME_FROM_CHECKPOINT**; duplicate commit becomes `VERSION_CONFLICT` → adopt version | preserved | safe (idempotent commit) | none |
| 10 | During approval wait | `Approval{pending}` + checkpoint `awaiting_approval` | **WAIT_FOR_APPROVAL** (task → `waiting_for_input`) | preserved | pause | none |
| 11 | Approved, before resume | grant `approved` unconsumed, task `waiting_for_input` | `sweepApprovedAwaitingResume` (unchanged) requeues | preserved | safe | none |
| 12 | Generation takeover during checkpoint/budget write | `Task.executionGeneration` + pointer + budget generation | stale write rejected (`STALE_GENERATION`/`NOT_ACTIVATED`); new owner adopts committed progress | preserved | new owner only | old worker may hold an unsettled lease → reconciled |
| 13 | Expired budget lease (owner dead) | `ExecutionBudget.activeLease` | reconcile: charge + `uncertain` + clear + audit | **charged once** | allowed afterwards | usage unknown |
| 14 | Recovery crash between `running→failed→pending→queued` | `Task.status` | task stays `failed`/`pending` → explicit retry | preserved | manual | none (safe) |
| 15 | Two recovery workers racing | single-document CAS on `Task`, `ExecutionBudget`, `RuntimeCheckpoint` | exactly one resume / one charge | preserved | n/a | none |
| 16 | Recovery uses another organization's checkpoint | pointer + doc organizationId | `POINTER_MISMATCH` → reconciliation required; foreign data untouched | preserved | manual | none |

## Coverage notes

* Windows 1–3, 9, 12–13, 15 are covered by integration tests
  (`p29-3g-2-checkpoint`, `p29-3g-3-recovery`, `recovery-checkpoint`).
* Windows 5–8 are covered by the receipt-state tests in `recovery-checkpoint` and
  `p29-3g-3-recovery` (resume refused, receipts marked uncertain, tool never re-executed).
* Windows 10–11 and 16 are covered by `recovery-checkpoint` (approval preserved / tenant isolation).
* Window 4 leaves an inert candidate checkpoint row; cleanup is a future maintenance job.
* Window 14 is a documented, safe residual window (see `p29-3g-3-recovery-report.md` §8).
* Windows 5–7 intentionally have **no** automatic retry for non-idempotent tools, by policy.
