// =============================================================================
// P29-3 — Retry taxonomy and deadline-aware retry tests
// =============================================================================

import { describe, it, expect } from 'vitest';
import {
  classifyRetryDecision,
  withRetryDeadline,
  RetryDeadlineError,
  RetryExhaustedError,
} from './retry-policy.js';

describe('retry taxonomy', () => {
  it('classifies rate limits with Retry-After', () => {
    expect(classifyRetryDecision({ status: 429, retryAfterMs: 3000 })).toEqual({
      decision: 'rate_limited',
      retryAfterMs: 3000,
    });
  });

  it('retries provider timeouts and 5xx', () => {
    expect(classifyRetryDecision({ name: 'ProviderTimeoutError' }).decision).toBe('retry');
    expect(classifyRetryDecision({ status: 503 }).decision).toBe('retry');
  });

  it('never retries authentication or permanent 4xx failures', () => {
    expect(classifyRetryDecision({ name: 'ProviderAuthError' }).decision).toBe('permanent');
    expect(classifyRetryDecision({ status: 400 }).decision).toBe('permanent');
  });

  it('stops on fencing, budget, approval and cancellation', () => {
    expect(classifyRetryDecision({ code: 'EXECUTION_FENCE_LOST' }).decision).toBe('ownership_lost');
    expect(classifyRetryDecision({ code: 'TOKEN_BUDGET_EXCEEDED' }).decision).toBe('budget_exhausted');
    expect(classifyRetryDecision({ limitType: 'maxSteps' }).decision).toBe('budget_exhausted');
    expect(classifyRetryDecision({ code: 'APPROVAL_REQUIRED' }).decision).toBe('approval_required');
    expect(classifyRetryDecision({ name: 'AbortError' }).decision).toBe('cancelled');
  });

  it('treats uncertain outcomes and unknown errors as non-retryable', () => {
    expect(classifyRetryDecision({ code: 'TOOL_OUTCOME_UNCERTAIN' }).decision).toBe('uncertain');
    expect(classifyRetryDecision(new Error('socket closed abruptly')).decision).toBe('uncertain');
  });
});

describe('withRetryDeadline', () => {
  it('retries transient failures within the deadline', async () => {
    let calls = 0;
    const result = await withRetryDeadline(
      async () => {
        calls += 1;
        if (calls < 3) throw { status: 503 };
        return 'ok';
      },
      { policy: { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 2 }, sleep: async () => undefined }
    );
    expect(result.value).toBe('ok');
    expect(result.attempts).toBe(3);
  });

  it('does not sleep past the absolute deadline', async () => {
    let now = 0;
    await expect(
      withRetryDeadline(async () => Promise.reject({ status: 503 }), {
        deadlineAt: 1000,
        now: () => now,
        policy: { maxAttempts: 5, baseDelayMs: 800, maxDelayMs: 800, jitterRatio: 0 },
        sleep: async (ms) => {
          now += ms;
        },
      })
    ).rejects.toBeInstanceOf(RetryDeadlineError);
  });

  it('honours Retry-After instead of exponential backoff', async () => {
    const waits: number[] = [];
    let calls = 0;
    const result = await withRetryDeadline(
      async () => {
        calls += 1;
        if (calls === 1) throw { status: 429, retryAfterMs: 250 };
        return 'ok';
      },
      {
        sleep: async (ms) => {
          waits.push(ms);
        },
      }
    );
    expect(result.value).toBe('ok');
    expect(waits).toEqual([250]);
  });

  it('does not retry uncertain or permanent failures', async () => {
    let calls = 0;
    const uncertain = { code: 'TOOL_OUTCOME_UNCERTAIN' };
    await expect(
      withRetryDeadline(async () => {
        calls += 1;
        throw uncertain;
      })
    ).rejects.toBe(uncertain);
    expect(calls).toBe(1);

    calls = 0;
    await expect(
      withRetryDeadline(async () => {
        calls += 1;
        throw { status: 401 };
      })
    ).rejects.toMatchObject({ status: 401 });
    expect(calls).toBe(1);
  });

  it('throws RetryExhaustedError after the attempt bound', async () => {
    await expect(
      withRetryDeadline(async () => Promise.reject({ status: 500 }), {
        policy: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 },
        sleep: async () => undefined,
      })
    ).rejects.toBeInstanceOf(RetryExhaustedError);
  });
});
