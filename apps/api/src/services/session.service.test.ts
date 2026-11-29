// =============================================================================
// Session Service — Pure Logic Tests (P29-1a)
// =============================================================================

import { describe, it, expect } from 'vitest';
import {
  classifyRotationFailure,
  hashRefreshToken,
  parseDurationSeconds,
  SESSION_ERROR_CODES,
} from './session.service.js';

describe('hashRefreshToken', () => {
  it('produces a stable 64-char hex SHA-256', () => {
    const hash = hashRefreshToken('token-a');
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(hashRefreshToken('token-a')).toBe(hash);
    expect(hashRefreshToken('token-b')).not.toBe(hash);
  });

  it('never returns the input', () => {
    const token = 'super-secret-refresh';
    expect(hashRefreshToken(token)).not.toContain(token);
  });
});

describe('parseDurationSeconds', () => {
  it.each([
    ['15m', 900],
    ['7d', 604800],
    ['30d', 2592000],
    ['1h', 3600],
    ['45s', 45],
    ['120', 120],
    [60, 60],
  ])('parses %s', (input, expected) => {
    expect(parseDurationSeconds(input as string | number)).toBe(expected);
  });

  it('falls back conservatively for invalid input', () => {
    expect(parseDurationSeconds('nonsense')).toBe(900);
    expect(parseDurationSeconds('')).toBe(900);
    expect(parseDurationSeconds(-5)).toBe(900);
  });
});

const now = Date.now();

function session(overrides: Partial<Parameters<typeof classifyRotationFailure>[0]['session'] & object> = {}) {
  return {
    currentGeneration: 2,
    previousTokenHash: 'prev-hash',
    previousUsedAt: new Date(now - 5_000),
    revokedAt: undefined as Date | undefined,
    expiresAt: new Date(now + 60_000),
    absoluteExpiresAt: new Date(now + 3_600_000),
    ...overrides,
  };
}

describe('classifyRotationFailure', () => {
  it('returns UNKNOWN when the session does not exist', () => {
    expect(
      classifyRotationFailure({ now, presentedHash: 'x', session: null, graceMs: 15_000 })
    ).toBe('UNKNOWN');
  });

  it('returns REVOKED for a revoked family', () => {
    expect(
      classifyRotationFailure({
        now,
        presentedHash: 'prev-hash',
        session: session({ revokedAt: new Date(now - 1_000) }),
        graceMs: 15_000,
      })
    ).toBe('REVOKED');
  });

  it('checks absolute expiry before sliding expiry', () => {
    expect(
      classifyRotationFailure({
        now,
        presentedHash: 'other',
        session: session({
          expiresAt: new Date(now - 1),
          absoluteExpiresAt: new Date(now - 2),
        }),
        graceMs: 15_000,
      })
    ).toBe('ABSOLUTE_EXPIRED');
  });

  it('returns EXPIRED for an expired sliding window', () => {
    expect(
      classifyRotationFailure({
        now,
        presentedHash: 'other',
        session: session({ expiresAt: new Date(now - 1) }),
        graceMs: 15_000,
      })
    ).toBe('EXPIRED');
  });

  it('classifies the previous credential inside the grace window as RACE', () => {
    expect(
      classifyRotationFailure({
        now,
        presentedHash: 'prev-hash',
        session: session({ previousUsedAt: new Date(now - 1_000) }),
        graceMs: 15_000,
      })
    ).toBe('RACE');
  });

  it('classifies the previous credential after the grace window as REUSE', () => {
    expect(
      classifyRotationFailure({
        now,
        presentedHash: 'prev-hash',
        session: session({ previousUsedAt: new Date(now - 60_000) }),
        graceMs: 15_000,
      })
    ).toBe('REUSE');
  });

  it('treats a missing previous token as UNKNOWN, not reuse', () => {
    expect(
      classifyRotationFailure({
        now,
        presentedHash: 'unknown',
        session: session({ previousTokenHash: undefined }),
        graceMs: 15_000,
      })
    ).toBe('UNKNOWN');
  });

  it('exposes stable error codes', () => {
    expect(SESSION_ERROR_CODES.REFRESH_RACE).toBe('REFRESH_RACE');
    expect(SESSION_ERROR_CODES.SESSION_REUSE_DETECTED).toBe('SESSION_REUSE_DETECTED');
  });
});
