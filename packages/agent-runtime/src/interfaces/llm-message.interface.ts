// =============================================================================
// LLM Message Interfaces — Provider-Normalized
// =============================================================================
// These types represent a unified message format that all provider adapters
// translate to/from. The Agent Loop works exclusively with these types.

/**
 * Roles in a conversation
 */
export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

/**
 * A tool call requested by the model
 */
export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/**
 * A tool result to feed back to the model
 */
export interface ToolResult {
  toolCallId: string;
  name: string;
  content: string;
  isError?: boolean;
}

/**
 * Unified message format for all providers
 */
export interface LLMMessage {
  role: MessageRole;
  content: string | null;
  toolCalls?: ToolCall[];
  toolCallId?: string; // For tool role messages
  name?: string; // For tool role messages
}

/**
 * Tool definition sent to the model
 */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
}

/**
 * Chat completion request — provider-agnostic
 */
export interface ChatCompletionRequest {
  messages: LLMMessage[];
  model: string;
  /**
   * Cancellation/deadline signal. Adapters MUST forward it to the transport so an
   * abort actually stops the in-flight request. An abort never proves the remote
   * provider did not bill the call.
   */
  signal?: AbortSignal;
  temperature?: number;
  maxTokens?: number;
  tools?: ToolDefinition[];
  stream?: boolean;
  stop?: string[];
}
