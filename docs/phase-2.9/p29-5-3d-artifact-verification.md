# Artifact and production inventory verification

Baseline manifest f68483191199e57671a6ef06ee750997f685036734b67fb9d8f971304b13b230 verified by digest and 2209 individual size/hash checks. All 1459 live files matched before edits. The separate pre-edit checkpoint passed the same checks. Git was inspected read-only at revision 2a9ee382b4504a9d406e7642c3822343eb524204. Pre-existing working-tree differences relative to Git are in git-status.txt. The comparison authority here is the accepted R1 checkpoint.

Normal pnpm build, typecheck and lint each passed seven workspaces. Five archived Program.emit drivers used TypeScript 5.9.3 with package configurations, parsed the emitted and on-disk JS, and applied the REC-01C printer normalization. The per-driver sets of 29, 3, 2, 13 and 12 files overlap, yielding 44 distinct matching executables. The final disk-only reparse independently reproduced all 44. Separate raw manifest checks cover production TypeScript, JavaScript, declaration and map bytes. Module URLs in R3 and child ready messages point at normal dist. Handwritten MJS hashes and the complete changed file inventory accompany the external manifest.

| File | Comparison | Current SHA-256 |
| --- | --- | --- |
| apps/worker/src/runtime/execution-budget.ts | raw | 0035d57bb5a64b83d33ec3ae73dd38e27b907279def56dae8537a28ab47ad0f3 |
| apps/worker/dist/runtime/execution-budget.js | raw | 6493a233bb3d0fed53ccb7fca40bb7a34eaec9e4af5a10d57fe1184d0168303a |
| apps/worker/dist/runtime/execution-budget.js | normalized | f0453de9d89cb8ee92588bb23922b1e0224f42ff9bb39a751f3d2fd69c9b6402 |
| packages/agent-runtime/dist/core/fallback-decision.js | normalized | aef588330b1ef8870754627af90a70b634f17ff460a94d60bd085d8e962089f4 |
| packages/agent-runtime/dist/core/provider-health.js | normalized | 244cce9ae33d448eedf66d833e1fd0be7e2d5fdac3a236010135c5a48869a001 |
| packages/agent-runtime/src/core/circuit-breaker.ts | raw | e03dd65bea618ca2a072cfc96e104a8210c0eeda100bbee3c74fcc537c6fd345 |
| packages/agent-runtime/dist/core/circuit-breaker.js | raw | a0feac03da63b5dc76580d9b9508180fb97c9358dcbc63755dc91bfb52ddc072 |
| packages/agent-runtime/dist/core/circuit-breaker.js | normalized | 417bb9ddb40d052c8500a1c94543e1f86266cf4f34c18244cbbfc88fb33dd769 |
| packages/agent-runtime/src/adapters/base-http.adapter.ts | raw | 51faa0b34fadc7ed0b46aaf7609fecc5a5f71776b4805b5b17cd8054fec0a000 |
| packages/agent-runtime/dist/adapters/base-http.adapter.js | raw | d192a8d6664b841b3060dab05872f08b7315e44daebcfc2b66f0cc76edad7181 |
| packages/agent-runtime/dist/adapters/base-http.adapter.js | normalized | a8ef416538896005b875ae7deeb476fd7f6e2658469a9969ac3794bb4de2c8ff |
| apps/worker/dist/observability/provider-admission.js | normalized | c51c111a6f22cdba25d4f185b13a358453fe85965a0f79deeabc92c5a7baf7b9 |
| apps/worker/dist/runtime/attempt-ledger.js | normalized | d32b0fbd854bccaa381a6686a10a979cc9701635845e4773029d44b0daa42d60 |
| apps/worker/dist/runtime/fallback-candidate.js | normalized | 15ef40ac29bac450192ce2719a8d64e2f4c148de2d6889881726bd3659fc467d |
| packages/agent-runtime/dist/core/agent-loop.js | normalized | 5b17eb277330aca132211d0cceb5e1bedade93717cacdae9a610c8cbe0a78010 |
| packages/agent-runtime/dist/core/durable-provider-turn.js | normalized | 8841e0cf93e9e11394848aed50621d1322d25f228c8c950bccb970435aa4cc74 |
| packages/agent-runtime/dist/core/provider-admission.js | normalized | b6f7627c04f68bae7fb29471f0aa68720be6dcea0a0da05b2c8c062dbb757957 |
| packages/agent-runtime/dist/index.js | normalized | e9a50fc2537d96d69e4061ee883ec73cd77ca25144c6ae1dfc6096c3456edcce |

18/18 matched. The new R1 adapter hash is authoritative. Earlier controlled-stop and pre-remediation evidence remain archived.
