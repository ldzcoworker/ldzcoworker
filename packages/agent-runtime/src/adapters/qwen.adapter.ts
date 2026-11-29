// =============================================================================
// Qwen (Alibaba Cloud DashScope) Adapter — OpenAI-Compatible API
// =============================================================================
// Qwen via Alibaba Cloud Model Studio uses an OpenAI-compatible endpoint

import { BaseHttpAdapter } from './base-http.adapter.js';
import type { LLMProviderConfig } from '../interfaces/llm-provider.interface.js';

const QWEN_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
const QWEN_DEFAULT_MODEL = 'qwen-max';

export class QwenAdapter extends BaseHttpAdapter {
  readonly providerId = 'qwen';

  constructor(config: LLMProviderConfig) {
    super(config, QWEN_BASE_URL, QWEN_DEFAULT_MODEL);
  }
}
