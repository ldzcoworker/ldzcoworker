# Executable and checkpoint verification

Preflight rehashed the accepted manifest and all 2,502 payloads by size and SHA-256. Comparison to the live tree matched all 1,500 project files. The other 1,002 files are checkpoint evidence. The ten pre-existing local operational logs outside the accepted inventory also matched their recorded hashes. Git status and revision were read with optional locks disabled. The separately verified pre-implementation copy is C:/AICoworker-backup-6b1-pre-20261205-134137/manifest.csv with SHA-256 ac77ce8df9ef40f445ff9905174e5c683de3c80a424c8e5d681d3c67e6ce9a20.

artifacts.cjs reads repository tsconfig and invokes TypeScript 5.9.3 Program.emit per source file. Parse the emitted and installed JavaScript with the same ES2022 JS parser and comment-free LF printer as the accepted verifier. Compare printed code before hashing. Preserve raw source and executable hashes where required. The shared unit test is excluded by the normal build; the verifier typechecks its source separately. Its behavior runs in Vitest.

The only authorized executable change within the 44-file baseline is packages/database/dist/models/task.model.js, whose new optional fields and validation hook implement this increment. Three new emitted executables cover the isolated shared subpath, BSON decoder and API integration test. No runtime root export was added to the browser-facing shared index. New declaration and source-map files come from the normal build. The unrelated shared schemas/index.d.ts can print four memoryScopes union types in a different order. The inventory checker substitutes exactly that existing member ordering and demands byte-equivalent text otherwise. changed-files.json records the complete project delta including generated maps.

## Verified results

The final build matched Program.emit in all 47 comparisons. Of the original 44, 43 retained their accepted executable hash. The Task model changed from 64586f99bc4433b0c96e11cf1902b2b47d0e6275dfb28090c2c91323edc2e98c to 3e65422db9939debf8b055acad1b7eb2cef50eb97138df4af685b5ca90e246a3. All 18 protected digests matched. Three new modules are listed below.

- apps/api/dist/__integration__/delegation-foundation.integration.test.js — 90abdd6495618b6f1c07df2d3144e7ead808a9f235f88be9e9b69c9f8a10df8e
- packages/database/dist/models/task-delegation.js — 4ff91dd8616805e12a42dfc9df69269a0358ae1ea124d017613f3a188ed2cabd
- packages/shared/dist/delegation.js — 401d4f364b730a811581e97808d8cc12f02959058c067cf48828b11cfbd32a79

Typecheck, lint and build each completed in all seven workspaces. The complete normalized map is in emitted-hashes.json.
