# Protected digests and full build comparison

The immutable controlled-stop manifest and all 2,075 entries matched, including 1,448 live files and 627 checkpoint-only records. The earlier 2,045-entry implementation checkpoint also matched, and every entry still matched its copy in the stop checkpoint. The external pre-edit snapshot verified each entry. Both the pre-edit and controlled-stop manifests have SHA-256 0841ca99bdf6564999a28cf785fab447682ecf33cc6aaf6050ee382f154dd000.

Typecheck, lint and the normal pnpm build each passed all seven workspaces. TypeScript 5.9.3 Program.emit under the real package configurations matched disk after the accepted REC-01C normalization. The 29 historical modules, three fixtures, two primitive modules, 13 revision modules and 12 enforcement verification modules cover 44 distinct executables. Only the adapter executable changed. All other existing production files were compared by raw bytes against the prior manifest. Handwritten MJS is separately hashed in the checkpoint.

| File | Hash mode | Accepted digest | R1 digest and disposition |
|---|---|---|---|
| apps/worker/src/runtime/execution-budget.ts | raw | 0035d57bb5a64b83d33ec3ae73dd38e27b907279def56dae8537a28ab47ad0f3 | MATCH |
| apps/worker/dist/runtime/execution-budget.js | raw | 6493a233bb3d0fed53ccb7fca40bb7a34eaec9e4af5a10d57fe1184d0168303a | MATCH |
| apps/worker/dist/runtime/execution-budget.js | normalized | f0453de9d89cb8ee92588bb23922b1e0224f42ff9bb39a751f3d2fd69c9b6402 | MATCH |
| packages/agent-runtime/dist/core/fallback-decision.js | normalized | aef588330b1ef8870754627af90a70b634f17ff460a94d60bd085d8e962089f4 | MATCH |
| packages/agent-runtime/dist/core/provider-health.js | normalized | 244cce9ae33d448eedf66d833e1fd0be7e2d5fdac3a236010135c5a48869a001 | MATCH |
| packages/agent-runtime/src/core/circuit-breaker.ts | raw | e03dd65bea618ca2a072cfc96e104a8210c0eeda100bbee3c74fcc537c6fd345 | MATCH |
| packages/agent-runtime/dist/core/circuit-breaker.js | raw | a0feac03da63b5dc76580d9b9508180fb97c9358dcbc63755dc91bfb52ddc072 | MATCH |
| packages/agent-runtime/dist/core/circuit-breaker.js | normalized | 417bb9ddb40d052c8500a1c94543e1f86266cf4f34c18244cbbfc88fb33dd769 | MATCH |
| packages/agent-runtime/src/adapters/base-http.adapter.ts | raw | f5962880d17ca072c916ecd53b7feed18329e6407e31879861e206398d2083b1 | 51faa0b34fadc7ed0b46aaf7609fecc5a5f71776b4805b5b17cd8054fec0a000 (authorized change) |
| packages/agent-runtime/dist/adapters/base-http.adapter.js | raw | 066981976a9f93b6a20013411973af0c33454f90f6d3cabcd13e91575b1b4b24 | d192a8d6664b841b3060dab05872f08b7315e44daebcfc2b66f0cc76edad7181 (authorized change) |
| packages/agent-runtime/dist/adapters/base-http.adapter.js | normalized | 2a6f71044c178316d69f9591e25f62f7698bae2cd025c2d47ce7be64c98c3128 | a8ef416538896005b875ae7deeb476fd7f6e2658469a9969ac3794bb4de2c8ff (authorized change) |
| apps/worker/dist/observability/provider-admission.js | normalized | c51c111a6f22cdba25d4f185b13a358453fe85965a0f79deeabc92c5a7baf7b9 | MATCH |
| apps/worker/dist/runtime/attempt-ledger.js | normalized | d32b0fbd854bccaa381a6686a10a979cc9701635845e4773029d44b0daa42d60 | MATCH |
| apps/worker/dist/runtime/fallback-candidate.js | normalized | 15ef40ac29bac450192ce2719a8d64e2f4c148de2d6889881726bd3659fc467d | MATCH |
| packages/agent-runtime/dist/core/agent-loop.js | normalized | 5b17eb277330aca132211d0cceb5e1bedade93717cacdae9a610c8cbe0a78010 | MATCH |
| packages/agent-runtime/dist/core/durable-provider-turn.js | normalized | 8841e0cf93e9e11394848aed50621d1322d25f228c8c950bccb970435aa4cc74 | MATCH |
| packages/agent-runtime/dist/core/provider-admission.js | normalized | b6f7627c04f68bae7fb29471f0aa68720be6dcea0a0da05b2c8c062dbb757957 | MATCH |
| packages/agent-runtime/dist/index.js | normalized | e9a50fc2537d96d69e4061ee883ec73cd77ca25144c6ae1dfc6096c3456edcce | MATCH |

Changed normal build artifacts:

- packages/agent-runtime/dist/adapters/base-http.adapter.d.ts.map
- packages/agent-runtime/dist/adapters/base-http.adapter.js
- packages/agent-runtime/dist/adapters/base-http.adapter.js.map

Maps reflect source positions after the edit. The public declaration text retained its accepted bytes. The full raw source diff, artifact hashes and fixture hashes are in the checkpoint.
