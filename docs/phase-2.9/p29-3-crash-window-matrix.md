# P29-3 — Crash-Window Matrix

Legend: **Retry** = safe to retry automatically; **Uncertain** = must not auto-repeat;
**Operator** = human reconciliation required. "Budget" and "checkpoint" refer to the
P29-3 primitives (currently not wired into execution — see implementation report).

| # | Crash window | Authoritative state | Safe recovery | Retry | Uncertainty | Operator |
|---|---|---|---|---|---|---|
| 1 | Before provider request | Session claimed on generation G; budget lease (if acquired) reserved | Reclaim generation via existing recovery; release lease only if no request was sent | Yes, within budget/deadline | None | No |
| 2 | After provider request, before usage settlement | Lease active; provider may have charged | Do **not** release; settle with reservation (conservative) and mark budget uncertain after lease expiry | Only after conservative settlement | Usage/cost unknown | Review budget |
| 3 | Before tool receipt creation | No receipt; task may be reclaimed | Existing recovery fails/reclaims task; no side effect recorded | Yes for safe reads | None | No |
| 4 | After receipt creation, before execution | Receipt `running`, no side effect yet | Receipt stale marker → `interrupted` + uncertain by existing ports | No automatic replay | Possible | Reconcile if non-idempotent |
| 5 | During external side effect | Receipt `running`, side-effect lease held | Existing stale-receipt rule marks uncertain; recovery must not retry | No | Yes | Yes |
| 6 | After side effect, before receipt completion | Receipt `running`, side effect may exist | Mark uncertain; block automatic duplicate execution | No | Yes | Yes |
| 7 | After receipt completion, before checkpoint | Receipt `completed`/`failed` authoritative | Checkpoint can be rebuilt from step/receipt cursors; never re-execute completed receipt | Safe to resume after receipt | None if receipt completed | No |
| 8 | After checkpoint, before worker acknowledgment | Checkpoint committed; BullMQ job may retry | On retry, load checkpoint; skip already-committed steps; do not reset budget | Yes from checkpoint | None | No |
| 9 | During approval wait | Approval pending; task suspended | Wait for approval; never bypass with a checkpoint | No (pause) | None | No |
| 10 | During generation reclaim | New generation G+1 owns task | Stale worker rejected by fence; stale checkpoint version rejected; stale lease settle rejected | New owner only | None if fences verified | No |

## Current enforcement gaps

- Windows 2 and 5–6: existing receipt/lease behavior is preserved, but budget
  settlement on a crashed lease is **not** automated yet.
- Windows 7–8: checkpoints are implemented but not written during execution or consumed
  by recovery, so resume-from-checkpoint is **not active**.
- Window 10: fence + checkpoint CAS are implemented and tested; recovery does not call
  the checkpoint service yet.
