# P29-5.1 — Test Evidence

## Runs

| Gate | Result |
|---|---|
| `pnpm typecheck` | 7/7 |
| `pnpm -r lint` | 7/7 |
| `pnpm build` | 7/7 |
| `pnpm test` | **541** (shared 88 · agent-runtime **212** · web 49 · worker 34 · api 158) |
| `pnpm test:integration` | **303** (api **222** + worker 81) |
| `pnpm e2e` | **9** |
| Baseline before | unit 526 · integration 297 · E2E 9 |

Integration was run once in isolation (no concurrent suite sharing MongoDB/Redis).

## Unit — `model-catalog.service.test.ts` (9 tests)

static fallback when registry empty · partial registry merge with registry precedence · unknown registry
metadata is NOT back-filled from static · deterministic normalization · capability/provider filters and
deprecated hidden by default · static catalog contains no credentials · unsupported provider/model refusal ·
no model substitution · disabled/deprecated refusal (with explicit `allowDeprecated`).

## Unit — `provider-registry.test.ts` (6 tests)

same-org reuse · cross-tenant isolation (distinct instances) · credential rotation by key and by baseUrl
(immediate eviction) · TTL expiry via `pruneExpiredProviders` (5-minute documented window) ·
org-scoped `removeProvider` · secret value never part of the cache key (rotation observed while the entry
count stays 1).

## Integration — `model-catalog.integration.test.ts` (6 tests, real MongoDB + real HTTP + real auth)

empty registry → `source:'static'` · 401 unauthenticated and no credentials/organization identifiers in the
payload · registry entry overrides static and reports `source:'mixed'` with revision · query validation
(`limit=1000` → 400) and bounded pagination · concurrent upserts keep one document per identity · registry
listing keeps unknown fields `null` · provider credential rotation is stored/decrypted correctly and never
appears in the catalog.

## Known gaps in coverage (honest)

* Credential rotation is asserted at the resolver-cache level in unit tests and at the encrypted-config
  level in integration; the earlier attempt to drive `getOrCreateProvider` through the full HTTP provider
  route was dropped because constructing a valid `LLMProviderConfig` in that harness couples the test to
  adapter-internal fields. The behaviour is covered, the route-level path is not.
* No test proves an organization's *credential availability* is reflected in the catalog — by design the
  catalog is global public metadata and does not merge tenant state.
* PRV-03 (fallback) and PRV-04 (breaker) have no tests because they are not implemented.
