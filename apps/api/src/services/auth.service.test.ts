// =============================================================================
// Auth Service Unit Tests (Standalone - No DB Required)
// =============================================================================

import { describe, it, expect } from 'vitest';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';

// Test constants
const TEST_ACCESS_SECRET = 'test-access-secret-that-is-at-least-32-characters-long';
const TEST_REFRESH_SECRET = 'test-refresh-secret-that-is-at-least-32-characters-long';

describe('Password Hashing', () => {
  it('should hash a password', async () => {
    const password = 'testPassword123';
    const hash = await bcrypt.hash(password, 12);

    expect(hash).toBeDefined();
    expect(hash).not.toBe(password);
    expect(hash.length).toBeGreaterThan(0);
  });

  it('should produce different hashes for same password', async () => {
    const password = 'testPassword123';
    const hash1 = await bcrypt.hash(password, 12);
    const hash2 = await bcrypt.hash(password, 12);

    expect(hash1).not.toBe(hash2);
  });

  it('should verify correct password', async () => {
    const password = 'testPassword123';
    const hash = await bcrypt.hash(password, 12);

    const isValid = await bcrypt.compare(password, hash);
    expect(isValid).toBe(true);
  });

  it('should reject incorrect password', async () => {
    const password = 'testPassword123';
    const wrongPassword = 'wrongPassword456';
    const hash = await bcrypt.hash(password, 12);

    const isValid = await bcrypt.compare(wrongPassword, hash);
    expect(isValid).toBe(false);
  });
});

describe('JWT Token Generation & Verification', () => {
  function generateTestTokens(userId: string, email: string, tokenGeneration: number, orgId?: string, role?: string) {
    const accessToken = jwt.sign(
      { sub: userId, email, orgId, role, gen: tokenGeneration, type: 'access' },
      TEST_ACCESS_SECRET,
      { expiresIn: '15m' }
    );

    const refreshToken = jwt.sign(
      { sub: userId, email, gen: tokenGeneration, type: 'refresh' },
      TEST_REFRESH_SECRET,
      { expiresIn: '7d' }
    );

    return { accessToken, refreshToken };
  }

  it('should generate access and refresh tokens with generation counter', () => {
    const tokens = generateTestTokens('507f1f77bcf86cd799439011', 'test@example.com', 0);

    expect(tokens.accessToken).toBeDefined();
    expect(tokens.refreshToken).toBeDefined();
  });

  it('should verify valid access token with generation', () => {
    const tokens = generateTestTokens('507f1f77bcf86cd799439011', 'test@example.com', 3);
    const payload = jwt.verify(tokens.accessToken, TEST_ACCESS_SECRET) as any;

    expect(payload.sub).toBe('507f1f77bcf86cd799439011');
    expect(payload.email).toBe('test@example.com');
    expect(payload.type).toBe('access');
    expect(payload.gen).toBe(3);
  });

  it('should verify valid refresh token with generation', () => {
    const tokens = generateTestTokens('507f1f77bcf86cd799439011', 'test@example.com', 3);
    const payload = jwt.verify(tokens.refreshToken, TEST_REFRESH_SECRET) as any;

    expect(payload.sub).toBe('507f1f77bcf86cd799439011');
    expect(payload.email).toBe('test@example.com');
    expect(payload.type).toBe('refresh');
    expect(payload.gen).toBe(3);
  });

  it('should reject invalid access token', () => {
    expect(() => jwt.verify('invalid.token.here', TEST_ACCESS_SECRET)).toThrow();
  });

  it('should reject refresh token verified with access secret', () => {
    const tokens = generateTestTokens('507f1f77bcf86cd799439011', 'test@example.com', 0);
    expect(() => jwt.verify(tokens.refreshToken, TEST_ACCESS_SECRET)).toThrow();
  });

  it('should reject access token verified with refresh secret', () => {
    const tokens = generateTestTokens('507f1f77bcf86cd799439011', 'test@example.com', 0);
    expect(() => jwt.verify(tokens.accessToken, TEST_REFRESH_SECRET)).toThrow();
  });

  it('should include organization context in token', () => {
    const tokens = generateTestTokens('507f1f77bcf86cd799439011', 'test@example.com', 0, 'org123', 'admin');
    const payload = jwt.verify(tokens.accessToken, TEST_ACCESS_SECRET) as any;

    expect(payload.orgId).toBe('org123');
    expect(payload.role).toBe('admin');
  });
});

describe('Slug Generation', () => {
  function generateSlug(name: string): string {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 50);
  }

  it('should convert name to lowercase slug', () => {
    expect(generateSlug('My Organization')).toBe('my-organization');
  });

  it('should remove special characters', () => {
    expect(generateSlug('Test@Org#123')).toBe('test-org-123');
  });

  it('should trim leading and trailing dashes', () => {
    expect(generateSlug('---test---')).toBe('test');
  });

  it('should truncate long names', () => {
    const longName = 'a'.repeat(100);
    expect(generateSlug(longName).length).toBeLessThanOrEqual(50);
  });
});
