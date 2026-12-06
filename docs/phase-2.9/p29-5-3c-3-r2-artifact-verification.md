# R2 artifact verification

The accepted audit manifest contained 1,814 entries (1,417 live project, 397 checkpoint-only). Every byte size and SHA-256 matched, with no additional live files. The pre-edit copy contains 1,815 individually verified entries, including the accepted manifest. Pre-edit manifest SHA-256 e532cb69201478cbb79862b1cfb0b184fd9a3a7d62df9e5bbd58af419f1b2811.

| Artifact | Accepted SHA-256 | R2 SHA-256 |
|---|---|---|
| Breaker TS raw | 3afdd7571ac897eb61a85a9ecdcaa6e8c82d6dc62b403af050e86152b369cd13 | e03dd65bea618ca2a072cfc96e104a8210c0eeda100bbee3c74fcc537c6fd345 |
| Breaker JS raw | fe299b1b93698bd992b74f2c24b61cb1f71aa650e035cecdbe37b8fcbc767218 | a0feac03da63b5dc76580d9b9508180fb97c9358dcbc63755dc91bfb52ddc072 |
| Breaker normalized | d320a0284bef587cd0313a54de199d0e6aee7ee7b47fca23e8b230ed82a3159c | 417bb9ddb40d052c8500a1c94543e1f86266cf4f34c18244cbbfc88fb33dd769 |
| Adapter TS raw | 0bd4d71c26cb288bde5515f55b282273bddc05283b70c0cbd9a1332da6d8739b | f5962880d17ca072c916ecd53b7feed18329e6407e31879861e206398d2083b1 |
| Adapter JS raw | d53d482b3c946bdb9f0d0c8e90c6d8df9810ffe46cf10e2429f85ed9ddb1ebcb | 066981976a9f93b6a20013411973af0c33454f90f6d3cabcd13e91575b1b4b24 |
| Adapter normalized | 6e41392af3839be3a2b7b8aaf33e3bc78409f37cf253a518023774d8e91f08dd | 2a6f71044c178316d69f9591e25f62f7698bae2cd025c2d47ce7be64c98c3128 |

Normal pnpm build; TS 5.9.3 Program.emit and accepted REC-01C JS parser/printer normalization. Compare final disk output to actual emit for 29 historical modules, three historical compiled fixtures, two primitive modules, 13 revision modules and 10 passive modules/fixtures, with overlaps. Only the breaker and base HTTP adapter executables changed. The checkpoint records JS diffs, raw before/after changed-file hashes and handwritten MJS hashes; native fixture logs include resolved file URLs.

Protected hashes matched. ExecutionBudget raw TS 0035d57bb5a64b83d33ec3ae73dd38e27b907279def56dae8537a28ab47ad0f3, raw JS 6493a233bb3d0fed53ccb7fca40bb7a34eaec9e4af5a10d57fe1184d0168303a, normalized f0453de9d89cb8ee92588bb23922b1e0224f42ff9bb39a751f3d2fd69c9b6402. Fallback selector normalized aef588330b1ef8870754627af90a70b634f17ff460a94d60bd085d8e962089f4. Classifier normalized 244cce9ae33d448eedf66d833e1fd0be7e2d5fdac3a236010135c5a48869a001.

The first checkpoint verifier also asserted that all 29 historical hashes remained identical across the edit. That set includes the authorized base HTTP adapter change. The verifier now checks the pre-edit set against its accepted checkpoint and validates each final difference against the two authorized paths and documented before/after hashes.
