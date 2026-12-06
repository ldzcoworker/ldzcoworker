# R1 transition matrix

One process-local ticket owns the slot from grant. The entry's trial symbol identifies the owner across expiry. Epoch equality and the monotonic expiry boundary govern publication separately. A caller may present trusted evidence atomically at finalization. Until then it may retain one bounded classification alongside its invocation.

| From | Operation and guard | Result and health | Slot / duplicate |
|---|---|---|---|
| OPEN, eligible | admit with capacity | HALF_OPEN, pending, observation current | claimed; competitors rejected |
| Pending or started | maintenance at expiry | OPEN until expiry + cooldown; observation stale | retained; repeated maintenance inert |
| Pending, even expired | startTrial after native fetch returns a promise | started; epoch unchanged | retained; duplicate ignored |
| Pending | abandon after definitive pre-send exit | current trial eligible immediately; expired trial keeps cooldown | retired; duplicate ignored |
| Started | abandon or ordinary observe | ignored | retained |
| Started | finalizeTrial after actual completion, valid owner and evidence | success closes, failure reopens, neutral reopens for cooldown | retired atomically |
| Started | finalizeTrial without evidence | current trial reopens for cooldown; expired epoch keeps prior cooldown | retired |
| Already retired / foreign | start, abandon, finalize or observe | ignored; no health mutation | cannot affect replacement |
| Occupied | bad clock, pressure or eviction | competing admission rejects; unrelated invalid clock bypasses | retained |
| Occupied, bad clock | real start or definitive release | start records lifecycle only; release cannot credit an outcome | follows actual lifecycle |
| Instance discarded | fresh instance | starts empty; old callbacks address only original store | no cross-instance authority |

Finalization without evidence is definitive. An outcome arriving later cannot update the retired ticket. An authorized caller with a known outcome submits it to finalizeTrial only after actual finalization. Ordinary CLOSED observations keep their existing API. A permanently suspended invocation can occupy one bounded slot for the instance lifetime.
