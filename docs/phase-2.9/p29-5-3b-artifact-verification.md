# Checkpoint and artifact verification

Design baseline: C:/AICoworker-backup-53a-design-20261129111134. Verified 1,455 unique manifest entries including 1,344 live project files and 111 checkpoint-only records. Digest aaeadc54ee9844d23a7880d8d5d7b1e3742099addc4b2b8d1b1ae5b3fa52d550. No unexplained project differences. The independent pre-edit backup at C:/AICoworker-53b-20261129120941-pre passed the same size, SHA-256 and manifest checks. All previous checkpoints were preserved.

| Protected input | Expected and verified SHA-256 |
|---|---|
| Budget source | 0035d57bb5a64b83d33ec3ae73dd38e27b907279def56dae8537a28ab47ad0f3 |
| Budget compiled JS | 6493a233bb3d0fed53ccb7fca40bb7a34eaec9e4af5a10d57fe1184d0168303a |
| Budget normalized executable | f0453de9d89cb8ee92588bb23922b1e0224f42ff9bb39a751f3d2fd69c9b6402 |
| Fallback selector normalized executable | aef588330b1ef8870754627af90a70b634f17ff460a94d60bd085d8e962089f4 |

The verifier uses TS 5.9.3 Program.emit with the repository tsconfig and parses JS with the REC-01C printer settings (removeComments, LF). It compares final disk JS with actual compiler output. The historical 29 executable modules and three compiled fixtures match. Both new modules match; new-emit.log contains individual normalized hashes. Each new JS, source map, declaration and declaration map is also covered by the checkpoint manifest. handwritten-sha256.txt separately inventories the native MJS fixtures, including the new external smoke. No dist files were directly edited.

**Changed-file inventory.** Two existing files changed: docs/phase-2.9/07-implementation-roadmap.md and 09-phase-2.9-backlog.md, to distinguish completed primitives from pending integration. Additions: four TypeScript files (implementation and tests for provider-health and circuit-breaker), eight normal dist products under packages/agent-runtime/dist/core, and five 5.3b documents. changed-files.txt lists each path. The smoke and verification scripts reside in external evidence only. All other accepted project files match their original SHA-256, including package entry points, historical tests, lockfile and existing generated products. The only reference to the new modules in non-test production TypeScript is the new circuit-breaker importing its own classifier. No new execution consumer or dependency exists.

From F:/AICoworker the verifier ran:

```powershell
python 'C:/AICoworker-53b-20261129120941/pre.py'
Get-FileHash apps/worker/src/runtime/execution-budget.ts,apps/worker/dist/runtime/execution-budget.js
node 'C:/AICoworker-backup-53a-design-20261129111134/evidence/emit.cjs'
node 'C:/AICoworker-backup-53a-design-20261129111134/evidence/fixtures.cjs'
node 'C:/AICoworker-53b-20261129120941/new.cjs'
rg -n 'provider-health|circuit-breaker' apps packages -g '*.ts' -g '!*.test.ts' -g '!*.d.ts'
python 'C:/AICoworker-53b-20261129120941/audit.py'
python 'C:/AICoworker-53b-20261129120941/post.py'
```

Checkpoint inventory retains earlier evidence separately from live project files, includes fresh evidence and rereads every entry by size and SHA-256. Excluded generated work areas follow the accepted inventory (node_modules, .tools, .e2e, test-results). The handover gives the final manifest digest. No services were started for this increment.
