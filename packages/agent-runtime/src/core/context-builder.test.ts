// =============================================================================
// Context Builder Tests
// =============================================================================

import { describe, it, expect } from 'vitest';
import { ContextBuilder, estimateTokens, estimateMessagesTokens } from './context-builder.js';
import type { LLMMessage } from '../interfaces/llm-message.interface.js';

const employee = {
  name: 'Sarah',
  systemPrompt: 'You are a product researcher.',
  instructions: 'Always cite sources.',
};

const task = {
  title: 'Research POD niches',
  description: 'Find 10 niches for the US market.',
  input: { market: 'US', quantity: 10 },
};

describe('ContextBuilder', () => {
  it('includes the system prompt exactly once', () => {
    const builder = new ContextBuilder();
    const messages = builder.buildMessages({ employee, task });

    expect(messages[0]!.role).toBe('system');
    const systemContent = messages[0]!.content!;
    const occurrences = systemContent.split('You are a product researcher.').length - 1;
    expect(occurrences).toBe(1);
  });

  it('appends employee instructions into the system message', () => {
    const builder = new ContextBuilder();
    const messages = builder.buildMessages({ employee, task });
    expect(messages[0]!.content).toContain('Always cite sources.');
  });

  it('builds a user message containing title, description and input', () => {
    const builder = new ContextBuilder();
    const messages = builder.buildMessages({ employee, task });
    const userMsg = messages[1]!;

    expect(userMsg.role).toBe('user');
    expect(userMsg.content).toContain('Research POD niches');
    expect(userMsg.content).toContain('Find 10 niches');
    expect(userMsg.content).toContain('"market": "US"');
  });

  it('preserves history ordering after the task message', () => {
    const history: LLMMessage[] = [
      { role: 'assistant', content: 'First' },
      { role: 'user', content: 'Second' },
    ];
    const builder = new ContextBuilder();
    const messages = builder.buildMessages({ employee, task, history });

    expect(messages).toHaveLength(4);
    expect(messages[2]!.content).toBe('First');
    expect(messages[3]!.content).toBe('Second');
  });

  it('omits the input block when input is empty', () => {
    const builder = new ContextBuilder();
    const messages = builder.buildMessages({
      employee,
      task: { title: 'T', description: 'D', input: {} },
    });
    expect(messages[1]!.content).not.toContain('Input data');
  });

  it('caps the number of history messages', () => {
    const history: LLMMessage[] = Array.from({ length: 100 }, (_, i) => ({
      role: 'assistant' as const,
      content: `message ${i}`,
    }));
    const builder = new ContextBuilder({ contextWindow: 1_000_000, maxHistoryMessages: 10 });
    const messages = builder.buildMessages({ employee, task, history });

    // system + task + at most 10 history
    expect(messages.length).toBeLessThanOrEqual(12);
  });

  it('truncates older history to respect the context window', () => {
    const history: LLMMessage[] = Array.from({ length: 40 }, () => ({
      role: 'assistant' as const,
      content: 'x'.repeat(2_000),
    }));
    const builder = new ContextBuilder({ contextWindow: 2_000 });
    const messages = builder.buildMessages({ employee, task, history });

    expect(estimateMessagesTokens(messages)).toBeLessThan(2_000);
    // System + task message are always retained
    expect(messages[0]!.role).toBe('system');
    expect(messages[1]!.content).toContain('Research POD niches');
  });

  it('never exposes provider credentials (structure contains only role/content)', () => {
    const builder = new ContextBuilder();
    const messages = builder.buildMessages({ employee, task });
    for (const m of messages) {
      expect(Object.keys(m).every((k) => ['role', 'content', 'toolCalls', 'toolCallId', 'name'].includes(k))).toBe(true);
      expect(JSON.stringify(m)).not.toMatch(/apiKey|secret|bearer/i);
    }
  });

  it('filters tool definitions to the employee allowlist', () => {
    const builder = new ContextBuilder();
    const all = [
      { name: 'web_search', description: 'search', parameters: {} },
      { name: 'read_file', description: 'read', parameters: {} },
    ];
    expect(builder.buildToolDefinitions(all, ['web_search'])).toHaveLength(1);
    expect(builder.buildToolDefinitions(all, [])).toHaveLength(0);
  });

  it('estimates tokens monotonically', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abcd')).toBeGreaterThan(0);
    expect(estimateTokens('a'.repeat(100))).toBeGreaterThan(estimateTokens('a'.repeat(10)));
  });
});
