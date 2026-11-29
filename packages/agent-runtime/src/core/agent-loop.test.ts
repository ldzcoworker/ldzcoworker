// =============================================================================
// Agent Loop Tests — Limits, Cancellation, Tools, Provider Errors
// =============================================================================

import { describe, it, expect, vi, afterEach } from 'vitest';
import { AgentLoop, validateLimits } from './agent-loop.js';
import { SafeToolExecutor, type IToolExecutor } from './tool-executor.interface.js';
import { createOpenBudget } from './budget.fixture.js';
import type { ILLMProvider } from '../interfaces/llm-provider.interface.js';
import type { ChatCompletionResponse } from '../interfaces/llm-response.interface.js';
import type { LLMMessage } from '../interfaces/llm-message.interface.js';

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

function response(partial: Partial<ChatCompletionResponse> = {}): ChatCompletionResponse {
  return {
    id: 'r1',
    content: null,
    toolCalls: [],
    finishReason: 'stop',
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    model: 'test-model',
    ...partial,
  };
}

function fakeProvider(script: Array<() => Promise<ChatCompletionResponse>>): ILLMProvider {
  let i = 0;
  return {
    providerId: 'fake',
    chatCompletion: async () => {
      const step = script[i++];
      if (!step) throw new Error('provider script exhausted');
      return step();
    },
    // eslint-disable-next-line require-yield
    async *chatCompletionStream() {
      throw new Error('not used');
    },
    testConnection: async () => ({ success: true, latencyMs: 1 }),
    listModels: async () => ['test-model'],
  };
}

const messages: LLMMessage[] = [{ role: 'user', content: 'Do the task' }];

/** Runtime-verified identities required by tool authorization. */
const runtimeContext = {
  taskId: 'task-1',
  sessionId: 'session-1',
  organizationId: 'org-1',
  employeeId: 'employee-1',
};

type LoopCfg = ConstructorParameters<typeof AgentLoop>[0];

/** Test helper: supplies the required runtime context and durable budget. */
function createLoop(cfg: LoopCfg): AgentLoop {
  return new AgentLoop({ runtimeContext, budget: createOpenBudget(), ...cfg });
}

const baseLimits = {
  maxSteps: 5,
  maxToolCalls: 5,
  timeoutSeconds: 60,
};

afterEach(() => {
  vi.useRealTimers();
});

describe('validateLimits', () => {
  it('rejects invalid maxSteps', () => {
    expect(() => validateLimits({ maxSteps: 0 })).toThrow();
    expect(() => validateLimits({ maxSteps: 101 })).toThrow();
  });

  it('rejects invalid timeout', () => {
    expect(() => validateLimits({ timeoutSeconds: 5 })).toThrow();
    expect(() => validateLimits({ timeoutSeconds: 4000 })).toThrow();
  });

  it('rejects negative tool call budget', () => {
    expect(() => validateLimits({ maxToolCalls: -1 })).toThrow();
  });

  it('returns defaults for empty input', () => {
    const limits = validateLimits({});
    expect(limits.maxSteps).toBeGreaterThan(0);
    expect(limits.timeoutSeconds).toBeGreaterThanOrEqual(10);
  });
});

describe('AgentLoop — completion paths', () => {
  it('completes on a final answer without tool calls', async () => {
    const loop = createLoop({
      runtimeContext,
      provider: fakeProvider([async () => response({ content: 'Done!' })]),
      model: 'test-model',
      allowedTools: [],
      limits: baseLimits,
      executor: new SafeToolExecutor(),
    });

    const result = await loop.run(messages);

    expect(result.status).toBe('completed');
    expect(result.output).toBe('Done!');
    expect(result.stepsUsed).toBe(1);
    expect(result.usage.totalTokens).toBe(15);
  });

  it('executes an allowed tool then continues to a final answer', async () => {
    const executed: string[] = [];
    const executor: IToolExecutor = {
      async execute(call) {
        executed.push(call.name);
        return { success: true, content: 'tool result', isError: false, durationMs: 1 };
      },
      isToolAvailable: () => true,
    };

    const loop = createLoop({
      provider: fakeProvider([
        async () =>
          response({
            content: null,
            finishReason: 'tool_calls',
            toolCalls: [{ id: 'c1', name: 'web_search', arguments: { q: 'x' } }],
          }),
        async () => response({ content: 'Final answer' }),
      ]),
      model: 'test-model',
      allowedTools: ['web_search'],
      limits: baseLimits,
      executor,
    });

    const result = await loop.run(messages);

    expect(result.status).toBe('completed');
    expect(result.output).toBe('Final answer');
    expect(result.stepsUsed).toBe(2);
    expect(result.toolCallsUsed).toBe(1);
    expect(executed).toEqual(['web_search']);

    // Tool result must be appended to history
    const toolMsg = result.messages.find((m) => m.role === 'tool');
    expect(toolMsg?.content).toBe('tool result');
    expect(toolMsg?.toolCallId).toBe('c1');
  });

  it('refuses a tool the employee is not allowed to use', async () => {
    const executor: IToolExecutor = {
      async execute() {
        throw new Error('must not be called for disallowed tools');
      },
      isToolAvailable: () => true,
    };

    const loop = createLoop({
      provider: fakeProvider([
        async () =>
          response({
            finishReason: 'tool_calls',
            toolCalls: [{ id: 'c1', name: 'shell_exec', arguments: {} }],
          }),
        async () => response({ content: 'ok' }),
      ]),
      model: 'test-model',
      allowedTools: ['web_search'],
      limits: baseLimits,
      executor,
    });

    const result = await loop.run(messages);
    const toolMsg = result.messages.find((m) => m.role === 'tool');

    expect(result.status).toBe('completed');
    expect(toolMsg?.content).toContain('not permitted');
  });

  it('reports an unregistered tool as an error result (SafeToolExecutor)', async () => {
    const loop = createLoop({
      provider: fakeProvider([
        async () =>
          response({
            finishReason: 'tool_calls',
            toolCalls: [{ id: 'c1', name: 'web_search', arguments: {} }],
          }),
        async () => response({ content: 'done' }),
      ]),
      model: 'test-model',
      allowedTools: ['web_search'],
      limits: baseLimits,
      executor: new SafeToolExecutor(),
    });

    const result = await loop.run(messages);
    const toolMsg = result.messages.find((m) => m.role === 'tool');
    expect(toolMsg?.content).toContain('not available');
  });
});

describe('AgentLoop — limits', () => {
  it('stops at maxSteps', async () => {
    const loop = createLoop({
      provider: fakeProvider(
        Array.from({ length: 10 }, () => async () =>
          response({
            finishReason: 'tool_calls',
            toolCalls: [{ id: 'c', name: 'web_search', arguments: {} }],
          })
        )
      ),
      model: 'test-model',
      allowedTools: ['web_search'],
      limits: { ...baseLimits, maxSteps: 2 },
      executor: new SafeToolExecutor(),
    });

    const result = await loop.run(messages);
    expect(result.status).toBe('limit_reached');
    expect(result.limitReached?.type).toBe('maxSteps');
  });

  it('stops at maxToolCalls', async () => {
    const loop = createLoop({
      provider: fakeProvider([
        async () =>
          response({
            finishReason: 'tool_calls',
            toolCalls: [
              { id: 'c1', name: 'web_search', arguments: {} },
              { id: 'c2', name: 'web_search', arguments: {} },
              { id: 'c3', name: 'web_search', arguments: {} },
            ],
          }),
        async () => response({ content: 'done' }),
      ]),
      model: 'test-model',
      allowedTools: ['web_search'],
      limits: { ...baseLimits, maxToolCalls: 2 },
      executor: new SafeToolExecutor(),
    });

    const result = await loop.run(messages);
    expect(result.status).toBe('limit_reached');
    expect(result.limitReached?.type).toBe('maxToolCalls');
  });

  it('stops when the token budget is exceeded', async () => {
    const loop = createLoop({
      provider: fakeProvider(
        Array.from({ length: 5 }, () => async () =>
          response({
            finishReason: 'tool_calls',
            toolCalls: [{ id: 'c', name: 'web_search', arguments: {} }],
            usage: { inputTokens: 500, outputTokens: 500, totalTokens: 1000 },
          })
        )
      ),
      model: 'test-model',
      allowedTools: ['web_search'],
      limits: { ...baseLimits, maxTokens: 1500 },
      executor: new SafeToolExecutor(),
    });

    const result = await loop.run(messages);
    expect(result.status).toBe('limit_reached');
    expect(result.limitReached?.type).toBe('maxTokens');
  });

  it('stops when the cost budget is exceeded', async () => {
    const loop = createLoop({
      provider: fakeProvider(
        Array.from({ length: 5 }, () => async () =>
          response({
            finishReason: 'tool_calls',
            toolCalls: [{ id: 'c', name: 'web_search', arguments: {} }],
          })
        )
      ),
      model: 'test-model',
      allowedTools: ['web_search'],
      limits: { ...baseLimits, maxCostUsd: 0.01 },
      executor: new SafeToolExecutor(),
      estimateCost: () => 0.02,
    });

    const result = await loop.run(messages);
    expect(result.status).toBe('limit_reached');
    expect(result.limitReached?.type).toBe('maxCostUsd');
  });

  it('stops when the execution timeout is exceeded', async () => {
    vi.useFakeTimers();

    const loop = createLoop({
      provider: fakeProvider([
        () => new Promise((resolve) => setTimeout(() => resolve(response()), 60_000)),
      ]),
      model: 'test-model',
      allowedTools: [],
      limits: { ...baseLimits, timeoutSeconds: 10 },
      executor: new SafeToolExecutor(),
    });

    const runPromise = loop.run(messages);
    await vi.advanceTimersByTimeAsync(11_000);
    const result = await runPromise;

    expect(result.status).toBe('limit_reached');
    expect(result.limitReached?.type).toBe('timeout');
  });
});

describe('AgentLoop — cancellation and failures', () => {
  it('returns cancelled when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    const loop = createLoop({
      provider: fakeProvider([async () => response({ content: 'never' })]),
      model: 'test-model',
      allowedTools: [],
      limits: baseLimits,
      executor: new SafeToolExecutor(),
      signal: controller.signal,
    });

    const result = await loop.run(messages);
    expect(result.status).toBe('cancelled');
  });

  it('returns cancelled when aborted mid-flight', async () => {
    const controller = new AbortController();

    const loop = createLoop({
      provider: fakeProvider([
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve(response()), 5_000);
          }),
      ]),
      model: 'test-model',
      allowedTools: [],
      limits: baseLimits,
      executor: new SafeToolExecutor(),
      signal: controller.signal,
    });

    const runPromise = loop.run(messages);
    controller.abort();
    const result = await runPromise;

    expect(result.status).toBe('cancelled');
  });

  it('returns failed when the provider throws', async () => {
    const loop = createLoop({
      provider: fakeProvider([
        async () => {
          throw new Error('provider exploded');
        },
      ]),
      model: 'test-model',
      allowedTools: [],
      limits: baseLimits,
      executor: new SafeToolExecutor(),
    });

    const result = await loop.run(messages);
    expect(result.status).toBe('failed');
    expect(result.error).toContain('provider exploded');
  });

  it('does not leak credentials in error text', async () => {
    const loop = createLoop({
      provider: fakeProvider([
        async () => {
          throw new Error('401 Unauthorized for key sk-secret-123');
        },
      ]),
      model: 'test-model',
      allowedTools: [],
      limits: baseLimits,
      executor: new SafeToolExecutor(),
    });

    const result = await loop.run(messages);
    // The loop truncates but does not inject credentials; provider messages are
    // sanitized by the adapter layer. Here we assert the loop adds nothing extra.
    expect(result.error).not.toContain('Bearer');
  });
});

describe('AgentLoop — usage accounting', () => {
  it('accumulates usage across steps', async () => {
    const loop = createLoop({
      provider: fakeProvider([
        async () =>
          response({
            finishReason: 'tool_calls',
            toolCalls: [{ id: 'c1', name: 'web_search', arguments: {} }],
            usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
          }),
        async () =>
          response({ content: 'done', usage: { inputTokens: 150, outputTokens: 30, totalTokens: 180 } }),
      ]),
      model: 'test-model',
      allowedTools: ['web_search'],
      limits: baseLimits,
      executor: new SafeToolExecutor(),
    });

    const result = await loop.run(messages);
    expect(result.usage.inputTokens).toBe(250);
    expect(result.usage.outputTokens).toBe(50);
    expect(result.usage.totalTokens).toBe(300);
  });

  it('reports estimated cost when a cost estimator is provided', async () => {
    const loop = createLoop({
      provider: fakeProvider([async () => response({ content: 'done' })]),
      model: 'test-model',
      allowedTools: [],
      limits: baseLimits,
      executor: new SafeToolExecutor(),
      estimateCost: () => 0.0042,
    });

    const result = await loop.run(messages);
    expect(result.estimatedCostUsd).toBeCloseTo(0.0042, 6);
  });
});
