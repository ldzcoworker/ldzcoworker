import crypto from 'node:crypto';
import {
  ProviderAttemptModel,
  TURN_ORDINAL_KEY,
  type IProviderAttemptDocument,
  type ProviderAttemptDispatchState,
  type ProviderAttemptOutcome,
} from '../models/provider-attempt.model.js';

/**
 * ProviderAttempt ledger (P29-5.2B.1).
 *
 * Authority split:
 *  • `ExecutionBudget` is the accounting authority (reserve/settle/consumed).
 *  • `ProviderAttempt` is the attempt-provenance authority (who was dispatched,
 *    in which state, with what outcome).
 *
 * Nothing here dispatches a provider request. These primitives exist so that a
 * later increment can wire dispatch safely and so recovery can reason about an
 * attempt that may or may not have reached the provider.
 */

export const ATTEMPT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export class ProviderAttemptIndexError extends Error {
  constructor(readonly code: 'INDEX_NOT_READY' | 'ORDINAL_CONFLICT') {
    super(code);
  }
}

/** Inspect physical indexes even when Mongoose auto-indexing is disabled. */
export async function assertAttemptIndexes(): Promise<void> {
  const indexes = await ProviderAttemptModel.listIndexes();
  const hasUniqueKey = (key: Record<string, number>) => indexes.some((index) =>
    JSON.stringify(index.key) === JSON.stringify(key) &&
    index.unique === true && !index.partialFilterExpression && !index.sparse
  );
  if (!hasUniqueKey(TURN_ORDINAL_KEY) || !hasUniqueKey({ attemptId: 1 }) ||
      indexes.some((index) => index.expireAfterSeconds !== undefined)) {
    throw new ProviderAttemptIndexError('INDEX_NOT_READY');
  }
}

/** Offline, idempotent migration. Stop older binaries before invoking this. */
export async function prepareAttemptIndexes(): Promise<void> {
  await ProviderAttemptModel.createCollection();
  const legacy = (await ProviderAttemptModel.listIndexes()).find(
    (index) => index.name === 'expiresAt_1' && JSON.stringify(index.key) === '{"expiresAt":1}' &&
      index.expireAfterSeconds !== undefined
  );
  if (legacy) await ProviderAttemptModel.collection.dropIndex('expiresAt_1');

  const conflicts = await ProviderAttemptModel.aggregate([
    { $group: { _id: {
      organizationId: '$organizationId', taskId: '$taskId', sessionId: '$sessionId',
      logicalTurnId: '$logicalTurnId', attemptOrdinal: '$attemptOrdinal',
    }, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 1 },
  ]).allowDiskUse(true);
  if (conflicts.length) throw new ProviderAttemptIndexError('ORDINAL_CONFLICT');
  try {
    await ProviderAttemptModel.createIndexes();
  } catch (error) {
    if ((error as { code?: number }).code === 11000) throw new ProviderAttemptIndexError('ORDINAL_CONFLICT');
    throw error;
  }
  await assertAttemptIndexes();
}

const ALLOWED_TRANSITIONS: Record<ProviderAttemptDispatchState, ProviderAttemptDispatchState[]> = {
  intent: ['dispatched', 'uncertain'],
  dispatched: ['settled', 'uncertain'],
  // Reconciliation may close an uncertain attempt ONLY with authoritative budget
  // evidence; it can never become `dispatched` again (no replay).
  uncertain: ['settled'],
  settled: [],
};

export interface AttemptIdentityInput {
  organizationId: string;
  taskId: string;
  sessionId: string;
  executionGeneration: number;
  logicalTurnId: string;
  attemptOrdinal: number;
}

/**
 * Deterministic attempt identity: retrying the same persistence operation targets
 * the same document (idempotent upsert), while a new physical dispatch has a new
 * ordinal and therefore a new id. No secret material is hashed.
 */
export function deriveAttemptId(input: AttemptIdentityInput): string {
  const material = [
    input.organizationId,
    input.taskId,
    input.sessionId,
    String(input.executionGeneration),
    input.logicalTurnId,
    String(input.attemptOrdinal),
  ].join('|');
  return crypto.createHash('sha256').update(material).digest('hex').slice(0, 48);
}

/** Pure transition guard, exposed for tests and callers. */
export function canTransition(
  from: ProviderAttemptDispatchState,
  to: ProviderAttemptDispatchState
): boolean {
  return ALLOWED_TRANSITIONS[from]?.includes(to) ?? false;
}

export type AttemptTransitionReason =
  | 'OK'
  | 'ILLEGAL_TRANSITION'
  | 'STATE_CHANGED'
  | 'GENERATION_MISMATCH'
  | 'NOT_FOUND'
  | 'UNKNOWN_STATE';

export interface AttemptTransitionResult {
  ok: boolean;
  reason: AttemptTransitionReason;
  state?: ProviderAttemptDispatchState;
}

/**
 * Record dispatch preparation and its budget reservation. Idempotent: replaying
 * the same identity with the same reservation returns `existing: true` and does
 * not reset an advanced state.
 */
export async function beginAttempt(input: AttemptIdentityInput & {
  providerType: string;
  modelId: string;
  budgetReservationId?: string;
}): Promise<{ created: boolean; attemptId: string; state: ProviderAttemptDispatchState }> {
  const attemptId = deriveAttemptId(input);
  await assertAttemptIndexes();
  const existing = await ProviderAttemptModel.findOne({ attemptId }).lean();
  if (existing) {
    return {
      created: false,
      attemptId,
      state: existing.dispatchState as ProviderAttemptDispatchState,
    };
  }

  try {
    const doc = await ProviderAttemptModel.create({
      attemptId,
      organizationId: input.organizationId,
      taskId: input.taskId,
      sessionId: input.sessionId,
      executionGeneration: input.executionGeneration,
      logicalTurnId: input.logicalTurnId,
      attemptOrdinal: input.attemptOrdinal,
      providerType: input.providerType,
      modelId: input.modelId,
      dispatchState: 'intent',
      ...(input.budgetReservationId ? { budgetReservationId: input.budgetReservationId } : {}),
    });
    return { created: true, attemptId, state: doc.dispatchState as ProviderAttemptDispatchState };
  } catch (error) {
    // Concurrent duplicate creation: the unique identity index made exactly one
    // insert win; return the durable state rather than failing the caller.
    if ((error as { code?: number }).code === 11000) {
      const doc = await ProviderAttemptModel.findOne({ attemptId }).lean();
      if (!doc) throw new ProviderAttemptIndexError('ORDINAL_CONFLICT');
      return {
        created: false,
        attemptId,
        state: doc.dispatchState,
      };
    }
    throw error;
  }
}

/**
 * CAS transition bound to the execution generation.
 *
 * A stale generation can never mutate an attempt (fencing). A concurrent writer
 * that lost the race receives `STATE_CHANGED` and must re-read.
 */
export async function transitionAttempt(input: {
  attemptId: string;
  organizationId: string;
  executionGeneration: number;
  to: ProviderAttemptDispatchState;
  outcome?: ProviderAttemptOutcome;
  usage?: { tokensIn?: number; tokensOut?: number; costUsd?: number };
  errorCode?: string;
}): Promise<AttemptTransitionResult> {
  const current = await ProviderAttemptModel.findOne({
    attemptId: input.attemptId,
    organizationId: input.organizationId,
  }).lean();
  if (!current) return { ok: false, reason: 'NOT_FOUND' };
  if (current.executionGeneration !== input.executionGeneration) {
    return { ok: false, reason: 'GENERATION_MISMATCH' };
  }
  const from = current.dispatchState as ProviderAttemptDispatchState;
  if (!['intent', 'dispatched', 'settled', 'uncertain'].includes(from)) {
    return { ok: false, reason: 'UNKNOWN_STATE' };
  }
  if (!canTransition(from, input.to)) {
    return { ok: false, reason: 'ILLEGAL_TRANSITION', state: from };
  }

  const now = new Date();
  const updated = await ProviderAttemptModel.findOneAndUpdate(
    {
      attemptId: input.attemptId,
      organizationId: input.organizationId,
      executionGeneration: input.executionGeneration,
      dispatchState: from,
    },
    {
      $set: {
        dispatchState: input.to,
        ...(input.to === 'dispatched' ? { dispatchedAt: now } : {}),
        ...(input.outcome ? { outcome: input.outcome } : {}),
        ...(input.usage ? { usage: input.usage } : {}),
        ...(input.errorCode ? { errorCode: input.errorCode.slice(0, 80) } : {}),
        ...(input.to === 'settled' ? { settledAt: now } : {}),
      },
    },
    { new: true }
  ).lean();

  if (!updated) return { ok: false, reason: 'STATE_CHANGED', state: from };
  return { ok: true, reason: 'OK', state: input.to };
}

/** Transition input without the target state (wrappers supply it). */
export type AttemptTransitionInput = Omit<Parameters<typeof transitionAttempt>[0], 'to'>;

/** Convenience wrappers (explicit intent at call sites). */
export const markDispatched = (input: AttemptTransitionInput) =>
  transitionAttempt({ ...input, to: 'dispatched' });

export const settleAttempt = (
  input: AttemptTransitionInput & { outcome: ProviderAttemptOutcome }
) => transitionAttempt({ ...input, to: 'settled' });

export const markUncertainAttempt = (
  input: AttemptTransitionInput & { errorCode?: string; outcome?: ProviderAttemptOutcome }
) =>
  transitionAttempt({
    ...input,
    to: 'uncertain',
    outcome: input.outcome ?? 'unknown',
    ...(input.errorCode ? { errorCode: input.errorCode } : {}),
  });

export type UnresolvedAction =
  | 'none'
  | 'await_lease'
  | 'mark_uncertain'
  | 'reconcile_settled'
  | 'reconcile_required';

/**
 * Pure conservative decision for an unresolved attempt.
 *
 * It NEVER returns "retry": an attempt that may have reached the provider cannot
 * be replayed from an unresolved ledger row alone. The caller supplies the
 * authoritative budget evidence.
 */
export function decideUnresolvedAttempt(input: {
  state: ProviderAttemptDispatchState;
  ageMs: number;
  leaseTtlMs: number;
  budgetSettled: boolean;
  budgetUncertain: boolean;
}): { action: UnresolvedAction; reason: string } {
  if (input.state === 'settled') return { action: 'none', reason: 'ALREADY_SETTLED' };

  if (input.state === 'intent') {
    // No dispatch is proven, but it is not disproven either: wait for the budget
    // lease to expire, then record uncertainty (never "failed").
    return input.ageMs < input.leaseTtlMs
      ? { action: 'await_lease', reason: 'INTENT_LEASE_HELD' }
      : { action: 'mark_uncertain', reason: 'INTENT_UNRESOLVED' };
  }

  if (input.state === 'dispatched') {
    if (input.budgetSettled) return { action: 'reconcile_settled', reason: 'BUDGET_AUTHORITATIVE' };
    if (input.budgetUncertain) return { action: 'mark_uncertain', reason: 'BUDGET_UNCERTAIN' };
    return input.ageMs < input.leaseTtlMs
      ? { action: 'await_lease', reason: 'DISPATCH_LEASE_HELD' }
      : { action: 'mark_uncertain', reason: 'DISPATCH_UNRESOLVED' };
  }

  // `uncertain`: only human/authoritative reconciliation may close it.
  return { action: 'reconcile_required', reason: 'UNCERTAIN_NEEDS_EVIDENCE' };
}

/** Bounded, tenant-scoped query of attempts that are not durably resolved. */
export async function listUnresolvedAttempts(input: {
  organizationId: string;
  taskId?: string;
  sessionId?: string;
  limit?: number;
}): Promise<
  Array<{
    attemptId: string;
    taskId: string;
    sessionId: string;
    executionGeneration: number;
    providerType: string;
    modelId: string;
    dispatchState: ProviderAttemptDispatchState;
    createdAt: Date;
    budgetReservationId?: string;
  }>
> {
  const filter: Record<string, unknown> = {
    organizationId: input.organizationId,
    dispatchState: { $in: ['intent', 'dispatched', 'uncertain'] },
  };
  if (input.taskId) filter.taskId = input.taskId;
  if (input.sessionId) filter.sessionId = input.sessionId;

  const docs = await ProviderAttemptModel.find(filter)
    .sort({ createdAt: 1 })
    .limit(Math.min(Math.max(input.limit ?? 50, 1), 200))
    .lean();

  return docs.map((doc) => ({
    attemptId: doc.attemptId,
    taskId: doc.taskId.toString(),
    sessionId: doc.sessionId.toString(),
    executionGeneration: doc.executionGeneration,
    providerType: doc.providerType,
    modelId: doc.modelId,
    dispatchState: doc.dispatchState as ProviderAttemptDispatchState,
    createdAt: doc.createdAt,
    ...(doc.budgetReservationId ? { budgetReservationId: doc.budgetReservationId } : {}),
  }));
}

/** Attempt history for provenance views (bounded; never exposed publicly yet). */
export async function listAttemptsForTask(input: {
  organizationId: string;
  taskId: string;
  limit?: number;
}): Promise<
  Array<{
    attemptId: string;
    providerType: string;
    modelId: string;
    dispatchState: ProviderAttemptDispatchState;
    outcome?: ProviderAttemptOutcome;
    createdAt: Date;
    settledAt?: Date;
  }>
> {
  const docs = await ProviderAttemptModel.find({
    organizationId: input.organizationId,
    taskId: input.taskId,
  })
    .sort({ createdAt: 1 })
    .limit(Math.min(Math.max(input.limit ?? 100, 1), 500))
    .lean();

  return docs.map((doc) => ({
    attemptId: doc.attemptId,
    providerType: doc.providerType,
    modelId: doc.modelId,
    dispatchState: doc.dispatchState as ProviderAttemptDispatchState,
    ...(doc.outcome ? { outcome: doc.outcome } : {}),
    createdAt: doc.createdAt,
    ...(doc.settledAt ? { settledAt: doc.settledAt } : {}),
  }));
}

/** Legacy policy classifier for inspecting old timestamps. Never authorizes deletion. */
export function isRetentionEligible(doc: {
  dispatchState: ProviderAttemptDispatchState;
  expiresAt?: Date | null;
}): boolean {
  return doc.dispatchState === 'settled' && Boolean(doc.expiresAt);
}

export type { ProviderAttemptDispatchState, ProviderAttemptOutcome };
export type ProviderAttemptDocument = IProviderAttemptDocument;
