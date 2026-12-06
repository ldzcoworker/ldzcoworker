# Compiled counterexample closure

Before editing, the original checkpoint script was run unchanged. Both schedules printed “A startTrial false”, then “B startTrial true”. The independent endpoint received two POST bodies while both responses were held. Raw output and original script are retained in the checkpoint. These are diagnostics outside the case inventory.

The new native suite imports the built circuit-breaker.js and deepseek.adapter.js directly, logs resolved file URLs, calls native fetch on a loopback HTTP listener, parses actual POST bodies and holds responses. Each run starts a new breaker, local clock and listener. Three typed 503 observations establish OPEN in this primitive-level fixture. No worker or accounting claim follows from this setup.

| Test | Boundary and assertions |
|---|---|
| expiry before fetch | Advance beyond expiry and cooldown before fetch. A still owns the slot. B rejects before fetch and again while the single POST is held. Late start returns unobservable. Finalization retires A without success credit; next trial is eligible. |
| expiry after native fetch returns | Call native fetch at 59,999; advance to 60,000 after the promise is returned but before entered. Actual A body reaches the endpoint. Competitor rejects at 120,000 before its transport. Exactly one POST and no early finalization. |
| outer cancellation during body processing | Hold actual response.json processing after receiving a response. Propagate AbortSignal to the real adapter and race the caller against cancellation. The outer caller rejects while settled is false. A competing admission rejects; releasing body processing permits finalization without credit. |
| definitive pre-send exit after expiry and synchronous fetch throw | Inject a synchronous fetch-call exception. No entered/settled callback occurs. After the adapter rejects and no continuation remains, abandon A and verify next eligibility. |
| asynchronous native fetch rejection requires finalization | Real connection refusal yields entered then settled. Abandonment is inert. Finalization releases the slot. |

Raw logs record one POST in each critical schedule. Each listener is closed in fixture teardown. Full-worker H30, C10-B and three-process ownership evidence remain separate gates.
