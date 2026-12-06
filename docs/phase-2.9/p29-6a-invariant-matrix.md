# Delegation invariants and proof obligations

**P29-6a · Proposed pending architecture review · 4 December 2026.**

These are design obligations. A CAS predicate on another document cannot be assumed atomic. “Hold” means stop new work, preserve accounting and expose an operator-readable reason.

| ID / property | Authoritative record and atomic enforcement | Failure and repair | Residual boundary | Planned cases |
|---|---|---|---|---|
| I01 Tenant isolation | Org present in every scoped Task/roster/budget/snapshot/asset read and conditional write. API object authorization per read. | Deny invisibly; never reconstruct by bare user-provided ID. | External ACL/writer inventory. | D08,D36 |
| I02 Authority attenuates | Issuing checkpoint fixes envelope digest; live worker intersects current policies before effect. | Missing grant or policy denies, revoke subtree. | Check-to-external-effect interval. | D09,D34,D37 |
| I03 Immutable execution config | Child insert binds EmployeeVersion and verified fingerprint; session adoption rechecks same pin. | Unavailable or mismatched version holds, no repin. | External mutation detected by digest; snapshot retention required. | D33,D34 |
| I04 Stable logical identity | Parent fenced pointer activation commits one trusted wave cursor and ordered manifest. | Matching digest replays, conflict holds. | Ambiguous/uncommitted model output cannot be regenerated as proof. | D01,D17,D42 |
| I05 One logical child | Root row plus org/op unique partial index and fixed child PK. Duplicate insert checks complete immutable payload. | Materialize missing projection, quarantine collision. | Requires verified index and compatible writers. | D02,D14,D15 |
| I06 Global lifetime capacity | Root Task rev CAS compares totalIssued+k ≤ cap and immutable path, increments once. | Last-slot loser is rejected; void slots retained. | Contention can delay admission, no quota overshoot. | D04,D07 |
| I07 Depth/fan-out | Root CAS also checks absolute depth, ancestor Employee IDs and per-parent issued count. | Reject before funds; restricted branch cannot expand over ancestor cap. | Revoked policy after grant requires stop. | D05,D06,D41 |
| I08 Conservation | Each issuer budget CAS tests all seven local sums, increments E or reserves P; seal CAS replaces face with ≤face actual subtree charge. | Retain uncertainty and quarantine bound violation. | A hard bound on physical liability needs enforceable worst cases; central counters alone cannot ensure it. | D03,D10–12,D39,D40,D43 |
| I09 Absolute deadline | Marked Task's anchored deadline is ≤ every ancestor anchor and never extended; check at admission/claim/effect. | Expiry drives stop/reconciliation even during wait. | Remote work already sent may finish later. | D29,D30 |
| I10 Current writer | Task CAS matches org+ID+running+owner+generation+pointer; budget settle matches budget generation and exact lease. | Stale write rejected. Only committed intent can be reconciled. | Remote action and local fence not atomic. | D25,D26 |
| I11 Durable wait frees slot | Parent CAS moves to waiting with authoritative candidate and releases owner; processor returns suspended. | Recover from Task; repair session metadata, never await a child in worker. | Liveness requires recovery and compatible available worker. | D17,D18,D32 |
| I12 Immutable result | Child terminal CAS freezes execution descriptor; accounting seal independently immutable. Join binds both. | Mismatch holds; redact invalid payload and keep actual usage. | Artifact retention and access can change. | D26,D35,D36 |
| I13 Collect once and in order | Join candidate lists only sealed members in trusted index order; waiting Task CAS consumes old wait. | Rebuild candidate; unique result-message keys repair partially materialized history. | Delayed events may reorder UI observations. | D21,D22,D47 |
| I14 Resume once per cursor | Task holds resumeId + queue demand; claim CAS matches queued token and increments generation. | Republish until claim, ignore old jobs. | Delivery is at least once; recovery may legitimately claim a later generation. | D23,D24,D48 |
| I15 Cancellation converges | Root rev CAS marks subtree stop irreversibly; Task projections and financial seals advance conditionally. | Scanner revisits ≤20 edges; uncertain work stays held. | Noncooperative effects can outlive local terminal state. | D27–29,D45 |
| I16 Recoverable multiwrite | Roster stage CAS, exact funding/void/seal and Task pointer independently certify each fact. | Retry matching records; ambiguous evidence holds. | Permanent storage loss/operator corruption requires manual recovery. | D13–18,D31,D49 |
| I17 Bounded storage | Root lifetime quotas and field limits/partial indexes; no new operation append after caps. | Reject oversize, retain tombstones while replay possible. | Global growth with number of legitimate root tasks needs retention policy. | D06,D07,D35,D49 |
| I18 Bounded telemetry | Event projection uses deterministic fact key; metrics enum values only. | Retry event projection, optional metrics may drop. | Telemetry counts can lag; no execution authority. | D50 |
| I19 No blind effect replay | Existing tool receipt, current owner, provider frontier, checkpoint pointer and lease evidence gate continuation. | Conservative settlement or operator hold. | Cannot establish remote exactly-once. | D19,D20,D26,D39 |
| I20 Purpose-bound approval | Exact org/task/session/action digest redemption CAS, stage-bound subsequent stop. | Expired/revoked grant denied, redeemed nonce cannot be reused. | Grant redemption vs active cancellation must use documented arbitration. | D37,D46 |
| I21 Backward compatibility | Creation gate closes until compatible worker/API/recovery routing proven; marker immutable. | Quarantine unknown marked execution, drain with compatible binaries. | Old binaries may ignore markers. | D38 |

