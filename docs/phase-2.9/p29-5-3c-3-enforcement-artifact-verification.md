# Final normal build and executable verification

All seven workspace builds passed. The retained scripts created actual TypeScript 5.9.3 Programs using the package configurations. Each compared Program.emit output to disk after REC-01C parsing and printing with comments removed. The historical sets contain 29 modules, three compiled fixtures, two primitive modules and 13 revision modules. The extended changed-module set contains 12. The groups overlap. Source-only runtime unit tests are excluded by the package build configuration and were executed under Vitest.

| Authorized changed executable | Accepted normalized SHA-256 | New normalized SHA-256 |
|---|---|---|
| apps/worker/dist/observability/provider-admission.js | new module | c51c111a6f22cdba25d4f185b13a358453fe85965a0f79deeabc92c5a7baf7b9 |
| apps/worker/dist/runtime/attempt-ledger.js | 2330690b118a530ea362ef7842ceaac83d9ee1104ddfee126c8b15e7496ba7de | d32b0fbd854bccaa381a6686a10a979cc9701635845e4773029d44b0daa42d60 |
| apps/worker/dist/runtime/fallback-candidate.js | 6248afaffbdbfe0459ea904af40d48ca4b53393ff1ce5accd74bd4d9f2138c7e | 15ef40ac29bac450192ce2719a8d64e2f4c148de2d6889881726bd3659fc467d |
| packages/agent-runtime/dist/core/agent-loop.js | 9e4ddeade152939697ee01a3c84b9e4d12a440cadca485c2895d98e11feaf3a1 | 5b17eb277330aca132211d0cceb5e1bedade93717cacdae9a610c8cbe0a78010 |
| packages/agent-runtime/dist/core/durable-provider-turn.js | d672e8ac94a7cd908a7036bf5ed6f3f520161529619b6fb60dc3fb1e6b071e01 | 8841e0cf93e9e11394848aed50621d1322d25f228c8c950bccb970435aa4cc74 |
| packages/agent-runtime/dist/core/provider-admission.js | new module | b6f7627c04f68bae7fb29471f0aa68720be6dcea0a0da05b2c8c062dbb757957 |
| packages/agent-runtime/dist/index.js | 6429776f201dcda66c3cab4ebd2fda1b53a16549c226c17d00e76f3cc6b285d5 | e9a50fc2537d96d69e4061ee883ec73cd77ca25144c6ae1dfc6096c3456edcce |

The new invocation object and metric are the two added executables. The other five changes expose the internal entry point, wrap the original send, attach admission before reservation, instantiate a fresh breaker and bind it to the resolved adapter. The raw patch is in `runtime-differences.diff`. The six protected raw hashes for ExecutionBudget, CircuitBreaker and BaseHttpAdapter matched the R2 record. Normalized ExecutionBudget, fallback selector, classifier, breaker and adapter hashes matched as well. Full digests are in `artifact-hashes.json` and the R2 artifact table.

Native child resolution on the final build:

- `file:///F:/AICoworker/apps/worker/dist/runtime/host.js`
- `file:///F:/AICoworker/apps/worker/dist/runtime/attempt-ledger.js`
- `file:///F:/AICoworker/packages/agent-runtime/dist/index.js`
- `file:///F:/AICoworker/packages/database/dist/index.js`

Handwritten MJS fixtures are outside TypeScript emit. Their raw SHA-256 inventory is in `handwritten-mjs.json`. The manifest covers declarations, maps and all normal artifacts.
