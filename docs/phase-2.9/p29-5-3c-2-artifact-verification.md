# Artifact verification

Before editing, all 1,598 accepted manifest entries were rehashed and size-checked. Of these, 1,379 project files matched the live workspace. The other 219 were checkpoint evidence. No unexpected live files were found. Accepted manifest SHA-256 is 5df99bdafd868705df8c3edf6d9f90860ab18164bce7320ed037604c9795aa63. The pre-edit copy at C:/AICoworker-53c2-20261130011219-pre has 1,599 verified entries and manifest 9b69a5665fd139762d6cd529f23953099eee48765736972a906a0d1fc285ca3d. README matches the accepted image.

| Protected file or executable | Verified SHA-256 |
|---|---|
| ExecutionBudget TS, raw | 0035d57bb5a64b83d33ec3ae73dd38e27b907279def56dae8537a28ab47ad0f3 |
| ExecutionBudget JS, raw | 6493a233bb3d0fed53ccb7fca40bb7a34eaec9e4af5a10d57fe1184d0168303a |
| ExecutionBudget normalized | f0453de9d89cb8ee92588bb23922b1e0224f42ff9bb39a751f3d2fd69c9b6402 |
| Fallback selector normalized | aef588330b1ef8870754627af90a70b634f17ff460a94d60bd085d8e962089f4 |

Normal repository build. TS 5.9.3 Program.emit, actual package compiler options, ES2022 JS parse, printer with comments removed and LF newlines. Compare disk and compiler output after normalization. The checkpoint includes per-module results for the 29 historical modules, three historical compiled fixtures, both 5.3b primitives, 13 revision modules and the changed/new module set including the emitted worker metric test. These lists overlap. The runtime unit test is source-run. Handwritten MJS fixtures are SHA-256 hashed separately.

Changes in production inputs are confined to runtime index, llm-provider.interface, base-http.adapter, agent-loop, durable-provider-turn and passive-provider-observer, and worker attempt-ledger, fallback-candidate and observability/provider-observations. Tests include both new unit files, passive-provider.test.mjs and the existing native child fixture's optional observation probe. Normal build also changes declaration/maps. The circuit-breaker declaration reorders inferred reason union members; primitive source and executable remain identical. No manual dist repair. The exact before/after path and hash inventory, including docs and all generated files, is in passive-evidence/changed-files.json.

The verified checkpoint preserves project inputs, build outputs, prior evidence and current verification logs. Test database files, local services, Git metadata and dependency caches are outside the checkpoint.
