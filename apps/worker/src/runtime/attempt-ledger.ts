// =============================================================================
// Mongo-backed AttemptLedgerPort (P29-5.2B.2b.1)
// =============================================================================
// Worker storage adapter for the explicitly pinned provider protocol.
//
// Authority split: ExecutionBudget stays the accounting authority; this adapter
// only reads budget state to decide whether settlement can be *proven* for a
// specific lease. It never writes budget state and never fabricates an outcome.
//
// History spans generations of one scoped turn. Writes retain their generation fence.

import type {
  AttemptLedgerHistoryEntry,
  AttemptLedgerPort,
  AttemptLedgerScope,
  AttemptLedgerTransition,
  BeginAttemptInput,
  DurableAttemptState,
  ProviderLedgerProtocol,
  PassiveProviderRecorder,
} from '@ai-coworker/agent-runtime';
import {
  ProviderAttemptModel,
  AgentSessionModel,
  ExecutionBudgetModel,
  ToolExecutionReceiptModel,
  exactSettlementReceipt,
  assertAttemptIndexes,
  ProviderAttemptIndexError,
  deriveAttemptId,
  transitionAttempt,
} from '@ai-coworker/database';
import { assertExecutionOwnership } from './ports.js';
import { readProviderFrontier } from '@ai-coworker/database';
import { CircuitBreaker, type AdmissionEvent } from '@ai-coworker/agent-runtime';
import { admissionMetrics } from '../observability/provider-admission.js';
import { resolveFallbackCandidate } from './fallback-candidate.js';

export type AttemptLedgerErrorCode =
  | 'INVALID_SCOPE'
  | 'TURN_SCOPE_MISMATCH'
  | 'SCOPE_MISMATCH'
  | 'NOT_FOUND'
  | 'ILLEGAL_TRANSITION'
  | 'STATE_CHANGED'
  | 'GENERATION_MISMATCH'
  | 'INDEX_NOT_READY'
  | 'ORDINAL_CONFLICT'
  | 'HISTORY_OVERFLOW'
  | 'STORAGE_ERROR';

/** Typed adapter error: callers never see raw driver output. */
export class AttemptLedgerError extends Error {
  readonly code: AttemptLedgerErrorCode;

  constructor(code: AttemptLedgerErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'AttemptLedgerError';
    this.code = code;
  }
}

const OBJECT_ID = /^[0-9a-fA-F]{24}$/;
class IntentNotSubmitted extends AttemptLedgerError {}
const HISTORY_LIMIT = 50;

/**
 * Validate the scope before touching the database.
 *
 * The logical turn id must belong to the supplied session (`sessionId:turnNumber`),
 * which prevents a caller from writing an attempt into another session's turn.
 */
export function assertScope(scope: AttemptLedgerScope): void {
  if (
    !OBJECT_ID.test(scope.organizationId) ||
    !OBJECT_ID.test(scope.taskId) ||
    !OBJECT_ID.test(scope.sessionId) ||
    !Number.isInteger(scope.executionGeneration) ||
    scope.executionGeneration < 0
  ) {
    throw new AttemptLedgerError('INVALID_SCOPE');
  }

  const prefix = `${scope.sessionId}:`;
  if (!scope.logicalTurnId.startsWith(prefix)) {
    throw new AttemptLedgerError('TURN_SCOPE_MISMATCH');
  }
  const turnSuffix = scope.logicalTurnId.slice(prefix.length);
  if (!/^[1-9][0-9]*$/.test(turnSuffix)) {
    throw new AttemptLedgerError('TURN_SCOPE_MISMATCH');
  }
}

function turnFilter(scope: AttemptLedgerScope) {
  return {
    organizationId: scope.organizationId,
    taskId: scope.taskId,
    sessionId: scope.sessionId,
    logicalTurnId: scope.logicalTurnId,
  };
}

export type AttemptLedgerTransitionReason =
  | 'OK'
  | 'NOT_FOUND'
  | 'ILLEGAL_TRANSITION'
  | 'STATE_CHANGED'
  | 'GENERATION_MISMATCH'
  | 'STORAGE_ERROR';

function mapReason(reason: string | undefined): AttemptLedgerTransitionReason {
  switch (reason) {
    case 'OK':
    case 'NOT_FOUND':
    case 'ILLEGAL_TRANSITION':
    case 'STATE_CHANGED':
    case 'GENERATION_MISMATCH':
      return reason;
    default:
      return 'STORAGE_ERROR';
  }
}

function toTransition(result: {
  ok: boolean;
  reason?: string;
  state?: DurableAttemptState;
}): AttemptLedgerTransition {
  return {
    ok: result.ok,
    ...(result.reason ? { reason: mapReason(result.reason) } : {}),
    ...(result.state ? { state: result.state } : {}),
  };
}

/**
 * Load an attempt and prove it belongs to the supplied scope. Returns null when it
 * is absent; throws SCOPE_MISMATCH when it exists under a different scope.
 */
async function loadScoped(attemptId: string, scope: AttemptLedgerScope) {
  assertScope(scope);
  let doc;
  try {
    doc = await ProviderAttemptModel.findOne({ attemptId }).lean();
  } catch {
    throw new AttemptLedgerError('STORAGE_ERROR');
  }
  if (!doc) return null;

  const sameIdentity =
    doc.organizationId.toString() === scope.organizationId &&
    doc.taskId.toString() === scope.taskId &&
    doc.sessionId.toString() === scope.sessionId &&
    doc.logicalTurnId === scope.logicalTurnId;

  if (!sameIdentity) throw new AttemptLedgerError('SCOPE_MISMATCH');
  // Same identity but a different generation is a fence loss, reported distinctly
  // so callers do not confuse it with a tenant/task violation.
  if (doc.executionGeneration !== scope.executionGeneration) {
    throw new AttemptLedgerError('GENERATION_MISMATCH');
  }
  return doc;
}

function readBudget(taskId: string, organizationId: string) {
  // Lean projection preserves missing fields on legacy or malformed receipts.
  return ExecutionBudgetModel.findOne({ taskId, organizationId })
    .select('executionGeneration activeLease.leaseId settlementReceipts').lean().exec();
}

export interface AttemptLedgerPortDeps {
  readBudget: typeof readBudget;
  assertWriter?: (scope: AttemptLedgerScope) => Promise<void>;
}

export const defaultAttemptLedgerDeps: AttemptLedgerPortDeps = {
  readBudget,
};

export function createProviderLedgerProtocol(): ProviderLedgerProtocol {
  return {
    ledger: createAttemptLedgerPort({ readBudget, async assertWriter(scope) {
      if (!(await assertExecutionOwnership({ ...scope, generation: scope.executionGeneration })))
        throw new AttemptLedgerError('GENERATION_MISMATCH');
    } }),
    async sideEffects({ taskId, organizationId }, retry) {
      // Receipts lack a reliable turn or tool idempotence classification. Any prior
      // receipt blocks a retry; unresolved effects also block a first call on a later turn.
      const scope = { taskId, organizationId };
      const unresolved = await ToolExecutionReceiptModel.exists({ ...scope,
        $or: [{ status: { $in: ['running', 'interrupted'] } }, { uncertain: true }] });
      return { sideEffectUncertain: Boolean(unresolved),
        sideEffectStarted: retry && Boolean(await ToolExecutionReceiptModel.exists(scope)) };
    },
  };
}

/** Internal composition for explicitly versioned tasks. Never installed by the default host. */
export function createFallbackProviderProtocol(recorder?: PassiveProviderRecorder): ProviderLedgerProtocol {
  return { ...createProviderLedgerProtocol(), fallback: {
    read:scope=>readProviderFrontier(scope, true), resolve:recorder ? (org,target,request)=>resolveFallbackCandidate(org,target,request,recorder) : resolveFallbackCandidate
  }};
}

/** Internal explicit pinned-v2 composition. Each construction starts a fresh breaker. */
export function createEnforcingProviderProtocol(options: {
  clock?: () => number;
  bounds?: ConstructorParameters<typeof CircuitBreaker>[1];
  sink?: (event: AdmissionEvent) => void;
} = {}): ProviderLedgerProtocol {
  const store = new CircuitBreaker(options.clock ?? (() => performance.now()), options.bounds);
  const sink = options.sink ?? admissionMetrics();
  return { ...createProviderLedgerProtocol(), fallback: {
    read: scope => readProviderFrontier(scope,true),
    resolve: (org,target,request) => resolveFallbackCandidate(org,target,request,undefined,{store,sink}),
  }};
}

/** Build the production adapter. It has no side effects until invoked. */
export function createAttemptLedgerPort(
  deps: AttemptLedgerPortDeps = defaultAttemptLedgerDeps
): AttemptLedgerPort {
  return {
    intentWriteNotSubmitted: error => error instanceof IntentNotSubmitted,
    async history(scope: AttemptLedgerScope) {
      assertScope(scope);
      try {
        await assertAttemptIndexes();
        const covered = await AgentSessionModel.exists({
          _id: scope.sessionId, taskId: scope.taskId, organizationId: scope.organizationId,
          attemptHistoryFromStart: true,
        });
        const docs = await ProviderAttemptModel.find(turnFilter(scope))
          .sort({ attemptOrdinal: 1 })
          .limit(HISTORY_LIMIT + 1)
          .lean();
        if (docs.length > HISTORY_LIMIT) throw new AttemptLedgerError('HISTORY_OVERFLOW');
        const history: AttemptLedgerHistoryEntry[] = docs.map((doc) => ({
          attemptId: doc.attemptId,
          attemptOrdinal: doc.attemptOrdinal,
          executionGeneration: doc.executionGeneration,
          dispatchState: doc.dispatchState,
          ...(doc.outcome ? { outcome: doc.outcome } : {}),
          providerType: doc.providerType,
          modelId: doc.modelId,
        }));
        return { history, historyComplete: Boolean(covered) };
      } catch (error) {
        if (error instanceof AttemptLedgerError) throw error;
        if (error instanceof ProviderAttemptIndexError) throw new AttemptLedgerError(error.code);
        throw new AttemptLedgerError('STORAGE_ERROR');
      }
    },

    async beginAttempt(input: BeginAttemptInput) {
      const { attemptOrdinal, providerType, modelId, budgetReservationId } = input;
      assertScope(input);
      if (!Number.isInteger(attemptOrdinal) || attemptOrdinal < 1) {
        throw new AttemptLedgerError('INVALID_SCOPE');
      }

      const attemptId = deriveAttemptId({
        organizationId: input.organizationId,
        taskId: input.taskId,
        sessionId: input.sessionId,
        executionGeneration: input.executionGeneration,
        logicalTurnId: input.logicalTurnId,
        attemptOrdinal,
      });

      try {
        await assertAttemptIndexes();
      } catch (error) {
        throw new IntentNotSubmitted(error instanceof ProviderAttemptIndexError ? error.code : 'STORAGE_ERROR');
      }
      const existing = await loadScoped(attemptId, input).catch((error: unknown) => {
        throw new IntentNotSubmitted(error instanceof AttemptLedgerError ? error.code : 'STORAGE_ERROR');
      });
      if (existing) {
        return {
          created: false,
          attemptId,
          state: existing.dispatchState as DurableAttemptState,
        };
      }

      await deps.assertWriter?.(input);
      try {
        const doc = await ProviderAttemptModel.create({
          attemptId,
          organizationId: input.organizationId,
          taskId: input.taskId,
          sessionId: input.sessionId,
          executionGeneration: input.executionGeneration,
          logicalTurnId: input.logicalTurnId,
          attemptOrdinal,
          providerType,
          modelId,
          dispatchState: 'intent',
          // The ACTUAL per-attempt lease id from the budget authority. It is never
          // reconstructed from session/turn.
          ...(budgetReservationId ? { budgetReservationId } : {}),
        });
        return {
          created: true,
          attemptId,
          state: doc.dispatchState as DurableAttemptState,
        };
      } catch (error) {
        // A concurrent duplicate is a persistence conflict, not dispatch permission.
        if ((error as { code?: number }).code === 11000) {
          const doc = await loadScoped(attemptId, input);
          if (!doc) throw new AttemptLedgerError('ORDINAL_CONFLICT');
          return {
            created: false,
            attemptId,
            state: doc.dispatchState,
          };
        }
        throw new AttemptLedgerError('STORAGE_ERROR');
      }
    },

    async markDispatched({ attemptId, scope }) {
      await loadScoped(attemptId, scope);
      await deps.assertWriter?.(scope);
      const result = await transitionAttempt({
        attemptId,
        organizationId: scope.organizationId,
        executionGeneration: scope.executionGeneration,
        to: 'dispatched',
      });
      return toTransition(result);
    },

    async settleAttempt({ attemptId, scope, outcome, usage }) {
      await loadScoped(attemptId, scope);
      await deps.assertWriter?.(scope);
      const result = await transitionAttempt({
        attemptId,
        organizationId: scope.organizationId,
        executionGeneration: scope.executionGeneration,
        to: 'settled',
        outcome,
        ...(usage ? { usage } : {}),
      });
      return toTransition(result);
    },

    async markUncertainAttempt({ attemptId, scope, errorCode }) {
      await loadScoped(attemptId, scope);
      await deps.assertWriter?.(scope);
      const result = await transitionAttempt({
        attemptId,
        organizationId: scope.organizationId,
        executionGeneration: scope.executionGeneration,
        to: 'uncertain',
        outcome: 'unknown',
        ...(errorCode ? { errorCode } : {}),
      });
      return toTransition(result);
    },

    /** Read accounting for this exact lease without changing provenance or consumption. */
    async reconcileFromBudget({ attemptId, scope }) {
      const doc = await loadScoped(attemptId, scope);
      if (!doc) return { ok: false, reason: 'NOT_FOUND' };

      const unresolved = { ok: false, reason: 'BUDGET_UNRESOLVED' } as const;
      const leaseId = doc.budgetReservationId;
      if (!leaseId) return unresolved;
      try {
        const budget = await deps.readBudget(scope.taskId, scope.organizationId);
        if (!budget || !Number.isSafeInteger(budget.executionGeneration) ||
            budget.executionGeneration < scope.executionGeneration || budget.activeLease?.leaseId === leaseId ||
            !Array.isArray(budget.settlementReceipts)) return unresolved;
        const receipt = exactSettlementReceipt(budget.settlementReceipts, leaseId, scope.sessionId, scope.executionGeneration);
        if (!receipt) return unresolved;
        if (await ProviderAttemptModel.exists({
          organizationId: scope.organizationId, taskId: scope.taskId, budgetReservationId: leaseId,
          attemptId: { $ne: attemptId },
        })) return unresolved;
        return { ok: true, state: doc.dispatchState, evidence: {
          schemaVersion: 1, attemptId, taskId: scope.taskId, organizationId: scope.organizationId, leaseId,
          executionGeneration: scope.executionGeneration, sessionId: receipt.sessionId,
          disposition: receipt.disposition, charged: receipt.charged, settledAt: receipt.settledAt,
        } };
      } catch {
        throw new AttemptLedgerError('STORAGE_ERROR');
      }
    },
  };
}
