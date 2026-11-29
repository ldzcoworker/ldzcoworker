// =============================================================================
// Audit Sanitization — Unit Tests (P29-1a)
// =============================================================================

import { describe, it, expect } from 'vitest';
import { sanitizeAuditMetadata, recordAuditEvent } from './audit.service.js';
import { AuditLogModel } from '@ai-coworker/database';
import { vi } from 'vitest';

describe('sanitizeAuditMetadata', () => {
  it('returns undefined for absent metadata', () => {
    expect(sanitizeAuditMetadata(undefined)).toBeUndefined();
  });

  it('drops secret-like keys at any depth', () => {
    const result = sanitizeAuditMetadata({
      reason: 'logout',
      token: 'abc',
      nested: { password: 'p', refreshToken: 'r', safe: 'ok' },
      authorization: 'Bearer x',
      apiKey: 'k',
    }) as Record<string, unknown>;

    expect(result.reason).toBe('logout');
    expect(result.token).toBeUndefined();
    expect(result.authorization).toBeUndefined();
    expect(result.apiKey).toBeUndefined();
    expect(result.nested).toEqual({ safe: 'ok' });
  });

  it('bounds string length and array/object size', () => {
    const long = 'x'.repeat(10_000);
    const result = sanitizeAuditMetadata({
      long,
      arr: Array.from({ length: 100 }, (_, i) => `v${i}`),
    }) as Record<string, unknown>;

    expect(String(result.long).length).toBeLessThanOrEqual(256);
    expect(Array.isArray(result.arr)).toBe(true);
    expect((result.arr as unknown[]).length).toBeLessThanOrEqual(20);
  });

  it('caps total metadata size', () => {
    const big: Record<string, unknown> = {};
    for (let i = 0; i < 40; i += 1) big[`k${i}`] = 'y'.repeat(200);
    const result = sanitizeAuditMetadata(big);
    expect(result).toEqual({ truncated: true });
  });

  it('handles booleans, numbers, dates and unsupported values', () => {
    const result = sanitizeAuditMetadata({
      ok: true,
      count: 3,
      at: new Date('2026-01-01T00:00:00Z'),
      fn: () => undefined,
    }) as Record<string, unknown>;

    expect(result.ok).toBe(true);
    expect(result.count).toBe(3);
    expect(result.at).toBe('2026-01-01T00:00:00.000Z');
    expect(result.fn).toBe('[unsupported]');
  });
});

describe('recordAuditEvent timeout', () => {
  it('returns false within the bound when the database write hangs', async () => {
    const spy = vi
      .spyOn(AuditLogModel, 'create')
      .mockImplementationOnce((() => new Promise(() => {})) as never);

    const started = Date.now();
    const written = await recordAuditEvent(
      { action: 'session.created' } as never,
      { timeoutMs: 25 }
    );
    const elapsed = Date.now() - started;

    expect(written).toBe(false);
    expect(elapsed).toBeLessThan(1000);
    spy.mockRestore();
  });
});
