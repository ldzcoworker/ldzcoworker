// =============================================================================
// Durable attempt decision (P29-5.2B.2a)
// =============================================================================
// Pure, deterministic decision: may the runtime start ONE more physical provider
// dispatch for a logical turn, given only durable evidence?
//
// This module does not dispatch, persist, allocate ordinals or classify retryable
// errors — it reuses the runtime's retry taxonomy and reads the shape of durable
// attempt history. Nothing here is invoked by production execution yet.

import type { LeaseSettlementReceipt } from '@ai-coworker/shared';
import type { BudgetDimensions } from './budget.js';

/** Mirrors the durable ProviderAttempt dispatch states (no Mongo dependency). */
export type DurableAttemptState = 'intent' | 'dispatched' | 'settled' | 'uncertain';
export type DurableAttemptOutcome =
  | 'success'
  | 'retryable_failure'
  | 'permanent_failure'
  | 'cancelled'
  | 'unknown';

/**
 * One durable attempt record, structurally compatible with the ProviderAttempt
 * ledger. Only fields that can actually be persisted are modelled here.
 */
export interface DurableAttemptRecord {
  attemptId?: string;
  attemptOrdinal: number;
  dispatchState: DurableAttemptState;
  outcome?: DurableAttemptOutcome;
}

export interface DurableAttemptDecisionInput {
  /** Ordered history for ONE logical turn, as read from the durable ledger. */
  history: DurableAttemptRecord[];
  /** Positive coverage evidence for this session from its creation onwards. */
  historyComplete: boolean;
  /** Configured physical-attempt ceiling for the turn (per-turn, durable). */
  maxPhysicalAttempts: number;
  ownershipValid: boolean;
  deadlineExpired: boolean;
  cancelled: boolean;
  /**
   * Authoritative budget evidence that the last settled attempt's accounting was
   * resolved (settled with a real outcome). The ledger's `usage`/`settledAt` is
   * provenance; this flag represents the accounting authority at decision time.
   */
  budgetSettlement: Pick<VerifiedAttemptAccounting, 'attemptId' | 'disposition'> | null;
  /** Durable evidence that a non-idempotent tool side effect has started. */
  sideEffectStarted: boolean;
  /** Durable evidence that a tool receipt is uncertain. */
  sideEffectUncertain?: boolean;
}

export type DurableAttemptDecision =
  | { action: 'START_FIRST'; nextOrdinal: number; reason: 'NO_HISTORY' }
  | {
      action: 'CONTINUE_RETRY';
      nextOrdinal: number;
      previousOrdinal: number;
      reason: 'RETRYABLE_SETTLED';
    }
  | { action: 'BLOCK_AMBIGUOUS'; attemptOrdinal: number; state: DurableAttemptState; reason: string }
  | { action: 'STOP_PERMANENT'; reason: string }
  | { action: 'STOP_EXHAUSTED'; maxPhysicalAttempts: number; reason: string }
  | { action: 'STOP_ALREADY_SUCCEEDED'; attemptOrdinal: number; reason: string }
  | { action: 'STOP_FENCE_LOST'; reason: string }
  | { action: 'STOP_UNSAFE'; reason: 'CANCELLED' | 'DEADLINE_EXPIRED' | 'SIDE_EFFECT_STARTED' | 'SIDE_EFFECT_UNCERTAIN' | 'SETTLEMENT_UNVERIFIED' }
  | { action: 'STOP_INCONSISTENT'; reason: string };

/** Stable logical-turn identity, derived from the checkpoint-restored turn number. */
export function deriveLogicalTurnId(sessionId: string, turnNumber: number): string {
  return `${sessionId}:${turnNumber}`;
}

/**
 * Next ordinal candidate from durable history. This is an ELIGIBILITY input only:
 * it never authorises a dispatch by itself.
 */
export function nextOrdinalFromHistory(history: DurableAttemptRecord[]): number {
  if (history.length === 0) return 1;
  return Math.max(...history.map((record) => record.attemptOrdinal)) + 1;
}

function isUnresolved(state: DurableAttemptState): boolean {
  return state === 'intent' || state === 'dispatched' || state === 'uncertain';
}

/**
 * History integrity (D8). Never repairs anything: duplicate ordinals, gaps,
 * out-of-order records, unknown states, settled records without an outcome and
 * attempts recorded after a terminal outcome are all inconsistent.
 */
function findInconsistency(history: DurableAttemptRecord[]): string | null {
  const ordinals = history.map((record) => record.attemptOrdinal);
  for (let index = 0; index < ordinals.length; index += 1) {
    if (ordinals[index] !== index + 1) return 'ORDINAL_SEQUENCE_INVALID';
  }
  for (const record of history) {
    if (!['intent', 'dispatched', 'settled', 'uncertain'].includes(record.dispatchState)) {
      return 'UNKNOWN_DISPATCH_STATE';
    }
    if (record.dispatchState === 'settled' && record.outcome === undefined) {
      return 'SETTLED_WITHOUT_OUTCOME';
    }
    if (record.dispatchState === 'settled' && record !== history[history.length - 1] &&
        record.outcome !== 'retryable_failure') return 'ATTEMPT_AFTER_TERMINAL_OUTCOME';
  }
  return null;
}

/**
 * Decide whether another physical attempt may start.
 *
 * Absolute stops are evaluated first (cancellation, deadline, fence), then history
 * integrity, then ambiguity, then terminal outcomes, then safety and the ceiling.
 */
export function decideDurableAttempt(
  input: DurableAttemptDecisionInput
): DurableAttemptDecision {
  const { history } = input;

  if (input.cancelled) return { action: 'STOP_UNSAFE', reason: 'CANCELLED' };
  if (input.deadlineExpired) return { action: 'STOP_UNSAFE', reason: 'DEADLINE_EXPIRED' };
  if (!input.ownershipValid) return { action: 'STOP_FENCE_LOST', reason: 'OWNERSHIP_LOST' };

  if (!Array.isArray(history)) {
    return { action: 'STOP_INCONSISTENT', reason: 'HISTORY_UNVERIFIED' };
  }
  if (!Number.isSafeInteger(input.maxPhysicalAttempts) || input.maxPhysicalAttempts < 1) {
    return { action: 'STOP_INCONSISTENT', reason: 'INVALID_ATTEMPT_CEILING' };
  }

  const inconsistent = findInconsistency(history);
  if (inconsistent) return { action: 'STOP_INCONSISTENT', reason: inconsistent };

  const unresolved = history.find((record) => isUnresolved(record.dispatchState));
  if (unresolved) {
    // An `intent` does NOT prove that no request was sent, and `dispatched` does
    // not prove that one was. Both block automatic dispatch.
    return {
      action: 'BLOCK_AMBIGUOUS',
      attemptOrdinal: unresolved.attemptOrdinal,
      state: unresolved.dispatchState,
      reason: `UNRESOLVED_${unresolved.dispatchState.toUpperCase()}`,
    };
  }

  const last = history[history.length - 1];

  if (last?.dispatchState === 'settled' && last.outcome === 'success') {
    return {
      action: 'STOP_ALREADY_SUCCEEDED',
      attemptOrdinal: last.attemptOrdinal,
      reason: 'CHECKPOINT_AUTHORITY_REQUIRED',
    };
  }
  if (
    last?.dispatchState === 'settled' &&
    (last.outcome === 'permanent_failure' || last.outcome === 'cancelled')
  ) {
    return { action: 'STOP_PERMANENT', reason: `TERMINAL_${last.outcome.toUpperCase()}` };
  }

  // Surviving provenance can establish a stop even when older evidence expired.
  // Only a complete history can establish eligibility.
  if (input.historyComplete !== true) return { action: 'STOP_INCONSISTENT', reason: 'HISTORY_UNVERIFIED' };

  if (input.sideEffectStarted) return { action: 'STOP_UNSAFE', reason: 'SIDE_EFFECT_STARTED' };
  if (input.sideEffectUncertain) return { action: 'STOP_UNSAFE', reason: 'SIDE_EFFECT_UNCERTAIN' };

  if (history.length >= input.maxPhysicalAttempts) {
    return {
      action: 'STOP_EXHAUSTED',
      maxPhysicalAttempts: input.maxPhysicalAttempts,
      reason: 'PHYSICAL_ATTEMPT_CEILING_REACHED',
    };
  }

  if (!last) {
    return { action: 'START_FIRST', nextOrdinal: 1, reason: 'NO_HISTORY' };
  }

  if (last.dispatchState === 'settled' && last.outcome === 'retryable_failure') {
    if (!last.attemptId || input.budgetSettlement?.attemptId !== last.attemptId ||
        input.budgetSettlement.disposition !== 'actual') {
      // A retryable classification without verified accounting is not a licence
      // to dispatch again.
      return { action: 'STOP_UNSAFE', reason: 'SETTLEMENT_UNVERIFIED' };
    }
    return {
      action: 'CONTINUE_RETRY',
      nextOrdinal: nextOrdinalFromHistory(history),
      previousOrdinal: last.attemptOrdinal,
      reason: 'RETRYABLE_SETTLED',
    };
  }

  // Everything else (unknown outcome on a settled record, unsupported shapes) fails
  // closed rather than guessing.
  return { action: 'STOP_INCONSISTENT', reason: 'UNSUPPORTED_HISTORY_SHAPE' };
}
// -----------------------------------------------------------------------------
// Inert AgentLoop ledger port (P29-5.2B.2a)
// -----------------------------------------------------------------------------
// Describes the minimum operations the later wiring increment needs. It is added
// to AgentLoopConfig but NEVER invoked by production execution in this
// increment. The Mongo/Mongoose implementation stays in the worker/database
// packages; these types are structural and dependency-free.

export interface AttemptLedgerScope {
  organizationId: string;
  taskId: string;
  sessionId: string;
  executionGeneration: number;
  logicalTurnId: string;
}

export interface AttemptLedgerHistoryEntry extends DurableAttemptRecord {
  executionGeneration: number;
  attemptId: string;
  providerType: string;
  modelId: string;
}

export interface BeginAttemptInput extends AttemptLedgerScope {
  attemptOrdinal: number;
  providerType: string;
  modelId: string;
  budgetReservationId?: string;
}

export interface AttemptLedgerTransition {
  ok: boolean;
  reason?: string;
  state?: DurableAttemptState;
}

export interface VerifiedAttemptAccounting extends LeaseSettlementReceipt<BudgetDimensions> {
  attemptId: string;
  organizationId: string;
  taskId: string;
  executionGeneration: number;
}

export type BudgetReconciliation =
  | { ok: true; state: DurableAttemptState; evidence: VerifiedAttemptAccounting }
  | { ok: false; reason: 'NOT_FOUND' | 'BUDGET_UNRESOLVED' };

/** Minimum ledger surface for the wiring increment. All calls are scoped. */
export interface AttemptLedgerPort {
  /** Positive proof from the adapter that beginAttempt failed before submitting its insert. */
  intentWriteNotSubmitted?(error: unknown): boolean;
  history(input: AttemptLedgerScope): Promise<{ history: AttemptLedgerHistoryEntry[]; historyComplete: boolean }>;
  beginAttempt(input: BeginAttemptInput): Promise<{ created: boolean; attemptId: string; state: DurableAttemptState }>;
  markDispatched(input: { attemptId: string; scope: AttemptLedgerScope }): Promise<AttemptLedgerTransition>;
  settleAttempt(input: {
    attemptId: string;
    scope: AttemptLedgerScope;
    outcome: Exclude<DurableAttemptOutcome, 'unknown'>;
    usage?: { tokensIn?: number; tokensOut?: number; costUsd?: number };
  }): Promise<AttemptLedgerTransition>;
  markUncertainAttempt(input: {
    attemptId: string;
    scope: AttemptLedgerScope;
    errorCode?: string;
  }): Promise<AttemptLedgerTransition>;
  /** Reconcile provenance from authoritative budget evidence (never re-charges). */
  reconcileFromBudget?(input: { attemptId: string; scope: AttemptLedgerScope }): Promise<BudgetReconciliation>;
}
