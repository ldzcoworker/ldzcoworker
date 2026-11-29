// =============================================================================
// DeepSeek Adapter — OpenAI-Compatible API
// =============================================================================
// DeepSeek uses an OpenAI-compatible API at https://api.deepseek.com

import { BaseHttpAdapter } from './base-http.adapter.js';
import type { LLMProviderConfig } from '../interfaces/llm-provider.interface.js';

const DEEPSEEK_BASE_URL = 'https://api.deepseek.com/v1';
const DEEPSEEK_DEFAULT_MODEL = 'deepseek-chat';

export class DeepSeekAdapter extends BaseHttpAdapter {
  readonly providerId = 'deepseek';

  constructor(config: LLMProviderConfig) {
    super(config, DEEPSEEK_BASE_URL, DEEPSEEK_DEFAULT_MODEL);
  }
}
