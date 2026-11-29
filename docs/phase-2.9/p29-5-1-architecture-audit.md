# P29-5.1 — Architecture Audit (Provider & Model Registry Foundation)

**Baseline verified:** unit 526 · integration 297 (api 216 + worker 81) · E2E 9 · static 7/7.

## 1. What already existed (reused, not duplicated)

| Concern | Existing implementation | Reused? |
|---|---|---|
| Supported-model metadata + pricing | `packages/agent-runtime/src/services/model-metadata.service.ts` — `ModelMetadata`, `MODEL_REGISTRY` (8 models: deepseek/qwen/openai), `getModelMetadata`, `listModelsForProvider`, `getContextWindow`, `supportsToolCalling` | **yes — it is the static fallback** |
| Provider adapters | `adapters/{deepseek,qwen,openai,openai-compatible,base-http}.adapter.ts` | untouched |
| Provider factory | `services/provider-factory.service.ts` (`createProvider`, switch on provider type) | untouched |
| Provider instance cache | `services/provider-registry.service.ts` (`getOrCreateProvider`, keyed `org:provider`) | **hardened** (see §3) |
| Credentials | `LLMProviderConfig` model (`apiKeyEncrypted`, `baseUrl`, `defaultModel`, `isActive`) + `encryptApiKey`/`decryptApiKey` (AES-GCM) | reused, unchanged |
| Credential resolution | worker `providerCredentialPort.resolve(orgId, providerType)` → decrypts the active org config | reused; no second resolver |
| Pinned agent config | P29-4.2: the runtime executes the snapshot of the pinned `EmployeeVersion` (`providerType`, `modelName`, `defaultModel`) | reused; the registry does **not** override it |
| Retry / budget / deadline | P29-3: one retry layer in the AgentLoop, per-attempt durable reservations, deadlines | untouched |
| Routes / auth | `API_PREFIX`-mounted routers, `requireAuth`, `requireOrgRole`, `AppError`, zod DTOs | reused |
| Metrics | `apps/api` and `apps/worker` registries (P29-2) | untouched (no new metrics needed for a read-only catalog) |

**No second provider system was introduced.** No `ModelProfile`-like collection existed; the only model
knowledge was the compiled `MODEL_REGISTRY`.

## 2. Gaps identified

1. **No database model catalog** — model metadata was compiled-in only; operations could not curate,
   deprecate or price models without a release. (PRV-01)
2. **No catalog API** — clients had no authenticated, paginated way to list supported models, and no way
   to tell curated data from built-in defaults.
3. **Provider cache could serve a rotated credential forever** — `getOrCreateProvider` keyed only on
   `orgId:providerType` with **no TTL and no credential fingerprint**, so an updated API key was invisible
   until the process restarted or `removeProvider` happened to be called. This is the PRV-02 rotation gap.
4. **No deterministic model-selection validation** — nothing refused an explicitly configured but
   unsupported/disabled model before a provider call (the adapter would fail later, confusingly).

## 3. Correctness blocker found and fixed in this increment

`provider-registry.service.ts` cached an `ILLMProvider` under `orgId:providerType` forever. After an
operator rotates the org's API key (or changes `baseUrl`/default model), every cached resolution kept the
**old** credential until restart — silently violating "credential rotation observable within a documented
cache TTL". Fix (smallest safe change, same module):

* cache key = `orgId:providerType:sha256(apiKey|baseUrl|defaultModel).slice(0,32)` — the secret itself never
  appears in the key, logs or errors;
* entries expire after `PROVIDER_CACHE_TTL_MS = 5 min` (documented window);
* creating an entry with a new fingerprint evicts the stale entry for the same org+provider, so rotation is
  observed immediately rather than only after the TTL;
* `removeProvider(orgId, providerType?)` scopes eviction; `pruneExpiredProviders()` exists for ops/tests.

Tenant isolation was already correct (org in the key) and is now covered by tests.

## 4. Design chosen (minimal, no fallback/breaker)

* **Global registry collection** `ModelProfile` (unique `(providerType, modelId)`), public metadata only —
  no credentials, no organization identifiers.
* **Explicit unknown**: absent optional facts are stored/returned as `null`; nothing is inferred. Static
  data never back-fills fields inside a registry entry, so provenance is never mixed within one record.
* **Merge rule**: registry entry wins entirely for its identity; the compiled catalog supplies only models
  the registry does not contain. `meta.source` is `registry | static | mixed` so clients never guess.
* **Selection** (`resolveModelSelection`) is pure and deterministic; it refuses unsupported
  providers/models, disabled models, and deprecated models unless explicitly allowed. It never substitutes
  a different model.
* **No fallback chain and no circuit breaker** (PRV-03/PRV-04 remain out of scope), no new retry layer, no
  runtime dispatch changes.

## 5. Out of scope (explicit)

PRV-03 provider fallback, PRV-04 circuit breaker/provider health, model-picker UI (P29-9), org-scoped
availability aggregation, provider cost reconciliation, staging validation.
