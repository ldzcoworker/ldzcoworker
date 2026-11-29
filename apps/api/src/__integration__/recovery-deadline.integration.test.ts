// =============================================================================
// INTEGRATION — P29-3g.4 recovery respects durable deadlines (real MongoDB)
// =============================================================================

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearTestDb, createActor, createEmployee } from '../test-utils/db.js';
import {
  TaskModel,
  TaskEventModel,
  AgentSessionModel,
  AgentMessageModel,
  ApprovalModel,
  ToolExecutionReceiptModel,
  ExecutionBudgetModel,
  RuntimeCheckpointModel,
  WorkerHeartbeatModel,
  commitCheckpoint,
  extendTaskDeadline,
  readTaskDeadline,
  claimTaskExecution,
} from '@ai-coworker/database';
import { sweepStuckRunningTasks, type RecoverySettings } from '../services/recovery.service.js';
import { closeQueue } from '../lib/queue.js';
import { disconnectRedis } from '../lib/redis.js';

const settings: RecoverySettings = {
  queuedTimeoutMs: 60_000,
  leaseTimeoutMs: 60_000,
  batchSize: 50,
  maxRequeues: 2,
  approvalBatchSize: 100,
};

const MINUTE = 60_000;
type Actor = Awaited<ReturnType<typeof createActor>>;

async function makeRunningTask(
  actor: Actor,
  options: { deadlineAt?: Date; workerId?: string } = {}
) {
  const employeeId = await createEmployee(actor.organizationId, actor.userId);
  const task = await TaskModel.create({
    organizationId: actor.organizationId,
    createdBy: actor.userId,
    title: `Deadline ${new mongoose.Types.ObjectId().toString()}`,
    description: 'deadline recovery test',
    status: 'running',
    priority: 'normal',
    executionMode: 'manual',
    assignedEmployeeId: employeeId,
    startedAt: new Date(Date.now() - 30 * MINUTE),
    executionGeneration: 1,
    executionOwner: options.workerId ?? 'worker-dead',
    ...(options.deadlineAt ? { deadlineAt: options.deadlineAt } : {}),
  });
  const session = await AgentSessionModel.create({
    organizationId: actor.organizationId,
    taskId: task._id,
    employeeId,
    employeeVersion: 1,
    status: 'active',
    currentStep: 1,
    startedAt: new Date(Date.now() - 30 * MINUTE),
    lastActivityAt: new Date(Date.now() - 30 * MINUTE),
    metadata: { workerId: options.workerId ?? 'worker-dead' },
  });
  return { taskId: task._id.toString(), employeeId, sessionId: session._id.toString() };
}

async function commitProgress(actor: Actor, taskId: string, sessionId: string) {
  await AgentMessageModel.create({
    organizationId: actor.organizationId,
    taskId,
    sessionId,
    role: 'assistant',
    content: 'committed progress',
    step: 1,
  });
  const result = await commitCheckpoint({
    taskId,
    organizationId: actor.organizationId,
    executionGeneration: 1,
    workerId: 'worker-dead',
    sessionId,
    lastCommittedStep: 1,
    messageCursor: 1,
    status: 'in_progress',
  });
  if (!result.ok) throw new Error(`commit failed: ${result.reason}`);
}

describe('INTEGRATION: P29-3g.4 deadline-aware recovery', () => {
  beforeAll(async () => {
    await connectTestDb();
  });

  afterAll(async () => {
    await closeQueue();
    await disconnectRedis();
    await disconnectTestDb();
  });

  beforeEach(async () => {
    await clearTestDb();
    await Promise.all([
      ExecutionBudgetModel.deleteMany({}),
      RuntimeCheckpointModel.deleteMany({}),
      WorkerHeartbeatModel.deleteMany({}),
    ]);
  });

  // Test J — an expired deadline blocks resume and preserves uncertainty.
  it('fails an expired task with an uncertain receipt and starts no new work', async () => {
    const actor = await createActor({ email: 'dl-expired@test' });
    const { taskId, sessionId } = await makeRunningTask(actor, {
      deadlineAt: new Date(Date.now() - MINUTE),
    });
    await commitProgress(actor, taskId, sessionId);
    await ToolExecutionReceiptModel.create({
      organizationId: actor.organizationId,
      taskId,
      sessionId,
      employeeId: new mongoose.Types.ObjectId(),
      toolName: 'filesystem.write',
      toolVersion: '1.0.0',
      argumentsHash: 'hash',
      idempotencyKey: `key-${Date.now()}`,
      status: 'running',
      startedAt: new Date(Date.now() - MINUTE),
      retryCount: 0,
    });

    const report = await sweepStuckRunningTasks(settings);

    expect(report.resumedFromCheckpoint).toEqual([]);
    expect(report.failedTasks).toEqual([taskId]);

    const task = await TaskModel.findById(taskId).lean();
    expect(task?.status).toBe('failed');
    expect(task?.error).toBe('Execution limit reached: EXECUTION_DEADLINE_EXCEEDED');
    // The deadline is preserved, never reset by recovery.
    expect(task?.deadlineAt?.getTime()).toBeLessThanOrEqual(Date.now());

    // Uncertainty is preserved, not converted into a retryable failure.
    const receipt = await ToolExecutionReceiptModel.findOne({ taskId }).lean();
    expect(receipt?.status).toBe('interrupted');
    expect(receipt?.uncertain).toBe(true);
  });

  it('does not resume a clean checkpoint once the deadline has expired', async () => {
    const actor = await createActor({ email: 'dl-clean@test' });
    const { taskId, sessionId } = await makeRunningTask(actor, {
      deadlineAt: new Date(Date.now() - 1),
    });
    await commitProgress(actor, taskId, sessionId);

    const report = await sweepStuckRunningTasks(settings);

    expect(report.resumedFromCheckpoint).toEqual([]);
    expect(report.failedTasks).toEqual([taskId]);
    const task = await TaskModel.findById(taskId).lean();
    expect(task?.error).toBe('Execution limit reached: EXECUTION_DEADLINE_EXCEEDED');
  });

  it('resumes a valid checkpoint and keeps the original deadline', async () => {
    const actor = await createActor({ email: 'dl-resume@test' });
    const originalDeadline = new Date(Date.now() + 30 * MINUTE);
    const { taskId, sessionId } = await makeRunningTask(actor, { deadlineAt: originalDeadline });
    await commitProgress(actor, taskId, sessionId);

    const report = await sweepStuckRunningTasks(settings);

    expect(report.resumedFromCheckpoint).toEqual([taskId]);
    const task = await TaskModel.findById(taskId).lean();
    expect(task?.status).toBe('queued');
    expect(task?.deadlineAt?.getTime()).toBe(originalDeadline.getTime());
  });

  it('keeps a pending approval untouched when the deadline expired', async () => {
    const actor = await createActor({ email: 'dl-approval@test' });
    const { taskId, sessionId } = await makeRunningTask(actor, {
      deadlineAt: new Date(Date.now() - MINUTE),
    });
    await commitCheckpoint({
      taskId,
      organizationId: actor.organizationId,
      executionGeneration: 1,
      workerId: 'worker-dead',
      sessionId,
      lastCommittedStep: 1,
      messageCursor: 0,
      status: 'awaiting_approval',
      pendingApprovalId: 'approval-1',
    });
    await ApprovalModel.create({
      organizationId: actor.organizationId,
      taskId,
      sessionId,
      employeeId: new mongoose.Types.ObjectId(),
      toolName: 'filesystem.write',
      toolVersion: '1.0.0',
      toolCallId: 'call-1',
      arguments: { path: 'a.txt', content: 'x' },
      riskLevel: 'write_reversible',
      reason: 'test',
      status: 'pending',
      requestedAt: new Date(),
      expiresAt: new Date(Date.now() + 10 * MINUTE),
    });

    const report = await sweepStuckRunningTasks(settings);

    expect(report.awaitingApproval).toEqual([]);
    expect(report.failedTasks).toEqual([taskId]);
    const approval = await ApprovalModel.findOne({ taskId }).lean();
    // Never bypassed, never consumed by recovery.
    expect(approval?.status).toBe('pending');
    expect(approval?.consumedAt).toBeUndefined();
    expect(approval?.claimedGeneration).toBeUndefined();
  });

  it('keeps deadline mutations tenant- and generation-fenced', async () => {
    const actor = await createActor({ email: 'dl-fence@test' });
    const foreign = await createActor({ email: 'dl-fence-foreign@test' });
    const { taskId } = await makeRunningTask(actor, {
      deadlineAt: new Date(Date.now() + 5 * MINUTE),
    });
    const original = (await readTaskDeadline({
      taskId,
      organizationId: actor.organizationId,
    }))!.deadlineAt!.getTime();

    // Cross-tenant extension denied.
    expect(
      await extendTaskDeadline({
        taskId,
        organizationId: foreign.organizationId,
        executionGeneration: 1,
        deadlineAt: new Date(Date.now() + 120 * MINUTE),
      })
    ).toBe(false);

    // Stale generation denied after a takeover.
    await TaskModel.updateOne({ _id: taskId }, { $set: { status: 'queued' } });
    await claimTaskExecution(taskId, actor.organizationId, 'worker-B');
    expect(
      await extendTaskDeadline({
        taskId,
        organizationId: actor.organizationId,
        executionGeneration: 1,
        deadlineAt: new Date(Date.now() + 120 * MINUTE),
      })
    ).toBe(false);

    const stored = await readTaskDeadline({ taskId, organizationId: actor.organizationId });
    expect(stored?.deadlineAt?.getTime()).toBe(original);
  });

  it('records the deadline decision on the task timeline', async () => {
    const actor = await createActor({ email: 'dl-event@test' });
    const { taskId, sessionId } = await makeRunningTask(actor, {
      deadlineAt: new Date(Date.now() - MINUTE),
    });
    await commitProgress(actor, taskId, sessionId);

    await sweepStuckRunningTasks(settings);

    const events = await TaskEventModel.find({ taskId, eventType: 'task.failed' }).lean();
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({ decision: 'DEADLINE_EXPIRED' });
  });
});
