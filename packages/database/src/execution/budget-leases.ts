// =============================================================================
// Budget Lease Inspection & Conservative Reconciliation (P29-3g.3)
// =============================================================================
// An ExecutionBudget holds at most one exclusive lease. When its owner dies the
// lease expires. The budget service has always refused to *steal* such a lease
// (recovery must settle or mark it uncertain first); this module performs that
// reconciliation, once, with generation-safe accounting.
//
// Conservatism rules:
//   • A live (unexpired) lease is never touched — its owner may still settle.
//   • Reconciliation charges the FULL reservation and flags the budget uncertain.
//     A provider request is dispatched immediately after a reservation, so from
//     persisted state we can never prove that nothing was charged. Charging the
//     reservation is the only safe direction.
//   • Consumed dimensions are only incremented, never reset, and limits are
//     never raised.
//   • The CAS pins (taskId, organizationId, executionGeneration, leaseId), so a
//     stale reconciler can neither target a newer generation's lease nor
//     double-charge the same one.

import mongoose from 'mongoose';
import { ExecutionBudgetModel, type BudgetLease } from '../models/execution-budget.model.js';
import type { LeaseSettlementReceipt } from '@ai-coworker/shared';

export const SETTLEMENT_RECEIPT_LIMIT = 512;

/** One exclusive active lease owns the next free slot until it is finalized. */
export function availableReceiptSlot(leaseId: string) {
  return {
    [`settlementReceipts.${SETTLEMENT_RECEIPT_LIMIT - 1}`]: { $exists: false },
    'settlementReceipts.leaseId': { $ne: leaseId },
    $or: [{ settlementReceipts: { $exists: false } }, { settlementReceipts: { $type: 'array' as const } }],
  };
}

export function settlementReceipt(
  lease: Pick<BudgetLease, 'leaseId' | 'executionGeneration' | 'sessionId'>,
  disposition: LeaseSettlementReceipt<BudgetLeaseDimensions>['disposition'],
  charged: BudgetLeaseDimensions,
  settledAt = new Date()
): LeaseSettlementReceipt<BudgetLeaseDimensions> {
  return {
    schemaVersion: 1, leaseId: lease.leaseId, executionGeneration: lease.executionGeneration ?? null,
    ...(lease.sessionId !== undefined ? { sessionId: lease.sessionId } : {}),
    disposition, charged, settledAt,
  };
}

export interface BudgetLeaseDimensions {
  turns: number;
  providerCalls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costMicros: number;
  toolCalls: number;
}

export const BUDGET_LEASE_DIMENSIONS: readonly (keyof BudgetLeaseDimensions)[] = [
  'turns',
  'providerCalls',
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'costMicros',
  'toolCalls',
] as const;

const ZERO_LEASE_DIMENSIONS: BudgetLeaseDimensions = {
  turns: 0,
  providerCalls: 0,
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  costMicros: 0,
  toolCalls: 0,
};

/** Read-only validation shared by dispatch reconciliation and the API recovery sweep. */
export function exactSettlementReceipt(
  receipts: LeaseSettlementReceipt<BudgetLeaseDimensions>[] | undefined,
  leaseId: string, sessionId: string, generation: number
) {
  if (!Array.isArray(receipts)) return undefined;
  const matches = receipts.filter(r => r?.leaseId === leaseId);
  const r = matches[0];
  if (matches.length !== 1 || r?.schemaVersion !== 1 || r.executionGeneration !== generation ||
      (r.sessionId !== undefined && r.sessionId !== sessionId) ||
      !['actual', 'conservative', 'released_unused'].includes(r.disposition) ||
      !(r.settledAt instanceof Date) || !Number.isFinite(r.settledAt.getTime()) ||
      !BUDGET_LEASE_DIMENSIONS.every(k => Number.isFinite(r.charged?.[k]) && r.charged[k] >= 0 &&
        (r.disposition !== 'released_unused' || r.charged[k] === 0))) return undefined;
  return r;
}

/**
 * Read a persisted dimension set field by field. Mongoose subdocuments are not
 * spreadable, so `{...doc.estimated}` would read zeros.
 */
export function readLeaseDimensions(
  source: Partial<BudgetLeaseDimensions> | null | undefined
): BudgetLeaseDimensions {
  const result = { ...ZERO_LEASE_DIMENSIONS };
  if (!source) return result;
  for (const key of BUDGET_LEASE_DIMENSIONS) {
    const value = (source as Record<string, unknown>)[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      result[key] = value;
    }
  }
  return result;
}

function oid(value: string): mongoose.Types.ObjectId | null {
  if (!mongoose.Types.ObjectId.isValid(value)) return null;
  return new mongoose.Types.ObjectId(value);
}

export interface BudgetLeaseSnapshot {
  leaseId: string;
  createdAt: Date;
  expiresAt: Date;
  expired: boolean;
  estimated: BudgetLeaseDimensions;
}

export interface BudgetInspection {
  status: 'active' | 'exhausted' | 'completed';
  exhaustedReason?: string;
  uncertain: boolean;
  executionGeneration: number;
  limits: BudgetLeaseDimensions;
  consumed: BudgetLeaseDimensions;
  lease: BudgetLeaseSnapshot | null;
}

/** Tenant-scoped, read-only view used by recovery decisions. */
export async function inspectBudget(input: {
  taskId: string;
  organizationId: string;
  now?: Date;
}): Promise<BudgetInspection | null> {
  const taskOid = oid(input.taskId);
  const orgOid = oid(input.organizationId);
  if (!taskOid || !orgOid) return null;

  const doc = await ExecutionBudgetModel.findOne({
    taskId: taskOid,
    organizationId: orgOid,
  }).lean();
  if (!doc) return null;

  const now = input.now ?? new Date();
  const lease = doc.activeLease as
    | {
        leaseId: string;
        createdAt: Date;
        expiresAt: Date;
        estimated?: Partial<BudgetLeaseDimensions>;
      }
    | null
    | undefined;

  return {
    status: doc.status,
    ...(doc.exhaustedReason ? { exhaustedReason: doc.exhaustedReason } : {}),
    uncertain: Boolean(doc.uncertain),
    executionGeneration: doc.executionGeneration,
    limits: readLeaseDimensions(doc.limits),
    consumed: readLeaseDimensions(doc.consumed),
    lease: lease
      ? {
          leaseId: lease.leaseId,
          createdAt: lease.createdAt,
          expiresAt: lease.expiresAt,
          expired: new Date(lease.expiresAt).getTime() <= now.getTime(),
          estimated: readLeaseDimensions(lease.estimated),
        }
      : null,
  };
}

export type LeaseReconciliationResult =
  | {
      ok: true;
      leaseId: string;
      outcome: 'UNKNOWN_USAGE';
      charged: BudgetLeaseDimensions;
      consumed: BudgetLeaseDimensions;
    }
  | {
      ok: false;
      reason:
        | 'NOT_FOUND'
        | 'NO_LEASE'
        | 'LEASE_ACTIVE'
        | 'NOT_CURRENT_GENERATION'
        | 'LOST_RACE';
    };

/**
 * Conservatively reconcile an EXPIRED budget lease.
 *
 * The reservation is charged in full and the budget is flagged uncertain: the
 * provider may already have processed the request. The lease is then cleared so
 * the next attempt can acquire budget. Cleared ≠ discarded: the audit trail
 * (`lastReconciled`) and `uncertain` preserve the fact that the outcome is not
 * proven.
 */
export async function reconcileExpiredBudgetLease(input: {
  taskId: string;
  organizationId: string;
  /** The task's current (authoritative) execution generation. */
  executionGeneration: number;
  now?: Date;
  reason?: string;
  expectedLease?: { leaseId: string; sessionId: string; executionGeneration: number };
}): Promise<LeaseReconciliationResult> {
  const taskOid = oid(input.taskId);
  const orgOid = oid(input.organizationId);
  if (!taskOid || !orgOid) return { ok: false, reason: 'NOT_FOUND' };

  const now = input.now ?? new Date();
  const doc = await ExecutionBudgetModel.findOne({
    taskId: taskOid,
    organizationId: orgOid,
  }).lean();
  if (!doc) return { ok: false, reason: 'NOT_FOUND' };

  const lease = doc.activeLease;
  if (!lease) return { ok: false, reason: 'NO_LEASE' };
  const expected = input.expectedLease;
  if (expected && (lease.leaseId !== expected.leaseId || lease.sessionId !== expected.sessionId ||
      lease.executionGeneration !== expected.executionGeneration)) return { ok: false, reason: 'LOST_RACE' };
  if (new Date(lease.expiresAt).getTime() > now.getTime()) {
    // The owner may still settle: never touch a lease that has not expired.
    return { ok: false, reason: 'LEASE_ACTIVE' };
  }
  if (doc.executionGeneration !== input.executionGeneration) {
    return { ok: false, reason: 'NOT_CURRENT_GENERATION' };
  }

  const charged = readLeaseDimensions(lease.estimated);
  const $inc: Record<string, number> = { version: 1 };
  for (const key of BUDGET_LEASE_DIMENSIONS) {
    if (charged[key] > 0) $inc[`consumed.${key}`] = charged[key];
  }

  const updated = await ExecutionBudgetModel.findOneAndUpdate(
    {
      _id: doc._id,
      organizationId: orgOid,
      executionGeneration: input.executionGeneration,
      'activeLease.leaseId': lease.leaseId,
      ...(expected ? { 'activeLease.sessionId': expected.sessionId,
        'activeLease.executionGeneration': expected.executionGeneration } : {}),
      'activeLease.expiresAt': { $lte: now },
      ...availableReceiptSlot(lease.leaseId),
    },
    {
      $inc,
      $push: { settlementReceipts: settlementReceipt(lease, 'conservative', charged, now) },
      $set: {
        activeLease: null,
        uncertain: true,
        lastReconciled: {
          leaseId: lease.leaseId,
          at: now,
          outcome: 'UNKNOWN_USAGE',
          reason: (input.reason ?? 'EXPIRED_LEASE').slice(0, 100),
          charged,
        },
      },
    },
    { new: true }
  ).lean();

  if (!updated) {
    // The owner settled first, or another reconciler won. Either way nothing
    // else may be done here.
    return { ok: false, reason: 'LOST_RACE' };
  }

  return {
    ok: true,
    leaseId: lease.leaseId,
    outcome: 'UNKNOWN_USAGE',
    charged,
    consumed: readLeaseDimensions(updated.consumed),
  };
}
