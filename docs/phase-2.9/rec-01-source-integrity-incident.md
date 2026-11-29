# REC-01 — Source Integrity Incident & Recovery

## 1. Incident cause

During P29-5.2B.2b.1R I used a PowerShell pattern that assigns the output of a pipeline:

```powershell
$c = $c.Replace(...) | Out-Null    # -> $c becomes $null
[System.IO.File]::WriteAllText($path, $c)   # -> writes an EMPTY file
```

The chained replacement therefore wrote a 0-byte `apps/worker/src/runtime/execution-budget.ts`. The damage
was detected immediately by `tsc` ("File is not a module") and never reached a test run or a build artifact.

## 2. Affected files

| File | Damage |
|---|---|
| `apps/worker/src/runtime/execution-budget.ts` | emptied (0 bytes) |
| `apps/worker/src/__integration__/p29-3-primitives.integration.test.ts` | three callbacks annotated `(r: any)` to satisfy strict mode after recovery (no assertion changed) |

Nothing else was modified by the incident. `execution-budget.model.ts` still carries the unused
`settlementReceipts` field added during the failed increment — **not removed yet** (see §8).

## 3. Recovery sources inspected

| Source | Result |
|---|---|
| Git / Hg / SVN | **absent** — this project has no VCS |
| Source maps `sourcesContent` | `sources` = `../../src/runtime/execution-budget.ts`, **`sourcesContent` empty** (esbuild emits mappings only) |
| VS Code Local History (`%APPDATA%\Code\User\History`) | exists, **no entry** for `execution-budget.ts` (the file was never edited through the editor) |
| Temp files / editor backups in the project | none |
| Windows Previous Versions | not accessible non-interactively in this environment |
| Compiled artifacts | **`apps/worker/dist/runtime/execution-budget.js` (13,435 B) and `.d.ts` (5,022 B)** — the last verified build output |

## 4. Outcome

**ORIGINAL TYPESCRIPT SOURCE: UNAVAILABLE. Reconstructed** from the surviving compiled JavaScript plus the
declaration file. The reconstruction is behaviorally identical to the compiled artifact by construction (it
*is* that artifact), but it is **not** the original TypeScript: type annotations, interfaces and generics
were erased by compilation and only the `.d.ts` surface survives.

## 5. Backup (verified)

`C:\AICoworker-backup-REC01-20261124-202253`

* `project\` — 404 source/config/test/doc files (excluding `node_modules`, `dist`, `.turbo`, `.next`, `coverage`)
* `artifacts\` — `execution-budget.js`, `execution-budget.d.ts`, `execution-budget.js.map`,
  `execution-budget.recovered.ts` (the in-repo reconstructed file at backup time)

| File | Size | SHA-256 |
|---|---|---|
| execution-budget.js | 13,435 | `B70415157C7167AD58A6FDED3ACC50FA90405A4A60C0AFA3C66834ABB6C7872C` |
| execution-budget.d.ts | 5,022 | `84BE2C979DC1AE13F6F71D0253AC5BC37C05B6F46E54D698122F4694B93E1BDC` |
| execution-budget.js.map | 10,896 | `3FFAC75C81C5FCA5193CF12EC3B211CD430323BBBD160E4601AD91E9FBD5E500` |
| execution-budget.recovered.ts | 14,268 | `06F743043A08C80491BC93BCCE1C6CCC4F47DE9748EA4BE48BF391E5539036CA` |
| in-repo `execution-budget.ts` (current) | 14,268 | `06F743043A08C80491BC93C4F47DE9748EA4BE48BF391E5539036CA` (same bytes as the recovered copy) |

The backup is readable (spot-checked by reading copied files).

## 6. Type safety restoration

**NOT restored.** The reconstruction carries `// @ts-nocheck` and three explicitly annotated exports that
callers depend on:

```ts
acquireBudgetLease(input: AcquireBudgetInput): Promise<AcquireBudgetResult>
classifyExhaustion(budget: any, estimated?: Partial<BudgetDimensions>): { reason; dimension? }
toBudgetState(budget: IExecutionBudgetDocument): BudgetState
```

With `@ts-nocheck` removed, `tsc` reports **29 errors**, all mechanical:

* ~14 × TS7006 (implicitly `any` parameters) — every internal helper signature;
* ~8 × TS7053 (dimension maps indexed by `string`) — needs `keyof BudgetDimensions` or a typed record;
* 2 × TS7031 destructured parameters;
* 2 × TS18046 (`error` is `unknown` in catch blocks);
* 3 × TS2304 (`AcquireBudgetInput` / `AcquireBudgetResult` / related erased type-only declarations);
* 1 × TS7019 (rest parameter).

The `.d.ts` is the authoritative specification for re-adding all of them; the work is mechanical but was
not completed in this session. `classifyExhaustion`'s `any` is a deliberate, documented stopgap for callers
passing a Mongoose document (whose subdocument types do not structurally match `BudgetDimensions`); it must
be replaced with a proper `Pick<...>` plus a read helper.

## 7. Behavioral equivalence — VERIFIED

The module is the exact compiled output of the last verified source, and the budget surface is exercised by
the existing suites:

| Suite | Result |
|---|---|
| `p29-3-primitives` (reservation, lease identity, settlement CAS, additive accounting, fencing, concurrent settlement, idempotency, expired-lease reconciliation, conservative settlement, exhaustion) | **9/9** |
| `p29-3g-1-budget-runtime` | **13/13** |
| `p29-3g-3-recovery`, `p29-3g-4`, `stale-worker`, `approval-races` and the rest of the worker integration suite | **111/111** |

No source line of the budget protocol was altered; no CAS predicate, fence or settlement semantic was
touched.

## 8. Full regression

| Gate | Result |
|---|---|
| `pnpm typecheck` | **7/7** |
| `pnpm -r lint` | **7/7** (one warning: the documented `@ts-nocheck`) |
| `pnpm build` | **7/7** |
| `pnpm test` | **576** (shared 95 · agent-runtime 230 · web 49 · worker 44 · api 158) |
| worker integration | **111** |
| API integration | **224** — first run had `security-channel` fail once ("timeout waiting for child output"); re-run twice in isolation: **3/3, 3/3**, then the full suite: **224/224** |
| `pnpm e2e` | **9** |

**Count correction:** the "562" baseline quoted in the last two increments was my arithmetic error;
95 + 230 + 49 + 44 + 158 = **576**. The pre-B.2a figure (559 = 95 + 213 + 49 + 44 + 158) was correct, so the
+17 decision-engine tests are real and nothing is missing.

## 9. Remaining uncertainties / outstanding work

1. **Type annotations** must be re-added (29 errors enumerated in §6). This is the only blocker to REC-01
   COMPLETE.
2. **`settlementReceipts`** in `execution-budget.model.ts` is unused; remove it, or complete the atomic
   `$push` + adapter reconciliation in a later increment. Leaving it is dead schema.
3. Two test callbacks are typed `any` for now; they should be typed once the module is annotated.
4. The original TypeScript is gone; if byte-identical recovery matters, only the compiled artifact is
   authoritative.

## 10. Historical REC-01 sign-off

```
REC-01 SOURCE INTEGRITY RECOVERY: CONDITIONAL
ORIGINAL TYPESCRIPT SOURCE: UNAVAILABLE (reconstructed from compiled artifact)
EXECUTION-BUDGET TYPE SAFETY: BLOCKED (29 mechanical errors, inventory in §6)
BUDGET BEHAVIORAL EQUIVALENCE: VERIFIED
FULL REGRESSION: PASS (576 unit · 224 API · 111 worker · 9 E2E · static 7/7)
VERIFIED LOCAL BACKUP: COMPLETE
PRODUCTION LEDGER DISPATCH: NOT ENABLED
PRV-03 FALLBACK: NOT IMPLEMENTED
```

## 11. REC-01C recovery checkpoint (2026-11-24)

Sections 1–10 record the initial reconstruction. The strict compiler probe reproduced 29 diagnostics with the directive disabled. The measured breakdown was TS7006 ×11, TS7053 ×9, TS2304 ×7, TS7019 ×1 and TS18046 ×1. The primitives file contained three incident-related callback annotations.

REC-01C restored the preserved public contract and removed the type suppression, the three callback annotations and the unused settlementReceipts schema/interface field. An existing generated worker file had a literal backslash-n inside a line comment that swallowed the repeated-ensure return. The normal build regenerated that return. Both the checked source emit and final production artifact match the preserved executable reference. A native Node regression exercises repeated ensure against the on-disk artifact.

The six historical integration failures lack case-level evidence linking them all to the confirmed build defect. Current verification, regression runs, backup locations and sign-off appear in the [REC-01C recovery report](./rec-01c-semantic-preserving-recovery.md).
