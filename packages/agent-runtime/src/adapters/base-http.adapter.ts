// =============================================================================
// Base HTTP Adapter — Shared Logic for All OpenAI-Compatible Providers
// =============================================================================
// DeepSeek, Qwen, OpenAI, and OpenAI-compatible all use the same HTTP API shape.
// This base class handles HTTP requests, retries, timeouts, streaming, and
// response normalization. Concrete adapters only override provider-specific details.

import type {
  ChatCompletionRequest,
  LLMMessage,
  ToolDefinition,
  ToolCall,
} from '../interfaces/llm-message.interface.js';
import type {
  ChatCompletionResponse,
  CompletionUsage,
  StreamChunk,
  ConnectionTestResult,
  FinishReason,
} from '../interfaces/llm-response.interface.js';
import type { ILLMProvider, LLMProviderConfig } from '../interfaces/llm-provider.interface.js';
import {
  ProviderError,
  ProviderAuthError,
  ProviderRateLimitError,
  ProviderTimeoutError,
  ProviderModelError,
  ProviderContextLengthError,
} from '../errors/provider.errors.js';

/**
 * Raw OpenAI-compatible API response shapes
 */
interface RawChoice {
  index: number;
  message?: {
    role: string;
    content: string | null;
    tool_calls?: RawToolCall[];
  };
  delta?: {
    role?: string;
    content?: string;
    tool_calls?: RawDeltaToolCall[];
  };
  finish_reason: string | null;
}

interface RawToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

interface RawDeltaToolCall {
  index: number;
  id?: string;
  type?: 'function';
  function?: { name?: string; arguments?: string };
}

interface RawCompletionResponse {
  id: string;
  model: string;
  choices: RawChoice[];
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

function rateLimitUsage(raw: unknown): CompletionUsage | undefined {
  if (!raw || typeof raw !== 'object' || !('prompt_tokens' in raw) ||
      !('completion_tokens' in raw) || !('total_tokens' in raw)) return undefined;
  const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  const { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: totalTokens } = raw;
  if (!count(inputTokens) || !count(outputTokens) || !count(totalTokens) ||
      totalTokens === 0 || totalTokens !== inputTokens + outputTokens) return undefined;
  return { inputTokens, outputTokens, totalTokens };
}

/**
 * Abstract base class for OpenAI-compatible providers
 */
export abstract class BaseHttpAdapter implements ILLMProvider {
  abstract readonly providerId: string;
  protected readonly apiKey: string;
  protected readonly baseUrl: string;
  private readonly refuseRedirects: boolean;
  protected readonly defaultModel: string;
  protected readonly timeoutMs: number;
  protected readonly maxRetries: number;
  private readonly observation?: LLMProviderConfig['passiveAttempt'];

  constructor(config: LLMProviderConfig, defaultBaseUrl: string, defaultModel: string) {
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl || defaultBaseUrl).replace(/\/+$/, '');
    this.refuseRedirects = config.refuseRedirects === true;
    this.defaultModel = config.defaultModel || defaultModel;
    this.timeoutMs = config.timeoutMs ?? 60_000;
    this.maxRetries = config.maxRetries ?? 2;
    this.observation = config.passiveAttempt;
  }

  /**
   * Override in subclasses to customize headers
   */
  protected getHeaders(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.apiKey}`,
    };
  }

  /**
   * Map raw finish_reason to normalized FinishReason
   */
  protected mapFinishReason(raw: string | null): FinishReason {
    switch (raw) {
      case 'stop':
        return 'stop';
      case 'tool_calls':
      case 'function_call':
        return 'tool_calls';
      case 'length':
        return 'length';
      case 'content_filter':
        return 'content_filter';
      default:
        return 'stop';
    }
  }

  /**
   * Parse raw tool calls into normalized format
   */
  protected parseToolCalls(rawCalls?: RawToolCall[]): ToolCall[] {
    if (!rawCalls) return [];
    return rawCalls.map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      arguments: JSON.parse(tc.function.arguments || '{}'),
    }));
  }

  /**
   * Convert our unified messages to raw API format
   */
  protected toRawMessages(messages: LLMMessage[]): unknown[] {
    return messages.map((msg) => {
      const raw: Record<string, unknown> = {
        role: msg.role,
        content: msg.content,
      };
      if (msg.toolCalls) {
        raw.tool_calls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments),
          },
        }));
      }
      if (msg.toolCallId) raw.tool_call_id = msg.toolCallId;
      if (msg.name) raw.name = msg.name;
      return raw;
    });
  }

  /**
   * Convert tool definitions to raw API format
   */
  protected toRawTools(tools?: ToolDefinition[]): unknown[] | undefined {
    if (!tools || tools.length === 0) return undefined;
    return tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
  }

  /**
   * Make an HTTP request with retry and timeout
   */
  protected async fetchWithRetry(
    url: string,
    body: unknown,
    signal?: AbortSignal
  ): Promise<RawCompletionResponse> {
    let lastError: Error | undefined;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let invoked = false;
      let received = false;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let timedOut: AbortSignal | undefined;
      try {
        const controller = new AbortController();
        timeout = setTimeout(() => controller.abort(), this.timeoutMs);

        // Combine signals if external signal provided
        const combinedSignal = signal
          ? AbortSignal.any([controller.signal, signal])
          : controller.signal;

        timedOut = controller.signal;
        const init: RequestInit = {
          method: 'POST',
          ...(this.refuseRedirects && { redirect: 'error' as const }),
          headers: this.getHeaders(),
          body: JSON.stringify(body),
          signal: combinedSignal,
        };
        if (combinedSignal.aborted) {
          clearTimeout(timeout);
          throw combinedSignal.reason;
        }
        const pending = fetch(url, init);

        invoked = true;
        this.observation?.entered();
        const response = await pending;
        received = true;
        clearTimeout(timeout);

        if (!response.ok) this.observation?.capture({source:'http',status:response.status});
        if (!response.ok) {
          await this.handleHttpError(response);
        }

        return (await response.json()) as RawCompletionResponse;
      } catch (error) {
        clearTimeout(timeout);
        if (this.observation && invoked && !signal?.aborted) {
          if (!received) {
            const cause = error instanceof TypeError ? error.cause : undefined;
            if (timedOut?.aborted) this.observation.capture({source:'transport',reason:'timeout'});
            else if (cause && typeof cause === 'object' && 'code' in cause) {
              if(cause.code==='ECONNREFUSED') this.observation.capture({source:'transport',reason:'refused'});
              if(cause.code==='ECONNRESET' || cause.code==='UND_ERR_SOCKET') this.observation.capture({source:'transport',reason:'response_loss'});
            }
          } else if (error instanceof SyntaxError) this.observation.capture({source:'response',result:'malformed'});
        }
        lastError = error instanceof Error ? error : new Error(String(error));

        if (lastError.name === 'AbortError') {
          throw new ProviderTimeoutError(this.providerId, this.timeoutMs, lastError);
        }

        // Don't retry non-retryable provider errors (auth, model not found, etc.)
        if (lastError instanceof ProviderError && !lastError.retryable) {
          throw lastError;
        }

        // Don't retry on last attempt
        if (attempt === this.maxRetries) break;

        // Exponential backoff with jitter
        const delay = Math.min(1000 * Math.pow(2, attempt), 10_000) + Math.random() * 500;
        await new Promise((r) => setTimeout(r, delay));
      } finally {
        if (invoked) this.observation?.settled();
      }
    }

    // Re-throw the original ProviderError if available, preserving its type
    if (lastError instanceof ProviderError) {
      throw lastError;
    }
    throw new ProviderError(`Request failed after ${this.maxRetries + 1} attempts`, {
      providerId: this.providerId,
      retryable: false,
      cause: lastError,
    });
  }

  /**
   * Handle HTTP error responses with proper error classification
   */
  protected async handleHttpError(response: Response): Promise<never> {
    let body: any;
    try {
      body = await response.json();
    } catch {
      body = { error: { message: response.statusText } };
    }

    const message = body?.error?.message || body?.message || response.statusText;

    switch (response.status) {
      case 401:
        throw new ProviderAuthError(this.providerId, message);
      case 403:
        throw new ProviderAuthError(this.providerId, `Forbidden: ${message}`);
      case 404:
        throw new ProviderModelError(this.providerId, 'unknown', message);
      case 429: {
        const retryAfter = response.headers.get('retry-after');
        const retryAfterMs = retryAfter ? parseInt(retryAfter) * 1000 : undefined;
        throw new ProviderRateLimitError(this.providerId, message, retryAfterMs, undefined, rateLimitUsage(body?.usage));
      }
      case 400:
        if (message.includes('context_length') || message.includes('too long')) {
          throw new ProviderContextLengthError(this.providerId, message);
        }
        throw new ProviderError(message, {
          providerId: this.providerId,
          statusCode: 400,
          retryable: false,
        });
      default:
        throw new ProviderError(message, {
          providerId: this.providerId,
          statusCode: response.status,
          retryable: response.status >= 500,
        });
    }
  }

  /**
   * Non-streaming chat completion
   */
  async chatCompletion(request: ChatCompletionRequest): Promise<ChatCompletionResponse> {
    const model = request.model || this.defaultModel;
    const body: Record<string, unknown> = {
      model,
      messages: this.toRawMessages(request.messages),
      temperature: request.temperature,
      max_tokens: request.maxTokens,
      stream: false,
    };

    const rawTools = this.toRawTools(request.tools);
    if (rawTools) body.tools = rawTools;
    if (request.stop) body.stop = request.stop;

    const raw = await this.fetchWithRetry(
      `${this.baseUrl}/chat/completions`,
      body,
      request.signal
    );

    const choice = raw.choices?.[0];
    if (!choice) {
      this.observation?.capture({source:'response',result:'malformed'});
      throw new ProviderError('No choices in response', {
        providerId: this.providerId,
        retryable: true,
      });
    }

    const parsed: ChatCompletionResponse = {
      id: raw.id,
      content: choice.message?.content ?? null,
      toolCalls: this.parseToolCalls(choice.message?.tool_calls),
      finishReason: this.mapFinishReason(choice.finish_reason),
      usage: raw.usage
        ? {
            inputTokens: raw.usage.prompt_tokens,
            outputTokens: raw.usage.completion_tokens,
            totalTokens: raw.usage.total_tokens,
          }
        : { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      // An omitted usage block is *unknown*, not zero: the zeros above are
      // placeholders so the shape stays total, and durable budget accounting
      // charges the reservation instead of recording a free call.
      ...(raw.usage ? {} : { usageUnknown: true }),
      model: raw.model || model,
    };
    if (this.observation && !request.signal?.aborted) {
      const valid = choice.message?.role === 'assistant' &&
        (typeof choice.message.content === 'string' || (choice.message.content === null && !!parsed.toolCalls?.length));
      this.observation.capture({source:'response',result:valid ? 'parsed_success' : 'malformed'});
    }
    return parsed;
  }

  /**
   * Streaming chat completion
   */
  async *chatCompletionStream(request: ChatCompletionRequest): AsyncIterable<StreamChunk> {
    const model = request.model || this.defaultModel;
    const body: Record<string, unknown> = {
      model,
      messages: this.toRawMessages(request.messages),
      temperature: request.temperature,
      max_tokens: request.maxTokens,
      stream: true,
    };

    const rawTools = this.toRawTools(request.tools);
    if (rawTools) body.tools = rawTools;
    if (request.stop) body.stop = request.stop;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: this.getHeaders(),
        body: JSON.stringify(body),
        signal: request.signal
          ? AbortSignal.any([controller.signal, request.signal])
          : controller.signal,
      });

      if (!response.ok) {
        await this.handleHttpError(response);
      }

      if (!response.body) {
        throw new ProviderError('No response body for streaming', {
          providerId: this.providerId,
          retryable: true,
        });
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('data: ')) continue;
          const data = trimmed.slice(6);
          if (data === '[DONE]') {
            yield { type: 'done' };
            return;
          }

          try {
            const parsed = JSON.parse(data) as RawCompletionResponse;
            const delta = parsed.choices?.[0]?.delta;
            if (!delta) continue;

            if (delta.content) {
              yield { type: 'content', content: delta.content };
            }

            if (delta.tool_calls) {
              for (const tc of delta.tool_calls) {
                yield {
                  type: 'tool_call',
                  toolCall: {
                    index: tc.index,
                    id: tc.id,
                    name: tc.function?.name,
                    arguments: tc.function?.arguments
                      ? JSON.parse(tc.function.arguments)
                      : undefined,
                  },
                };
              }
            }

            if (parsed.choices?.[0]?.finish_reason) {
              yield {
                type: 'done',
                finishReason: this.mapFinishReason(parsed.choices[0].finish_reason),
              };
            }

            if (parsed.usage) {
              yield {
                type: 'usage',
                usage: {
                  inputTokens: parsed.usage.prompt_tokens,
                  outputTokens: parsed.usage.completion_tokens,
                  totalTokens: parsed.usage.total_tokens,
                },
              };
            }
          } catch {
            // Skip malformed SSE lines
          }
        }
      }
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      if ((error as Error).name === 'AbortError') {
        throw new ProviderTimeoutError(this.providerId, this.timeoutMs, error);
      }
      throw new ProviderError('Streaming failed', {
        providerId: this.providerId,
        retryable: true,
        cause: error,
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Test connection by sending a minimal request
   */
  async testConnection(model?: string): Promise<ConnectionTestResult> {
    const testModel = model || this.defaultModel;
    const start = Date.now();

    try {
      const result = await this.chatCompletion({
        messages: [{ role: 'user', content: 'Hi' }],
        model: testModel,
        maxTokens: 5,
      });

      return {
        success: true,
        latencyMs: Date.now() - start,
        model: result.model,
      };
    } catch (error) {
      return {
        success: false,
        latencyMs: Date.now() - start,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * List models — override in subclasses for provider-specific endpoints
   */
  async listModels(): Promise<string[]> {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10_000);

      const response = await fetch(`${this.baseUrl}/models`, {
        headers: this.getHeaders(),
        signal: controller.signal,
      });

      clearTimeout(timeout);

      if (!response.ok) return [];

      const data = (await response.json()) as { data?: { id: string }[] };
      return (data.data || []).map((m) => m.id).sort();
    } catch {
      return [];
    }
  }
}
