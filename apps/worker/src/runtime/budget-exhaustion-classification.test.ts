// =============================================================================
// Budget exhaustion — retry classification (P29-3g.1)
// =============================================================================
// A durable budget stop must never be mistaken for a transient provider error:
// it is a non-retryable, machine-readable outcome.

import { describe, it, expect } from 'vitest';
import {
  BudgetExhaustedError,
  BudgetRejectedError,
  ExecutionFenceLostError,
} from '@ai-coworker/agent-runtime';
import { classifyFailure, classifyRetryDecision, withRetryDeadline } from './retry-policy.js';

const REASONS = [
  'MAX_TURNS_EXCEEDED',
  'MAX_PROVIDER_CALLS_EXCEEDED',
  'TOKEN_BUDGET_EXCEEDED',
  'COST_BUDGET_EXCEEDED',
  'MAX_TOOL_CALLS_EXCEEDED',
] as const;

describe('budget exhaustion is classified as non-retryable', () => {
  for (const reason of REASONS) {
    it(`classifies ${reason} as budget_exhausted`, () => {
      const error = new BudgetExhaustedError(reason, { limit: 2, consumed: 2 });
      expect(error.code).toBe(reason);
      expect(error.retryable).toBe(false);
      expect(classifyRetryDecision(error).decision).toBe('budget_exhausted');
      // The legacy classifier can only say "do not retry".
      expect(classifyFailure(error)).toBe('permanent');
    });
  }

  it('never retries a budget-exhausted operation', async () => {
    let attempts = 0;
    await expect(
      withRetryDeadline(
        async () => {
          attempts += 1;
          throw new BudgetExhaustedError('MAX_TOOL_CALLS_EXCEEDED');
        },
        { sleep: async () => {} }
      )
    ).rejects.toBeInstanceOf(BudgetExhaustedError);
    expect(attempts).toBe(1);
  });

  it('treats a lease conflict as an uncertain, non-retryable outcome', async () => {
    const leaseError = new BudgetRejectedError('BUDGET_LEASE_HELD');
    expect(classifyRetryDecision(leaseError).decision).toBe('uncertain');
    expect(classifyFailure(leaseError)).toBe('permanent');

    let attempts = 0;
    await expect(
      withRetryDeadline(
        async () => {
          attempts += 1;
          throw leaseError;
        },
        { sleep: async () => {} }
      )
    ).rejects.toBeInstanceOf(BudgetRejectedError);
    expect(attempts).toBe(1);
  });

  it('treats a fence loss as ownership_lost and never retries it', async () => {
    const fenceError = new ExecutionFenceLostError();
    expect(classifyRetryDecision(fenceError).decision).toBe('ownership_lost');

    let attempts = 0;
    await expect(
      withRetryDeadline(
        async () => {
          attempts += 1;
          throw fenceError;
        },
        { sleep: async () => {} }
      )
    ).rejects.toBeInstanceOf(ExecutionFenceLostError);
    expect(attempts).toBe(1);
  });
});
