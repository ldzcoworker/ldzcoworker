// =============================================================================
// Shared Utility Functions
// =============================================================================

import { randomUUID } from 'node:crypto';

/**
 * Generate a unique ID
 */
export function generateId(): string {
  return randomUUID();
}

/**
 * Sleep for a specified duration
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Retry a function with exponential backoff
 */
export async function retry<T>(
  fn: () => Promise<T>,
  options: {
    maxAttempts?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    shouldRetry?: (error: unknown) => boolean;
  } = {}
): Promise<T> {
  const {
    maxAttempts = 3,
    baseDelayMs = 1000,
    maxDelayMs = 30000,
    shouldRetry = () => true,
  } = options;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt === maxAttempts || !shouldRetry(error)) {
        throw error;
      }
      const delay = Math.min(baseDelayMs * Math.pow(2, attempt - 1), maxDelayMs);
      const jitter = delay * 0.1 * Math.random();
      await sleep(delay + jitter);
    }
  }
  throw lastError;
}

/**
 * Format date to ISO string
 */
export function formatDate(date: Date | string | number): string {
  return new Date(date).toISOString();
}

/**
 * Check if a value is not null or undefined
 */
export function isDefined<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined;
}

/**
 * Create a correlation ID for request tracing
 */
export function createCorrelationId(): string {
  return `req_${generateId().replace(/-/g, '').slice(0, 16)}`;
}

/**
 * Mask sensitive data in strings
 */
export function maskSensitiveData(text: string, patterns: RegExp[] = []): string {
  const defaultPatterns = [
    /password["']?\s*[:=]\s*["']?[^"'\s]+/gi,
    /token["']?\s*[:=]\s*["']?[^"'\s]+/gi,
    /secret["']?\s*[:=]\s*["']?[^"'\s]+/gi,
    /key["']?\s*[:=]\s*["']?[^"'\s]+/gi,
    /authorization:\s*bearer\s+[^\s]+/gi,
  ];

  let masked = text;
  for (const pattern of [...defaultPatterns, ...patterns]) {
    masked = masked.replace(pattern, '[REDACTED]');
  }
  return masked;
}

/**
 * Parse environment variable as boolean
 */
export function parseEnvBoolean(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined) return defaultValue;
  return value.toLowerCase() === 'true' || value === '1';
}

/**
 * Parse environment variable as number
 */
export function parseEnvNumber(value: string | undefined, defaultValue: number): number {
  if (value === undefined) return defaultValue;
  const parsed = parseInt(value, 10);
  return isNaN(parsed) ? defaultValue : parsed;
}
