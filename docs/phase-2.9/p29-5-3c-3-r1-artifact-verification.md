# R1 artifact verification

Preflight accepted 1,705 entries, of which 1,404 were live project files and 301 were checkpoint-only. Relative to the previous 1,688-entry implementation checkpoint, the blocked audit added only its two audit reports to the live inventory. The pre-edit copy includes the accepted manifest, for 1,706 independently verified entries. Its manifest SHA-256 is 75fe257a2d02a31fb4ddc7f23754d7f50bf4d74fa3b52e2a0e9ba67cbc45e1a9.

Normal workspace build followed by TS 5.9.3 Program.emit with package compiler options and the accepted REC-01C parser/printer. Verification covers 29 historical modules, three compiled fixtures, two primitive modules, 13 revision modules and 10 passive modules/fixtures (overlapping sets). The native test logs record the resolved compiled adapter and breaker file URLs. Handwritten fixtures use raw SHA-256.

| SHA-256 | Accepted | R1 |
|---|---|---|
| CircuitBreaker disk bytes | 65daaf7adb73ce1ecf746cb41e718f1e127aca5a934db9e07067adcedd55f131 | fe299b1b93698bd992b74f2c24b61cb1f71aa650e035cecdbe37b8fcbc767218 |
| CircuitBreaker normalized | c54ecb03114e212880ff6fc0c8aff9361b068ca35c9d3685da8ee48b0b43f290 | d320a0284bef587cd0313a54de199d0e6aee7ee7b47fca23e8b230ed82a3159c |
| Classifier normalized | 244cce9ae33d448eedf66d833e1fd0be7e2d5fdac3a236010135c5a48869a001 | identical |

The protected raw budget TS and JS digests are 0035d57bb5a64b83d33ec3ae73dd38e27b907279def56dae8537a28ab47ad0f3 and 6493a233bb3d0fed53ccb7fca40bb7a34eaec9e4af5a10d57fe1184d0168303a. Normalized budget and selector digests are f0453de9d89cb8ee92588bb23922b1e0224f42ff9bb39a751f3d2fd69c9b6402 and aef588330b1ef8870754627af90a70b634f17ff460a94d60bd085d8e962089f4. All four match.

The first intermediate primitive emit comparison detected that the clock hardening source edit had overtaken its earlier disk build. The normal final rebuild and fresh emit comparisons are authoritative. The external checkpoint includes the executable unified diff, raw before/after inventory, runner commands and verification output.
