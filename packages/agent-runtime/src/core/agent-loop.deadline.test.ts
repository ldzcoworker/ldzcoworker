// =============================================================================
// Agent Loop — Durable deadline, cancellation & retry integration (P29-3g.4)
// =============================================================================
// Deterministic: no sleeps beyond the retry policy's injected-free defaults
// (backoff is configured to 1ms in tests), no wall-clock races.

import { describe, it, expect, vi } from 'vitest';
import { AgentLoop, type AgentLoopConfig } from './agent-loop.js';
import { createFakeBudget } from './budget.fixture.js';
import { ProviderAuthError, ProviderRateLimitError } from '../errors/provider.errors.js';
import { BaseHttpAdapter } from '../adapters/base-http.adapter.js';
import type { ILLMProvider, LLMProviderConfig } from '../interfaces/llm-provider.interface.js';
import type { ChatCompletionRequest } from '../interfaces/llm-message.interface.js';
import type { ChatCompletionResponse } from '../interfaces/llm-response.interface.js';
import type { IToolExecutor } from './tool-executor.interface.js';
import type { LLMMessage } from '../interfaces/llm-message.interface.js';

const messages: LLMMessage[] = [{ role: 'user', content: 'Do the task' }];

const runtimeContext = {
  taskId: 'task-1',
  sessionId: 'session-1',
  organizationId: 'org-1',
  employeeId: 'employee-1',
  executionGeneration: 1,
};

function finalAnswer(content = 'Done'): ChatCompletionResponse {
  return {
    id: 'r',
    content,
    toolCalls: [],
    finishReason: 'stop',
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    model: 'test-model',
  };
}

const okExecutor: IToolExecutor = {
  async execute() {
    return { success: true, content: 'ok', isError: false, durationMs: 1, status: 'ok' };
  },
  isToolAvailable: () => true,
};

interface FakeProvider extends ILLMProvider {
  calls: number;
  signals: Array<AbortSignal | undefined>;
}

/**
 * Provider fake whose behaviour is fully scripted per attempt.
 * `hangUntilAborted` waits until the request signal aborts, which is how a
 * cancelled/deadline-aborted dispatch behaves.
 */
function scriptedProvider(
  handler: (attempt: number, request: ChatCompletionRequest) => Promise<ChatCompletionResponse>,
  options: { hangUntilAborted?: boolean } = {}
): FakeProvider {
  const provider: FakeProvider = {
    providerId: 'fake',
    calls: 0,
    signals: [],
    async chatCompletion(request: ChatCompletionRequest) {
      provider.calls += 1;
      provider.signals.push(request.signal);
      const attempt = provider.calls;
      if (options.hangUntilAborted) {
        await new Promise<void>((resolve) => {
          if (request.signal?.aborted) return resolve();
          request.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        throw new DOMException('The operation was aborted.', 'AbortError');
      }
      return handler(attempt, request);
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

function buildLoop(
  overrides: Partial<AgentLoopConfig> & {
    provider: ILLMProvider;
    budget: ReturnType<typeof createFakeBudget>['port'];
  }
): AgentLoop {
  return new AgentLoop({
    runtimeContext,
    model: 'test-model',
    allowedTools: [],
    limits: { maxSteps: 5, maxToolCalls: 5, timeoutSeconds: 60 },
    executor: okExecutor,
    providerRetry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 },
    ...overrides,
  });
}

describe('AgentLoop — durable absolute deadline', () => {
  it('refuses to dispatch when the deadline already elapsed', async () => {
    const { port } = createFakeBudget();
    const provider = scriptedProvider(async () => finalAnswer());

    const result = await buildLoop({ provider, budget: port, deadlineAt: Date.now() - 1 }).run(
      messages
    );

    expect(provider.calls).toBe(0);
    expect(result.status).toBe('limit_reached');
    expect(result.error).toContain('EXECUTION_DEADLINE_EXCEEDED');
    expect(result.limitReached?.type).toBe('EXECUTION_DEADLINE_EXCEEDED');
  });

  it('stops a provider call that outlives the deadline and charges conservatively', async () => {
    const { port, state } = createFakeBudget();
    const provider = scriptedProvider(async () => finalAnswer(), { hangUntilAborted: true });

    const started = Date.now();
    const result = await buildLoop({
      provider,
      budget: port,
      deadlineAt: started + 40,
    }).run(messages);

    expect(provider.calls).toBe(1);
    // The transport signal was aborted (propagation to the adapter).
    expect(provider.signals[0]?.aborted).toBe(true);
    expect(result.status).toBe('limit_reached');
    expect(result.limitReached?.type).toBe('EXECUTION_DEADLINE_EXCEEDED');
    // Abort ≠ free: the reservation is charged and the budget is uncertain.
    expect(state.uncertain).toBe(true);
    expect(state.consumed.providerCalls).toBe(1);
  });
});

describe('AgentLoop — cancellation propagation', () => {
  it('starts no provider call when cancelled before dispatch', async () => {
    const { port } = createFakeBudget();
    const provider = scriptedProvider(async () => finalAnswer());
    const controller = new AbortController();
    controller.abort('USER_REQUESTED');

    const result = await buildLoop({
      provider,
      budget: port,
      signal: controller.signal,
    }).run(messages);

    expect(provider.calls).toBe(0);
    expect(result.status).toBe('cancelled');
    expect(result.cancelReason).toBe('USER_REQUESTED');
  });

  it('aborts the in-flight provider request and preserves uncertainty', async () => {
    const { port, state } = createFakeBudget();
    const provider = scriptedProvider(async () => finalAnswer(), { hangUntilAborted: true });
    const controller = new AbortController();

    const run = buildLoop({ provider, budget: port, signal: controller.signal }).run(messages);
    // Let the loop dispatch, then cancel.
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort('USER_REQUESTED');

    const result = await run;
    expect(provider.calls).toBe(1);
    expect(provider.signals[0]?.aborted).toBe(true);
    expect(result.status).toBe('cancelled');
    expect(result.cancelReason).toBe('USER_REQUESTED');
    expect(state.consumed.providerCalls).toBe(1);
    expect(state.uncertain).toBe(true);
  });

  it('distinguishes a shutdown from a user cancellation', async () => {
    const { port } = createFakeBudget();
    const provider = scriptedProvider(async () => finalAnswer(), { hangUntilAborted: true });
    const controller = new AbortController();

    const run = buildLoop({ provider, budget: port, signal: controller.signal }).run(messages);
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort('WORKER_SHUTDOWN');

    const result = await run;
    expect(result.status).toBe('cancelled');
    expect(result.cancelReason).toBe('WORKER_SHUTDOWN');
  });
});

describe('AgentLoop — retry integration', () => {
  it('retries a rate-limited attempt and accounts for every physical dispatch', async () => {
    const { port, state } = createFakeBudget({ limits: { providerCalls: 10 } });
    const provider = scriptedProvider(async (attempt) => {
      if (attempt === 1) throw new ProviderRateLimitError('fake', 'slow down', 1);
      return finalAnswer();
    });

    const result = await buildLoop({ provider, budget: port }).run(messages);

    expect(provider.calls).toBe(2);
    expect(result.status).toBe('completed');
    expect(result.providerAttempts).toBe(2);
    // Each physical attempt reserved and settled its own provider call.
    expect(state.consumed.providerCalls).toBe(2);
    expect(state.reserveCalls).toBe(2);
    expect(state.settleCalls).toBe(2);
  });

  it('does not retry a permanent provider failure', async () => {
    const { port } = createFakeBudget();
    const provider = scriptedProvider(async () => {
      throw new ProviderAuthError('fake', 'invalid key');
    });

    const result = await buildLoop({ provider, budget: port }).run(messages);

    expect(provider.calls).toBe(1);
    expect(result.status).toBe('failed');
  });

  it('does not retry an unclassified failure (uncertain)', async () => {
    const { port } = createFakeBudget();
    const provider = scriptedProvider(async () => {
      throw new Error('something odd happened');
    });

    const result = await buildLoop({ provider, budget: port }).run(messages);

    expect(provider.calls).toBe(1);
    expect(result.status).toBe('failed');
  });

  it('stops retrying when the budget cannot fund another physical attempt', async () => {
    const { port, state } = createFakeBudget({ limits: { providerCalls: 1 } });
    const provider = scriptedProvider(async () => {
      throw new ProviderRateLimitError('fake', 'slow down', 1);
    });

    const result = await buildLoop({ provider, budget: port }).run(messages);

    // One attempt consumed the only permitted call; the retry is refused.
    expect(provider.calls).toBe(1);
    expect(result.status).toBe('limit_reached');
    expect(result.limitReached?.type).toBe('MAX_PROVIDER_CALLS_EXCEEDED');
    expect(state.consumed.providerCalls).toBe(1);
  });

  it('never sleeps past the deadline for Retry-After', async () => {
    const { port } = createFakeBudget({ limits: { providerCalls: 10 } });
    const provider = scriptedProvider(async () => {
      throw new ProviderRateLimitError('fake', 'slow down', 60_000);
    });

    const started = Date.now();
    const result = await buildLoop({
      provider,
      budget: port,
      deadlineAt: started + 50,
    }).run(messages);

    expect(provider.calls).toBe(1);
    expect(result.status).toBe('limit_reached');
    expect(result.limitReached?.type).toBe('EXECUTION_DEADLINE_EXCEEDED');
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('reports retry exhaustion after the configured attempt limit', async () => {
    const { port, state } = createFakeBudget({ limits: { providerCalls: 10 } });
    const provider = scriptedProvider(async () => {
      throw new ProviderRateLimitError('fake', 'slow down', 1);
    });

    const result = await buildLoop({ provider, budget: port }).run(messages);

    expect(provider.calls).toBe(2);
    expect(result.status).toBe('failed');
    expect(result.error).toContain('Retry exhausted');
    expect(state.consumed.providerCalls).toBe(2);
  });

  it('does not retry after a rejected settlement (fence loss)', async () => {
    const { port, state } = createFakeBudget({ limits: { providerCalls: 10 } });
    state.denySettle = 'BUDGET_NOT_CURRENT_GENERATION';
    const provider = scriptedProvider(async () => {
      throw new ProviderRateLimitError('fake', 'slow down', 1);
    });

    const result = await buildLoop({ provider, budget: port }).run(messages);

    expect(provider.calls).toBe(1);
    expect(result.fenceLost).toBe(true);
  });
});

describe('AgentLoop — adapter internal retries', () => {
  it('issues exactly one physical request when the runtime owns retries (maxRetries: 0)', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
        status: 429,
        headers: { 'retry-after': '0' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    class TestAdapter extends BaseHttpAdapter {
      readonly providerId = 'test';
      constructor(config: LLMProviderConfig) {
        super(config, 'https://provider.invalid', 'test-model');
      }
    }

    const adapter = new TestAdapter({ apiKey: 'k', maxRetries: 0 });
    await expect(
      adapter.chatCompletion({ messages, model: 'test-model' })
    ).rejects.toBeTruthy();

    // One physical dispatch: the runtime's reservation covers exactly one call.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });
});
