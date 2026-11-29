// =============================================================================
// Distributed rate limiter — unit tests (P29-1b)
// =============================================================================

import { describe, it, expect } from 'vitest';
import {
  buildRateLimitKey,
  consumeRateLimit,
  hashRateLimitIdentity,
  type RateLimitPolicy,
} from './rate-limit.js';

const policy: RateLimitPolicy = {
  name: 'auth-login',
  max: 3,
  windowMs: 60_000,
  failClosed: true,
};

function fakeRedis(responses: Array<[number, number] | Error>) {
  let index = 0;
  return {
    calls: [] as string[],
    async eval(_script: string, _keys: number, ...args: (string | number)[]) {
      this.calls.push(String(args[0]));
      const next = responses[Math.min(index, responses.length - 1)];
      index += 1;
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

describe('rate limit identity', () => {
  it('hashes identities and never stores them raw', () => {
    const hash = hashRateLimitIdentity('203.0.113.9');
    expect(hash).toMatch(/^[a-f0-9]{32}$/);
    expect(hash).not.toContain('203.0.113.9');
    expect(hashRateLimitIdentity('203.0.113.9')).toBe(hash);
  });

  it('namespaces keys by policy and version', () => {
    const key = buildRateLimitKey({ name: 'task-mutation' }, 'user:abc');
    expect(key.startsWith('ac:rl:v1:task-mutation:')).toBe(true);
    expect(key).not.toContain('user:abc');
  });
});

describe('consumeRateLimit', () => {
  it('allows below the threshold and reports remaining', async () => {
    const redis = fakeRedis([[2, 5000]]);
    const result = await consumeRateLimit(policy, 'ip:1', {
      client: redis,
      ignoreEnabledFlag: true,
    });
    expect(result).toMatchObject({ allowed: true, remaining: 1, unavailable: false });
    expect(result.retryAfterSeconds).toBe(5);
  });

  it('blocks above the threshold with Retry-After information', async () => {
    const redis = fakeRedis([[4, 1500]]);
    const result = await consumeRateLimit(policy, 'ip:1', {
      client: redis,
      ignoreEnabledFlag: true,
    });
    expect(result.allowed).toBe(false);
    expect(result.remaining).toBe(0);
    expect(result.retryAfterSeconds).toBe(2);
  });

  it('fails closed when the policy requires it and Redis is down', async () => {
    const redis = fakeRedis([new Error('ECONNREFUSED')]);
    const result = await consumeRateLimit(policy, 'ip:1', {
      client: redis,
      ignoreEnabledFlag: true,
    });
    expect(result).toMatchObject({ allowed: false, unavailable: true });
  });

  it('fails open for explicitly non-critical policies', async () => {
    const redis = fakeRedis([new Error('ECONNREFUSED')]);
    const result = await consumeRateLimit(
      { ...policy, name: 'api-read', failClosed: false },
      'ip:1',
      { client: redis, ignoreEnabledFlag: true }
    );
    expect(result).toMatchObject({ allowed: true, unavailable: true });
  });

  it('always uses one atomic script call per request', async () => {
    const redis = fakeRedis([[1, 1000]]);
    await consumeRateLimit(policy, 'ip:1', { client: redis, ignoreEnabledFlag: true });
    expect(redis.calls).toHaveLength(1);
  });
});
