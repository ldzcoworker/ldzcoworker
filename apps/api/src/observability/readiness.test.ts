// =============================================================================
// Readiness aggregation (P29-2)
// =============================================================================

import { describe, it, expect } from 'vitest';
import { evaluateReadiness, withTimeout } from './readiness.js';

describe('evaluateReadiness', () => {
  it('is ready when all required dependencies are connected', async () => {
    const result = await evaluateReadiness([
      { name: 'mongodb', required: true, check: async () => ({ status: 'connected' }) },
      { name: 'redis', required: true, check: async () => ({ status: 'connected' }) },
    ]);
    expect(result.ready).toBe(true);
    expect(result.status).toBe('ready');
  });

  it('is not ready when a required dependency is down', async () => {
    const result = await evaluateReadiness([
      { name: 'mongodb', required: true, check: async () => ({ status: 'disconnected' }) },
      { name: 'redis', required: true, check: async () => ({ status: 'connected' }) },
    ]);
    expect(result.ready).toBe(false);
    expect(result.status).toBe('not_ready');
  });

  it('ignores optional dependency failures', async () => {
    const result = await evaluateReadiness([
      { name: 'redis', required: true, check: async () => ({ status: 'connected' }) },
      {
        name: 'realtime_security_channel',
        required: false,
        check: async () => ({ status: 'disconnected' }),
      },
    ]);
    expect(result.ready).toBe(true);
  });

  it('treats a thrown or timed-out check as an error and not ready', async () => {
    const result = await evaluateReadiness(
      [
        {
          name: 'redis',
          required: true,
          check: () => new Promise((resolve) => setTimeout(() => resolve({ status: 'connected' }), 200)),
        },
      ],
      20
    );
    expect(result.ready).toBe(false);
    expect(result.checks[0]!.status).toBe('error');
  });
});

describe('withTimeout', () => {
  it('rejects after the deadline', async () => {
    await expect(
      withTimeout(new Promise(() => undefined), 10)
    ).rejects.toThrow('timed out');
  });
});
