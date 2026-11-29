// =============================================================================
// Agent Loop — Durable Budget Enforcement (P29-3g.1)
// =============================================================================
// These tests exercise the real AgentLoop against an in-memory port that
// implements the durable contract (exclusive lease, capacity CAS, conservative
// settlement, generation fencing). The real MongoDB adapter is covered by the
// worker integration suite.

import { describe, it, expect } from 'vitest';
import { AgentLoop, type AgentLoopConfig } from './agent-loop.js';
import { createFakeBudget } from './budget.fixture.js';
import type { IToolExecutor, ToolExecutionResult } from './tool-executor.interface.js';
import type { ILLMProvider } from '../interfaces/llm-provider.interface.js';
import type { ChatCompletionResponse } from '../interfaces/llm-response.interface.js';
import type { LLMMessage } from '../interfaces/llm-message.interface.js';
import type { RuntimeBudgetPort } from './budget.js';

const messages: LLMMessage[] = [{ role: 'user', content: 'Do the task' }];

const runtimeContext = {
  taskId: 'task-1',
  sessionId: 'session-1',
  organizationId: 'org-1',
  employeeId: 'employee-1',
  executionGeneration: 1,
};

function finalAnswer(content = 'Done!'): ChatCompletionResponse {
  return {
    id: 'r',
    content,
    toolCalls: [],
    finishReason: 'stop',
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    model: 'test-model',
  };
}

function toolCallAnswer(): ChatCompletionResponse {
  return {
    id: 'r',
    content: null,
    toolCalls: [{ id: 'call-1', name: 'test.read', arguments: { value: 'x' } }],
    finishReason: 'tool_calls',
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    model: 'test-model',
  };
}

function countingProvider(
  script: Array<() => Promise<ChatCompletionResponse>>
): ILLMProvider & { calls: number } {
  let i = 0;
  const provider = {
    providerType: 'fake',
    providerId: 'fake',
    calls: 0,
    async chatCompletion(): Promise<ChatCompletionResponse> {
      provider.calls += 1;
      const step = script[Math.min(i, script.length - 1)];
      i += 1;
      if (!step) throw new Error('provider script exhausted');
      return step();
    },
    // eslint-disable-next-line require-yield
    async *chatCompletionStream() {
      throw new Error('not used');
    },
    async testConnection() {
      return { success: true, latencyMs: 1 };
    },
    async listModels() {
      return ['test-model'];
    },
  };
  return provider;
}

function noopExecutor(): IToolExecutor {
  return {
    async execute() {
      return { success: true, content: 'ok', isError: false, durationMs: 1, status: 'ok' };
    },
    isToolAvailable: () => true,
  };
}

function buildLoop(
  overrides: Partial<AgentLoopConfig> & {
    provider: ILLMProvider;
    budget: RuntimeBudgetPort;
  }
): AgentLoop {
  return new AgentLoop({
    runtimeContext,
    model: 'test-model',
    allowedTools: ['test.read'],
    limits: { maxSteps: 5, maxToolCalls: 5, timeoutSeconds: 60 },
    executor: noopExecutor(),
    ...overrides,
  });
}

describe('AgentLoop — provider-call budget', () => {
  it('never invokes the provider beyond the durable provider-call budget', async () => {
    const { port, state } = createFakeBudget({ limits: { providerCalls: 2 } });
    // The provider always asks for a tool, so the loop would run forever.
    const provider = countingProvider([async () => toolCallAnswer()]);

    const loop = buildLoop({ provider, budget: port });
    const result = await loop.run(messages);

    expect(provider.calls).toBe(2);
    expect(result.status).toBe('limit_reached');
    expect(result.limitReached?.type).toBe('MAX_PROVIDER_CALLS_EXCEEDED');
    expect(result.budgetStop).toMatchObject({
      classification: 'exhausted',
      reason: 'MAX_PROVIDER_CALLS_EXCEEDED',
      dimension: 'providerCalls',
    });
    expect(state.consumed.providerCalls).toBe(2);
    expect(state.lease).toBeNull();
  });

  it('does not dispatch a provider call when the very first reservation is refused', async () => {
    const { port } = createFakeBudget({ limits: { providerCalls: 0, turns: 1 } });
    const provider = countingProvider([async () => finalAnswer()]);

    const result = await buildLoop({ provider, budget: port }).run(messages);

    expect(provider.calls).toBe(0);
    expect(result.status).toBe('limit_reached');
    expect(result.limitReached?.type).toBe('MAX_PROVIDER_CALLS_EXCEEDED');
  });

  it('charges durable cost at the estimated price of the actual usage', async () => {
    const { port, state } = createFakeBudget();
    const loop = buildLoop({
      provider: countingProvider([async () => finalAnswer()]),
      budget: port,
      estimateCost: () => 0.0005,
    });

    const result = await loop.run(messages);

    expect(result.status).toBe('completed');
    // 0.0005 USD estimated for the reserved turn, 0.0005 USD for the actual one.
    expect(state.consumed.costMicros).toBe(500);
    expect(state.consumed.providerCalls).toBe(1);
    expect(state.consumed.turns).toBe(1);
    expect(state.consumed.inputTokens).toBe(10);
    expect(state.consumed.outputTokens).toBe(5);
  });
});

describe('AgentLoop — durable turn accounting across attempts', () => {
  it('a new attempt cannot reset consumed turns', async () => {
    const { port } = createFakeBudget({ limits: { turns: 2, providerCalls: 5 } });

    // Attempt 1: two turns, then the in-memory maxSteps stops the loop.
    const first = buildLoop({
      provider: countingProvider([async () => toolCallAnswer()]),
      budget: port,
      limits: { maxSteps: 2, maxToolCalls: 10, timeoutSeconds: 60 },
    });
    const firstResult = await first.run(messages);

    expect(firstResult.status).toBe('limit_reached');
    expect(firstResult.limitReached?.type).toBe('maxSteps');

    // Attempt 2 is a brand-new loop with fresh in-memory counters, but the
    // durable turn budget is already consumed.
    const secondProvider = countingProvider([async () => finalAnswer()]);
    const second = buildLoop({ provider: secondProvider, budget: port });
    const secondResult = await second.run(messages);

    expect(secondProvider.calls).toBe(0);
    expect(secondResult.status).toBe('limit_reached');
    expect(secondResult.limitReached?.type).toBe('MAX_TURNS_EXCEEDED');
  });
});

describe('AgentLoop — unknown usage', () => {
  it('charges the reservation conservatively and never reports zero usage', async () => {
    const { port, state } = createFakeBudget({ limits: { providerCalls: 3 } });
    const response = finalAnswer();
    // Provider omitted usage metadata entirely.
    delete (response as { usage?: unknown }).usage;

    const result = await buildLoop({
      provider: countingProvider([async () => response]),
      budget: port,
    }).run(messages);

    expect(result.status).toBe('completed');
    expect(result.usageUnknown).toBe(true);
    expect(result.usage.totalTokens).toBe(0);
    expect(state.uncertain).toBe(true);
    expect(state.settlements[0]?.uncertain).toBe(true);
    // The reservation (not zero) was charged.
    expect(state.consumed.providerCalls).toBe(1);
    expect(state.consumed.totalTokens).toBeGreaterThan(0);
    expect(state.consumed.outputTokens).toBeGreaterThan(0);
  });

  it('treats an explicitly flagged unknown usage vector as unknown', async () => {
    const { port, state } = createFakeBudget();
    const response: ChatCompletionResponse = {
      ...finalAnswer(),
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      usageUnknown: true,
    };

    const result = await buildLoop({
      provider: countingProvider([async () => response]),
      budget: port,
    }).run(messages);

    expect(result.usageUnknown).toBe(true);
    expect(state.uncertain).toBe(true);
  });
});

describe('AgentLoop — settlement fencing', () => {
  it('reports a fence loss and commits nothing when settlement is rejected', async () => {
    const { port, state } = createFakeBudget();
    state.denySettle = 'BUDGET_NOT_CURRENT_GENERATION';

    const result = await buildLoop({
      provider: countingProvider([async () => finalAnswer()]),
      budget: port,
    }).run(messages);

    expect(result.status).toBe('failed');
    expect(result.fenceLost).toBe(true);
    expect(result.output).toBeUndefined();
    expect(state.consumed.providerCalls).toBe(0);
  });

  it('does not release a reservation when the provider call failed after dispatch', async () => {
    const { port, state } = createFakeBudget();
    const provider: ILLMProvider = {
      ...countingProvider([async () => finalAnswer()]),
    };
    provider.chatCompletion = async () => {
      throw new Error('provider exploded');
    };

    const result = await buildLoop({ provider, budget: port }).run(messages);

    expect(result.status).toBe('failed');
    // Conservative settlement: the reservation was charged, not released.
    expect(state.releaseCalls).toBe(0);
    expect(state.uncertain).toBe(true);
    expect(state.consumed.providerCalls).toBe(1);
    expect(state.lease).toBeNull();
  });

  it('rejects a lease held by another attempt', async () => {
    const { port, state } = createFakeBudget();
    state.lease = {
      leaseId: 'other-attempt',
      estimate: { providerCalls: 1 },
      expiresAt: new Date(Date.now() + 60_000),
    };

    const provider = countingProvider([async () => finalAnswer()]);
    const result = await buildLoop({ provider, budget: port }).run(messages);

    expect(provider.calls).toBe(0);
    expect(result.status).toBe('failed');
    expect(result.budgetStop).toMatchObject({
      classification: 'unavailable',
      reason: 'BUDGET_LEASE_HELD',
    });
  });
});

describe('AgentLoop — tool budget refusal', () => {
  it('stops the loop before another provider call when a tool is budget-blocked', async () => {
    const { port } = createFakeBudget({ limits: { providerCalls: 10 } });
    const provider = countingProvider([async () => toolCallAnswer(), async () => finalAnswer()]);
    const executor: IToolExecutor = {
      async execute(): Promise<ToolExecutionResult> {
        return {
          success: false,
          isError: true,
          status: 'budget_exhausted',
          errorCode: 'MAX_TOOL_CALLS_EXCEEDED',
          content: '{"code":"MAX_TOOL_CALLS_EXCEEDED"}',
          durationMs: 1,
        };
      },
      isToolAvailable: () => true,
    };

    const result = await buildLoop({ provider, budget: port, executor }).run(messages);

    expect(provider.calls).toBe(1);
    expect(result.status).toBe('limit_reached');
    expect(result.limitReached?.type).toBe('MAX_TOOL_CALLS_EXCEEDED');
  });
});

describe('AgentLoop — observability isolation', () => {
  it('keeps budget accounting correct when the event pipeline throws', async () => {
    const { port, state } = createFakeBudget();
    const emitter = {
      // eslint-disable-next-line @typescript-eslint/no-empty-function
      on() {},
      emit() {
        throw new Error('metrics pipeline down');
      },
      createContext() {
        return {
          emit() {
            throw new Error('metrics pipeline down');
          },
        };
      },
    };

    const result = await buildLoop({
      provider: countingProvider([async () => finalAnswer()]),
      budget: port,
      events: { emitter: emitter as never, context: emitter.createContext() as never },
    }).run(messages);

    expect(result.status).toBe('completed');
    expect(state.consumed.providerCalls).toBe(1);
    expect(state.consumed.turns).toBe(1);
    expect(state.lease).toBeNull();
  });
});
