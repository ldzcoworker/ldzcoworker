# B.4 crash and race evidence

The [canonical matrix](p29-5-2b-3c-crash-execution-plan.md) specifies the child-side calls, external HTTP observations and expected durable state. All case names below refer to Node processes executing the normal build.

| Raw log in final checkpoint | Evidence to inspect |
|---|---|
| c67.log | C6A/B and C7A–D diagnostics. Compare physical counts, generation, leases, intent/dispatch and receipts around worker death and the API sweep. In C7-D the dispatched row exists while the candidate POST count remains zero. |
| c8.log | Normal control and forced death after a parent-owned HTTP server receives a complete candidate POST. The recovery hold prevents replacement replay and retains one actual primary receipt and one conservative candidate receipt. |
| c910.log | Six distinct cases. R1 includes the task.started adoption event, authoritative pointer and new logical turn. R3 carries the live PID, lease-protecting early sweep, ownership loss, replacement refusal, parsed transport success, first negative fence stack and before/held/after snapshots. R2 includes original generation, final rows, model counts, selected price/budget estimates and exact ceiling rejection. |
| observation.jsonl, observe.log | Supplementary V8 logpoints on unchanged code. At the compiled pre-settlement line for C9-A the Qwen response exists with actual usage. For C10-A, independently compare the pre-kill and post-replacement task ID, pin, deadline, first receipt and first attempt. The original fields match across generations 1 and 2. |
| wiring.log | The separate deterministic candidate case `actual without outcome` verifies an actual receipt with missing outcome. This covers the historically proposed post-accounting boundary at deterministic evidence level. |
| termination.log, recovery.log | Six historical native B.2c worker deaths plus 23 deterministic recovery cases. Competing sweeps preserve provenance and reconcile exact expired leases once. |
| api.log | GA1–GA8 use actual local endpoints, compiled fixtures and API recovery, including a default production composition control. |

The child registers its worker identity and executes a pinned task directly. Windows process termination is confirmed by waiting for the child exit and checking process existence. The C10-B worker instead stays alive, receives the released real response and returns from execution after losing the post-response fence. Settlement, outcome persistence and checkpoint advancement on that stale continuation were never reached. The remaining check-to-send window precludes an exactly-once remote execution guarantee.

## Fresh observations on 29 November

In C10-B, stale worker PID 18448 reached the generation-1 refusal for task 6b0b9acf24b51efe049ed382 at 03:24:05.796 UTC. Its stack traversed the compiled durable-provider-turn.js line 107 and agent-loop.js checkOwner. In C10-C, task 6b0b9ad624b51efe049ed42c retained its original session across generations 1 and 2. Three distinct reservations produced three actual receipts, three provider calls and ordinals 1–3. The configured fourth provider received zero POSTs and the persisted task error was PHYSICAL_ATTEMPT_CEILING_REACHED. In the supplemental C9-A observation at 03:20:21.472 UTC, PID 9208 held the successful qwen-max response with four input tokens and one output token before settlement. See c910.log and observation.jsonl.
