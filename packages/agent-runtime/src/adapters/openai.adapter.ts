// =============================================================================
// OpenAI Adapter — Official OpenAI API
// =============================================================================

import { BaseHttpAdapter } from './base-http.adapter.js';
import type { LLMProviderConfig } from '../interfaces/llm-provider.interface.js';

const OPENAI_BASE_URL = 'https://api.openai.com/v1';
const OPENAI_DEFAULT_MODEL = 'gpt-4o-mini';

export class OpenAIAdapter extends BaseHttpAdapter {
  readonly providerId = 'openai';

  constructor(config: LLMProviderConfig) {
    super(config, OPENAI_BASE_URL, OPENAI_DEFAULT_MODEL);
  }
}
