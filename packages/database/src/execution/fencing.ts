// =============================================================================
// Execution Fencing — Ownership Tokens for Task Execution
// =============================================================================
// Every successful claim increments `executionGeneration` on the task and
// records the owning worker. Any write that commits execution state must match
// both the generation and the owner, so a worker that lost its lease can no
// longer execute tools, write receipts, or overwrite newer state.
//
// A fence check happens before an operation, so it cannot undo an external side
// effect that already occurred; downstream idempotency still applies.

import mongoose from 'mongoose';
import { TaskModel } from '../models/task.model.js';
import type { TaskStatus } from '@ai-coworker/shared';

export interface ExecutionFence {
  taskId: string;
  organizationId: string;
  generation: number;
  workerId: string;
}

export class ExecutionFenceLostError extends Error {
  public readonly code = 'EXECUTION_FENCE_LOST';
  public readonly taskId: string;
  public readonly generation: number;
  public readonly workerId: string;

  constructor(fence: Omit<ExecutionFence, 'organizationId'>) {
    super(
      `Execution ownership lost for task ${fence.taskId} ` +
        `(generation ${fence.generation}, worker ${fence.workerId})`
    );
    this.name = 'ExecutionFenceLostError';
    this.taskId = fence.taskId;
    this.generation = fence.generation;
    this.workerId = fence.workerId;
  }
}

function oid(value: string): mongoose.Types.ObjectId | null {
  if (!mongoose.Types.ObjectId.isValid(value)) return null;
  return new mongoose.Types.ObjectId(value);
}

/**
 * Claim a task for execution. Atomically:
 *   • moves queued → running (policy-guarded),
 *   • increments the fencing generation,
 *   • records the owning worker.
 *
 * Only one concurrent claimant can win; each winner gets a strictly newer
 * generation than every previous attempt.
 */
export async function claimTaskExecution(
  taskId: string,
  organizationId: string,
  workerId: string
): Promise<{ generation: number } | null> {
  const task = oid(taskId);
  const org = oid(organizationId);
  if (!task || !org) return null;

  const doc = await TaskModel.findOneAndUpdate(
    { _id: task, organizationId: org, status: { $in: ['queued'] }, providerLedgerRecovery: { $exists: false } },
    {
      $inc: { executionGeneration: 1 },
      $set: {
        status: 'running',
        startedAt: new Date(),
        executionOwner: workerId,
        executionLockedUntil: undefined,
        error: undefined,
      },
    },
    { new: true }
  )
    .select('executionGeneration')
    .lean();

  if (!doc) return null;
  return { generation: (doc.executionGeneration as number | undefined) ?? 0 };
}

/**
 * True only while this worker still owns the current generation of a running
 * task. This is the single ownership predicate used by tools, receipts and
 * terminal transitions.
 */
export async function assertTaskOwnership(fence: ExecutionFence): Promise<boolean> {
  const task = oid(fence.taskId);
  const org = oid(fence.organizationId);
  if (!task || !org) return false;

  const doc = await TaskModel.findOne({
    _id: task,
    organizationId: org,
    status: 'running',
    executionGeneration: fence.generation,
    executionOwner: fence.workerId,
  })
    .select('_id')
    .lean();

  return Boolean(doc);
}

/** Current ownership view, for diagnostics and fence-loss logging. */
/**
 * Acquire a short lease for the duration of a tool side effect.
 * Recovery refuses to reclaim a task while this lease is valid, which removes
 * most of the window between the ownership check and the side effect. It can
 * never remove the window entirely (external effects are not transactional).
 */
export async function acquireSideEffectLease(
  fence: ExecutionFence,
  ttlMs: number
): Promise<boolean> {
  const doc = await TaskModel.findOneAndUpdate(
    {
      _id: oid(fence.taskId),
      organizationId: oid(fence.organizationId),
      status: 'running',
      executionGeneration: fence.generation,
      executionOwner: fence.workerId,
    },
    { $set: { executionLockedUntil: new Date(Date.now() + Math.max(ttlMs, 1_000)) } },
    { new: true }
  )
    .select('_id')
    .lean();

  return Boolean(doc);
}

export async function releaseSideEffectLease(fence: ExecutionFence): Promise<void> {
  await TaskModel.updateOne(
    {
      _id: oid(fence.taskId),
      organizationId: oid(fence.organizationId),
      executionGeneration: fence.generation,
      executionOwner: fence.workerId,
    },
    { $unset: { executionLockedUntil: 1 } }
  );
}

export async function describeTaskOwnership(
  taskId: string,
  organizationId: string
): Promise<{ status: string; generation: number; owner?: string } | null> {
  const task = oid(taskId);
  const org = oid(organizationId);
  if (!task || !org) return null;

  const doc = await TaskModel.findOne({ _id: task, organizationId: org })
    .select('status executionGeneration executionOwner')
    .lean();
  if (!doc) return null;

  return {
    status: doc.status as string,
    generation: (doc.executionGeneration as number | undefined) ?? 0,
    ...(doc.executionOwner ? { owner: doc.executionOwner as string } : {}),
  };
}

/**
 * Fenced terminal transitions. Return false when ownership was lost, so the
 * caller can log and avoid publishing misleading completion events.
 */
export async function completeTaskExecution(
  fence: ExecutionFence,
  result: { output: string; usage: unknown; durationMs: number }
): Promise<boolean> {
  const doc = await TaskModel.findOneAndUpdate(
    {
      _id: oid(fence.taskId),
      organizationId: oid(fence.organizationId),
      status: 'running',
      executionGeneration: fence.generation,
      executionOwner: fence.workerId,
    },
    {
      $set: {
        status: 'completed',
        completedAt: new Date(),
        progress: 100,
        result: {
          output: result.output,
          usage: result.usage as Record<string, unknown>,
          durationMs: result.durationMs,
        },
        error: undefined,
      },
    },
    { new: true }
  )
    .select('_id')
    .lean();

  return Boolean(doc);
}

export async function failTaskExecution(fence: ExecutionFence, error: string): Promise<boolean> {
  const doc = await TaskModel.findOneAndUpdate(
    {
      _id: oid(fence.taskId),
      organizationId: oid(fence.organizationId),
      status: 'running',
      executionGeneration: fence.generation,
      executionOwner: fence.workerId,
    },
    { $set: { status: 'failed', failedAt: new Date(), error: error.slice(0, 5000) } },
    { new: true }
  )
    .select('_id')
    .lean();

  return Boolean(doc);
}

export async function markTaskWaitingForInput(
  fence: ExecutionFence,
  prompt: string
): Promise<boolean> {
  const doc = await TaskModel.findOneAndUpdate(
    {
      _id: oid(fence.taskId),
      organizationId: oid(fence.organizationId),
      status: 'running',
      executionGeneration: fence.generation,
      executionOwner: fence.workerId,
    },
    { $set: { status: 'waiting_for_input', error: undefined, progress: undefined, prompt } },
    { new: true }
  )
    .select('_id')
    .lean();

  return Boolean(doc);
}

/**
 * Cancellation is user-initiated and may arrive from any process, so it is not
 * fenced by the execution generation — but it still respects the state policy.
 */
export async function cancelTaskByPolicy(
  taskId: string,
  organizationId: string,
  allowedSources: TaskStatus[],
  reason?: string
): Promise<boolean> {
  const doc = await TaskModel.findOneAndUpdate(
    {
      _id: oid(taskId),
      organizationId: oid(organizationId),
      status: { $in: allowedSources },
    },
    {
      $set: {
        status: 'cancelled',
        cancelledAt: new Date(),
        ...(reason ? { error: reason.slice(0, 500) } : {}),
      },
    },
    { new: true }
  )
    .select('_id')
    .lean();

  return Boolean(doc);
}
