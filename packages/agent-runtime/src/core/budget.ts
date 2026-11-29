// =============================================================================
// Runtime Budget Port — Durable Execution Budget Boundary (P29-3g.1)
// =============================================================================
// The runtime core depends on this interface only. The durable implementation
// (MongoDB single-document CAS + exclusive lease) lives in the worker host, so
// `packages/agent-runtime` stays free of Mongoose and worker-specific storage.
//
// Contract (all operations are scoped to organization + task + generation):
//   • `ensureBudget`  — create or tighten the durable budget. Limits never rise.
//   • `reserve`       — atomically acquire the exclusive lease when the estimate
//                       fits the remaining capacity. A denial MUST prevent the
//                       operation from starting.
//   • `settle`        — commit actual usage, or charge the reservation and flag
//                       uncertainty when usage cannot be determined.
//   • `release`       — ONLY when the operation provably never started.
//   • `getState`      — tenant-scoped read.
//
// The implementation must reject state-changing calls whose execution generation
// is no longer owned by the caller. The core maps those rejections to a fence
// loss and commits nothing.

import { randomUUID } from 'node:crypto';
import {
  BudgetExhaustedError,
  BudgetRejectedError,
  ExecutionFenceLostError,
} from './errors.js';

// -----------------------------------------------------------------------------
// Dimensions
// -----------------------------------------------------------------------------

/** Every independently enforced budget dimension. */
export type BudgetDimension =
  | 'turns'
  | 'providerCalls'
  | 'inputTokens'
  | 'outputTokens'
  | 'totalTokens'
  | 'costMicros'
  | 'toolCalls';

export type BudgetDimensions = Record<BudgetDimension, number>;

/**
 * Dimension order is significant: it is the priority used to name the reason a
 * reservation was refused (first blocking dimension wins).
 */
export const BUDGET_DIMENSIONS: readonly BudgetDimension[] = [
  'turns',
  'providerCalls',
  'toolCalls',
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'costMicros',
] as const;

export const ZERO_BUDGET_DIMENSIONS: BudgetDimensions = Object.freeze({
  turns: 0,
  providerCalls: 0,
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  costMicros: 0,
  toolCalls: 0,
});

/**
 * Machine-readable runtime classifications for budget exhaustion.
 * These are exactly the strings persisted on the budget document and reported
 * on the task/session so operators can act without parsing prose.
 */
export type BudgetExhaustionReason =
  | 'MAX_TURNS_EXCEEDED'
  | 'MAX_PROVIDER_CALLS_EXCEEDED'
  | 'TOKEN_BUDGET_EXCEEDED'
  | 'COST_BUDGET_EXCEEDED'
  | 'MAX_TOOL_CALLS_EXCEEDED'
  | 'EXECUTION_DEADLINE_EXCEEDED';

export const BUDGET_EXHAUSTION_REASONS: readonly BudgetExhaustionReason[] = [
  'MAX_TURNS_EXCEEDED',
  'MAX_PROVIDER_CALLS_EXCEEDED',
  'TOKEN_BUDGET_EXCEEDED',
  'COST_BUDGET_EXCEEDED',
  'MAX_TOOL_CALLS_EXCEEDED',
  'EXECUTION_DEADLINE_EXCEEDED',
] as const;

export function isBudgetExhaustionReason(value: string): value is BudgetExhaustionReason {
  return (BUDGET_EXHAUSTION_REASONS as readonly string[]).includes(value);
}

/** Dimension-specific exhaustion classification. */
export const DIMENSION_EXHAUSTION_REASON: Readonly<Record<BudgetDimension, BudgetExhaustionReason>> =
  Object.freeze({
    turns: 'MAX_TURNS_EXCEEDED',
    providerCalls: 'MAX_PROVIDER_CALLS_EXCEEDED',
    toolCalls: 'MAX_TOOL_CALLS_EXCEEDED',
    inputTokens: 'TOKEN_BUDGET_EXCEEDED',
    outputTokens: 'TOKEN_BUDGET_EXCEEDED',
    totalTokens: 'TOKEN_BUDGET_EXCEEDED',
    costMicros: 'COST_BUDGET_EXCEEDED',
  });

/** Failure codes a budget adapter may return for reserve/settle. */
export type BudgetFailureCode =
  | 'BUDGET_RECEIPT_UNAVAILABLE'
  | 'BUDGET_EXHAUSTED'
  | 'BUDGET_LEASE_HELD'
  | 'BUDGET_LEASE_UNCERTAIN'
  | 'BUDGET_LEASE_LOST'
  | 'BUDGET_NOT_CURRENT_GENERATION'
  | 'BUDGET_NOT_FOUND';

// -----------------------------------------------------------------------------
// State / reservation shapes
// -----------------------------------------------------------------------------

export interface BudgetState {
  taskId: string;
  organizationId: string;
  executionGeneration: number;
  limits: BudgetDimensions;
  consumed: BudgetDimensions;
  status: 'active' | 'exhausted' | 'completed';
  /** A settlement could not determine actual usage and charged the reservation. */
  uncertain: boolean;
  exhaustedReason?: string;
  leaseActive: boolean;
  version: number;
}

export interface BudgetReservation {
  leaseId: string;
  /** The dimensions this reservation reserved capacity for. */
  estimate: Partial<BudgetDimensions>;
  expiresAt: Date;
}

/**
 * Every operation is scoped to an organization, a task and the execution
 * generation that currently owns the task.
 */
export interface BudgetScope {
  taskId: string;
  organizationId: string;
  executionGeneration: number;
  /** Logical execution identity (never used for authorization). */
  sessionId?: string;
}

export interface EnsureBudgetInput extends BudgetScope {
  /** Requested ceilings. Implementations may only tighten existing limits. */
  limits: Partial<BudgetDimensions>;
}

export interface ReserveBudgetInput extends BudgetScope {
  /** Unique id for this reservation; settlement must present the same id. */
  leaseId: string;
  estimate: Partial<BudgetDimensions>;
  /** Optional lease lifetime override (provider/tool specific). */
  ttlMs?: number;
}

export interface SettleBudgetInput extends BudgetScope {
  leaseId: string;
  /**
   * Actual dimensions to charge. Dimensions omitted here fall back to the
   * reservation estimate (conservative), so callers that lack a value on purpose
   * should pass `uncertain: true` instead of a partial vector.
   */
  actual?: Partial<BudgetDimensions>;
  /** Charge the reservation instead of `actual` and flag the budget uncertain. */
  uncertain?: boolean;
}

export interface ReleaseBudgetInput extends BudgetScope {
  leaseId: string;
}

export interface BudgetLookupInput {
  taskId: string;
  organizationId: string;
}

export type ReserveBudgetResult =
  | { ok: true; reservation: BudgetReservation; state: BudgetState }
  | {
      ok: false;
      code: BudgetFailureCode;
      state?: BudgetState;
      /** Present when `code` is BUDGET_EXHAUSTED. */
      exhaustion?: BudgetExhaustionReason;
      /** The dimension that could not fit the reservation. */
      dimension?: BudgetDimension;
    };

export type SettleBudgetResult =
  | { ok: true; state: BudgetState }
  | { ok: false; code: BudgetFailureCode; state?: BudgetState };

/**
 * The only budget surface the agent runtime is allowed to use.
 */
export interface RuntimeBudgetPort {
  ensureBudget(input: EnsureBudgetInput): Promise<BudgetState>;
  reserve(input: ReserveBudgetInput): Promise<ReserveBudgetResult>;
  settle(input: SettleBudgetInput): Promise<SettleBudgetResult>;
  release(input: ReleaseBudgetInput): Promise<boolean>;
  getState(input: BudgetLookupInput): Promise<BudgetState | null>;
}

// -----------------------------------------------------------------------------
// Helpers shared by the runtime and the host adapter
// -----------------------------------------------------------------------------

/** USD → integer micro-USD (the durable model never stores float currency). */
export function microUsd(usd: number | undefined): number | undefined {
  if (usd === undefined || !Number.isFinite(usd) || usd < 0) return undefined;
  return Math.ceil(usd * 1_000_000);
}

/**
 * Durable ceilings derived from the employee configuration.
 *
 * Only dimensions that already existed in production are derived from the
 * employee; token ceilings keep the platform defaults created by `ensureBudget`.
 * `maxSteps` keeps its existing meaning (one turn = one provider call), so
 * durable enforcement matches today's in-memory behaviour while surviving
 * restarts.
 */
export function deriveBudgetLimits(employee: {
  maxSteps: number;
  maxCostUsd: number;
}): Partial<BudgetDimensions> {
  const turns = Math.max(1, Math.floor(employee.maxSteps));
  const costMicros = microUsd(employee.maxCostUsd);
  return {
    turns,
    providerCalls: turns,
    toolCalls: turns * 3,
    ...(costMicros !== undefined ? { costMicros } : {}),
  };
}

/**
 * Deterministic-ish lease identity: the logical operation id makes the purpose
 * auditable, the nonce keeps concurrent reservations distinct.
 */
export function newLeaseId(kind: 'turn' | 'tool', logicalId: string): string {
  const logical = logicalId.replace(/[^A-Za-z0-9_.:-]/g, '').slice(-40);
  const nonce = randomUUID().slice(0, 13);
  return `${kind}:${logical}:${nonce}`;
}

/**
 * Map a refused reservation to the runtime error the loop must raise.
 * Exhaustion is a *limit* (non-retryable, machine-readable); generation and
 * lease rejections are fence/budget failures that commit nothing.
 */
export function budgetFailureToError(
  result: Extract<ReserveBudgetResult, { ok: false }>
): BudgetExhaustedError | BudgetRejectedError | ExecutionFenceLostError {
  switch (result.code) {
    case 'BUDGET_EXHAUSTED': {
      const dimension = result.dimension ?? 'providerCalls';
      return new BudgetExhaustedError(result.exhaustion ?? DIMENSION_EXHAUSTION_REASON[dimension], {
        dimension,
        ...(result.state
          ? { limit: result.state.limits[dimension], consumed: result.state.consumed[dimension] }
          : {}),
      });
    }
    case 'BUDGET_NOT_CURRENT_GENERATION':
    case 'BUDGET_LEASE_LOST':
      return new ExecutionFenceLostError(
        'Execution ownership was lost while reserving budget; the operation was not started'
      );
    default:
      return new BudgetRejectedError(result.code);
  }
}

/** Settlement rejection: a stale generation or lost lease must not publish success. */
export function settlementFailureToError(
  code: BudgetFailureCode
): ExecutionFenceLostError | BudgetRejectedError {
  if (code === 'BUDGET_NOT_CURRENT_GENERATION' || code === 'BUDGET_LEASE_LOST') {
    return new ExecutionFenceLostError(
      'Execution ownership was lost before budget settlement; the outcome is not committed'
    );
  }
  return new BudgetRejectedError('BUDGET_SETTLEMENT_FAILED');
}
