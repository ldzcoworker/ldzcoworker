# Internal pinned-v2 admission contract

The explicit worker factory is `createWorkerRuntime(createEnforcingProviderProtocol())`. Each protocol construction owns one new process-local breaker. The default host has no durable protocol. The existing v1, disabled v2 and passive v2 compositions retain their previous entry points. A worker that intentionally shares the same protocol instance shares its store across tasks.

1. The durable turn authenticates history and the physical-attempt ceiling. The candidate resolver validates the selected exact model, current eligible configuration and credentials. It takes the binding and constructs the physical adapter from the same configuration read.
2. The runner repeats side-effect, ownership, cancellation and deadline checks. It consumes a single synchronous admission result before calling the existing reserve port. Each selected adapter carries its own invocation object.
3. Invalid or missing binding and primitive unavailable decisions bypass optional enforcement. A rejection carries the primitive's diagnostic cause to telemetry and throws the existing terminal `FallbackAdmissionError('PROVIDER_ADMISSION_OPEN')`. The current task ends. There is no cooldown wait, new reservation, candidate advancement or automatic queue submission.
4. A grant leaves existing reservation, intent, dispatch, pre-send checks, HTTP execution, post-response ownership verification, settlement and checkpoint ordering intact. Only confirmed metered rate limits with durable proof may advance the fallback frontier.
5. The original transport continuation owns local retirement. A runtime-side completion without authority can prohibit publication while that continuation is still outstanding. The adapter records entry after native fetch returns its promise and settlement when the actual HTTP/body continuation exits.

The worker verifies durable ownership before local publication. An owner transfer can still occur between that read and a synchronous local update. The existing MongoDB write fences protect durable state separately. No cross-store atomicity or multi-process admission guarantee follows from the local check.
