# Invocation provenance in explicit pinned v2

The TypeScript paths below compile to the corresponding dist paths with the same basename and a .js extension. Native tests import worker/dist/runtime/host.js and dist/runtime/attempt-ledger.js, and the runtime package through its built entry point.

| Boundary | Evidence and authority |
|---|---|
| A. Selection | AgentLoop.selectFallbackAttempt and worker runtime/fallback-candidate resolve the pinned primary or selected candidate. Credentials and verified binding come from one configuration image. Selection supplies identity only. |
| B. Reserve | runDurableProviderAttempt repeats side-effect and task preflight, then input.reserve obtains a budget lease. |
| C. Intent | ledger.beginAttempt correlates ordinal and lease. |
| D. Dispatch | ledger.markDispatched confirms the CAS. A further preflight can still prevent invocation. |
| E. Wrapper | input.invoke enters the deadline-aware provider closure. Local construction, validation and guards can fail before transport. |
| F. Transport | BaseHttpAdapter.fetchWithRetry calls fetch with the original POST, headers, signal, body and redirect policy. Only after fetch returns a promise does the bridge enter tracking. Server receipt requires independent evidence. |
| G. Response | Actual Response.status or a recognized failure of that fetch supplies provenance. A parsed response is classified at chat completion normalization. |
| H. Outer completion | The runtime promise may lose the race to local control while body reading continues. The inner finally records fetch/body finalization. |
| I. Ownership | The existing post-response input.checkOwner gates publication. Fence loss discards. The original local signal/deadline is checked before publishing. Telemetry adds no ownership round trip. |
| J. Accounting | Existing settlement, receipt reconciliation, subsequent owner check, durable outcome and checkpoint activation retain their order. None requires telemetry success. |

DeepSeek, Qwen, OpenAI and OpenAI-compatible inherit this common nonstreaming HTTP path. Integration uses real loopback endpoints, including primary DeepSeek and fallback Qwen. This scope supplies no streaming observation.

| Actual provenance | Health classification |
|---|---|
| Valid parsed assistant message with text or normalized tool calls | success |
| Confirmed invalid JSON, missing choice or malformed assistant message | service_failure via the existing malformed-response classifier |
| HTTP 429, 500, 502, 503, 504 | service_failure. Only existing reconciled, metered 429 evidence permits fallback. |
| HTTP 401 or 403 | configuration |
| HTTP 400 | local |
| Internal transport timeout, refused connection, recognized reset/socket loss at invoked fetch | service_failure, subject to ownership and local-control precedence |
| Other HTTP status, unrecognized transport error, absent trusted outcome | unavailable |
| Local validation, missing configuration, model storage error before transport, pre-send fence | no attributable observation |
| Cancel, shutdown, elapsed task deadline or lost owner | discard any tracking authority |

A local exception carrying status 503 cannot supply HTTP evidence. An invalid evidence object is unknown. A confirmed malformed provider response uses the accepted distinct classifier case. The endpoint counter in the fixture independently establishes POST receipt. The held-body test waits for actual body-reader entry and finalization. C10-B separately proves successful late response delivery at the stale worker and rejection by its ownership fence.
