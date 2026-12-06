# Proposed acceptance and fault schedules

**P29-6a · Proposed pending architecture review · 4 December 2026.**

Every row is a **planned** test. I = integration with dedicated standalone MongoDB and Redis; U = deterministic unit; N = compiled runtime and independent OS processes. For N-kill, wait for the named committed database write or complete endpoint POST, capture owner/PID and independent counts, terminate the actual PID, verify exit and start a different PID. Gate waits must observe process exit, task completion and a finite watchdog. Capture root revision, scoped operation/child IDs, exact budget dimensions, lease/receipt states, checkpoint pointers/ordinals, queue and terminal results before/after recovery. Expected queue entries are logical eligible deliveries; repeated physical publication can occur. Each row includes the prohibited outcome.

| ID | Initial state → boundary / action | Expected durable and budget state | Expected queue / parent / child | Forbidden outcome | Level |
|---|---|---|---|---|---|
| D01 | Existing funded wave, same cursor and digest replay | Same IDs, same slots and escrow | Existing delivery only / waits / same child | Second charge or child | I |
| D02 | Two issuers concurrently activate same cursor | One pointer CAS, winning manifest and one funding batch | One eligible child / same wait / one ID | Materializing losing candidate | I |
| D03 | Siblings race for remaining headroom at issuer CAS | Sum E fits every dimension, one insufficient request denied | Funded only / correct wait disposition / loser inert | Negative free balance | I |
| D04 | Root has 19 slots, two nested parents request last slot | One root rev wins, total=20, loser no funding | One publication / one typed rejection / one child | 21st descendant | I |
| D05 | Depth-3 issuer proposes child | Refused before slot/fund | None / existing progress / absent | Depth 4 | U+I |
| D06 | Parent already issued effective maximum | Lifetime tally unchanged after another request | None / denial / absent | Reusing cancelled slot | I |
| D07 | 20 descendants, another authorized target | Root denies, existing escrows intact | None / denial / absent | countDocuments race | I |
| D08 | Authenticated A asks for target/read/cancel in org B | No foreign lookup disclosure or write, unchanged budgets | None / unaffected / unchanged | Cross-tenant ID disclosure | I |
| D09 | Target broader tool/tier/credential than parent | Only valid intersection persisted or request denied | Permitted work only / scoped / denied effect | Broader external invocation | U+I |
| D10 | Parent free vector lacks one dimension | No escrow, typed denial, admitted slots stay spent if already issued | No child delivery / denied wave / inert | Partial funding | I |
| D11 | Child at own ceiling, attempts another call | Local reserve refused, parent's face unchanged | No retry job / waits for outcome / child limited | Fetch or tool start | I |
| D12 | Child with own usage funds grandchild | Nested E from its face, root still holds same face | Grandchild eligible / ancestor waits / nested work bounded | Multiplying root headroom | I |
| D13 | Activated parent wait, kill before issuer budget CAS | Recover same manifest, slots at most once, fund once | Publish after arm / waits / one child | Regenerate action | N-kill |
| D14 | Kill after escrow write before shell insert | Verify funding receipt, create exact shell | Eventually publish / waits / one child | Double escrow | N-kill |
| D15 | Kill after shell insert before enqueue | Same shell, init missing budget and arm | Sweeper publishes / waits / one claim | Treat absent Redis job as absent child | N-kill |
| D16 | Kill publisher after Redis add before acknowledgment | Demand pending until matching claim, one face | Duplicate delivery harmless / waits / one current owner | Second invocation due to lost ack | N-kill |
| D17 | Kill after candidate insert before wait activation | Old pointer authoritative, zero funds | No child publication / parent recoverable under normal rules / absent | Scan orphan candidate into existence | N-kill |
| D18 | Kill after wait activation before session projection | Exact wait remains, reconstruct stage and escrow | Worker slot free / parent suspended / normal child dispatch | Restart parent from empty history | N-kill |
| D19 | Kill child at reserve/intent/dispatch before actual fetch (subcases) | Apply exact lease/history recovery, conservative hold for ambiguous dispatch | Replay only with ordinary proof / waits / resumed or held | Fabricated send or usage | N-kill |
| D20 | Independent endpoint has complete POST or tool effect begins, kill child | Uncertain receipt/frontier, escrow encumbered until sealed | No blind replay / waits or held / uncertain | Fake success, refund or exactly-once claim | N-kill |
| D21 | Try complete before wait CAS, then before session projection after CAS | Pre-CAS cannot arm/fund. Post-CAS terminal descriptor retained | No pre-CAS job / valid wait can join / terminal persists | Lost wakeup | I |
| D22 | Duplicate result notifications after first join | Same digest and one consumption checkpoint, one closed edge | One resume demand / queued / immutable terminal | Reappend result | I |
| D23 | Kill publisher/Redis unavailable after join pointer CAS | Join pointer and demand remain, closed edges unchanged | Republish on recovery / queued / children terminal | Lose continuation | N-kill+I |
| D24 | Two resume jobs and delayed old token | One matching queued claim increments generation | One execution / adopts join / no child replay | Advancing twice from same cursor | I |
| D25 | Old parent writes after takeover | Task wait CAS fails generation/owner; root cannot admit uncommitted intent | None / new owner intact / absent | New budget by stale writer | N |
| D26 | Old child returns after valid owner loss | Terminal CAS denied; stale health/receipt updates denied | No join due to late reply / waits or held / no stale result | Stale seal or checkpoint | N |
| D27 | Cancel while slots/funding/shell writes race | Stop vs arm serialized; pre-arm void fences late funding, safe shell only | No eligible new work after stop / cancelled / inert or cancelling | Refund while spendable | I |
| D28 | Root cancelled with depth-2 descendants | Fixed stop epoch; reconcile all edges bottom-up, unresolved held | Obsolete deliveries skip / root cancelled / descendants terminal or visibly pending | Orphan eligible branch | N |
| D29 | Advance parent deadline while no worker owns wait | Durable expiry stop, charges retained | No useful resume / deadline terminal / descendants stop | Deadline reset | I |
| D30 | Child requests later deadline than ancestor | Anchor minimum across path, same on takeover | Normal eligible until bound / unchanged / expires at cap | Extending on queue delay | U+I |
| D31 | Two repair processes visit same stage concurrently | Conditional revision/write and matching reread, same seals | At most one matching claim / converges / same ID | Double refund or double join | N |
| D32 | One BullMQ execution slot, parent requests child | Wait CAS releases owner/job, funds once | Child drains then parent / waiting→queued→running / terminal | Unresolved Promise monopolizes slot | N real BullMQ |
| D33 | Change Employee before/after pin CAS and restart | Exact verified winner's version/digest or reject, no changed endowment | Matching pin only / deterministically resumes / stable config | Silent repin | I |
| D34 | Disable/delete target before claim or during effect | Fail live check, cancel pending work, reconcile outstanding receipt | Skip or stop / receives failure when safe / revoked | Next external action | I+N |
| D35 | Child terminal output exceeds cap | Sanitized typed failure, keep true usage | Ordinary completion wakeup / sees failure / bounded terminal | Large parent BSON | I |
| D36 | Valid artifact ID from another tenant or expired access | Deny scoped read and URL issuance, no accounting change | None / no secret / no change | Object-key access through guessed ID | I |
| D37 | Parent tries privileged child to avoid approval | Require both delegation and separate effect authorization | No permission-derived enqueue / human wait if eligible / no tool effect | Transfer of parent approval | I |
| D38 | Old worker sees marked queued work in deployment simulation | Capability/routing gate prevents delivery to old binary | Compatible route only / never mis-resumed / never misclaimed | Rely on unknown-key tolerance | N mixed versions |
| D39 | Kill after dispatch, expire lease, then sweep twice | Exact conservative charge and seal only with sufficient proof | No replay / holds unresolved / correct receipt | Refunding uncertain usage | N-kill |
| D40 | Drop ack after parent closes escrow, reconcile again | E reduced and S increased once, identical seal | Unchanged demand / one join / terminal | Second release | I |
| D41 | Target equals issuer or ancestor with different role | Verified Employee ID path rejects cycle | None / denial / absent | Role alias bypass | U+I |
| D42 | Same cursor with changed payload/pin or corrupted shell | Identity conflict holds; escrow retained until proof | None / held / shell inert | Attaching wrong child | I |
| D43 | Unbounded estimate or simulated actual beyond certified bound | Refuse unbounded work. Contract violation freezes affected accounts, preserve true liability | No further spend / held / incident visible | Clamp actual or promise external hard cap | U+I |
| D44 | Inject executable instructions/secrets in child output or artifact reference | Strict shape/redaction and data-role wrapping, usage unchanged | No authority-bearing job / validated data only / bounded descriptor | New credential or tool permission | I |
| D45 | Concurrent root stop and join/claim | Stop dominates at next guard, existing issued work reconciles | Stale job harmless / stopped / existing child evidence preserved | Continuing on a revoked tree | N |
| D46 | Grant expires/revoked during handoff, crash after redemption | Missing/invalid redemption blocks arm; valid redemption bound once, stop cancels redeemed wave | No unauthorized child / human wait or denial / no duplicate | Reusing a grant for new wave | N-kill+I |
| D47 | Crash after message materialization before checkpoint cursor advance | Verify unique resume/member records; adopt exactly ordered set | Resume repair / continues from committed cursor / terminal | Duplicate result messages | N-kill |
| D48 | Join publication finds parent's prior BullMQ job still active | Demand persists until matching claim, funds unchanged | Retry after prior job exits / queued / terminal | Treat returned job ID as proof of delivery | N real BullMQ |
| D49 | Receipt cap or missing seal proof encountered during reconciliation | No new physical lease/financial close, durable reason for hold | No unsafe delivery / inspectable / held | Overwriting receipt history | I |
| D50 | Stage/repair facts delivered twice or out of order | Upsert unique TaskEvent fact; state read authoritative | No execution change / tenant timeline converges / unchanged | Unbounded metric labels or cross-org replay | I |

Run D32/D48 with real queue consumers and a separate recovery participant; a direct RuntimeManager child cannot prove slot release or dedup of an active BullMQ job. For D38 use an isolated routing experiment in a future approved environment, before any production marker is emitted.

