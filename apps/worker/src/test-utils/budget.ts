// =============================================================================
// Worker test utilities — permissive RuntimeBudgetPort
// =============================================================================
// Used by suites whose subject is NOT budget enforcement (approval/receipt
// races). It never refuses and never exhausts, so those suites keep testing
// exactly what they were written to test. Budget enforcement has its own suites
// against the real Mongo adapter.

import { ZERO_BUDGET_DIMENSIONS, type BudgetState, type RuntimeBudgetPort } from '@ai-coworker/agent-runtime';

export function createPermissiveBudget(): RuntimeBudgetPort {
  const state: BudgetState = {
    taskId: 'test-task',
    organizationId: 'test-org',
    executionGeneration: 1,
    limits: { ...ZERO_BUDGET_DIMENSIONS, turns: 1_000, providerCalls: 1_000, toolCalls: 1_000 },
    consumed: { ...ZERO_BUDGET_DIMENSIONS },
    status: 'active',
    uncertain: false,
    leaseActive: false,
    version: 0,
  };
  return {
    async ensureBudget() {
      return state;
    },
    async reserve(input) {
      return {
        ok: true,
        reservation: {
          leaseId: input.leaseId,
          estimate: input.estimate,
          expiresAt: new Date(Date.now() + 60_000),
        },
        state,
      };
    },
    async settle() {
      return { ok: true, state };
    },
    async release() {
      return true;
    },
    async getState() {
      return state;
    },
  };
}
