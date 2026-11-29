# P29-4.1 — Test Evidence

Harness: `apps/api/src/__integration__/agent-versions.integration.test.ts` (real MongoDB;
`pnpm --filter @ai-coworker/api test:integration -- agent-versions`).

| # | Test | Guards |
|---|---|---|
| 1 | records version 1 on create with the resolved profile | v1 snapshot exists; `resolved.budgets/defaultModel/toolPolicy` filled from legacy flat fields; `agentType` persisted |
| 2 | bumps the version and appends a snapshot on update | version 1 → 2; structured budgets override flat while unset keys keep flat values; v1 snapshot unchanged (immutability); list order newest-first |
| 3 | serves one historical version and refuses a foreign tenant | `GET`-path service returns v1; another organization cannot list or read (authorization error) |
| 4 | rejects an invalid policy before it can be stored | invalid `agentType` fails validation; no Employee document is created |
| 5 | resolves legacy documents without structured fields deterministically | `resolveAgentProfile` on flat-only input: defaults for agentType/role, budget mapping from flat fields, `allowedTools` fallback, delegation defaults |
| 6 | keeps snapshots idempotent under a repeated update | re-writing the same version does not add a snapshot (unique key + `$setOnInsert`) |

## Targeted run

```
Tests  6 passed (6)   Duration 2.86s
```

## Full regression (P29-4.1)

| Gate | Result |
|---|---|
| `pnpm typecheck` | 7/7 |
| `pnpm -r lint` | 7/7 (no findings) |
| `pnpm build` | 7/7 |
| `pnpm test` | **524** (shared 88 · agent-runtime 195 · web 49 · worker 34 · api 158) |
| `pnpm test:integration` | **274** (api **203** + worker 71) — was 268 |
| `pnpm e2e` | **9 passed** |

No existing test was removed, skipped or weakened. The new tests are integration-level because the
behaviour under test (snapshot creation on the real service path, tenant isolation, unique-key
idempotency) requires MongoDB.

## Coverage boundaries (honest)

* The HTTP routes are wired and typechecked but are **not** exercised end-to-end by these tests (they
  call the same service functions the routes call). Route-level authorization for employee **writes** is
  already covered by the existing `employee.security.test.ts`.
* The worker `ensureEmployeeVersionSnapshot` repair is exercised indirectly (the function has its own
  integration coverage through create/update paths); a dedicated worker-suite test was not added.
* No E2E change: the agent UI is out of P29-4.1 scope (deferred to P29-9).
* No performance benchmark: the only new hot-path cost is one indexed upsert per configuration write
  plus one indexed existence check per execution claim.
