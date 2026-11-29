// =============================================================================
// In-memory RuntimeBudgetPort doubles (test fixture — excluded from the build)
// =============================================================================
// These doubles implement the *contract* of the durable port (exclusive lease,
// capacity CAS, conservative settlement, generation fencing) so unit tests can
// exercise real budget behaviour without MongoDB. The genuine persistence and
// concurrency semantics are covered by the worker integration suite against a
// real MongoDB.

import {
  BUDGET_DIMENSIONS,
  DIMENSION_EXHAUSTION_REASON,
  ZERO_BUDGET_DIMENSIONS,
  type BudgetDimension,
  type BudgetDimensions,
  type BudgetFailureCode,
  type BudgetState,
  type EnsureBudgetInput,
  type ReleaseBudgetInput,
  type ReserveBudgetInput,
  type ReserveBudgetResult,
  type RuntimeBudgetPort,
  type SettleBudgetInput,
  type SettleBudgetResult,
} from './budget.js';

export interface FakeBudgetLease {
  leaseId: string;
  estimate: Partial<BudgetDimensions>;
  expiresAt: Date;
}

export interface FakeBudgetState {
  organizationId: string;
  taskId: string;
  generation: number;
  limits: BudgetDimensions;
  consumed: BudgetDimensions;
  lease: FakeBudgetLease | null;
  uncertain: boolean;
  status: 'active' | 'exhausted' | 'completed';
  /** Ownership probe used by every operation (defaults to true). */
  owned: boolean;
  /** Set to refuse the next reservation with a specific failure. */
  denyNextReserve?: Extract<ReserveBudgetResult, { ok: false }>;
  /** Set to refuse every settlement with a specific code. */
  denySettle?: BudgetFailureCode;
  reserveCalls: number;
  settleCalls: number;
  releaseCalls: number;
  settlements: Array<{
    leaseId: string;
    actual?: Partial<BudgetDimensions>;
    uncertain: boolean;
  }>;
}

function mergeDimensions(
  base: BudgetDimensions,
  patch?: Partial<BudgetDimensions>
): BudgetDimensions {
  const result = { ...base };
  if (!patch) return result;
  for (const key of BUDGET_DIMENSIONS) {
    const value = patch[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) result[key] = value;
  }
  return result;
}

function toState(state: FakeBudgetState): BudgetState {
  return {
    taskId: state.taskId,
    organizationId: state.organizationId,
    executionGeneration: state.generation,
    limits: { ...state.limits },
    consumed: { ...state.consumed },
    status: state.status,
    uncertain: state.uncertain,
    leaseActive: state.lease !== null,
    version: 0,
  };
}

export interface FakeBudgetOptions {
  organizationId?: string;
  taskId?: string;
  generation?: number;
  limits?: Partial<BudgetDimensions>;
  consumed?: Partial<BudgetDimensions>;
}

/**
 * Strict in-memory budget: enforces capacity, an exclusive lease, conservative
 * settlement and generation ownership exactly like the durable adapter.
 */
export function createFakeBudget(options: FakeBudgetOptions = {}): {
  port: RuntimeBudgetPort;
  state: FakeBudgetState;
} {
  const state: FakeBudgetState = {
    organizationId: options.organizationId ?? 'org-1',
    taskId: options.taskId ?? 'task-1',
    generation: options.generation ?? 1,
    limits: mergeDimensions({ ...ZERO_BUDGET_DIMENSIONS, turns: 10, providerCalls: 10, toolCalls: 10, inputTokens: 100_000, outputTokens: 50_000, totalTokens: 150_000, costMicros: 5_000_000 }, options.limits),
    consumed: mergeDimensions(ZERO_BUDGET_DIMENSIONS, options.consumed),
    lease: null,
    uncertain: false,
    status: 'active',
    owned: true,
    reserveCalls: 0,
    settleCalls: 0,
    releaseCalls: 0,
    settlements: [],
  };

  const port: RuntimeBudgetPort = {
    async ensureBudget(input: EnsureBudgetInput): Promise<BudgetState> {
      if (!state.owned) throw new Error('BUDGET_NOT_CURRENT_GENERATION');
      state.generation = input.executionGeneration;
      const requested = mergeDimensions(state.limits, input.limits);
      for (const key of BUDGET_DIMENSIONS) {
        state.limits[key] = Math.min(state.limits[key], requested[key]);
      }
      return toState(state);
    },

    async reserve(input: ReserveBudgetInput): Promise<ReserveBudgetResult> {
      state.reserveCalls += 1;
      if (!state.owned) return { ok: false, code: 'BUDGET_NOT_CURRENT_GENERATION' };
      if (state.generation !== input.executionGeneration) {
        return { ok: false, code: 'BUDGET_NOT_CURRENT_GENERATION' };
      }
      if (state.denyNextReserve) {
        const denial = state.denyNextReserve;
        state.denyNextReserve = undefined;
        return denial;
      }
      if (state.lease) {
        const expired = state.lease.expiresAt.getTime() <= Date.now();
        return { ok: false, code: expired ? 'BUDGET_LEASE_UNCERTAIN' : 'BUDGET_LEASE_HELD' };
      }
      if (state.status !== 'active') {
        return { ok: false, code: 'BUDGET_EXHAUSTED', exhaustion: 'MAX_TURNS_EXCEEDED' };
      }

      let blocking: BudgetDimension | undefined;
      for (const key of BUDGET_DIMENSIONS) {
        const estimate = input.estimate[key] ?? 0;
        if (state.consumed[key] + estimate > state.limits[key]) {
          blocking = key;
          break;
        }
      }
      if (blocking) {
        return {
          ok: false,
          code: 'BUDGET_EXHAUSTED',
          dimension: blocking,
          exhaustion: DIMENSION_EXHAUSTION_REASON[blocking],
          state: toState(state),
        };
      }

      const estimate = mergeDimensions(ZERO_BUDGET_DIMENSIONS, input.estimate);
      state.lease = {
        leaseId: input.leaseId,
        estimate,
        expiresAt: new Date(Date.now() + (input.ttlMs ?? 60_000)),
      };
      return { ok: true, reservation: { leaseId: input.leaseId, estimate, expiresAt: state.lease.expiresAt }, state: toState(state) };
    },

    async settle(input: SettleBudgetInput): Promise<SettleBudgetResult> {
      state.settleCalls += 1;
      if (!state.owned) return { ok: false, code: 'BUDGET_NOT_CURRENT_GENERATION' };
      if (state.denySettle) return { ok: false, code: state.denySettle };
      if (state.generation !== input.executionGeneration) {
        return { ok: false, code: 'BUDGET_NOT_CURRENT_GENERATION' };
      }
      if (!state.lease || state.lease.leaseId !== input.leaseId) {
        return { ok: false, code: 'BUDGET_LEASE_LOST' };
      }

      const conservative = input.uncertain === true || input.actual === undefined;
      const charged = conservative
        ? mergeDimensions(ZERO_BUDGET_DIMENSIONS, state.lease.estimate)
        : mergeDimensions(mergeDimensions(ZERO_BUDGET_DIMENSIONS, state.lease.estimate), input.actual);

      for (const key of BUDGET_DIMENSIONS) state.consumed[key] += charged[key] ?? 0;
      if (conservative) state.uncertain = true;
      state.settlements.push({
        leaseId: input.leaseId,
        ...(input.actual ? { actual: input.actual } : {}),
        uncertain: conservative,
      });
      state.lease = null;
      return { ok: true, state: toState(state) };
    },

    async release(input: ReleaseBudgetInput): Promise<boolean> {
      state.releaseCalls += 1;
      if (!state.lease || state.lease.leaseId !== input.leaseId) return false;
      state.lease = null;
      return true;
    },

    async getState(): Promise<BudgetState | null> {
      return toState(state);
    },
  };

  return { port, state };
}

/**
 * Permissive double for tests that assert non-budget behaviour: it never
 * refuses and never exhausts. Never use it in production composition.
 */
export function createOpenBudget(): RuntimeBudgetPort {
  const reservation = (leaseId: string) => ({
    leaseId,
    estimate: {},
    expiresAt: new Date(Date.now() + 60_000),
  });
  const state: BudgetState = {
    taskId: 'task-1',
    organizationId: 'org-1',
    executionGeneration: 1,
    limits: { ...ZERO_BUDGET_DIMENSIONS },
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
      return { ok: true, reservation: reservation(input.leaseId), state };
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
