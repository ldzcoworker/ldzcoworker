// =============================================================================
// OpenAI-Compatible Adapter — Custom Endpoints
// =============================================================================
// For any provider that implements the OpenAI chat completions API format.
// Requires baseUrl to be provided in config.

import { BaseHttpAdapter } from './base-http.adapter.js';
import type { LLMProviderConfig } from '../interfaces/llm-provider.interface.js';

const COMPATIBLE_DEFAULT_MODEL = 'default';

export class OpenAICompatibleAdapter extends BaseHttpAdapter {
  readonly providerId = 'openai-compatible';

  constructor(config: LLMProviderConfig) {
    if (!config.baseUrl) {
      throw new Error('OpenAI-compatible adapter requires a baseUrl in config');
    }
    super(config, config.baseUrl, config.defaultModel || COMPATIBLE_DEFAULT_MODEL);
  }
}
