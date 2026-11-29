// =============================================================================
// Base HTTP Adapter Tests — Mocked HTTP
// =============================================================================

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DeepSeekAdapter } from './deepseek.adapter.js';
import type { ChatCompletionRequest } from '../interfaces/llm-message.interface.js';
import {
  ProviderAuthError,
  ProviderRateLimitError,
  ProviderTimeoutError,
} from '../errors/provider.errors.js';

// Mock global fetch
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

describe('BaseHttpAdapter via DeepSeekAdapter', () => {
  let adapter: DeepSeekAdapter;

  beforeEach(() => {
    adapter = new DeepSeekAdapter({
      apiKey: 'test-key',
      timeoutMs: 5000,
      maxRetries: 0, // No retries in tests
    });
    mockFetch.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const basicRequest: ChatCompletionRequest = {
    messages: [{ role: 'user', content: 'Hello' }],
    model: 'deepseek-chat',
  };

  describe('chatCompletion', () => {
    it('should return normalized response from valid API response', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'chatcmpl-123',
          model: 'deepseek-chat',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'Hi there!' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      });

      const result = await adapter.chatCompletion(basicRequest);

      expect(result.id).toBe('chatcmpl-123');
      expect(result.content).toBe('Hi there!');
      expect(result.finishReason).toBe('stop');
      expect(result.usage.inputTokens).toBe(10);
      expect(result.usage.outputTokens).toBe(5);
      expect(result.toolCalls).toEqual([]);
    });

    it('should parse tool calls correctly', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'chatcmpl-456',
          model: 'deepseek-chat',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: {
                      name: 'web_search',
                      arguments: JSON.stringify({ query: 'test' }),
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        }),
      });

      const result = await adapter.chatCompletion({
        ...basicRequest,
        tools: [
          {
            name: 'web_search',
            description: 'Search the web',
            parameters: { type: 'object', properties: { query: { type: 'string' } } },
          },
        ],
      });

      expect(result.finishReason).toBe('tool_calls');
      expect(result.toolCalls).toHaveLength(1);
      expect(result.toolCalls[0]).toEqual({
        id: 'call_1',
        name: 'web_search',
        arguments: { query: 'test' },
      });
    });

    it('should throw ProviderAuthError on 401', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ error: { message: 'Invalid API key' } }),
      });

      await expect(adapter.chatCompletion(basicRequest)).rejects.toThrow(ProviderAuthError);
    });

    it('should throw ProviderRateLimitError on 429', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: { get: (name: string) => name === 'retry-after' ? '30' : null },
        json: async () => ({ error: { message: 'Rate limited' } }),
      });

      await expect(adapter.chatCompletion(basicRequest)).rejects.toThrow(ProviderRateLimitError);
    });

    it('should send correct request body', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'x',
          model: 'deepseek-chat',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      });

      await adapter.chatCompletion({
        messages: [
          { role: 'system', content: 'You are helpful' },
          { role: 'user', content: 'Hi' },
        ],
        model: 'deepseek-chat',
        temperature: 0.5,
        maxTokens: 100,
      });

      const callBody = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(callBody.model).toBe('deepseek-chat');
      expect(callBody.temperature).toBe(0.5);
      expect(callBody.max_tokens).toBe(100);
      expect(callBody.stream).toBe(false);
      expect(callBody.messages).toHaveLength(2);
    });

    it('should include Authorization header', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'x',
          model: 'm',
          choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        }),
      });

      await adapter.chatCompletion(basicRequest);

      const headers = mockFetch.mock.calls[0][1].headers;
      expect(headers.Authorization).toBe('Bearer test-key');
    });
  });

  describe('testConnection', () => {
    it('should return success on valid connection', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'x',
          model: 'deepseek-chat',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Hi' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      });

      const result = await adapter.testConnection();
      expect(result.success).toBe(true);
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
      expect(result.model).toBe('deepseek-chat');
    });

    it('should return failure on auth error', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ error: { message: 'Unauthorized' } }),
      });

      const result = await adapter.testConnection();
      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });
  });

  describe('provider identity', () => {
    it('should have correct providerId', () => {
      expect(adapter.providerId).toBe('deepseek');
    });
  });
});
