// =============================================================================
// Worker Durable Budget Adapter (P29-3g.1)
// =============================================================================
// Adapts the existing single-document CAS budget primitives to the runtime's
// `RuntimeBudgetPort`. This is the only place where the durable budget meets
// MongoDB; the agent runtime stays storage-agnostic.
//
// Ownership is revalidated against the task's *current* execution generation
// before every state-changing operation, so a worker that lost its lease can
// neither reserve nor settle. Fencing is double-checked by the persisted
// `executionGeneration` column inside the budget document itself.

import {
  BudgetRejectedError,
  ExecutionFenceLostError,
  type BudgetLookupInput,
  type BudgetState,
  type EnsureBudgetInput,
  type ReleaseBudgetInput,
  type ReserveBudgetInput,
  type ReserveBudgetResult,
  type RuntimeBudgetPort,
  type SettleBudgetInput,
  type SettleBudgetResult,
} from '@ai-coworker/agent-runtime';
import {
  acquireBudgetLease,
  advanceBudgetGeneration,
  classifyExhaustion,
  ensureBudget,
  getBudget,
  markBudgetExhausted,
  releaseBudgetLease,
  settleBudgetLease,
  toBudgetState,
} from './execution-budget.js';
import { assertExecutionOwnership } from './ports.js';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('budget-port');

export interface WorkerBudgetPortDeps {
  /** Authoritative ownership predicate: task generation + owning worker. */
  assertOwned: (input: {
    taskId: string;
    organizationId: string;
    generation: number;
  }) => Promise<boolean>;
  /**
   * Optional override for tests; ownership failures are otherwise reported the
   * same way as in production.
   */
  defaultLeaseTtlMs?: number;
}

/**
 * Build the durable budget adapter.
 *
 * Every operation is scoped to (organizationId, taskId, executionGeneration).
 * A rejection is always explicit: `reserve` returns a failure code, `settle`
 * returns a failure code, and only `ensureBudget` throws when ownership is gone
 * (there is no reservation to report at that point).
 */
export function createBudgetPort(deps: WorkerBudgetPortDeps): RuntimeBudgetPort {
  const owns = (input: {
    taskId: string;
    organizationId: string;
    executionGeneration: number;
  }): Promise<boolean> =>
    deps.assertOwned({
      taskId: input.taskId,
      organizationId: input.organizationId,
      generation: input.executionGeneration,
    });

  return {
    async ensureBudget(input: EnsureBudgetInput): Promise<BudgetState> {
      if (!(await owns(input))) {
        throw new ExecutionFenceLostError(
          'Refusing to create or tighten a budget for an execution this worker no longer owns'
        );
      }

      await ensureBudget({
        taskId: input.taskId,
        organizationId: input.organizationId,
        limits: input.limits,
      });

      // Adopt the budget for this attempt's generation. Adoption never resets
      // consumed dimensions and never releases another attempt's lease.
      const advanced = await advanceBudgetGeneration(input);
      if (!advanced) {
        logger.debug(
          {
            taskId: input.taskId,
            generation: input.executionGeneration,
            organizationId: input.organizationId,
          },
          'Budget generation already current'
        );
      }

      const current = await getBudget(input.taskId, input.organizationId);
      if (!current) throw new BudgetRejectedError('BUDGET_NOT_FOUND');
      if (current.executionGeneration !== input.executionGeneration) {
        throw new ExecutionFenceLostError(
          'Budget is owned by a newer execution generation'
        );
      }
      return toBudgetState(current);
    },

    async reserve(input: ReserveBudgetInput): Promise<ReserveBudgetResult> {
      if (!(await owns(input))) {
        return { ok: false, code: 'BUDGET_NOT_CURRENT_GENERATION' };
      }

      const acquired = await acquireBudgetLease({
        sessionId: input.sessionId,
        taskId: input.taskId,
        organizationId: input.organizationId,
        executionGeneration: input.executionGeneration,
        leaseId: input.leaseId,
        estimated: input.estimate,
        ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
      });

      if (acquired.ok) {
        const lease = acquired.budget.activeLease;
        return {
          ok: true,
          reservation: {
            leaseId: input.leaseId,
            estimate: input.estimate,
            expiresAt: lease?.expiresAt ?? new Date(),
          },
          state: toBudgetState(acquired.budget),
        };
      }

      const state = acquired.budget ? toBudgetState(acquired.budget) : undefined;
      const withState = state ? { state } : {};

      switch (acquired.reason) {
        case 'RECEIPT_UNAVAILABLE':
          return { ok: false, code: 'BUDGET_RECEIPT_UNAVAILABLE', ...withState };
        case 'NOT_FOUND':
          return { ok: false, code: 'BUDGET_NOT_FOUND' };
        case 'NOT_CURRENT_GENERATION':
          return { ok: false, code: 'BUDGET_NOT_CURRENT_GENERATION', ...withState };
        case 'LEASE_HELD':
          return { ok: false, code: 'BUDGET_LEASE_HELD', ...withState };
        case 'LEASE_UNCERTAIN':
          return { ok: false, code: 'BUDGET_LEASE_UNCERTAIN', ...withState };
        case 'BUDGET_EXHAUSTED':
        default: {
          const classification = acquired.budget
            ? classifyExhaustion(acquired.budget, input.estimate)
            : { reason: 'MAX_PROVIDER_CALLS_EXCEEDED' as const };

          // Persist the machine-readable reason (best effort) so later attempts
          // and operators see why this task stopped.
          try {
            await markBudgetExhausted({
              taskId: input.taskId,
              organizationId: input.organizationId,
              executionGeneration: input.executionGeneration,
              reason: classification.reason,
            });
          } catch (error) {
            logger.warn(
              { taskId: input.taskId, organizationId: input.organizationId, err: error },
              'Could not persist budget exhaustion reason'
            );
          }

          return {
            ok: false,
            code: 'BUDGET_EXHAUSTED',
            exhaustion: classification.reason,
            ...('dimension' in classification && classification.dimension
              ? { dimension: classification.dimension }
              : {}),
            ...withState,
          };
        }
      }
    },

    async settle(input: SettleBudgetInput): Promise<SettleBudgetResult> {
      if (!(await owns(input))) {
        return { ok: false, code: 'BUDGET_NOT_CURRENT_GENERATION' };
      }

      const settled = await settleBudgetLease({
        taskId: input.taskId,
        organizationId: input.organizationId,
        executionGeneration: input.executionGeneration,
        leaseId: input.leaseId,
        ...(input.actual ? { actual: input.actual } : {}),
        ...(input.uncertain ? { uncertain: true } : {}),
      });

      if (settled.ok && settled.budget) {
        return { ok: true, state: toBudgetState(settled.budget) };
      }

      const current = await getBudget(input.taskId, input.organizationId);
      if (!current) return { ok: false, code: 'BUDGET_NOT_FOUND' };
      if (current.executionGeneration !== input.executionGeneration) {
        return {
          ok: false,
          code: 'BUDGET_NOT_CURRENT_GENERATION',
          state: toBudgetState(current),
        };
      }
      return { ok: false, code: 'BUDGET_LEASE_LOST', state: toBudgetState(current) };
    },

    async release(input: ReleaseBudgetInput): Promise<boolean> {
      if (!(await owns(input))) return false;
      return releaseBudgetLease({
        taskId: input.taskId,
        organizationId: input.organizationId,
        executionGeneration: input.executionGeneration,
        leaseId: input.leaseId,
      });
    },

    async getState(input: BudgetLookupInput): Promise<BudgetState | null> {
      const budget = await getBudget(input.taskId, input.organizationId);
      return budget ? toBudgetState(budget) : null;
    },
  };
}

/**
 * Process-wide adapter wired to this worker's execution identity. The identity
 * is set by the worker bootstrap before any task is claimed.
 */
export const budgetPort: RuntimeBudgetPort = createBudgetPort({
  assertOwned: (input) => assertExecutionOwnership(input),
});
