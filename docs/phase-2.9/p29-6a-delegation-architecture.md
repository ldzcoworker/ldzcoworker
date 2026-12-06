# Durable child tasks and their authorities

**P29-6a · Proposed pending architecture review · 4 December 2026.**

A supervisor may request a bounded specialist task, finish its BullMQ job, and later continue the same session from an authoritative checkpoint. Product research, CSV validation and listing preparation can share this mechanism. Supply bounded input data and artifacts. Store task execution and its independent outcome in the normal Task lifecycle.

| Decision | Proposed authority |
|---|---|
| Commit a parent decision | Fenced parent Task CAS activates a prepared checkpoint and a closed, ordered wait manifest together. This makes the request recoverable and releases ownership before publication. |
| Admit slots and establish identity | Small, revisioned roster embedded on the root Task. One CAS allocates slots for a wave and fixes IDs. A row is an embedded operation record. No separate DelegationOperation collection or scheduler. |
| Fund children | Hierarchical escrow in the issuing parent's ExecutionBudget. One CAS reserves the entire wave. Each child gets an independently fenced normal budget with its fixed endowment. |
| Start work | Materialize immutable child shell + child budget, then arm the wave on the root. Publish eligible child Tasks to agent-execution. Recovery finishes any interrupted publication. |
| End and join | A fenced terminal child Task commits its bounded result descriptor. Freeze accounting bottom-up. Parent checkpoint activation consumes the ordered result set once and queues one continuation. |

```mermaid
flowchart LR
  A[Running parent] --> B[Checkpoint candidate]
  B --> C[Parent Task CAS to waiting_for_children]
  C --> D[Root roster reserves lifetime slots]
  D --> E[Parent budget funds wave]
  E --> F[Child Tasks and budgets]
  F --> G[Root arms wave]
  G --> H[Normal queue and RuntimeManager]
  H --> I[Terminal child result and sealed usage]
  I --> J[Join checkpoint and queued parent]
  J --> A
```

**Scope.** Ship single child, sequential waves and ordered join-all using the same protocol. A wave contains 1–5 independent children. Wait for every member, including terminal errors, and pass one validated outcome per ordinal. Parent can explicitly choose a later logical action after a failure, subject to lifetime caps. Deadlines/cancellation dominate a ready join. Uncertain effects freeze dependent financial release. Arbitrary DAGs, editing an in-flight graph, join-any, first-success racing, speculation, automatic failed-child replacement, unbounded dialogue, autonomous discovery and shared mutable memory need different correctness and product contracts and are deferred.

**Worked traces.** Values below are illustrative. Amounts are costMicros, and the identical admission inequality is enforced independently for all seven dimensions. Roster stages and seals are defined in the consistency and budget documents.

1. **Product research.** Root R generation 1, session S, checkpoint 3 has already spent 10 of 100. Its approved research request W1 slot 0 fixes child A and version 7. Activate checkpoint 4 with W1 and put R in child wait. Roster reserves one slot, budget escrows 30, shell and budget become durable, wave arms. Queue A. A generation 1 completes and seals 18. Its actual charge is recorded once on R as a closed subtree amount, freeing 12. Commit R checkpoint 5 containing result A and cursor after W1, queue continuation. R generation 2 adopts 5 in S with 72 available.
2. **Three specialists.** R generation 2, checkpoint 5, available 72, requests research B=20, design C=15 and listing D=10 in W2. One roster CAS consumes three further lifetime slots. One budget CAS holds 45. A worker of concurrency one finishes the parent job, then drains B,C,D independently. D finishes first using 4, B fails with 6, C succeeds with 12. All child generations are 1. Close edges exactly once. Join checkpoint 7 follows wait checkpoint 6, orders [B failed,C completed,D completed], queues R generation 3. Available is 50. No automatic replacement or second join.
3. **Nested CSV work.** New root U has 80. U1 at checkpoint 2 commits wait 3 and funds V with 40. At V generation 1 with 8 used, checkpoint 1→2 commits a validation child X=15. Root roster sees depth 2 and lifetime total 2. U continues to encumber 40. X generation 1 uses 9 and closes. V resumes via checkpoint 3 in generation 2 and uses 5 more. Its seal is 22 including X. Closing U→V frees 18, U resumes in generation 2 with 58 remaining. Child job messages never transfer funds.
4. **Crash before publication.** R1 wait checkpoint 8, W4 has already funded 12 and materialized child Y generation 0; process dies. R has no active worker. A scanner compares W4 manifest, stage, exact child pin and budget funding ID, finishes arming and publishes Y. Repeated scans see the same edge and same 12. If enqueue acknowledgment was lost, duplicate delivery can only claim Y once. Y1 seals 7, R joins at checkpoint 9 and R2 adopts. A death before the wait CAS instead leaves an orphan checkpoint candidate and zero authorized allocation.
5. **Store update cancelled in flight.** Root Z1 waits at checkpoint 2 for V1, which waits at checkpoint 3 for X1. Their edges hold 40 and 15. X has an external write receipt running and a lease of 10. Root cancellation commits subtree stop on Z's roster. Queued descendants lose eligibility, active workers observe the stop and abort locally. The remote write may have occurred. Recovery preserves an interrupted/uncertain receipt, charges at least the conservative 10 under existing rules and keeps unresolved escrow encumbered. Late X1 cannot write success after loss of its Task fence. No join job for Z; V is cancelled. Only proven sealed balances can close bottom-up, with the uncertain charge retained. No new provider attempt is authorized by cancellation.

