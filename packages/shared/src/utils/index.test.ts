import { describe, it, expect } from 'vitest';
import { generateId, sleep, retry, formatDate, isDefined, createCorrelationId } from './index.js';

describe('Shared Utilities', () => {
  describe('generateId', () => {
    it('should generate unique IDs', () => {
      const id1 = generateId();
      const id2 = generateId();
      expect(id1).not.toBe(id2);
      expect(id1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    });
  });

  describe('sleep', () => {
    it('should delay execution', async () => {
      const start = Date.now();
      await sleep(50);
      const elapsed = Date.now() - start;
      expect(elapsed).toBeGreaterThanOrEqual(45); // Allow some tolerance
    });
  });

  describe('retry', () => {
    it('should succeed on first attempt', async () => {
      let attempts = 0;
      const result = await retry(async () => {
        attempts++;
        return 'success';
      });
      expect(result).toBe('success');
      expect(attempts).toBe(1);
    });

    it('should retry on failure', async () => {
      let attempts = 0;
      const result = await retry(
        async () => {
          attempts++;
          if (attempts < 3) throw new Error('fail');
          return 'success';
        },
        { maxAttempts: 3, baseDelayMs: 10 }
      );
      expect(result).toBe('success');
      expect(attempts).toBe(3);
    });

    it('should throw after max attempts', async () => {
      await expect(
        retry(
          async () => {
            throw new Error('always fails');
          },
          { maxAttempts: 2, baseDelayMs: 10 }
        )
      ).rejects.toThrow('always fails');
    });
  });

  describe('formatDate', () => {
    it('should format dates to ISO string', () => {
      const date = new Date('2024-01-15T10:30:00Z');
      expect(formatDate(date)).toBe('2024-01-15T10:30:00.000Z');
    });

    it('should handle string input', () => {
      expect(formatDate('2024-01-15T10:30:00Z')).toBe('2024-01-15T10:30:00.000Z');
    });
  });

  describe('isDefined', () => {
    it('should return true for defined values', () => {
      expect(isDefined('value')).toBe(true);
      expect(isDefined(0)).toBe(true);
      expect(isDefined(false)).toBe(true);
    });

    it('should return false for null/undefined', () => {
      expect(isDefined(null)).toBe(false);
      expect(isDefined(undefined)).toBe(false);
    });
  });

  describe('createCorrelationId', () => {
    it('should create correlation IDs with prefix', () => {
      const id = createCorrelationId();
      expect(id).toMatch(/^req_[0-9a-f]{16}$/);
    });

    it('should generate unique IDs', () => {
      const id1 = createCorrelationId();
      const id2 = createCorrelationId();
      expect(id1).not.toBe(id2);
    });
  });
});
