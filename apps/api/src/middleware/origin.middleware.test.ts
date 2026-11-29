// =============================================================================
// Origin Policy — Pure Logic Tests (P29-1a)
// =============================================================================

import { describe, it, expect } from 'vitest';
import { evaluateRequestOrigin, normalizeOrigin } from './origin.middleware.js';

const ALLOWED = ['https://app.example.com', 'http://localhost:5173', 'http://127.0.0.1:5173'];

describe('normalizeOrigin', () => {
  it('normalizes a valid origin (lowercase host, no trailing slash)', () => {
    expect(normalizeOrigin('https://APP.example.com/')).toBe('https://app.example.com');
    expect(normalizeOrigin('http://localhost:5173/path?q=1')).toBe('http://localhost:5173');
  });

  it('normalizes default ports away', () => {
    expect(normalizeOrigin('https://app.example.com:443')).toBe('https://app.example.com');
    expect(normalizeOrigin('http://app.example.com:80')).toBe('http://app.example.com');
  });

  it('normalizes ws/wss origins to their HTTP equivalents', () => {
    expect(normalizeOrigin('ws://127.0.0.1:3000')).toBe('http://127.0.0.1:3000');
    expect(normalizeOrigin('wss://app.example.com')).toBe('https://app.example.com');
  });

  it('rejects malformed and non-http schemes', () => {
    expect(normalizeOrigin(undefined)).toBeNull();
    expect(normalizeOrigin('not a url')).toBeNull();
    expect(normalizeOrigin('javascript:alert(1)')).toBeNull();
    expect(normalizeOrigin('file:///etc/passwd')).toBeNull();
    expect(normalizeOrigin('null')).toBeNull();
  });
});

describe('evaluateRequestOrigin', () => {
  it('accepts an allowlisted Origin', () => {
    expect(evaluateRequestOrigin('https://app.example.com', undefined, ALLOWED)).toEqual({
      ok: true,
      origin: 'https://app.example.com',
    });
  });

  it('accepts an allowlisted Referer when Origin is absent', () => {
    const result = evaluateRequestOrigin(
      undefined,
      'https://app.example.com/tasks?x=1',
      ALLOWED
    );
    expect(result.ok).toBe(true);
    expect(result.origin).toBe('https://app.example.com');
  });

  it('rejects when both are absent (no unsafe silent allow)', () => {
    expect(evaluateRequestOrigin(undefined, undefined, ALLOWED)).toMatchObject({
      ok: false,
      reason: 'ORIGIN_REQUIRED',
    });
  });

  it('rejects a suffix/prefix lookalike origin', () => {
    for (const attack of [
      'https://evilapp.example.com',
      'https://app.example.com.evil.tld',
      'https://app.example.com@evil.tld',
      'http://app.example.com', // scheme downgrade
      'https://app.example.com:8443', // port mismatch
    ]) {
      expect(evaluateRequestOrigin(attack, undefined, ALLOWED).ok).toBe(false);
    }
  });

  it('rejects a malformed Origin even when a valid Referer is present', () => {
    expect(
      evaluateRequestOrigin('not a url', 'https://app.example.com/x', ALLOWED)
    ).toMatchObject({ ok: false, reason: 'MALFORMED_ORIGIN' });
  });

  it('rejects a malformed Referer when Origin is absent', () => {
    expect(evaluateRequestOrigin(undefined, 'garbage', ALLOWED)).toMatchObject({
      ok: false,
      reason: 'MALFORMED_REFERER',
    });
  });
});
