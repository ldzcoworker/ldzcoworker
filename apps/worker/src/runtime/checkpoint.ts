// =============================================================================
// Runtime Checkpoints — fenced, versioned persistence (P29-3d)
// =============================================================================
// A checkpoint is a cursor/reference document, not a transcript. It never
// contains prompts, tool arguments, outputs or credentials. Saving requires the
// caller to still own the task's current execution generation; a newer
// generation or a conflicting version rejects the write.

import mongoose from 'mongoose';
import {
  RuntimeCheckpointModel,
  TaskModel,
  type IRuntimeCheckpointDocument,
} from '@ai-coworker/database';

export interface SaveCheckpointInput {
  taskId: string;
  organizationId: string;
  executionGeneration: number;
  expectedVersion: number;
  sessionId?: string;
  lastCommittedStep: number;
  messageCursor: number;
  lastReceiptId?: string;
  pendingApprovalId?: string;
  budgetVersion?: number;
  status?: 'in_progress' | 'awaiting_approval' | 'completed' | 'uncertain';
}

export type SaveCheckpointResult =
  | { ok: true; checkpoint: IRuntimeCheckpointDocument }
  | { ok: false; reason: 'STALE_GENERATION' | 'VERSION_CONFLICT' | 'NOT_OWNER' };

export async function saveCheckpoint(
  input: SaveCheckpointInput
): Promise<SaveCheckpointResult> {
  if (!mongoose.isValidObjectId(input.taskId) || !mongoose.isValidObjectId(input.organizationId)) {
    return { ok: false, reason: 'NOT_OWNER' };
  }

  // Authoritative ownership check: the task must still be on this generation.
  const owns = await TaskModel.exists({
    _id: input.taskId,
    organizationId: input.organizationId,
    executionGeneration: input.executionGeneration,
  });
  if (!owns) return { ok: false, reason: 'STALE_GENERATION' };

  const existing = await RuntimeCheckpointModel.findOne({
    taskId: input.taskId,
    organizationId: input.organizationId,
  });

  if (!existing) {
    try {
      const checkpoint = await RuntimeCheckpointModel.create({
        taskId: input.taskId,
        organizationId: input.organizationId,
        executionGeneration: input.executionGeneration,
        version: 1,
        lastCommittedStep: input.lastCommittedStep,
        messageCursor: input.messageCursor,
        budgetVersion: input.budgetVersion ?? 0,
        status: input.status ?? 'in_progress',
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.lastReceiptId ? { lastReceiptId: input.lastReceiptId } : {}),
        ...(input.pendingApprovalId ? { pendingApprovalId: input.pendingApprovalId } : {}),
      });
      return { ok: true, checkpoint };
    } catch (error) {
      if ((error as { code?: number }).code === 11000) {
        return { ok: false, reason: 'VERSION_CONFLICT' };
      }
      throw error;
    }
  }

  if (existing.executionGeneration > input.executionGeneration) {
    return { ok: false, reason: 'STALE_GENERATION' };
  }

  const sameGeneration = existing.executionGeneration === input.executionGeneration;
  if (sameGeneration && existing.version !== input.expectedVersion) {
    return { ok: false, reason: 'VERSION_CONFLICT' };
  }

  // New generation takeover resets the version to 1; same generation advances.
  const nextVersion = sameGeneration ? existing.version + 1 : 1;

  const checkpoint = await RuntimeCheckpointModel.findOneAndUpdate(
    {
      _id: existing._id,
      organizationId: input.organizationId,
      executionGeneration: existing.executionGeneration,
      version: existing.version,
    },
    {
      $set: {
        executionGeneration: input.executionGeneration,
        version: nextVersion,
        lastCommittedStep: input.lastCommittedStep,
        messageCursor: input.messageCursor,
        budgetVersion: input.budgetVersion ?? existing.budgetVersion,
        status: input.status ?? 'in_progress',
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.lastReceiptId ? { lastReceiptId: input.lastReceiptId } : {}),
        ...(input.pendingApprovalId ? { pendingApprovalId: input.pendingApprovalId } : {}),
      },
    },
    { new: true }
  );

  if (!checkpoint) return { ok: false, reason: 'VERSION_CONFLICT' };
  return { ok: true, checkpoint };
}

export async function loadCheckpoint(input: {
  taskId: string;
  organizationId: string;
}): Promise<IRuntimeCheckpointDocument | null> {
  if (!mongoose.isValidObjectId(input.taskId) || !mongoose.isValidObjectId(input.organizationId)) {
    return null;
  }
  return RuntimeCheckpointModel.findOne({
    taskId: input.taskId,
    organizationId: input.organizationId,
  });
}

/** Record that recovery restored from this checkpoint (same generation only). */
export async function markCheckpointRestored(input: {
  taskId: string;
  organizationId: string;
  executionGeneration: number;
}): Promise<boolean> {
  const updated = await RuntimeCheckpointModel.findOneAndUpdate(
    {
      taskId: input.taskId,
      organizationId: input.organizationId,
      executionGeneration: input.executionGeneration,
    },
    { $set: { restoredAt: new Date() } }
  );
  return Boolean(updated);
}
