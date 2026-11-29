# REC-01C semantic-preserving type restoration

## Evidence and scope

The REC-01 and REC-01B source before-images both match the pre-edit worker source (14,268 bytes, SHA-256 `06f743043a08c80491bc93bcce1c6ccc4f47de9748ea4be48bf391e5539036ca`). The preserved source map has no embedded source. The original annotated TypeScript remains unavailable. The reconstructed source, primitive tests and model were inspected against both the public declaration and current runtime callers.

The pre-edit evidence directory is `C:\AICoworker-backup-REC01C-pre-20261124-211032`. Its `manifest.csv` lists the sizes and verified SHA-256 hashes of the original 16 inputs, including both generated maps, broken JS, declaration, model, test, compiler/build configurations and lockfile. Pre-edit copies for individual patches, the rejected candidate, comparison scripts and gate logs are alongside the manifest. Earlier backups were read only.

## Executable comparison

The oracle is `artifacts/execution-budget.js` in `C:\AICoworker-backup-REC01-20261124-202253` (13,435 bytes, raw SHA-256 `b70415157c7167ad58a6fded3acc50fa90405a4a60c0afa3c66834abb6c7872c`). From the project root, run `node <evidence-directory>/verify.cjs strict built` and `node <evidence-directory>/contract.cjs` after building. The scripts load the installed worker TypeScript 5.9.3. The first parses the actual worker tsconfig extending tsconfig.base.json, creates the worker Program, captures the target JS and declaration through the emit callback, and collects program-wide pre-emit diagnostics. While the suppression existed, the read hook disabled only the directive in memory.

Each JS input is parsed as JavaScript (ES2022, parent nodes enabled). The verifier rejects parse errors, prints the complete AST with TypeScript's printer (`removeComments: true`, LF), then hashes the UTF-8 result with SHA-256. It preserves statement order, expressions, literals, property names, operators, and call arguments. It never removes comments by string substitution. Parsing first is essential here because a line comment consumed executable text.

| Input | Normalized SHA-256 |
|---|---|
| REC-01 JS, unedited source emit, every accepted type patch, final source emit, and both normal builds | `bbfede46f3f43fb09b01743eb5d356303dd569bb0453bd08d56f3ffa1f7ba71d` |
| Pre-edit worker dist (13,580 bytes, raw SHA-256 `22c3a6ff69d967ca3b1103bc58ba0aa8d90e0e95d829cde123fc226a3a4f60f7`) | `efc0263dbcef044f973e011de5879173c9c5aee93fc861f64f76c65a733c7327` |
| Rejected first import spelling | `80f93195047c8815d515b69304e3789d28baeb2c4185f716973c7481e51ab1ef` |

In the pre-edit dist, line 98 placed a literal backslash followed by n between a line comment and the existing-budget return. The parser saw no return in that branch. A repeated ensure could fall through to create and re-enter ensure on duplicate key. The preserved source and rebuilt on-disk JS have an executable return of the tightened update. The first executable divergence in the broken artifact is that missing return. The six historical REC-01B failures have no individual failure traces in the audited evidence. Their attribution remains open.

## Accepted patches

| Before-image / check | Edit | Remaining strict diagnostics |
|---|---|---:|
| 00 | In-memory unsuppressed baseline. TS7006 ×11, TS7053 ×9, TS2304 ×7, TS7019 ×1, TS18046 ×1. | 29 |
| 01 (rejected) | Added acquire types and inline type specifiers on the existing runtime imports. The compiler dropped the trailing commas in both emitted imports. The exact printer comparison caught the punctuation difference. Saved candidate and diff, restored before-image, kept comparison unchanged. | 22 |
| 01b | Used separate type-only imports for the document and runtime types. Restored both exported acquire declarations from the preserved declaration. | 22 |
| 02 | Typed the dimension constants, keys, most restrictive limits, persisted dimension reader, exhausted dimension and estimated dimensions. | 11 |
| 03 | Restored ensureBudget signature, typed the limits update map and annotated the existing-document return and optional duplicate-key code access. | 8 |
| 04 | Restored signatures for settle, release, mark exhausted, get and advance generation. Typed the consumed-dimension increment map. | 1 |
| 05 | Restored blockingDimension and the exact three-field Pick for classifyExhaustion. Kept all persisted dimension reads. | 0 |
| 06 | Removed recovery header, nocheck directive and copied JS source-map trailer. | 0 |
| 09A | Removed settlementReceipts from the model interface and schema, rebuilt the database package consumed by tests. | 0 |
| 09B | Removed only the three callback any annotations. AcquireBudgetResult inference covers both filter callbacks and the find callback. | 0 |

The dimension-key assertion reflects the fixed keys of the dimension object. The catch assertion exposes only an optional unknown code for the existing comparison. The non-null assertion on the existing-budget update expresses the preserved declaration's return contract. It relies on the selected document continuing to exist during the update; concurrent external deletion was never covered by that contract. All three annotations erase. No branch, retry condition, MongoDB predicate, projection, update option, dimension iteration or arithmetic changed. Schema cleanup needed no data migration.

## Public and built surfaces

The preserved declaration has raw SHA-256 `84be2c979dc1ae13f6f71d0253ac5bc37c05b6f46e54d698122f4694b93e1bdc`. Whole printed declaration files differ in the syntax of their type-only imports. The contract comparison parses both declarations, compares imported module/name/type-only bindings, and compares the complete printed export declarations. These match, including input optionality, the acquire discriminated union, promise returns and the classifyExhaustion Pick.

The normal root `pnpm build` runs `pnpm -r build`. The worker build runs `tsc -p tsconfig.json && tsc-alias -p tsconfig.json`, targeting ES2022 and ESNext modules with bundler resolution, source maps and declarations. The initial repair and final post-cleanup build both passed the on-disk JS and declaration gates. The compiled test also exercised actual dependency loading.

## Isolation and targeted tests

The worker Vitest integration config selects source tests. The installed Vite 5.4.21 resolver mapped the relative `../runtime/execution-budget.js` test import and budget-port's local import to `apps/worker/src/runtime/execution-budget.ts`. Its database and agent-runtime imports resolve to the workspace packages' `dist/index.js` entries. The API process-crash tests also start the built worker in a child process.

MongoDB and Redis ran on dedicated loopback listeners, in fresh private run directories, separate from the default service ports. Integration setup respects the supplied environment. Before tests, the guard checked the connected database name, standalone hello, MongoDB port and server-reported data directory, and Redis server identity. OS listener ownership matched the processes launched for this run. The initial Redis check stopped before tests because the Windows MSYS2 server reports an internal PID different from its Windows listener PID. Both identities were verified before proceeding.

- Integration database: `rec01c_20261124_211032_integration` on port 27831. API harness drops and recreates test data; worker suites also clear collections. The suites ran sequentially.
- Redis: dedicated server on port 16381 with persistence disabled. This isolates unprefixed queues and pub/sub channels as well as keys. API process-crash children inherit these endpoints.
- E2E: the existing Playwright harness selects its own timestamped `ai_coworker_e2e_1795530062544` database and passes the dedicated MongoDB and Redis endpoints to both services.
- Source primitives: 9/9 before edits, 9/9 after the ensure patch, 9/9 after callback cleanup. After schema cleanup the combined primitives, runtime and recovery suites passed 31/31 (9 + 13 + 9).
- New compiled regression: `pnpm --filter @ai-coworker/worker exec node --test test/compiled-budget.test.mjs` with explicit disposable MongoDB settings. It uses the existing built test environment and native Node ESM. The recorded URL was `file:///F:/AICoworker/apps/worker/dist/runtime/execution-budget.js`. The test creates a fresh identity, verifies initial consumption and limits, then checks the repeated call returns the same document, preserves a limit that would increase, tightens another, increments the version once and leaves one document. A pass-through spy on the real model create method also verified exactly one create across both calls. The case has a ten-second timeout. It passed after the initial and final builds. Its count is separate from the historical baseline.


## Full regression and remaining uncertainty

| Gate | Final result |
|---|---|
| Full typecheck, lint, build | 7/7 each |
| Units | Shared 95, agent-runtime 230, web 49, worker 44, API 158. Total 576. |
| API integration | Final full run 224/224 across 25 files. Includes all seven process-crash tests (four P29-3g.5 and three P29-3g.6). |
| Worker integration | 111/111 across 13 files, including budget runtime, recovery, lease and benchmark suites. |
| Chromium E2E | 9/9 |
| Historical suite total | 920 passed on the final successful runs. No case was removed, skipped, or weakened. |
| Additional native compiled regression | 1/1, separately executed. Total including this case 921. |

The first full API run passed 223/224. The cross-process security-channel delivery case timed out waiting for child output. Its isolated rerun passed 3/3. The second full API run again passed 223/224 with the same timeout. The third full run passed 224/224 using the unchanged suite. A read-only Redis observer on the private server recorded timestamps and command names for that channel during the third run. Subscription preceded the first test publication by 50 ms. The child prints READY immediately after starting asynchronous subscription; the two failing runs lack command-order traces. This leaves a test-readiness race as a plausible explanation. All seven process-crash tests passed on each full API run. The historical REC-01B failures remain a separate, partially unverified incident.

The final source raw SHA-256 is `470d379b4dfc39d9eb29e24cabf16dc8c6e5f13250ae428351523c22ddd79aa3`. The rebuilt JS raw SHA-256 is `5a9580470e4e461a91397f168f4ab68ae4e2647d406228df30cb667189600c7a`. Normalization and public declaration verification were repeated after the final full build.

## Local checkpoint

`C:\AICoworker-backup-REC01C-verified-20261124-211659` contains the project sources, tests, package and compiler configurations, lockfile, documentation, relevant verified dist JS/declarations/maps, and comparison evidence. `manifest.csv` records relative paths, byte lengths and SHA-256 hashes for 378 files. Verification reopened the manifest, compared its file list against the backup tree, and re-read each copied file against its source size and digest. The separate pre-edit manifest was also reverified after testing.

Both new backup directories restrict Windows access to the current user, SYSTEM and administrators. The checkpoint excludes live environment files, credentials, dependencies, service data, browser artifacts and operational logs. The two dedicated test listeners were shut down and verified absent. The disposable service files remain in the user's temporary directory, separate from both checkpoints.

## Sign-off

```
REC-01C TYPE SAFETY RESTORATION: COMPLETE
ORIGINAL TYPESCRIPT SOURCE: UNAVAILABLE — TYPED RECONSTRUCTION
STRICT TYPECHECK: PASS
PUBLIC DECLARATION COMPATIBILITY: VERIFIED
SOURCE EXECUTABLE EQUIVALENCE: VERIFIED
PRODUCTION BUILD ARTIFACT EQUIVALENCE: VERIFIED
COMPILED ENSUREBUDGET REGRESSION: PASS
INCIDENT-RELATED TYPE SUPPRESSIONS: REMOVED
INCIDENT-RELATED DEAD SCHEMA: REMOVED
INCIDENT-RELATED TEST ANY TYPES: REMOVED
FULL REGRESSION: PASS
VERIFIED LOCAL RECOVERY CHECKPOINT: COMPLETE
REC-01 SOURCE INTEGRITY RECOVERY: COMPLETE
PRODUCTION LEDGER DISPATCH: NOT ENABLED
PRV-03 FALLBACK: NOT IMPLEMENTED
```
