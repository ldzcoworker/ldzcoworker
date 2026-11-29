// =============================================================================
// Approval Grant Lifecycle — Claim → Execute → Consume
// =============================================================================
// A grant is bound to (task, session, toolCallId, execution generation).
//   approved  → not claimed, not consumed
//   claimed   → an execution attempt started (may crash here)
//   consumed  → execution produced a receipt outcome; never reusable
//
// Claims are atomic. A crash between claim and execution is recoverable: a
// newer execution generation may re-claim. A crash during execution surfaces
// as an uncertain receipt and must be reconciled, never auto-retried.

import mongoose from 'mongoose';
import { ApprovalModel } from '../models/approval.model.js';

export interface GrantBinding {
  sessionId: string;
  toolCallId: string;
  generation: number;
}

export type GrantClaimResult =
  | { ok: true; approvalId: string; generation: number }
  | {
      ok: false;
      reason:
        | 'NOT_FOUND'
        | 'NOT_APPROVED'
        | 'EXPIRED'
        | 'CONSUMED'
        | 'CLAIMED_BY_CURRENT_ATTEMPT'
        | 'CLAIMED_BY_NEWER_GENERATION'
        | 'BINDING_MISMATCH';
    };

/** Approved, unexpired and not consumed; bound to the given session. */
export async function findApprovalGrant(
  taskId: string,
  organizationId: string,
  sessionId?: string
): Promise<{
  approvalId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  toolCallId: string;
  claimedGeneration?: number;
} | null> {
  if (!mongoose.Types.ObjectId.isValid(taskId) || !mongoose.Types.ObjectId.isValid(organizationId)) {
    return null;
  }

  const doc = await ApprovalModel.findOne({
    taskId,
    organizationId,
    ...(sessionId ? { sessionId } : {}),
    status: 'approved',
    consumedAt: { $exists: false },
    expiresAt: { $gt: new Date() },
  })
    .sort({ decidedAt: -1 })
    .lean();

  if (!doc) return null;

  return {
    approvalId: doc._id.toString(),
    toolName: doc.toolName,
    arguments: (doc.arguments ?? {}) as Record<string, unknown>,
    toolCallId: doc.toolCallId ?? `approved-${doc._id.toString()}`,
    ...(doc.claimedGeneration !== undefined ? { claimedGeneration: doc.claimedGeneration } : {}),
  };
}

/**
 * Atomically claim a grant for one execution attempt.
 * Re-claiming is allowed only from an *older* generation (crash recovery);
 * a concurrent attempt of the same generation loses.
 */
export async function claimApprovalGrant(
  approvalId: string,
  binding: GrantBinding
): Promise<GrantClaimResult> {
  if (!mongoose.Types.ObjectId.isValid(approvalId)) {
    return { ok: false, reason: 'NOT_FOUND' };
  }

  const now = new Date();
  const doc = await ApprovalModel.findOneAndUpdate(
    {
      _id: approvalId,
      status: 'approved',
      consumedAt: { $exists: false },
      expiresAt: { $gt: now },
      sessionId: binding.sessionId,
      toolCallId: binding.toolCallId,
      // Only an *older* claim may be superseded: a newer execution generation
      // may re-claim after a crash, but a stale worker can never take over a
      // grant that a newer generation already claimed.
      $or: [
        { claimedAt: { $exists: false } },
        { claimedGeneration: { $lt: binding.generation } },
      ],
    },
    {
      $set: {
        claimedAt: now,
        claimedGeneration: binding.generation,
        claimedSessionId: binding.sessionId,
        claimedToolCallId: binding.toolCallId,
      },
    },
    { new: true }
  )
    .select('_id claimedGeneration')
    .lean();

  if (doc) {
    return {
      ok: true,
      approvalId: doc._id.toString(),
      generation: (doc.claimedGeneration as number | undefined) ?? binding.generation,
    };
  }

  const current = await ApprovalModel.findById(approvalId)
    .select('status expiresAt consumedAt claimedGeneration sessionId toolCallId')
    .lean();

  if (!current) return { ok: false, reason: 'NOT_FOUND' };
  if (current.status !== 'approved') return { ok: false, reason: 'NOT_APPROVED' };
  if (current.expiresAt.getTime() <= now.getTime()) return { ok: false, reason: 'EXPIRED' };
  if (current.consumedAt) return { ok: false, reason: 'CONSUMED' };
  if (current.claimedGeneration === binding.generation) {
    return { ok: false, reason: 'CLAIMED_BY_CURRENT_ATTEMPT' };
  }
  if (
    current.claimedGeneration !== undefined &&
    current.claimedGeneration > binding.generation
  ) {
    return { ok: false, reason: 'CLAIMED_BY_NEWER_GENERATION' };
  }
  return { ok: false, reason: 'BINDING_MISMATCH' };
}

/**
 * Consume a claimed grant exactly once, after the execution produced a known
 * outcome. The generation must match the claim, so a newer execution cannot
 * consume an older attempt's grant (and vice versa).
 */
export async function consumeApprovalGrant(
  approvalId: string,
  binding: GrantBinding
): Promise<boolean> {
  if (!mongoose.Types.ObjectId.isValid(approvalId)) return false;

  const doc = await ApprovalModel.findOneAndUpdate(
    {
      _id: approvalId,
      status: 'approved',
      consumedAt: { $exists: false },
      sessionId: binding.sessionId,
      toolCallId: binding.toolCallId,
      claimedGeneration: binding.generation,
    },
    { $set: { consumedAt: new Date() } },
    { new: true }
  )
    .select('_id')
    .lean();

  return Boolean(doc);
}

/** True when the grant still authorizes exactly this call (used before executing). */
export async function grantStillValid(
  approvalId: string,
  binding: GrantBinding
): Promise<boolean> {
  if (!mongoose.Types.ObjectId.isValid(approvalId)) return false;

  const doc = await ApprovalModel.findOne({
    _id: approvalId,
    status: 'approved',
    consumedAt: { $exists: false },
    expiresAt: { $gt: new Date() },
    sessionId: binding.sessionId,
    toolCallId: binding.toolCallId,
    claimedGeneration: binding.generation,
  })
    .select('_id')
    .lean();

  return Boolean(doc);
}
