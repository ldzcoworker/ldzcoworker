# Design baseline and verification method

**P29-6a · Proposed pending architecture review · 4 December 2026.**

Accepted baseline and pre-design copy each cover 2,466 manifest entries, including 1,481 project paths and 985 evidence paths. Every accepted source file and compiled artifact matched the live project before documentation edits. Verification used byte length and SHA-256 for each record.

| Evidence | Value |
|---|---|
| Accepted manifest | C:/AICoworker-backup-53d-final-verified-20261204-183042/manifest.csv |
| Accepted SHA-256 | b26dba721e5ebed156853bcb05f636f3df336f71bf1725c70553ca77a268c1a0 |
| Independent pre-design manifest | C:/AICoworker-backup-6a-pre-20261204-193332/manifest.csv |
| Independently verified pre-design digest | b26dba721e5ebed156853bcb05f636f3df336f71bf1725c70553ca77a268c1a0 |
| Git baseline inspection | Read-only status and HEAD in pre-git-status.txt and pre-git-rev-parse.txt. Working tree compared against accepted checkpoint, which includes pre-existing Git differences. |
| Protected evidence | 18 R1/final digest entries cross-checked by path and kind. Raw bytes hashed directly. All 44 normalized JS artifacts reparsed from disk with the accepted TypeScript 5.9.3 parser/printer and compared to the final and R1 maps. |
| Test accounting | 1,345 distinct accepted identity strings, all carrying historical PASS. 1,335 historical plus 10 final 5.3d additions. No delegation test has run. |

Full inventory discovery also found ten pre-existing local log files in .tools/logs, dated 20–23 November. The accepted sealer deliberately excluded non-manifest .tools content. All ten predate the accepted manifest and are recorded by path, mtime, size and hash in pre/final-excluded-historical-logs.json. Their contents remain outside the checkpoint. No accepted project path was excluded. Dependency installations and Git internals are outside the accepted project inventory.

The final verification rechecks the original manifest and all entries, every pre-existing project path, the raw and normalized digests and the identity ledger. Its allowlist is exactly the 19 P29-6a documents and three canonical amendments. Final-comparison and Git records accompany the verified external design manifest. Zero production source/executable, schema, port, dependency, lockfile, queue or config changes are permitted by this gate. No build, typecheck, lint, regression, database service, migration, deployment or Git write is required for this document-only review. The accepted 7/7 static results and 44/44 Program.emit results belong to 5.3d; this increment performed disk verification.

