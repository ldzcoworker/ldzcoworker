// =============================================================================
// Runtime Checkpoints — Authoritative Commit & Adoption Protocol (P29-3g.2)
// =============================================================================
// Two documents are involved: the checkpoint record and the Task document.
// MongoDB is deployed standalone (no replica set, no multi-document
// transactions), so authority is decided by ONE single-document CAS on the Task:
//
//   1. Write/advance the checkpoint document with a CAS on
//      (executionGeneration, version). `version` is monotonic ACROSS
//      generations, so a (generation, version) pair never repeats.
//   2. Advance the Task's `activeCheckpoint` pointer with a single
//      findOneAndUpdate that requires the caller's generation + owner + running
//      status and a strictly newer (generation, version).
//
// A checkpoint is authoritative only while the Task pointer names the exact
// (checkpointId, generation, version). A stale worker may write a checkpoint
// document (step 1) but can never activate it (step 2), and activation of a
// newer (generation, version) permanently supersedes every older pointer.
// Therefore a stale write is harmless: it can never be selected as
// authoritative. This closes the TOCTOU window of the P29-3 primitive, which
// validated the task generation and then performed an independent CAS.
//
// The checkpoint stores cursors and references only: no prompts, no tool
// arguments, no outputs, no credentials.

import mongoose from 'mongoose';
import { TaskModel } from '../models/task.model.js';
import { RuntimeCheckpointModel } from '../models/runtime-checkpoint.model.js';
import { AgentSessionModel } from '../models/agent-session.model.js';
import { AgentMessageModel } from '../models/agent-message.model.js';
import { ToolExecutionReceiptModel } from '../models/tool-execution-receipt.model.js';
import { ApprovalModel } from '../models/approval.model.js';

export type CheckpointStatus = 'in_progress' | 'awaiting_approval' | 'completed' | 'uncertain';

export interface CheckpointCommitInput {
  taskId: string;
  organizationId: string;
  /** Fencing generation that must still own the task. */
  executionGeneration: number;
  /** Worker that must still be the recorded owner. */
  workerId: string;
  /**
   * Last version the caller observed (0/undefined = none). A same-generation
   * commit with a stale value is a conflict; a newer generation adopts the
   * current version and advances it.
   */
  version?: number;
  sessionId?: string;
  lastCommittedStep: number;
  messageCursor: number;
  lastReceiptId?: string;
  pendingApprovalId?: string;
  budgetVersion?: number;
  status?: CheckpointStatus;
}

export type CheckpointCommitResult =
  | { ok: true; version: number; checkpointId: string; activated: true }
  | {
      ok: false;
      reason: 'STALE_GENERATION' | 'VERSION_CONFLICT' | 'NOT_OWNER' | 'NOT_ACTIVATED';
      /** Present for VERSION_CONFLICT / STALE_GENERATION so the caller can adopt it. */
      currentVersion?: number;
    };

export interface AuthoritativeCheckpoint {
  checkpointId: string;
  generation: number;
  version: number;
  lastCommittedStep: number;
  messageCursor: number;
  sessionId?: string;
  status: CheckpointStatus;
  budgetVersion: number;
}

export type CheckpointResumeReason =
  | 'NONE'
  | 'STALE_GENERATION'
  | 'POINTER_MISMATCH'
  | 'AWAITING_APPROVAL'
  | 'UNRESOLVED_RECEIPT'
  | 'INCONSISTENT';

export interface CheckpointResumeState {
  adoptable: boolean;
  reason?: CheckpointResumeReason;
  checkpoint?: AuthoritativeCheckpoint;
}

function oid(value: string): mongoose.Types.ObjectId | null {
  if (!mongoose.Types.ObjectId.isValid(value)) return null;
  return new mongoose.Types.ObjectId(value);
}

function toAuthoritative(doc: {
  _id: mongoose.Types.ObjectId;
  executionGeneration: number;
  version: number;
  lastCommittedStep?: number;
  messageCursor?: number;
  sessionId?: mongoose.Types.ObjectId | null;
  status?: CheckpointStatus;
  budgetVersion?: number;
}): AuthoritativeCheckpoint {
  return {
    checkpointId: doc._id.toString(),
    generation: doc.executionGeneration,
    version: doc.version,
    lastCommittedStep: doc.lastCommittedStep ?? 0,
    messageCursor: doc.messageCursor ?? 0,
    ...(doc.sessionId ? { sessionId: doc.sessionId.toString() } : {}),
    status: doc.status ?? 'in_progress',
    budgetVersion: doc.budgetVersion ?? 0,
  };
}

/**
 * Commit a checkpoint and make it authoritative for this generation.
 *
 * Ordering is deliberate: the checkpoint document is written first, then the
 * Task pointer. A crash between the two leaves a non-authoritative candidate,
 * which is exactly the safe failure mode.
 */
export async function commitCheckpoint(
  input: CheckpointCommitInput,
  /**
   * Test-only seam (P29-3g.6): invoked after the candidate document is written
   * and BEFORE the Task activation CAS. Production callers pass nothing.
   */
  options?: { beforeActivation?: () => Promise<void> }
): Promise<CheckpointCommitResult> {
  const taskOid = oid(input.taskId);
  const orgOid = oid(input.organizationId);
  if (!taskOid || !orgOid) return { ok: false, reason: 'NOT_OWNER' };

  const status: CheckpointStatus = input.status ?? 'in_progress';

  const recordFields: Record<string, unknown> = {
    lastCommittedStep: Math.max(0, Math.floor(input.lastCommittedStep)),
    messageCursor: Math.max(0, Math.floor(input.messageCursor)),
    status,
    // Preserve the previous value when the caller does not know it (per-step
    // commits carry no budget version; the final commit does).
    ...(input.budgetVersion !== undefined
      ? { budgetVersion: Math.max(0, Math.floor(input.budgetVersion)) }
      : {}),
  };

  const existing = await RuntimeCheckpointModel.findOne({
    taskId: taskOid,
    organizationId: orgOid,
  })
    .select('_id executionGeneration version')
    .lean();

  let version: number;
  let checkpointId: string;

  if (!existing) {
    try {
      const created = await RuntimeCheckpointModel.create({
        taskId: taskOid,
        organizationId: orgOid,
        executionGeneration: input.executionGeneration,
        version: 1,
        ...recordFields,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.lastReceiptId ? { lastReceiptId: input.lastReceiptId } : {}),
        ...(input.pendingApprovalId ? { pendingApprovalId: input.pendingApprovalId } : {}),
      });
      version = 1;
      checkpointId = created._id.toString();
    } catch (error) {
      if ((error as { code?: number }).code === 11000) {
        const current = await RuntimeCheckpointModel.findOne({
          taskId: taskOid,
          organizationId: orgOid,
        })
          .select('version')
          .lean();
        return {
          ok: false,
          reason: 'VERSION_CONFLICT',
          ...(current ? { currentVersion: current.version } : {}),
        };
      }
      throw error;
    }
  } else {
    if (existing.executionGeneration > input.executionGeneration) {
      return {
        ok: false,
        reason: 'STALE_GENERATION',
        currentVersion: existing.version,
      };
    }

    const sameGeneration = existing.executionGeneration === input.executionGeneration;
    const expected = input.version ?? 0;
    if (sameGeneration && expected !== existing.version) {
      return { ok: false, reason: 'VERSION_CONFLICT', currentVersion: existing.version };
    }

    // Versions are monotonic across generations: a newer generation takes the
    // current version and advances it, so no (generation, version) pair repeats.
    const next = existing.version + 1;

    const updated = await RuntimeCheckpointModel.findOneAndUpdate(
      {
        _id: existing._id,
        organizationId: orgOid,
        executionGeneration: existing.executionGeneration,
        version: existing.version,
      },
      {
        $set: {
          executionGeneration: input.executionGeneration,
          version: next,
          ...recordFields,
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          ...(input.lastReceiptId ? { lastReceiptId: input.lastReceiptId } : {}),
          // Keep the approval reference while suspended; clear it once progress
          // resumes so a stale id can never gate a later recovery.
          ...(status === 'awaiting_approval' && input.pendingApprovalId
            ? { pendingApprovalId: input.pendingApprovalId }
            : {}),
        },
        ...(status === 'awaiting_approval' && input.pendingApprovalId
          ? {}
          : { $unset: { pendingApprovalId: 1 } }),
      },
      { new: true }
    )
      .select('_id version')
      .lean();

    if (!updated) {
      // Report the version that actually won so the caller can adopt it and
      // retry idempotently instead of guessing.
      const current = await RuntimeCheckpointModel.findOne({
        _id: existing._id,
        organizationId: orgOid,
      })
        .select('version executionGeneration')
        .lean();
      if (current && current.executionGeneration > input.executionGeneration) {
        return { ok: false, reason: 'STALE_GENERATION', currentVersion: current.version };
      }
      return {
        ok: false,
        reason: 'VERSION_CONFLICT',
        ...(current ? { currentVersion: current.version } : {}),
      };
    }

    const updatedVersion = updated.version ?? next;
    // `next` was computed from the CAS-guarded read; a concurrent writer cannot
    // reach this point for the same (generation, version).
    if (updatedVersion !== next) {
      return { ok: false, reason: 'VERSION_CONFLICT', currentVersion: updatedVersion };
    }
    version = next;
    checkpointId = updated._id.toString();
  }

  // Test-only crash barrier: the candidate exists but is not yet authoritative.
  if (options?.beforeActivation) await options.beforeActivation();

  // Single-document activation CAS on the Task. This is the authority step:
  // a worker that lost ownership, or that is racing a newer generation, cannot
  // activate its checkpoint.
  //
  // Progress commits (`in_progress`) require a *running* owned task. The two
  // terminal markers are committed after the runtime has already performed the
  // corresponding task transition, so they accept that state — the generation
  // and owner must still match either way, and neither marker can be adopted as
  // executable progress.
  const allowedStatuses =
    status === 'completed'
      ? ['running', 'completed']
      : status === 'awaiting_approval'
        ? ['running', 'waiting_for_input']
        : ['running'];

  const activated = await TaskModel.findOneAndUpdate(
    {
      _id: taskOid,
      organizationId: orgOid,
      status: { $in: allowedStatuses },
      executionGeneration: input.executionGeneration,
      executionOwner: input.workerId,
      $or: [
        { activeCheckpoint: { $exists: false } },
        { 'activeCheckpoint.generation': { $lt: input.executionGeneration } },
        {
          'activeCheckpoint.generation': input.executionGeneration,
          'activeCheckpoint.version': { $lt: version },
        },
      ],
    },
    {
      $set: {
        activeCheckpoint: {
          generation: input.executionGeneration,
          version,
          checkpointId,
          lastCommittedStep: recordFields.lastCommittedStep,
          activatedAt: new Date(),
        },
      },
    },
    { new: true }
  )
    .select('_id')
    .lean();

  if (!activated) return { ok: false, reason: 'NOT_ACTIVATED' };

  return { ok: true, version, checkpointId, activated: true };
}

/**
 * Load the checkpoint the Task pointer currently authorises. A mismatch means
 * the document is not authoritative and must never be used for recovery.
 */
export async function loadAuthoritativeCheckpoint(input: {
  taskId: string;
  organizationId: string;
}): Promise<
  | { ok: true; pointer: { generation: number; version: number }; checkpoint: AuthoritativeCheckpoint }
  | { ok: false; reason: 'NONE' | 'POINTER_MISMATCH' }
> {
  const taskOid = oid(input.taskId);
  const orgOid = oid(input.organizationId);
  if (!taskOid || !orgOid) return { ok: false, reason: 'NONE' };

  const task = await TaskModel.findOne({ _id: taskOid, organizationId: orgOid })
    .select('activeCheckpoint')
    .lean();

  const pointer = (
    task as
      | {
          activeCheckpoint?: {
            generation: number;
            version: number;
            checkpointId: mongoose.Types.ObjectId;
          };
        }
      | null
  )?.activeCheckpoint;
  if (!pointer) return { ok: false, reason: 'NONE' };

  const doc = await RuntimeCheckpointModel.findOne({
    _id: pointer.checkpointId,
    taskId: taskOid,
    organizationId: orgOid,
  }).lean();

  if (!doc) return { ok: false, reason: 'POINTER_MISMATCH' };
  if (doc.executionGeneration !== pointer.generation || doc.version !== pointer.version) {
    return { ok: false, reason: 'POINTER_MISMATCH' };
  }

  return {
    ok: true,
    pointer: { generation: pointer.generation, version: pointer.version },
    checkpoint: toAuthoritative(doc),
  };
}

/**
 * Decide whether the authoritative checkpoint may be adopted by a new attempt.
 *
 * Adoption is refused when resuming could skip an unresolved side effect, a
 * pending approval, or when the referenced progress is not durably present.
 */
export async function evaluateCheckpointResume(input: {
  taskId: string;
  organizationId: string;
  executionGeneration: number;
}): Promise<CheckpointResumeState> {
  const authoritative = await loadAuthoritativeCheckpoint(input);
  if (!authoritative.ok) {
    if (authoritative.reason === 'NONE') return { adoptable: false, reason: 'NONE' };
    return { adoptable: false, reason: 'POINTER_MISMATCH' };
  }

  const checkpoint = authoritative.checkpoint;
  const taskOid = oid(input.taskId)!;
  const orgOid = oid(input.organizationId)!;

  if (checkpoint.status === 'awaiting_approval') {
    return { adoptable: false, reason: 'AWAITING_APPROVAL', checkpoint };
  }
  if (checkpoint.status === 'completed') {
    return { adoptable: false, reason: 'NONE', checkpoint };
  }
  if (checkpoint.generation > input.executionGeneration) {
    return { adoptable: false, reason: 'STALE_GENERATION', checkpoint };
  }

  // Referenced session must exist, belong to this task/tenant, and still hold
  // at least the messages the cursor claims.
  if (!checkpoint.sessionId) {
    return { adoptable: false, reason: 'INCONSISTENT', checkpoint };
  }
  const session = await AgentSessionModel.findOne({
    _id: checkpoint.sessionId,
    taskId: taskOid,
    organizationId: orgOid,
  })
    .select('_id')
    .lean();
  if (!session) return { adoptable: false, reason: 'INCONSISTENT', checkpoint };

  const messageCount = await AgentMessageModel.countDocuments({
    sessionId: checkpoint.sessionId,
    taskId: taskOid,
    organizationId: orgOid,
  });
  if (messageCount < checkpoint.messageCursor) {
    return { adoptable: false, reason: 'INCONSISTENT', checkpoint };
  }

  // Any in-flight or interrupted receipt means an external effect may exist.
  const unresolved = await ToolExecutionReceiptModel.exists({
    taskId: taskOid,
    organizationId: orgOid,
    status: { $in: ['running', 'interrupted'] },
  });
  if (unresolved) return { adoptable: false, reason: 'UNRESOLVED_RECEIPT', checkpoint };

  // A trailing assistant message that requested tools without persisted results
  // cannot be resumed: replaying it would either lose the result or re-run the
  // tool. Receipts are authoritative, so refuse instead of guessing.
  const tail = await AgentMessageModel.find({
    sessionId: checkpoint.sessionId,
    taskId: taskOid,
    organizationId: orgOid,
  })
    .sort({ timestamp: -1, _id: -1 })
    .limit(1)
    .select('role toolCalls')
    .lean();
  const last = tail[0];
  if (last && last.role === 'assistant' && Array.isArray(last.toolCalls) && last.toolCalls.length > 0) {
    return { adoptable: false, reason: 'UNRESOLVED_RECEIPT', checkpoint };
  }

  // A pending approval always wins: restoration must not bypass it.
  const pendingApproval = await ApprovalModel.exists({
    taskId: taskOid,
    organizationId: orgOid,
    status: 'pending',
  });
  if (pendingApproval) return { adoptable: false, reason: 'AWAITING_APPROVAL', checkpoint };

  return { adoptable: true, checkpoint };
}

/** Mark the authoritative checkpoint as used by a recovery/restart. */
export async function markCheckpointRestored(input: {
  taskId: string;
  organizationId: string;
  executionGeneration: number;
  version: number;
}): Promise<boolean> {
  const taskOid = oid(input.taskId);
  const orgOid = oid(input.organizationId);
  if (!taskOid || !orgOid) return false;

  const updated = await RuntimeCheckpointModel.findOneAndUpdate(
    {
      taskId: taskOid,
      organizationId: orgOid,
      executionGeneration: input.executionGeneration,
      version: input.version,
    },
    { $set: { restoredAt: new Date() } }
  )
    .select('_id')
    .lean();

  return Boolean(updated);
}

// -----------------------------------------------------------------------------
// Orphan checkpoint candidates — conservative cleanup (P29-3g.5)
// -----------------------------------------------------------------------------

export interface OrphanPruneResult {
  scanned: number;
  deleted: string[];
  keptAuthoritative: number;
  keptActiveTask: number;
}

/**
 * Delete checkpoint documents that can never become authoritative.
 *
 * Safety rules (all must hold), deliberately conservative:
 *   • the task is TERMINAL (completed/failed/cancelled): a terminal task can
 *     never activate a checkpoint and recovery never adopts from one;
 *   • the document is NOT the task's `activeCheckpoint` (authoritative docs are
 *     never touched, regardless of age);
 *   • the document is older than the retention cutoff;
 *   • the delete is scoped to the organization and re-checks the cutoff.
 *
 * Age alone is never sufficient. Candidates of running tasks are kept because an
 * activation may be in flight.
 */
export async function pruneOrphanCheckpointCandidates(input: {
  organizationId: string;
  olderThan: Date;
  limit?: number;
}): Promise<OrphanPruneResult> {
  const orgOid = oid(input.organizationId);
  const result: OrphanPruneResult = {
    scanned: 0,
    deleted: [],
    keptAuthoritative: 0,
    keptActiveTask: 0,
  };
  if (!orgOid) return result;

  const candidates = await RuntimeCheckpointModel.find({
    organizationId: orgOid,
    updatedAt: { $lt: input.olderThan },
  })
    .select('_id taskId')
    .limit(Math.min(Math.max(input.limit ?? 50, 1), 500))
    .lean();

  result.scanned = candidates.length;

  for (const candidate of candidates) {
    const task = await TaskModel.findOne({
      _id: candidate.taskId,
      organizationId: orgOid,
    })
      .select('status activeCheckpoint')
      .lean();

    const pointer = (
      task as { activeCheckpoint?: { checkpointId: mongoose.Types.ObjectId } } | null
    )?.activeCheckpoint;

    if (pointer && pointer.checkpointId.toString() === candidate._id.toString()) {
      result.keptAuthoritative += 1;
      continue;
    }
    if (
      task &&
      task.status !== 'completed' &&
      task.status !== 'failed' &&
      task.status !== 'cancelled'
    ) {
      result.keptActiveTask += 1;
      continue;
    }

    const deleted = await RuntimeCheckpointModel.findOneAndDelete({
      _id: candidate._id,
      organizationId: orgOid,
      taskId: candidate.taskId,
      updatedAt: { $lt: input.olderThan },
    }).lean();

    if (deleted) result.deleted.push(candidate._id.toString());
  }

  return result;
}
