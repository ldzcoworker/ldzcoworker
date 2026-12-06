# HTTP attempt timer ownership and exit audit

A native rejection before response headers jumped past the normal clearTimeout. The original catch performed classification and could wait for jittered backoff. The original finally notified the transport observer. Neither released the per-attempt deadline on that path. The controlled-stop executable and unmodified workspace both reproduced the retained references. This is temporary retention until the deadline fires, with an observable delay in natural process exit.

The patch moves only the declaration of the handle into loop-iteration scope. Allocation stays after controller creation inside the try. The first statement in the existing catch clears that iteration's handle. Both existing early clears stay in place. The settlement callback keeps its previous finally boundary, including its relative position after an awaited retry backoff.

| Exit or transition | Timer owner and release point | Existing transport behavior |
|---|---|---|
| Controller or timer allocation throws | The catch accepts an undefined handle | No fabricated entry |
| Request setup, headers or serialization throws after allocation | Clear before classification | No physical fetch |
| External or combined signal already aborted | Existing early clear, then idempotent catch clear | Last guard throws the same signal reason |
| Native fetch throws synchronously | Catch clears the allocated handle | No entry or settlement notification |
| Fetch returns a promise, then refuses or resets | Catch clears before optional evidence capture and retry decisions | Original entered and settled notifications |
| External abort or physical deadline while awaiting headers | Clear safely even if the deadline already fired | Original timeout/cancellation mapping |
| Response headers arrive | Existing early clear before reading status or body | Pending body can remain unsettled |
| HTTP classification or JSON parsing fails | Header clear already ran, catch clear is harmless | Original classification and retry policy |
| Failure followed by backoff | Completed physical deadline released before allocating the separate backoff timer | Original attempt count, ordering and delay |
| Successful return or settlement observer fault | Deadline cleared on successful headers or on entry to catch | Supported optional bridge isolates telemetry failures |
| Simultaneous physical calls | Distinct handles for each loop iteration and invocation | One owner's clear cannot cancel a sibling deadline |
