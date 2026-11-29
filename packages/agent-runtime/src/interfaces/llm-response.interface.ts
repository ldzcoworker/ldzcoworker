// =============================================================================
// LLM Response Interfaces — Provider-Normalized
// =============================================================================

import type { ToolCall } from './llm-message.interface.js';

/**
 * Token usage from a completion
 */
export interface CompletionUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

/**
 * Finish reason from the model
 */
export type FinishReason = 'stop' | 'tool_calls' | 'length' | 'content_filter' | 'error';

/**
 * Complete chat completion response — non-streaming
 */
export interface ChatCompletionResponse {
  id: string;
  content: string | null;
  toolCalls: ToolCall[];
  finishReason: FinishReason;
  usage: CompletionUsage;
  /**
   * True when the provider returned no usage metadata. The `usage` vector is
   * then a placeholder, not an observation: consumers must charge conservatively
   * instead of treating the call as free.
   */
  usageUnknown?: boolean;
  model: string;
  /** Raw provider response for debugging (optional) */
  raw?: unknown;
}

/**
 * A single chunk in a streaming response
 */
export interface StreamChunk {
  type: 'content' | 'tool_call' | 'usage' | 'done' | 'error';
  content?: string;
  toolCall?: Partial<ToolCall> & { index: number };
  usage?: CompletionUsage;
  finishReason?: FinishReason;
  error?: string;
}

/**
 * Connection test result
 */
export interface ConnectionTestResult {
  success: boolean;
  latencyMs: number;
  model?: string;
  error?: string;
}
