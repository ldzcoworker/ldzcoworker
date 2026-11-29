import { describe, it, expect } from 'vitest';
import { AgentLoop } from './agent-loop.js';
import { ExecutionFenceLostError } from './errors.js';
import type { ILLMProvider } from '../interfaces/llm-provider.interface.js';
import { createFakeBudget } from './budget.fixture.js';

const usage = { promptTokens: 10, completionTokens: 5, totalTokens: 15 } as never;

function providerStub(calls: { count: number }): ILLMProvider {
  return {
    providerId: 'fake',
    async chatCompletion() {
      calls.count += 1;
      return {
        id: 'c1',
        model: 'm',
        choices: [
          { index: 0, message: { role: 'assistant', content: 'done' }, finishReason: 'stop' },
        ],
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      } as never;
    },
    // eslint-disable-next-line require-yield
    async *chatCompletionStream() {
      throw new Error('not used');
    },
    testConnection: async () => ({ success: true, latencyMs: 1 }),
    listModels: async () => ['m'],
  } as unknown as ILLMProvider;
}

function buildLoop(options: { ownership: () => Promise<boolean>; calls: { count: number } }) {
  return new AgentLoop({
    provider: providerStub(options.calls),
    model: 'm',
    temperature: 0.2,
    maxOutputTokens: 256,
    tools: [],
    allowedTools: [],
    limits: { maxSteps: 2, maxCostUsd: 1, maxDurationMs: 60_000 },
    budget: createFakeBudget(),
    verifyOwnership: options.ownership,
    messages: [],
  } as never);
}

describe('AgentLoop — pre-dispatch ownership probe (P29-5.2B.2)', () => {
  it('fails closed without dispatching when ownership has been lost', async () => {
    const calls = { count: 0 };
    let probes = 0;
    const loop = buildLoop({
      ownership: async () => {
        probes += 1;
        return false;
      },
      calls,
    });

    const result = await loop.run([]);

    // The loop converts fence loss into a failed outcome (no throw escapes).
    expect(result.status).toBe('failed');
    // The probe ran before any dispatch and the provider was never called.
    expect(probes).toBeGreaterThanOrEqual(1);
    expect(calls.count).toBe(0);
  });
});