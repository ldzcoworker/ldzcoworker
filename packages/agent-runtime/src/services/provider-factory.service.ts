// =============================================================================
// Provider Factory — Creates Provider Instances from Config
// =============================================================================

import type { ILLMProvider, LLMProviderConfig } from '../interfaces/llm-provider.interface.js';
import type { LLMProviderType } from '@ai-coworker/shared';
import { DeepSeekAdapter } from '../adapters/deepseek.adapter.js';
import { QwenAdapter } from '../adapters/qwen.adapter.js';
import { OpenAIAdapter } from '../adapters/openai.adapter.js';
import { OpenAICompatibleAdapter } from '../adapters/openai-compatible.adapter.js';

/**
 * Create a provider adapter instance for the given provider type
 */
export function createProvider(
  providerType: LLMProviderType,
  config: LLMProviderConfig
): ILLMProvider {
  switch (providerType) {
    case 'deepseek':
      return new DeepSeekAdapter(config);
    case 'qwen':
      return new QwenAdapter(config);
    case 'openai':
      return new OpenAIAdapter(config);
    case 'openai-compatible':
      return new OpenAICompatibleAdapter(config);
    default:
      throw new Error(`Unsupported provider type: ${providerType}`);
  }
}
