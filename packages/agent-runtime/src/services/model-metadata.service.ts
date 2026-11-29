// =============================================================================
// Model Metadata & Cost Estimation Service
// =============================================================================
// Pricing data is configurable. Never fabricate costs when unknown.

import type { LLMProviderType } from '@ai-coworker/shared';

/**
 * Model pricing metadata (per 1M tokens in USD)
 */
export interface ModelPricing {
  inputPer1M: number;
  outputPer1M: number;
}

/**
 * Model metadata
 */
export interface ModelMetadata {
  providerType: LLMProviderType;
  modelId: string;
  displayName: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsTools: boolean;
  supportsStreaming: boolean;
  pricing?: ModelPricing;
}

/**
 * Known model metadata registry
 * Add new models here as they're supported
 */
const MODEL_REGISTRY: ModelMetadata[] = [
  // DeepSeek
  {
    providerType: 'deepseek',
    modelId: 'deepseek-chat',
    displayName: 'DeepSeek Chat (V3)',
    contextWindow: 64000,
    maxOutputTokens: 8192,
    supportsTools: true,
    supportsStreaming: true,
    pricing: { inputPer1M: 0.27, outputPer1M: 1.10 },
  },
  {
    providerType: 'deepseek',
    modelId: 'deepseek-reasoner',
    displayName: 'DeepSeek Reasoner (R1)',
    contextWindow: 64000,
    maxOutputTokens: 8192,
    supportsTools: false,
    supportsStreaming: true,
    pricing: { inputPer1M: 0.55, outputPer1M: 2.19 },
  },
  // Qwen
  {
    providerType: 'qwen',
    modelId: 'qwen-max',
    displayName: 'Qwen Max',
    contextWindow: 32000,
    maxOutputTokens: 8192,
    supportsTools: true,
    supportsStreaming: true,
    pricing: { inputPer1M: 1.60, outputPer1M: 4.80 },
  },
  {
    providerType: 'qwen',
    modelId: 'qwen-plus',
    displayName: 'Qwen Plus',
    contextWindow: 131072,
    maxOutputTokens: 8192,
    supportsTools: true,
    supportsStreaming: true,
    pricing: { inputPer1M: 0.40, outputPer1M: 1.20 },
  },
  {
    providerType: 'qwen',
    modelId: 'qwen-turbo',
    displayName: 'Qwen Turbo',
    contextWindow: 131072,
    maxOutputTokens: 8192,
    supportsTools: true,
    supportsStreaming: true,
    pricing: { inputPer1M: 0.05, outputPer1M: 0.20 },
  },
  // OpenAI
  {
    providerType: 'openai',
    modelId: 'gpt-4o',
    displayName: 'GPT-4o',
    contextWindow: 128000,
    maxOutputTokens: 16384,
    supportsTools: true,
    supportsStreaming: true,
    pricing: { inputPer1M: 2.50, outputPer1M: 10.00 },
  },
  {
    providerType: 'openai',
    modelId: 'gpt-4o-mini',
    displayName: 'GPT-4o Mini',
    contextWindow: 128000,
    maxOutputTokens: 16384,
    supportsTools: true,
    supportsStreaming: true,
    pricing: { inputPer1M: 0.15, outputPer1M: 0.60 },
  },
  {
    providerType: 'openai',
    modelId: 'o1-mini',
    displayName: 'o1-mini',
    contextWindow: 128000,
    maxOutputTokens: 65536,
    supportsTools: true,
    supportsStreaming: false,
    pricing: { inputPer1M: 1.10, outputPer1M: 4.40 },
  },
];

/**
 * Get metadata for a specific model
 */
export function getModelMetadata(
  providerType: LLMProviderType,
  modelId: string
): ModelMetadata | undefined {
  return MODEL_REGISTRY.find(
    (m) => m.providerType === providerType && m.modelId === modelId
  );
}

/**
 * List all known models for a provider
 */
export function listModelsForProvider(providerType: LLMProviderType): ModelMetadata[] {
  return MODEL_REGISTRY.filter((m) => m.providerType === providerType);
}

/**
 * Estimate cost for a completion based on token usage
 * Returns undefined if pricing is not available (never fabricate costs)
 */
export function estimateCost(
  providerType: LLMProviderType,
  modelId: string,
  inputTokens: number,
  outputTokens: number
): number | undefined {
  const metadata = getModelMetadata(providerType, modelId);
  if (!metadata?.pricing) return undefined;

  const inputCost = (inputTokens / 1_000_000) * metadata.pricing.inputPer1M;
  const outputCost = (outputTokens / 1_000_000) * metadata.pricing.outputPer1M;

  return inputCost + outputCost;
}

/**
 * Check if a model supports tool calling
 */
export function supportsToolCalling(providerType: LLMProviderType, modelId: string): boolean {
  const metadata = getModelMetadata(providerType, modelId);
  return metadata?.supportsTools ?? false;
}

/**
 * Get the context window size for a model
 */
export function getContextWindow(providerType: LLMProviderType, modelId: string): number {
  const metadata = getModelMetadata(providerType, modelId);
  return metadata?.contextWindow ?? 4096; // Conservative default
}
