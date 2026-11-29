# P29-5.3b execution evidence

| Suite | Distinct result |
|---|---:|
| Agent-runtime complete Vitest suite | 314/314 (265 historical + 49 new) |
| Complete monorepo units | 660/660 (shared 95, agent-runtime 314, web 49, worker 44, API 158) |
| Standalone native Node ESM smoke against normal dist | 1/1 |
| Newly authored cases | 49 units + 1 compiled smoke = 50 |
| Historical cases executed | 611 distinct units from the accepted 1,140 |

All first test executions passed. No skipped/pending tests or failure-driven reruns. Repeated package and monorepo runs overlap. The final run repeated all gates after adding the saturating capacity bypass counter and its assertion. Initial and final command records are preserved. The historical total remains 1,140; the full regression is due in 5.3d. The native fallback compatibility and wiring suites were deferred because all existing production source, package exports, build products and dependency bytes matched the accepted checkpoint. No execution-path verification is inferred from that decision.

provider-health.test.ts runs 32 cases including every 5.3a classification row, actual-invocation versus local provenance, unknown errors and sanitization. circuit-breaker.test.ts runs 17 cases using an injected clock. The stress cases attempt hundreds of distinct subjects/admissions above quota, assert actual retained sizes and count 1,197 capacity bypasses. Completion permutations, wrong-store/subject/epoch, inactive and live expiry, model/revision boundaries, clock reversal, restart and immutable snapshots are exercised. The smoke imports file:///F:/AICoworker/packages/agent-runtime/dist/core/circuit-breaker.js in native Node ESM and exercises open, veto, one trial, stale response, capacity bypass and close. It is preserved as a standalone checkpoint fixture.

Executed from F:/AICoworker with no disposable services or real provider traffic. Unit environments point MongoDB/Redis to loopback port 1. Per-command JSON records give cwd, invocation, start/end and exit; adjacent logs contain raw results. unit-identities.txt contains the 660 verbose case records. Worker HTTP/ledger/crash assertions remain deferred. The following verification commands completed with exit 0:

```powershell
pnpm --filter @ai-coworker/agent-runtime test --reporter=verbose
pnpm -r --if-present run test --reporter=verbose
pnpm typecheck
pnpm lint
pnpm build
node --test 'C:/AICoworker-53b-20261129120941/smoke.mjs'
```

The package-only runner produced per-file counts; the monorepo verbose reporter preserved individual case identities. All seven workspaces completed each static gate.
