# Independent takeover audit, 28 November 2026

| Checkpoint | Verified entries | Manifest SHA-256 |
|---|---:|---|
| B.2-R | 1324 | ce635a5c01d649eede894d17394c0a62ed1e2c93c9c316dddfc32e5ae78bf4fa |
| B.3 | 1326 | ee31193e6a54eb34090e6f8c2cfe2818abe45397333b6a746a604b56149455f7 |
| Later Qwen B.3-R (211809) | 1327 | a91061c8471d3bec925df0228d60ef83cd4cf2dc7dbf1f72e87e8241cc8486b7 |
| Codex pre-edit (214257) | 1328 | 1df1c93570cafaa81dbc90401cdfa8e7c29aa00be867277fff5746801b7e284d |

The size and SHA-256 of each checkpoint member matched its manifest. Every listed live workspace file matched the later B.3-R checkpoint. The additional workspace file was Qwen's subsequent B.3-R remediation report, preserved in the pre-edit copy. The differences between checkpoints were confined to the native child, its parent test and documentation. Production source and dist matched.

| Case | Earlier reported result | Independent assessment of the inherited assertion |
|---|---|---|
| C6-A/B, C7-A–D | Pass | Six cases cover finalized primary, missing outcome and candidate admission/intent/dispatch boundaries. C7-D parks after the dispatch CAS and before HTTP. |
| C8 control/crash | Pass | Two cases distinguish ordinary completion and process death after receipt of a physical candidate request. C6/C7/C8 total eight. |
| C9-A | Pass | The second budget settlement is parked before its write. Parent observes the dispatched row, terminates the worker and checks a hold with no invented outcome. |
| C9-B | Pass | Parent observes settled success before checkpoint commit and checks absence of a fabricated checkpoint after death. |
| C9-Control | Pass | Retained checkpoint, retained attempt IDs and nondecreasing receipt count all permit a skipped replacement. The initial strengthened test reproduced exactly that outcome. The configured tool allowlist was empty. |
| C10-A | Pass | Child stops after finalized primary. Replacement has a different worker ID and newer generation. Primary POST count and first attempt ID are preserved. |
| C10-C | Pass | Real generations and ordinals were present. Zero requests to an unconfigured fourth endpoint cannot establish model-specific admission or distinguish a ceiling stop from eligibility failure. Both OpenAI models use the same organization config. |
| C10-B | Partial | The inherited assertions do not compare all protected state. A nullable process exit code alone also fails to establish process liveness. An exception path logs an incomplete case. Exit cause and stale writes require direct observations. |

Qwen's later report records 28 targeted executions and carries the 73 B.3b cases forward. Its 18 repetitions do not increase the distinct count. The direct child uses the compiled RuntimeManager. The parent exercises the compiled API sweeper. These boundaries do not test consumption by a BullMQ worker.
