// =============================================================================
// Retry Policy Tests
// =============================================================================

import { describe, it, expect, vi } from 'vitest';
import {
  classifyFailure,
  computeBackoffDelay,
  withRetry,
  RetryExhaustedError,
  DEFAULT_RETRY_POLICY,
} from './retry-policy.js';

const noSleep = { sleep: async () => {} };

describe('classifyFailure', () => {
  it('treats explicit retryable flags as retryable', () => {
    expect(classifyFailure({ retryable: true })).toBe('retryable');
  });

  it('treats explicit non-retryable flags as permanent', () => {
    expect(classifyFailure({ retryable: false })).toBe('permanent');
  });

  it('never retries authorization and validation codes', () => {
    for (const code of [
      'UNAUTHORIZED',
      'FORBIDDEN',
      'VALIDATION_ERROR',
      'INVALID_STATE_TRANSITION',
      'TOOL_NOT_ALLOWED_FOR_EMPLOYEE',
      'APPROVAL_REQUIRED',
      'NON_IDEMPOTENT_RETRY_BLOCKED',
    ]) {
      expect(classifyFailure({ code })).toBe('permanent');
    }
  });

  it('retries transient infrastructure codes', () => {
    for (const code of ['ECONNRESET', 'ETIMEDOUT', 'RATE_LIMITED', 'TOOL_TIMEOUT', 'DATABASE_ERROR']) {
      expect(classifyFailure({ code })).toBe('retryable');
    }
  });

  it('classifies HTTP status codes', () => {
    expect(classifyFailure({ status: 429 })).toBe('retryable');
    expect(classifyFailure({ status: 503 })).toBe('retryable');
    expect(classifyFailure({ status: 400 })).toBe('permanent');
    expect(classifyFailure({ status: 404 })).toBe('permanent');
  });

  it('classifies provider error types', () => {
    expect(classifyFailure({ name: 'ProviderRateLimitError' })).toBe('retryable');
    expect(classifyFailure({ name: 'ProviderTimeoutError' })).toBe('retryable');
    expect(classifyFailure({ name: 'ProviderAuthError' })).toBe('permanent');
  });

  it('defaults unknown failures to permanent (no blind retries)', () => {
    expect(classifyFailure(new Error('something odd'))).toBe('permanent');
    expect(classifyFailure(undefined)).toBe('permanent');
  });
});

describe('computeBackoffDelay', () => {
  const policy = { ...DEFAULT_RETRY_POLICY, baseDelayMs: 1000, maxDelayMs: 10_000, jitterRatio: 0 };

  it('grows exponentially', () => {
    expect(computeBackoffDelay(1, policy, () => 0)).toBe(1000);
    expect(computeBackoffDelay(2, policy, () => 0)).toBe(2000);
    expect(computeBackoffDelay(3, policy, () => 0)).toBe(4000);
  });

  it('caps at maxDelayMs', () => {
    expect(computeBackoffDelay(10, policy, () => 0)).toBe(10_000);
  });

  it('adds bounded jitter', () => {
    const jittered = computeBackoffDelay(2, { ...policy, jitterRatio: 0.5 }, () => 1);
    expect(jittered).toBe(3000); // 2000 + 2000*0.5
    expect(jittered).toBeLessThanOrEqual(policy.maxDelayMs);
  });
});

describe('withRetry', () => {
  it('returns immediately on success', async () => {
    const fn = vi.fn(async () => 'ok');
    const result = await withRetry(fn, {}, noSleep);

    expect(result.value).toBe('ok');
    expect(result.attempts).toBe(1);
    expect(result.totalDelayMs).toBe(0);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('retries retryable failures up to the limit', async () => {
    let calls = 0;
    const fn = async () => {
      calls += 1;
      if (calls < 3) throw { code: 'ECONNRESET' };
      return 'recovered';
    };

    const result = await withRetry(fn, { maxAttempts: 3 }, noSleep);
    expect(result.value).toBe('recovered');
    expect(result.attempts).toBe(3);
  });

  it('throws RetryExhaustedError after the limit', async () => {
    const fn = async () => {
      throw { code: 'ETIMEDOUT' };
    };

    await expect(withRetry(fn, { maxAttempts: 2 }, noSleep)).rejects.toBeInstanceOf(
      RetryExhaustedError
    );
  });

  it('never retries permanent failures', async () => {
    const fn = vi.fn(async () => {
      throw { code: 'FORBIDDEN' };
    });

    await expect(withRetry(fn, { maxAttempts: 5 }, noSleep)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('reports each retry with its delay', async () => {
    const onRetry = vi.fn();
    let calls = 0;
    await withRetry(
      async () => {
        calls += 1;
        if (calls < 3) throw { code: 'ECONNRESET' };
        return 'ok';
      },
      { maxAttempts: 3, baseDelayMs: 100, jitterRatio: 0 },
      { ...noSleep, onRetry }
    );

    expect(onRetry).toHaveBeenCalledTimes(2);
    expect(onRetry.mock.calls[0]![0]).toMatchObject({ attempt: 1, delayMs: 100 });
    expect(onRetry.mock.calls[1]![0]).toMatchObject({ attempt: 2, delayMs: 200 });
  });

  it('rejects an invalid policy', async () => {
    await expect(withRetry(async () => 'x', { maxAttempts: 0 }, noSleep)).rejects.toThrow(
      /maxAttempts/
    );
  });
});
