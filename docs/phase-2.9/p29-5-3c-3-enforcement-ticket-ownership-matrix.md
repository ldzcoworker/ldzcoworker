# Ticket ownership through the selected invocation

| Boundary | Observable event | Retirement and evidence |
|---|---|---|
| Grant, before reserve | Original admission result | Primitive immediately excludes a competing trial. Time expiry revokes observation authority independently of occupancy. |
| Reserve refused, storage failure, intent or dispatch fails | Durable runner unwinds before send | Abandon an unused trial. Existing fenced budget release or recovery determines durable outcome. |
| Cancellation, shutdown, deadline or owner denial after intent | Original preflight exits | No trial start. A rejection while awaiting a hook cannot by itself prove the underlying callback ended. |
| Runtime race exits while the original adapter callback is held before entry | Original send promise remains outstanding | Keep the grant. On release the R2 pre-fetch guard terminates the aborted request. Abandon only after the original send ends. |
| Synchronous native fetch throw | No returned promise and no transport entry | Original send unwinds. Abandon, retain existing error mapping. |
| Native fetch returns, including an asynchronously rejected transport | Actual adapter entry | Start the granted trial even if its observation authority expired in the entry window. |
| HTTP or body continuation is still pending | Entered without settled | Keep occupancy through runtime-facing cancellation and expiry. |
| Original transport settled, runtime still active | Adapter settled callback | Wait for runner completion and existing ownership/control checks before publishing. |
| Actual completion and authorized, current observation | Runner completed and transport settled | Finalize the trial or observe/finish the CLOSED ticket once. Count accepted evidence only on primitive acceptance. |
| Expired, cancelled or stale owner | Runtime unwind plus original transport completion | Retire without unauthorized health evidence. No late settlement, Task result or checkpoint write. |
| Duplicate finalization calls | Grant already cleared | No second primitive retirement or observation count. |

The event sink is optional. Its synchronous throw or rejected promise cannot alter the decision. The original selected send is wrapped inside the runtime race. An outer cancellation signal alone supplies no proof about physical completion.
