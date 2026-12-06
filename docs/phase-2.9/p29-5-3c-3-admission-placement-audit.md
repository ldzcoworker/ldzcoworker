# P29-5.3c.3 admission placement audit — blocked before implementation

The approved placement is after the second preflight and immediately before reserve in packages/agent-runtime/src/core/durable-provider-turn.ts lines 91–92 (dist/core/durable-provider-turn.js lines 60–61). The blocker is trial expiry between admission and actual fetch. The accepted primitive cannot guarantee exclusive trial POSTs for this interval while also honoring irrevocable permission after reservation.

## Execution and precedence

AgentLoop.runProviderTurn enters withRetryDeadline. selectFallbackAttempt authenticates the pinned frontier, previous durable retry proof and ordinal, checks side effects, resolves the exact provider/model and adapter binding, reads projected budget fit, then calls decideFallback. In runDurableProviderAttempt the repeated preflight rechecks side effects, ownership, cancellation and deadline before reserve. The projection covers generation, active lease, status and dimensions. A conflicting update after that read can change the atomic reservation result. The reviewed contract specifies projected eligibility before health and leaves subsequent atomic refusal to reserve. No requirement was found to predict a later concurrent mutation.

After reserve, the runner awaits intent creation, preflight, dispatch CAS and another preflight before invoking the adapter. The actor can remain eligible for execution across these asynchronous boundaries even after its health ticket expires. On return, existing ownership checks precede settlement, receipt reconciliation and durable outcome. The outer loop and manager retain task/checkpoint authority. Current API recovery consults durable state and explicit resume markers (apps/api/src/services/provider-ledger-recovery.ts), independently of worker-local health. A new OPEN terminal mapping has not been tested or introduced.

## Deterministic counterexample

The external placement-race.mjs loads the accepted compiled CircuitBreaker and DeepSeekAdapter by absolute file URL. It uses default breaker settings, the supported injectable monotonic clock, two adapter invocations for one exact subject and a loopback HTTP listener. Three typed 503 observations initialize OPEN directly in the compiled primitive for this isolated experiment. The two disputed requests use native fetch and the actual compiled adapter. The listener consumes both POST bodies and holds both responses. There is no MongoDB, queue, fabricated Task, or claim of full-worker race coverage.

| Breaker time (ms) | Evidence |
|---:|---|
| 30,000 | A receives the sole HALF_OPEN trial. |
| 60,000 | At A's transport-entry callback, startTrial runs expiry maintenance before assigning live. It returns false and the recorder has zero tickets. A's real POST reaches the listener. |
| 90,000 | After cooldown, the same breaker grants B a trial. B starts successfully. The endpoint has now received two POSTs and has ended neither response. |
| After barrier release | Both adapters parse their responses. The owned listener closes. |

Two schedules produced the same result. First, A arrives at fetch after its unstarted ticket expires; this models delay across durable operations. Second, A enters native fetch at 59,999 and the clock reaches 60,000 immediately after native fetch returns, before the accepted transport-entry callback. The second schedule demonstrates the expiry boundary even without an extended database wait.

The source evidence is CircuitBreaker.maintain at lines 115–120 and startTrial at 193–206, compiled lines 71–78 and 157–169. BaseHttpAdapter calls fetch at source line 207 and entered at 216, compiled lines 136 and 144. The accepted H30 protection works for a trial whose live bit was already set at expiry; it cannot recover a ticket retired at transport entry. A synchronous fetch throw presents a distinct unused-trial exit, so marking every permission live at admission would also misclassify pre-transport failures.

## Decision required

A contract change needs review. One option is a bounded primitive-owned phase for a granted invocation that may still enter transport. While the runner retains this authority, expiry could remove observation rights but preserve slot exclusivity until definitive abandonment or actual transport finalization. This changes unused-ticket expiry and requires bounds and cancellation/crash review. Alternatively, explicitly permit an expired yet irrevocably authorized invocation to POST concurrently with its successor. That changes the exclusivity acceptance requirement. A post-reserve veto, earlier artificial start, or separate runtime admission table would change the approved boundaries. No option was implemented.
