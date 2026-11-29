# P29-5.2B.3c crash acceptance matrix

Gate B.3 completed its native verification. Gate B.4 repeats these cases against the normal workspace build. The [B.4 regression report](p29-5-2b-3c-gate-b4-regression-report.md) gives the final run disposition.

| Case | Actual synchronization | Acceptance evidence |
|---|---|---|
| C6-A | After the first real ledger.settleAttempt returns; primary 429 already has an actual receipt and retryable outcome | Recovery requeues. Replacement sends ordinal 2 without replaying primary. |
| C6-B | After first budget settlement returns, before outcome finalization | Actual receipt and dispatched row survive. Recovery holds without inventing an outcome or sending to the candidate. |
| C7-A | Entry to second budget reservation, after candidate proposal | No candidate lease or intent yet. Replacement reconstructs the frontier. |
| C7-B | Entry to second beginAttempt, after reservation | Orphan candidate lease gets one conservative receipt after expiry. Repeated recovery converges. |
| C7-C | Entry to second markDispatched, before CAS | Durable intent and its lease are preserved. Recovery refuses automatic replay. |
| C7-D | Inside the second markDispatched wrapper after the real CAS returns, before the caller can invoke transport | Dispatched row, zero candidate POSTs both before and after termination. |
| C8 | Independent parent HTTP endpoint consumes the complete candidate POST and withholds its response | Force-terminate child, reconcile once, preserve unresolved provenance and hold replacement. Separate normal control completes fallback. |
| C9-A | Candidate endpoint returns a valid 200; child parks on entry to the second budgetPort.settle after adapter invocation | Candidate row is still dispatched. Recovery preserves ambiguity and blocks further calls. |
| C9-B | Before checkpointPort.commit, after candidate success and actual settlement | Two actual receipts survive death. No fabricated checkpoint. |
| C9-Control | At entry to fallback.read on logical turn 2, following the local tool result and its activated checkpoint | Replacement emits resumedFromCheckpoint for the authoritative version, commits step 2 under the new generation and preserves the prior rows and receipt prefix. |
| C10-A | Kill first worker after primary outcome finalization; compiled API sweeps; second worker claims normally | Different worker, newer generation, original row preserved, no primary replay. C9-Control and C10-C also compare original deadline and pin across takeover. |
| C10-B | Hold the complete candidate POST past legitimate owner removal; establish live PID, attempt replacement admission, then release real HTTP success | Early sweep protects active lease. Parsed response reaches post-response checkOwner, which refuses before settlement. Final durable snapshot equals the recovery hold. |
| C10-C | Kill generation 1 after ordinal 1; generation 2 sends ordinals 2 and 3 under the same logical turn | Eligible fourth model shares the organization’s OpenAI endpoint. Model-specific count stays zero. PHYSICAL_ATTEMPT_CEILING_REACHED with no fourth reservation, intent or dispatch. |

## Boundary corrections

The old C7-D description allowed an interval before confirmed remote receipt. The implemented barrier is specifically pre-transport. C8 supplies the independent observation after remote receipt. The original C9-A proposal placed death between actual settlement and durable outcome. Native C9-A instead parks before accounting; B.3b's deterministic candidate case `actual without outcome` parks at the second ledger.settleAttempt and checks DISPATCHED_ACTUAL. That latter case uses a live barrier and recovery, with no native process kill at that precise candidate boundary.

The original C9 control only established checkpoint creation. The first checkpoint after a tool request can still leave an unresolved assistant message. The accepted control crosses the tool-result checkpoint before killing the worker. C10-B uses a live worker and delayed HTTP response. C10-C splits the physical calls 1 + 2 across generations. Original Qwen reports, the Codex takeover audit and the November 28 B.3-R correction remain the historical record.

## Harness and deployment scope

Node's native test parent owns loopback provider endpoints and observes the database independently. The spawned child loads the worker, database and agent-runtime dist modules and calls the compiled RuntimeManager directly. The parent awaits Windows process exit at forced-death boundaries and runs the compiled API sweeper. C10-B keeps the original process alive through the response fence. Redis/BullMQ support recovery enqueue; production queue consumption and mixed-version routing require separate deployment verification.
