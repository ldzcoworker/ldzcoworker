// =============================================================================
// Approval Service — Human Authorization Workflow
// =============================================================================

import mongoose from 'mongoose';
import { ERROR_CODES } from '@ai-coworker/shared';
import { ApprovalModel, OrgMembershipModel, TaskModel, TaskEventModel } from '@ai-coworker/database';
import { AppError } from '../middleware/error-handler.js';
import { queueTask } from './task.service.js';
import { enqueueTaskExecution } from '../lib/queue.js';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('approval-service');

export interface ApprovalView {
  id: string;
  organizationId: string;
  taskId: string;
  sessionId: string;
  employeeId: string;
  toolName: string;
  toolVersion: string;
  riskLevel: string;
  reason: string;
  /** Arguments are shown to the approver so they can judge the action. */
  arguments: Record<string, unknown>;
  status: string;
  requestedAt: string;
  expiresAt: string;
  decidedAt?: string;
  decidedBy?: string;
  decisionNote?: string;
  consumedAt?: string;
}

function toView(doc: any): ApprovalView {
  return {
    id: doc._id.toString(),
    organizationId: doc.organizationId.toString(),
    taskId: doc.taskId.toString(),
    sessionId: doc.sessionId.toString(),
    employeeId: doc.employeeId.toString(),
    toolName: doc.toolName,
    toolVersion: doc.toolVersion,
    riskLevel: doc.riskLevel,
    reason: doc.reason,
    arguments: (doc.arguments ?? {}) as Record<string, unknown>,
    status: doc.status,
    requestedAt: doc.requestedAt.toISOString(),
    expiresAt: doc.expiresAt.toISOString(),
    ...(doc.decidedAt ? { decidedAt: doc.decidedAt.toISOString() } : {}),
    ...(doc.decidedBy ? { decidedBy: doc.decidedBy.toString() } : {}),
    ...(doc.decisionNote ? { decisionNote: doc.decisionNote } : {}),
    ...(doc.consumedAt ? { consumedAt: doc.consumedAt.toISOString() } : {}),
  };
}

async function verifyOrgAccess(userId: string, orgId: string): Promise<void> {
  if (!mongoose.Types.ObjectId.isValid(orgId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID');
  }
  const membership = await OrgMembershipModel.findOne({ userId, organizationId: orgId });
  if (!membership) {
    throw new AppError(ERROR_CODES.FORBIDDEN, 'Not a member of this organization');
  }
}

/** Lazily expire approvals whose window has passed. */
async function expireStale(orgId: string): Promise<void> {
  await ApprovalModel.updateMany(
    { organizationId: orgId, status: 'pending', expiresAt: { $lt: new Date() } },
    { $set: { status: 'expired', decidedAt: new Date() } }
  );
}

export async function listApprovals(
  orgId: string,
  userId: string,
  filter: { status?: string; taskId?: string; page?: number; limit?: number } = {}
): Promise<{ approvals: ApprovalView[]; total: number }> {
  await verifyOrgAccess(userId, orgId);
  await expireStale(orgId);

  const query: Record<string, unknown> = { organizationId: orgId };
  if (filter.status) query.status = filter.status;
  if (filter.taskId) query.taskId = filter.taskId;

  const page = filter.page ?? 1;
  const limit = Math.min(filter.limit ?? 20, 100);

  const [docs, total] = await Promise.all([
    ApprovalModel.find(query)
      .sort({ requestedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    ApprovalModel.countDocuments(query),
  ]);

  return { approvals: docs.map(toView), total };
}

export async function getApproval(
  approvalId: string,
  orgId: string,
  userId: string
): Promise<ApprovalView> {
  await verifyOrgAccess(userId, orgId);

  if (!mongoose.Types.ObjectId.isValid(approvalId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid approval ID');
  }

  await expireStale(orgId);

  const doc = await ApprovalModel.findOne({ _id: approvalId, organizationId: orgId }).lean();
  if (!doc) throw new AppError(ERROR_CODES.NOT_FOUND, 'Approval not found');

  return toView(doc);
}

/**
 * Approve a pending request and resume the suspended task.
 * The decision is recorded before the task is re-queued so a crash cannot
 * lose the human decision.
 */
export async function approveRequest(
  approvalId: string,
  orgId: string,
  userId: string,
  note?: string
): Promise<{ approval: ApprovalView; resumedTaskId?: string }> {
  await verifyOrgAccess(userId, orgId);

  if (!mongoose.Types.ObjectId.isValid(approvalId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid approval ID');
  }

  // Atomic decision: only a pending, unexpired approval can be approved.
  // A concurrent expire/reject loses the compare-and-set and gets a conflict.
  const now = new Date();
  const approval = await ApprovalModel.findOneAndUpdate(
    { _id: approvalId, organizationId: orgId, status: 'pending', expiresAt: { $gt: now } },
    {
      $set: {
        status: 'approved',
        decidedAt: now,
        decidedBy: new mongoose.Types.ObjectId(userId),
        ...(note ? { decisionNote: note } : {}),
      },
    },
    { new: true }
  );

  if (!approval) {
    const current = await ApprovalModel.findOne({ _id: approvalId, organizationId: orgId }).lean();
    if (!current) throw new AppError(ERROR_CODES.NOT_FOUND, 'Approval not found');

    if (current.status === 'pending') {
      // It is pending but past its window: expire it atomically.
      await ApprovalModel.updateOne(
        { _id: approvalId, status: 'pending' },
        { $set: { status: 'expired', decidedAt: now } }
      );
      logger.info({ approvalId, orgId, userId }, 'Refused approval of expired request');
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, 'Approval request has expired');
    }

    throw new AppError(
      ERROR_CODES.INVALID_STATE_TRANSITION,
      `Approval is already '${current.status}'`
    );
  }

  logger.info({ approvalId, orgId, userId, tool: approval.toolName }, 'Approval granted');

  // Resume: only when the task is actually waiting for this decision.
  const task = await TaskModel.findOne({
    _id: approval.taskId,
    organizationId: orgId,
    status: 'waiting_for_input',
  });

  let resumedTaskId: string | undefined;
  if (task) {
    try {
      const queued = await queueTask(task._id.toString(), orgId, userId);
      await enqueueTaskExecution({
        taskId: queued.id,
        organizationId: orgId,
        requestedAt: new Date().toISOString(),
      });
      resumedTaskId = queued.id;

      await TaskEventModel.create({
        taskId: task._id,
        organizationId: orgId,
        eventType: 'task.updated',
        timestamp: new Date(),
        actorType: 'user',
        actorId: new mongoose.Types.ObjectId(userId),
        payload: { approvalId, approved: true },
      });
    } catch (error) {
      // The grant remains approved+unconsumed; the recovery sweeper re-queues
      // the task once the queue is reachable again.
      logger.error({ approvalId, taskId: task._id, err: error }, 'Failed to resume task after approval');
    }
  }

  return {
    approval: toView(approval.toObject()),
    ...(resumedTaskId ? { resumedTaskId } : {}),
  };
}

/**
 * Reject a pending request. The waiting task is cancelled.
 */
export async function rejectRequest(
  approvalId: string,
  orgId: string,
  userId: string,
  note?: string
): Promise<{ approval: ApprovalView }> {
  await verifyOrgAccess(userId, orgId);

  if (!mongoose.Types.ObjectId.isValid(approvalId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid approval ID');
  }

  const now = new Date();
  const approval = await ApprovalModel.findOneAndUpdate(
    { _id: approvalId, organizationId: orgId, status: 'pending' },
    {
      $set: {
        status: 'rejected',
        decidedAt: now,
        decidedBy: new mongoose.Types.ObjectId(userId),
        ...(note ? { decisionNote: note } : {}),
      },
    },
    { new: true }
  );

  if (!approval) {
    const current = await ApprovalModel.findOne({ _id: approvalId, organizationId: orgId }).lean();
    if (!current) throw new AppError(ERROR_CODES.NOT_FOUND, 'Approval not found');
    throw new AppError(
      ERROR_CODES.INVALID_STATE_TRANSITION,
      `Approval is already '${current.status}'`
    );
  }

  // waiting_for_input -> cancelled is the only valid terminal transition.
  const task = await TaskModel.findOneAndUpdate(
    { _id: approval.taskId, organizationId: orgId, status: 'waiting_for_input' },
    { $set: { status: 'cancelled', cancelledAt: new Date() } },
    { new: true }
  );

  if (task) {
    await TaskEventModel.create({
      taskId: task._id,
      organizationId: orgId,
      eventType: 'task.cancelled',
      timestamp: new Date(),
      actorType: 'user',
      actorId: new mongoose.Types.ObjectId(userId),
      payload: { approvalId, rejected: true, note: note?.slice(0, 500) },
    });
  }

  logger.info({ approvalId, orgId, userId, tool: approval.toolName }, 'Approval rejected');

  return { approval: toView(approval.toObject()) };
}

/** Count pending approvals (dashboard badge). */
export async function countPending(orgId: string, userId: string): Promise<number> {
  await verifyOrgAccess(userId, orgId);
  await expireStale(orgId);
  return ApprovalModel.countDocuments({ organizationId: orgId, status: 'pending' });
}

/**
 * Cancel every pending approval for a task (used when a task is cancelled
 * while waiting for a human). Idempotent and atomic per document.
 */
export async function cancelPendingApprovalsForTask(
  taskId: string,
  orgId: string,
  reason = 'Task cancelled'
): Promise<number> {
  if (!mongoose.Types.ObjectId.isValid(taskId) || !mongoose.Types.ObjectId.isValid(orgId)) {
    return 0;
  }

  const result = await ApprovalModel.updateMany(
    { taskId, organizationId: orgId, status: 'pending' },
    { $set: { status: 'cancelled', decidedAt: new Date(), decisionNote: reason.slice(0, 200) } }
  );

  if ((result.modifiedCount ?? 0) > 0) {
    logger.info({ taskId, orgId, cancelled: result.modifiedCount }, 'Cancelled pending approvals');
  }

  return result.modifiedCount ?? 0;
}
