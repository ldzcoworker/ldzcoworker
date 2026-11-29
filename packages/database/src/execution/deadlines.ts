// =============================================================================
// Durable Execution Deadlines (P29-3g.4)
// =============================================================================
// A task's absolute execution deadline is established once — before any provider
// or tool work — and is never extended by a retry, a new worker, a generation
// takeover or a checkpoint restore. It is an absolute wall-clock timestamp so it
// survives restarts and is comparable across processes.
//
// Clock-skew assumption: all workers and the API share a synchronized clock
// (NTP/Kubernetes node clock discipline). A skewed worker can cause an early or
// late stop, never a *reset*: the stored value is never recomputed from a local
// clock.

import mongoose from 'mongoose';
import { TaskModel } from '../models/task.model.js';

function oid(value: string): mongoose.Types.ObjectId | null {
  if (!mongoose.Types.ObjectId.isValid(value)) return null;
  return new mongoose.Types.ObjectId(value);
}

export interface TaskDeadlineView {
  deadlineAt?: Date;
  status: string;
  executionGeneration: number;
}

/** Read the durable deadline (tenant-scoped, read-only). */
export async function readTaskDeadline(input: {
  taskId: string;
  organizationId: string;
}): Promise<TaskDeadlineView | null> {
  const taskOid = oid(input.taskId);
  const orgOid = oid(input.organizationId);
  if (!taskOid || !orgOid) return null;

  const doc = await TaskModel.findOne({ _id: taskOid, organizationId: orgOid })
    .select('deadlineAt status executionGeneration')
    .lean();
  if (!doc) return null;

  return {
    ...(doc.deadlineAt ? { deadlineAt: doc.deadlineAt } : {}),
    status: doc.status as string,
    executionGeneration: (doc.executionGeneration as number | undefined) ?? 0,
  };
}

/**
 * Establish the durable deadline if (and only if) the task has none.
 *
 * The CAS is scoped to the task's organization, current generation and running
 * status, and only matches when `deadlineAt` is absent — so this can never
 * extend or reset an existing deadline. Returns the authoritative value.
 */
export async function ensureTaskDeadline(input: {
  taskId: string;
  organizationId: string;
  executionGeneration: number;
  deadlineAt: Date;
}): Promise<Date | null> {
  const taskOid = oid(input.taskId);
  const orgOid = oid(input.organizationId);
  if (!taskOid || !orgOid) return null;

  await TaskModel.findOneAndUpdate(
    {
      _id: taskOid,
      organizationId: orgOid,
      executionGeneration: input.executionGeneration,
      status: 'running',
      deadlineAt: { $exists: false },
    },
    { $set: { deadlineAt: input.deadlineAt } }
  ).select('_id');

  const doc = await TaskModel.findOne({ _id: taskOid, organizationId: orgOid })
    .select('deadlineAt')
    .lean();
  return doc?.deadlineAt ?? null;
}

/**
 * The ONLY sanctioned deadline mutation (operations / tests).
 *
 * Fenced to the organization and the current execution generation: a stale
 * worker or another tenant cannot extend a deadline. The runtime itself never
 * calls this.
 */
export async function extendTaskDeadline(input: {
  taskId: string;
  organizationId: string;
  executionGeneration: number;
  deadlineAt: Date;
}): Promise<boolean> {
  const taskOid = oid(input.taskId);
  const orgOid = oid(input.organizationId);
  if (!taskOid || !orgOid) return false;

  const updated = await TaskModel.findOneAndUpdate(
    {
      _id: taskOid,
      organizationId: orgOid,
      executionGeneration: input.executionGeneration,
      status: 'running',
    },
    { $set: { deadlineAt: input.deadlineAt } },
    { new: true }
  )
    .select('_id')
    .lean();

  return Boolean(updated);
}

/** True when the deadline has elapsed relative to `now`. */
export function isDeadlineExpired(
  deadlineAt: Date | undefined | null,
  now: Date = new Date()
): boolean {
  return Boolean(deadlineAt) && new Date(deadlineAt as Date).getTime() <= now.getTime();
}
