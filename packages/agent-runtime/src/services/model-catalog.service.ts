// =============================================================================
// Model Catalog — registry data merged with the built-in static fallback
// =============================================================================
// Pure functions only (no database): the API loads registry records and passes
// them here, so the merge/selection logic is cheap to test and identical for any
// caller. Unknown metadata is represented as `null`, never invented.

import type { LLMProviderType } from '@ai-coworker/shared';
import { listModelsForProvider, type ModelMetadata } from './model-metadata.service.js';

export type CatalogSource = 'registry' | 'static';
export type ModelStatus = 'available' | 'deprecated' | 'disabled';

export interface CatalogModel {
  providerType: LLMProviderType;
  modelId: string;
  displayName: string;
  capabilities: {
    toolCalling: boolean | null;
    structuredOutput: boolean | null;
    streaming: boolean | null;
    vision: boolean | null;
    reasoning: boolean | null;
  };
  limits: { contextWindow: number | null; maxOutputTokens: number | null };
  modalities: { input: string[]; output: string[] };
  status: ModelStatus;
  pricing: {
    inputPer1M: number | null;
    outputPer1M: number | null;
    currency: string;
    source: 'manual' | 'provider' | 'unknown';
    updatedAt: string | null;
  } | null;
  registryRevision: number | null;
  source: CatalogSource;
}

/** Registry record shape (subset of the database model, DB-agnostic). */
export interface RegistryModelRecord {
  providerType: LLMProviderType;
  modelId: string;
  displayName: string;
  capabilities?: {
    toolCalling?: boolean | null;
    structuredOutput?: boolean | null;
    streaming?: boolean | null;
    vision?: boolean | null;
    reasoning?: boolean | null;
  };
  limits?: { contextWindow?: number | null; maxOutputTokens?: number | null };
  modalities?: { input?: string[]; output?: string[] };
  status?: ModelStatus;
  pricing?: {
    inputPer1M?: number | null;
    outputPer1M?: number | null;
    currency?: string;
    source?: 'manual' | 'provider' | 'unknown';
    updatedAt?: Date | string | null;
  };
  registryRevision?: number;
}

export interface CatalogResult {
  models: CatalogModel[];
  /** Which data actually produced the response. */
  source: 'registry' | 'static' | 'mixed';
  revision: number;
  registryCount: number;
  staticCount: number;
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Normalize one registry record; absent facts stay `null`. */
export function normalizeRegistryModel(record: RegistryModelRecord): CatalogModel {
  return {
    providerType: record.providerType,
    modelId: record.modelId.trim(),
    displayName: record.displayName.trim(),
    capabilities: {
      toolCalling: record.capabilities?.toolCalling ?? null,
      structuredOutput: record.capabilities?.structuredOutput ?? null,
      streaming: record.capabilities?.streaming ?? null,
      vision: record.capabilities?.vision ?? null,
      reasoning: record.capabilities?.reasoning ?? null,
    },
    limits: {
      contextWindow: record.limits?.contextWindow ?? null,
      maxOutputTokens: record.limits?.maxOutputTokens ?? null,
    },
    modalities: {
      input: record.modalities?.input ?? ['text'],
      output: record.modalities?.output ?? ['text'],
    },
    status: record.status ?? 'available',
    pricing: record.pricing
      ? {
          inputPer1M: record.pricing.inputPer1M ?? null,
          outputPer1M: record.pricing.outputPer1M ?? null,
          currency: record.pricing.currency ?? 'USD',
          source: record.pricing.source ?? 'unknown',
          updatedAt: toIso(record.pricing.updatedAt),
        }
      : null,
    registryRevision: record.registryRevision ?? 1,
    source: 'registry',
  };
}

/** The built-in supported-model metadata, exposed as catalog entries. */
export function staticCatalog(): CatalogModel[] {
  const providers: LLMProviderType[] = ['deepseek', 'qwen', 'openai', 'openai-compatible'];
  return providers.flatMap((providerType) =>
    listModelsForProvider(providerType).map((metadata: ModelMetadata) => ({
      providerType,
      modelId: metadata.modelId,
      displayName: metadata.displayName,
      capabilities: {
        toolCalling: metadata.supportsTools,
        structuredOutput: null,
        streaming: metadata.supportsStreaming,
        vision: null,
        reasoning: null,
      },
      limits: {
        contextWindow: metadata.contextWindow,
        maxOutputTokens: metadata.maxOutputTokens,
      },
      modalities: { input: ['text'], output: ['text'] },
      status: 'available' as const,
      pricing: metadata.pricing
        ? {
            inputPer1M: metadata.pricing.inputPer1M,
            outputPer1M: metadata.pricing.outputPer1M,
            currency: 'USD',
            source: 'manual' as const,
            updatedAt: null,
          }
        : null,
      registryRevision: null,
      source: 'static' as const,
    }))
  );
}

/**
 * Merge registry data with the static fallback.
 *
 * * registry entries win **entirely** for their `(provider, model)` identity —
 *   unknown registry metadata is never back-filled from static data, so a
 *   response never mixes provenance inside one entry;
 * * the static catalog only supplies models that the registry does not contain,
 *   which keeps the catalog usable with an empty or partial registry.
 */
export function mergeCatalog(input: {
  registry: RegistryModelRecord[];
  includeDeprecated?: boolean;
  providerType?: LLMProviderType;
  capability?: 'toolCalling' | 'structuredOutput' | 'streaming' | 'vision' | 'reasoning';
  includeStatic?: boolean;
}): CatalogResult {
  const registryModels = input.registry.map(normalizeRegistryModel);
  const overridden = new Set(registryModels.map((model) => `${model.providerType}:${model.modelId}`));

  const fallback =
    input.includeStatic === false
      ? []
      : staticCatalog().filter(
          (model) => !overridden.has(`${model.providerType}:${model.modelId}`)
        );

  let models = [...registryModels, ...fallback];
  if (input.providerType) models = models.filter((m) => m.providerType === input.providerType);
  if (!input.includeDeprecated) models = models.filter((m) => m.status === 'available');
  const capability = input.capability;
  if (capability) models = models.filter((m) => m.capabilities[capability] === true);

  models.sort(
    (a, b) =>
      a.providerType.localeCompare(b.providerType) || a.modelId.localeCompare(b.modelId)
  );

  const usedRegistry = models.some((m) => m.source === 'registry');
  const usedStatic = models.some((m) => m.source === 'static');
  const revision = registryModels.reduce((max, m) => Math.max(max, m.registryRevision ?? 0), 0);

  return {
    models,
    source: usedRegistry && usedStatic ? 'mixed' : usedRegistry ? 'registry' : 'static',
    revision,
    registryCount: registryModels.length,
    staticCount: fallback.length,
  };
}

export type ModelSelectionError =
  | 'UNSUPPORTED_PROVIDER'
  | 'UNSUPPORTED_MODEL'
  | 'MODEL_DISABLED'
  | 'MODEL_DEPRECATED';

export interface ModelSelectionInput {
  providerType: string;
  modelId: string;
  registry: RegistryModelRecord[];
  /** A deprecated model is selectable explicitly, but never silently. */
  allowDeprecated?: boolean;
}

/**
 * Validate an explicitly requested model against the catalog.
 *
 * Deterministic: the same inputs always produce the same answer, and the function
 * never substitutes a different model. Static fallback is used only when the
 * registry has no entry for that exact identity — it is never used to bypass an
 * authorization or credential failure.
 */
export function resolveModelSelection(
  input: ModelSelectionInput
): { ok: true; model: CatalogModel } | { ok: false; reason: ModelSelectionError } {
  const providers = new Set<string>(['deepseek', 'qwen', 'openai', 'openai-compatible']);
  if (!providers.has(input.providerType)) return { ok: false, reason: 'UNSUPPORTED_PROVIDER' };

  const providerType = input.providerType as LLMProviderType;
  const modelId = input.modelId.trim();
  if (!modelId) return { ok: false, reason: 'UNSUPPORTED_MODEL' };

  const merged = mergeCatalog({
    registry: input.registry,
    includeDeprecated: true,
    providerType,
  });
  const match = merged.models.find((model) => model.modelId === modelId);
  if (!match) return { ok: false, reason: 'UNSUPPORTED_MODEL' };
  if (match.status === 'disabled') return { ok: false, reason: 'MODEL_DISABLED' };
  if (match.status === 'deprecated' && !input.allowDeprecated) {
    return { ok: false, reason: 'MODEL_DEPRECATED' };
  }

  return { ok: true, model: match };
}
