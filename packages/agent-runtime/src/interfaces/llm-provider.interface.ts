// =============================================================================
// LLM Provider Interface — Unified Contract for All Adapters
// =============================================================================
// Every provider adapter must implement this interface.
// The Agent Loop and Execution Manager interact ONLY through this interface.

import type { ChatCompletionRequest } from './llm-message.interface.js';
import type {
  ChatCompletionResponse,
  StreamChunk,
  ConnectionTestResult,
} from './llm-response.interface.js';

/**
 * Configuration passed to a provider adapter at initialization
 */
export interface LLMProviderConfig {
  apiKey: string;
  baseUrl?: string;
  defaultModel?: string;
  timeoutMs?: number;
  maxRetries?: number;
  refuseRedirects?: boolean;
  passiveAttempt?: import('../core/passive-provider-observer.js').PassiveAttempt;
}

/**
 * Unified LLM Provider interface
 * All adapters (DeepSeek, Qwen, OpenAI, OpenAI-compatible) implement this.
 */
export interface ILLMProvider {
  readonly binding?: import('@ai-coworker/shared').ProviderConfigBinding;
  /** Unique provider identifier */
  readonly providerId: string;

  /**
   * Send a chat completion request and get a complete response.
   * Handles retries, timeouts, and error normalization internally.
   */
  chatCompletion(request: ChatCompletionRequest): Promise<ChatCompletionResponse>;

  /**
   * Stream a chat completion response.
   * Returns an async iterable of normalized stream chunks.
   */
  chatCompletionStream(
    request: ChatCompletionRequest
  ): AsyncIterable<StreamChunk>;

  /**
   * Test the connection to the provider API.
   * Used for health checks and provider configuration validation.
   */
  testConnection(model?: string): Promise<ConnectionTestResult>;

  /**
   * List available models for this provider.
   * Returns model IDs that can be used in requests.
   */
  listModels(): Promise<string[]>;
}

/**
 * Factory function type for creating provider instances
 */
export type LLMProviderFactory = (config: LLMProviderConfig) => ILLMProvider;
