# P29-5.1 — Implementation Report

Scope delivered: **PRV-01** (global `ModelProfile` registry + static fallback) and the **foundational part
of PRV-02** (deterministic model resolution + safe credential rotation cache). PRV-03 (fallback) and
PRV-04 (circuit breaker) are **not** implemented.

## 1. Model registry (PRV-01)

`packages/database/src/models/model-profile.model.ts` — global, public metadata:

| Field | Notes |
|---|---|
| `providerType`, `modelId` | identity; unique compound index `(providerType, modelId)`; `modelId` trimmed |
| `displayName` | required, max 200 |
| `capabilities` | `toolCalling`, `structuredOutput`, `streaming`, `vision`, `reasoning` — each `boolean \| null` (`null` = unknown) |
| `limits` | `contextWindow`, `maxOutputTokens` — `number \| null` |
| `modalities` | `input`/`output` arrays, default `['text']` |
| `status` | `available \| deprecated \| disabled` (indexed) |
| `pricing` | `inputPer1M`, `outputPer1M`, `currency`, **`source: manual \| provider \| unknown`**, `updatedAt` |
| `registryRevision` | per-entry, incremented on every upsert; the API reports the maximum |

No API keys, no tenant fields. Unknown values are `null`, never invented.

`packages/database/src/agents/model-profiles.ts` — `listModelProfiles` (bounded, provider/status filters),
`getModelProfile`, `upsertModelProfile` (deterministic identity, `$inc registryRevision`, partial-field
merge for capabilities/limits/modalities/pricing), `seedModelProfiles`, `getRegistryRevision`.

## 2. Static fallback

`packages/agent-runtime/src/services/model-catalog.service.ts` builds the fallback directly from the
existing `MODEL_REGISTRY` via `listModelsForProvider` — one source of truth, no duplicate table. Merge
semantics:

* registry entry **replaces** the static entry for the same `(provider, modelId)` (no field mixing, so a
  response never mixes producers inside one record);
* static entries fill only identities the registry does not have → the catalog works with an empty or
  partial registry;
* `meta.source` = `registry` / `static` / `mixed`, plus `registryCount`, `staticCount`, `registryRevision`;
* the fallback is **never** used to mask a database or credential failure: the endpoint does not catch
  DB errors, and selection is independent of credentials.

## 3. Provider resolver (PRV-02 foundation)

Reused: `providerCredentialPort.resolve(orgId, providerType)` + AES-GCM `decryptApiKey` (the only
credential path). Added:

* `resolveModelSelection({providerType, modelId, registry, allowDeprecated?})` → `ok | UNSUPPORTED_PROVIDER |
  UNSUPPORTED_MODEL | MODEL_DISABLED | MODEL_DEPRECATED`. Deterministic, no substitution, no retry.
* Hardened provider cache (`provider-registry.service.ts`): credential fingerprint in the key
  (`sha256(apiKey|baseUrl|defaultModel)`, truncated, never logged), 5-minute TTL
  (`PROVIDER_CACHE_TTL_MS`), stale-entry eviction on rotation, org-scoped removal, `pruneExpiredProviders`.
* **Pinned configuration precedence is unchanged and preserved**: the runtime executes the pinned
  `EmployeeVersion` snapshot; the catalog/resolver is metadata-only and cannot override provider/model,
  budgets, cancellation, deadlines or attempt accounting. No dispatch path changed.

## 4. API

`GET /api/v1/models` (`apps/api/src/routes/model.routes.ts`), `requireAuth`, zod-validated query:

| Param | Values | Default |
|---|---|---|
| `providerType` | `deepseek \| qwen \| openai \| openai-compatible` | all |
| `capability` | `toolCalling \| structuredOutput \| streaming \| vision \| reasoning` | all |
| `status` | `available \| deprecated \| all` | `available` |
| `page` | 1..1000 | 1 |
| `limit` | 1..100 | 50 |

Response: `{ success, data: CatalogModel[], meta: { page, limit, total, source, registryRevision,
registryCount, staticCount } }`. Global metadata only — no organization data, no credentials; a foreign
tenant gains nothing because the payload is not tenant-scoped.

## 5. Exact changed files

**Created:** `packages/database/src/models/model-profile.model.ts`,
`packages/database/src/agents/model-profiles.ts`,
`packages/agent-runtime/src/services/model-catalog.service.ts`,
`packages/agent-runtime/src/services/model-catalog.service.test.ts`,
`packages/agent-runtime/src/services/provider-registry.test.ts`,
`apps/api/src/routes/model.routes.ts`,
`apps/api/src/__integration__/model-catalog.integration.test.ts`,
`docs/phase-2.9/p29-5-1-architecture-audit.md`, this report, `p29-5-1-test-evidence.md`.

**Modified:** `packages/database/src/index.ts` (exports), `packages/agent-runtime/src/index.ts` (exports),
`packages/agent-runtime/src/services/provider-registry.service.ts` (cache hardening),
`apps/api/src/server.ts` (mount), roadmap, backlog, ADR-026, `p29-4-2-http-test-matrix.md` (correction).

## 6. Regression

See `p29-5-1-test-evidence.md` for the exact run. Static 7/7; unit **541**; integration **303** (api 222 +
worker 81); E2E **9**. No test removed, skipped or weakened.

## 7. Remaining risks and limitations

1. **No fallback chain** (PRV-03) and **no circuit breaker** (PRV-04) — a provider outage still fails the
   execution under the existing retry policy.
2. **Catalog is metadata-only**: it does not prove an organization holds a credential for a provider; the
   API deliberately does not merge org availability (that would be tenant data in a global response).
3. **Rotation visibility** is bounded by the 5-minute TTL and is immediate only when the fingerprint
   changes; a same-key metadata change is observed at worst after one TTL.
4. **No seeding job**: `seedModelProfiles` exists for operations/tests but is not scheduled, so an empty
   registry is served entirely from the static catalog (`source: 'static'`).
5. **Static pricing values** come from the pre-existing compiled table (source `manual`); they are not
   verified against provider billing.
6. The registry is global and mutable by operators through the database/seed path only — there is no write
   API in this increment (deliberately: no new authorization surface).

## Technical debt recorded (P29-5.1)

1. **CI test database/Redis isolation.** Integration suites share one MongoDB database and one Redis
   instance; running two suites concurrently produces spurious failures (observed during P29-4.2 Gate B:
   `approval-races`, `p29-3g-6-process-crash`, `session-security`, `security-channel`). Each suite passes in
   isolation. Required fix: per-worker database names (`MONGODB_DB_NAME` suffix) and a Redis namespace, plus
   serialized execution for suites that spawn worker processes.
2. **P29-4 HTTP matrix correction.** `p29-4-2-http-test-matrix.md` listed "Snapshot persistence failure after
   successful CAS → 500" among HTTP cases, but no HTTP test exercises it: `AGENT_VERSION_SNAPSHOT_FAILED`
   maps to HTTP 500 only through the generic error handler, and the case is covered at service level
   (Gate A crash-window tests) rather than end-to-end. The matrix has been annotated accordingly.
