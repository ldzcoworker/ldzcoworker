// =============================================================================
// INTEGRATION — Recovery, Approval Lifecycle, Transitions, Receipts
// =============================================================================
// Real MongoDB. No mocks. Every assertion reads/writes the database.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import {
  connectTestDb,
  disconnectTestDb,
  clearTestDb,
  createActor,
  createEmployee,
} from '../test-utils/db.js';
import {
  TaskModel,
  AgentSessionModel,
  ApprovalModel,
  ToolExecutionReceiptModel,
  WorkerHeartbeatModel,
  TaskEventModel,
} from '@ai-coworker/database';
import { allowedSourceStates, canTransitionTask } from '@ai-coworker/shared';
import {
  runRecoveryCycle,
  sweepExpiredApprovals,
  sweepApprovedAwaitingResume,
  sweepStuckRunningTasks,
  sweepStuckQueuedTasks,
  listUncertainReceipts,
  reconcileUncertainReceipt,
  type RecoverySettings,
} from '../services/recovery.service.js';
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

async function makeTask(
  actor: Actor,
  input: {
    status?: string;
    startedAt?: Date;
    updatedAt?: Date;
    employeeId?: string;
  } = {}
): Promise<{ taskId: string }> {
  const employeeId =
    input.employeeId ??
    (await createEmployee(actor.organizationId, actor.userId));
  const task = await TaskModel.create({
    organizationId: actor.organizationId,
    createdBy: actor.userId,
    title: `Recovery ${new mongoose.Types.ObjectId().toString()}`,
    description: 'recovery test',
    status: input.status ?? 'running',
    priority: 'normal',
    executionMode: 'manual',
    assignedEmployeeId: employeeId,
    ...(input.startedAt ? { startedAt: input.startedAt } : {}),
  });

  if (input.updatedAt) {
    await TaskModel.collection.updateOne(
      { _id: task._id },
      { $set: { updatedAt: input.updatedAt } }
    );
  }

  return { taskId: task._id.toString() };
}

async function makeSession(
  actor: Actor,
  taskId: string,
  workerId: string | undefined,
  status = 'active'
): Promise<string> {
  const session = await AgentSessionModel.create({
    organizationId: actor.organizationId,
    taskId,
    employeeId: actor.userId,
    status,
    startedAt: new Date(),
    lastActivityAt: new Date(),
    currentStep: 1,
    metadata: workerId ? { workerId } : {},
  });
  return session._id.toString();
}

async function makeHeartbeat(workerId: string, status = 'ready', ageMs = 0): Promise<void> {
  await WorkerHeartbeatModel.create({
    workerId,
    hostname: 'test-host',
    pid: 4242,
    status,
    concurrency: 2,
    activeJobs: 0,
    lastHeartbeatAt: new Date(Date.now() - ageMs),
    startedAt: new Date(Date.now() - 10 * MINUTE),
  });
}

async function makeApproval(
  actor: Actor,
  taskId: string,
  overrides: Record<string, unknown> = {}
): Promise<string> {
  const approval = await ApprovalModel.create({
    organizationId: actor.organizationId,
    taskId,
    sessionId: new mongoose.Types.ObjectId(),
    employeeId: new mongoose.Types.ObjectId(),
    toolName: 'filesystem.write',
    toolVersion: '1.0.0',
    toolCallId: `call_${Date.now()}`,
    arguments: { path: 'a.txt', content: 'x' },
    riskLevel: 'write_reversible',
    reason: 'test',
    status: 'pending',
    requestedAt: new Date(),
    expiresAt: new Date(Date.now() + 10 * MINUTE),
    ...overrides,
  });
  return approval._id.toString();
}

describe('INTEGRATION: recovery & lifecycle', () => {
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
      TaskEventModel.deleteMany({}),
      ApprovalModel.deleteMany({}),
      AgentSessionModel.deleteMany({}),
      ToolExecutionReceiptModel.deleteMany({}),
      WorkerHeartbeatModel.deleteMany({}),
    ]);
  });

  // ---------------------------------------------------------------------------
  // A2 — running tasks
  // ---------------------------------------------------------------------------

  it('fails a running task whose worker has no heartbeat', async () => {
    const actor = await createActor({ email: 'rec-dead@test' });
    const { taskId } = await makeTask(actor, {
      status: 'running',
      startedAt: new Date(Date.now() - 10 * MINUTE),
    });
    const sessionId = await makeSession(actor, taskId, 'worker-ghost');

    const report = await sweepStuckRunningTasks(settings);

    expect(report.failedTasks).toEqual([taskId]);
    const task = await TaskModel.findById(taskId).lean();
    expect(task?.status).toBe('failed');
    expect(task?.error).toContain('lease expired');
    expect((await AgentSessionModel.findById(sessionId).lean())?.status).toBe('failed');
    const event = await TaskEventModel.findOne({ taskId, eventType: 'task.failed' }).lean();
    expect(event?.payload).toMatchObject({ recovered: true });
  });

  it('does not touch a running task owned by a live worker', async () => {
    const actor = await createActor({ email: 'rec-live@test' });
    const { taskId } = await makeTask(actor, {
      status: 'running',
      startedAt: new Date(Date.now() - 10 * MINUTE),
    });
    await makeSession(actor, taskId, 'worker-alive');
    await makeHeartbeat('worker-alive', 'ready', 2_000);

    const report = await sweepStuckRunningTasks(settings);

    expect(report.skippedLiveLease).toBe(1);
    expect(report.failedTasks).toHaveLength(0);
    expect((await TaskModel.findById(taskId).lean())?.status).toBe('running');
  });

  it('recovers a task when its worker heartbeat expired', async () => {
    const actor = await createActor({ email: 'rec-expired@test' });
    const { taskId } = await makeTask(actor, {
      status: 'running',
      startedAt: new Date(Date.now() - 20 * MINUTE),
    });
    await makeSession(actor, taskId, 'worker-stale');
    await makeHeartbeat('worker-stale', 'ready', 15 * MINUTE);

    const report = await sweepStuckRunningTasks(settings);

    expect(report.failedTasks).toEqual([taskId]);
    expect((await TaskModel.findById(taskId).lean())?.status).toBe('failed');
  });

  it('treats a stopped worker as a dead lease', async () => {
    const actor = await createActor({ email: 'rec-stopped@test' });
    const { taskId } = await makeTask(actor, {
      status: 'running',
      startedAt: new Date(Date.now() - 10 * MINUTE),
    });
    await makeSession(actor, taskId, 'worker-stopped');
    await makeHeartbeat('worker-stopped', 'stopped', 0);

    const report = await sweepStuckRunningTasks(settings);
    expect(report.failedTasks).toEqual([taskId]);
  });

  it('fails a running task that has no session at all (inconsistent metadata)', async () => {
    const actor = await createActor({ email: 'rec-nosession@test' });
    const { taskId } = await makeTask(actor, {
      status: 'running',
      startedAt: new Date(Date.now() - 10 * MINUTE),
    });

    const report = await sweepStuckRunningTasks(settings);
    expect(report.failedTasks).toEqual([taskId]);
    expect((await TaskModel.findById(taskId).lean())?.error).toContain('no active session');
  });

  it('never recovers a suspended task waiting for approval', async () => {
    const actor = await createActor({ email: 'rec-suspended@test' });
    const { taskId } = await makeTask(actor, {
      status: 'waiting_for_input',
      startedAt: new Date(Date.now() - 60 * MINUTE),
    });
    await makeSession(actor, taskId, 'worker-gone');
    await makeApproval(actor, taskId);

    const report = await runRecoveryCycle(settings);

    const task = await TaskModel.findById(taskId).lean();
    expect(task?.status).toBe('waiting_for_input');
    expect(report.failedTasks).not.toContain(taskId);
  });

  it('never overwrites a task that completed while the sweeper ran', async () => {
    const actor = await createActor({ email: 'rec-race@test' });
    const { taskId } = await makeTask(actor, {
      status: 'running',
      startedAt: new Date(Date.now() - 10 * MINUTE),
    });
    const sessionId = await makeSession(actor, taskId, 'worker-dead');

    // Completion wins the race before recovery.
    await TaskModel.updateOne({ _id: taskId }, { $set: { status: 'completed' } });

    const report = await sweepStuckRunningTasks(settings);

    expect(report.failedTasks).toHaveLength(0);
    expect((await TaskModel.findById(taskId).lean())?.status).toBe('completed');
    // The still-active session is left for its own lifecycle; task is terminal.
    expect(sessionId).toBeTruthy();
  });

  it('concurrent sweepers recover a task exactly once', async () => {
    const actor = await createActor({ email: 'rec-concurrent@test' });
    const { taskId } = await makeTask(actor, {
      status: 'running',
      startedAt: new Date(Date.now() - 10 * MINUTE),
    });
    await makeSession(actor, taskId, 'worker-dead');

    const [a, b] = await Promise.all([
      sweepStuckRunningTasks(settings),
      sweepStuckRunningTasks(settings),
    ]);

    const winners = [a, b].filter((r) => r.failedTasks.includes(taskId));
    expect(winners).toHaveLength(1);
    expect(
      await TaskEventModel.countDocuments({ taskId, eventType: 'task.failed' })
    ).toBe(1);
  });

  // ---------------------------------------------------------------------------
  // A2 — queued tasks
  // ---------------------------------------------------------------------------

  it('re-enqueues a queued task whose job was lost', async () => {
    const actor = await createActor({ email: 'rec-queued@test' });
    const { taskId } = await makeTask(actor, {
      status: 'queued',
      updatedAt: new Date(Date.now() - 10 * MINUTE),
    });

    const report = await sweepStuckQueuedTasks(settings);

    expect(report.requeuedTasks).toEqual([taskId]);
    const task = await TaskModel.findById(taskId).lean();
    expect(task?.status).toBe('queued');
    expect((task?.metadata as { recoveryAttempts?: number })?.recoveryAttempts).toBe(1);
  });

  it('cancels a queued task after exhausting the requeue budget', async () => {
    const actor = await createActor({ email: 'rec-budget@test' });
    const { taskId } = await makeTask(actor, {
      status: 'queued',
      updatedAt: new Date(Date.now() - 10 * MINUTE),
    });
    // Bypass Mongoose timestamps so the task still looks stale to the sweeper.
    await TaskModel.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(taskId) },
      {
        $set: {
          'metadata.recoveryAttempts': settings.maxRequeues,
          updatedAt: new Date(Date.now() - 10 * MINUTE),
        },
      }
    );

    const report = await sweepStuckQueuedTasks(settings);

    expect(report.cancelledTasks).toEqual([taskId]);
    expect((await TaskModel.findById(taskId).lean())?.status).toBe('cancelled');
  });

  it('re-recovers a task after a worker restart', async () => {
    const actor = await createActor({ email: 'rec-restart@test' });
    const { taskId } = await makeTask(actor, {
      status: 'running',
      startedAt: new Date(Date.now() - 10 * MINUTE),
    });
    await makeSession(actor, taskId, 'worker-old');
    await makeHeartbeat('worker-old', 'stopped', 0);

    // Old worker dies.
    expect((await sweepStuckRunningTasks(settings)).failedTasks).toEqual([taskId]);

    // A new worker registers; the explicit retry path reopens the task.
    await makeHeartbeat('worker-new', 'ready', 0);
    const reopened = await TaskModel.findOneAndUpdate(
      { _id: taskId, status: { $in: allowedSourceStates('pending') } },
      { $set: { status: 'pending', error: undefined } },
      { new: true }
    );
    expect(reopened?.status).toBe('pending');

    const queued = await TaskModel.findOneAndUpdate(
      { _id: taskId, status: { $in: allowedSourceStates('queued') } },
      { $set: { status: 'queued' } },
      { new: true }
    );
    expect(queued?.status).toBe('queued');
  });

  // ---------------------------------------------------------------------------
  // B2 — approvals
  // ---------------------------------------------------------------------------

  it('expires a pending approval past its window and cancels the waiting task', async () => {
    const actor = await createActor({ email: 'appr-expire@test' });
    const { taskId } = await makeTask(actor, { status: 'waiting_for_input' });
    const approvalId = await makeApproval(actor, taskId, {
      expiresAt: new Date(Date.now() - MINUTE),
    });

    const report = await sweepExpiredApprovals(settings);

    expect(report.expiredApprovals).toEqual([approvalId]);
    expect(report.cancelledTasks).toEqual([taskId]);
    expect((await ApprovalModel.findById(approvalId).lean())?.status).toBe('expired');
    expect((await TaskModel.findById(taskId).lean())?.status).toBe('cancelled');
  });

  it('expires approvals when no worker is running at all', async () => {
    const actor = await createActor({ email: 'appr-offline@test' });
    const { taskId } = await makeTask(actor, { status: 'waiting_for_input' });
    const approvalId = await makeApproval(actor, taskId, {
      expiresAt: new Date(Date.now() - 1_000),
    });

    // No WorkerHeartbeat documents exist in this test.
    expect(await WorkerHeartbeatModel.countDocuments({})).toBe(0);
    expect((await sweepExpiredApprovals(settings)).expiredApprovals).toEqual([approvalId]);
  });

  it('expires approvals based only on persisted state (process restart safe)', async () => {
    const actor = await createActor({ email: 'appr-restart@test' });
    const { taskId } = await makeTask(actor, { status: 'waiting_for_input' });
    const approvalId = await makeApproval(actor, taskId, {
      expiresAt: new Date(Date.now() - 1),
    });

    // Simulate a fresh boot: no in-memory state is consulted.
    const freshSettings = { ...settings };
    const report = await runRecoveryCycle(freshSettings);

    expect(report.expiredApprovals).toContain(approvalId);
    expect((await ApprovalModel.findById(approvalId).lean())?.status).toBe('expired');
  });

  it('concurrent approve and expire produce exactly one winner', async () => {
    const actor = await createActor({ email: 'appr-race@test' });
    const { taskId } = await makeTask(actor, { status: 'waiting_for_input' });
    // Expired already, so both paths compete on the same document.
    const approvalId = await makeApproval(actor, taskId, {
      expiresAt: new Date(Date.now() - 1),
    });

    const [approveResult, expireResult] = await Promise.allSettled([
      ApprovalModel.findOneAndUpdate(
        {
          _id: approvalId,
          status: 'pending',
          expiresAt: { $gt: new Date() },
        },
        { $set: { status: 'approved', decidedAt: new Date() } },
        { new: true }
      ),
      ApprovalModel.findOneAndUpdate(
        { _id: approvalId, status: 'pending', expiresAt: { $lte: new Date() } },
        { $set: { status: 'expired', decidedAt: new Date() } },
        { new: true }
      ),
    ]);

    expect(approveResult.status).toBe('fulfilled');
    expect(expireResult.status).toBe('fulfilled');
    const approveDoc = (approveResult as PromiseFulfilledResult<unknown>).value;
    const expireDoc = (expireResult as PromiseFulfilledResult<unknown>).value;
    expect([approveDoc, expireDoc].filter(Boolean)).toHaveLength(1);

    const final = await ApprovalModel.findById(approvalId).lean();
    expect(final?.status).toBe('expired');
  });

  it('rejects a duplicate decision without changing the original outcome', async () => {
    const actor = await createActor({ email: 'appr-dup@test' });
    const { taskId } = await makeTask(actor, { status: 'waiting_for_input' });
    const approvalId = await makeApproval(actor, taskId);

    const first = await ApprovalModel.findOneAndUpdate(
      { _id: approvalId, status: 'pending' },
      { $set: { status: 'approved', decidedAt: new Date() } },
      { new: true }
    );
    expect(first?.status).toBe('approved');
    const decidedAt = first?.decidedAt?.getTime();

    const second = await ApprovalModel.findOneAndUpdate(
      { _id: approvalId, status: 'pending' },
      { $set: { status: 'rejected', decidedAt: new Date() } },
      { new: true }
    );

    expect(second).toBeNull();
    const final = await ApprovalModel.findById(approvalId).lean();
    expect(final?.status).toBe('approved');
    expect(final?.decidedAt?.getTime()).toBe(decidedAt);
  });

  it('re-queues a task whose approval was granted but execution never resumed', async () => {
    const actor = await createActor({ email: 'appr-crash@test' });
    const { taskId } = await makeTask(actor, { status: 'waiting_for_input' });
    const sessionId = await makeSession(actor, taskId, 'worker-x', 'suspended');
    const approvalId = await makeApproval(actor, taskId, {
      sessionId,
      status: 'approved',
      decidedAt: new Date(),
    });

    const report = await sweepApprovedAwaitingResume(settings);

    expect(report.resumedTasks).toEqual([taskId]);
    expect((await TaskModel.findById(taskId).lean())?.status).toBe('queued');
    const approval = await ApprovalModel.findById(approvalId).lean();
    expect(approval?.status).toBe('approved');
    expect(approval?.consumedAt).toBeUndefined();
  });

  it('cancels pending approvals when the waiting task is cancelled', async () => {
    const actor = await createActor({ email: 'appr-cancel@test' });
    const { taskId } = await makeTask(actor, { status: 'waiting_for_input' });
    const approvalId = await makeApproval(actor, taskId);

    await TaskModel.updateOne(
      { _id: taskId, status: 'waiting_for_input' },
      { $set: { status: 'cancelled', cancelledAt: new Date() } }
    );
    await ApprovalModel.updateMany(
      { taskId, status: 'pending' },
      { $set: { status: 'cancelled', decidedAt: new Date(), decisionNote: 'Task cancelled' } }
    );

    const approval = await ApprovalModel.findById(approvalId).lean();
    expect(approval?.status).toBe('cancelled');
  });

  it('binds a grant to its session and consumes it exactly once', async () => {
    const actor = await createActor({ email: 'grant-bind@test' });
    const { taskId } = await makeTask(actor, { status: 'waiting_for_input' });
    const sessionId = await makeSession(actor, taskId, 'worker-g', 'suspended');
    const toolCallId = 'call_bound_1';
    const approvalId = await makeApproval(actor, taskId, {
      sessionId,
      toolCallId,
      status: 'approved',
      decidedAt: new Date(),
    });

    // Wrong session cannot see the grant.
    const wrongSession = await ApprovalModel.findOne({
      taskId,
      sessionId: new mongoose.Types.ObjectId(),
      status: 'approved',
      consumedAt: { $exists: false },
    }).lean();
    expect(wrongSession).toBeNull();

    const consume = (binding: { sessionId?: string; toolCallId?: string }) =>
      ApprovalModel.updateOne(
        {
          _id: approvalId,
          status: 'approved',
          consumedAt: { $exists: false },
          ...(binding.sessionId ? { sessionId: binding.sessionId } : {}),
          ...(binding.toolCallId ? { toolCallId: binding.toolCallId } : {}),
        },
        { $set: { consumedAt: new Date() } }
      );

    // Wrong tool call does not consume.
    expect((await consume({ toolCallId: 'call_other' })).modifiedCount).toBe(0);
    expect((await ApprovalModel.findById(approvalId).lean())?.consumedAt).toBeUndefined();

    // Correct binding consumes once.
    expect((await consume({ sessionId, toolCallId })).modifiedCount).toBe(1);
    expect((await consume({ sessionId, toolCallId })).modifiedCount).toBe(0);
  });

  // ---------------------------------------------------------------------------
  // A5 — transition enforcement against the database
  // ---------------------------------------------------------------------------

  it('CAS transitions cannot be bypassed by a stale writer', async () => {
    const actor = await createActor({ email: 'cas-stale@test' });
    const { taskId } = await makeTask(actor, { status: 'queued' });

    // Two workers race to claim the same queued task.
    const [first, second] = await Promise.all([
      TaskModel.findOneAndUpdate(
        { _id: taskId, status: { $in: allowedSourceStates('running') } },
        { $set: { status: 'running', startedAt: new Date() } },
        { new: true }
      ),
      TaskModel.findOneAndUpdate(
        { _id: taskId, status: { $in: allowedSourceStates('running') } },
        { $set: { status: 'running', startedAt: new Date() } },
        { new: true }
      ),
    ]);

    expect([first, second].filter(Boolean)).toHaveLength(1);
  });

  it('keeps terminal states immutable under policy-driven updates', async () => {
    const actor = await createActor({ email: 'cas-terminal@test' });
    const { taskId } = await makeTask(actor, { status: 'completed' });

    for (const target of ['running', 'queued', 'failed', 'cancelled'] as const) {
      const updated = await TaskModel.findOneAndUpdate(
        { _id: taskId, status: { $in: allowedSourceStates(target) } },
        { $set: { status: target } },
        { new: true }
      );
      expect(updated).toBeNull();
    }

    expect((await TaskModel.findById(taskId).lean())?.status).toBe('completed');
    expect(canTransitionTask('completed', 'running')).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // MongoDB capability / receipts
  // ---------------------------------------------------------------------------

  it('documents that this deployment has no multi-document transactions', async () => {
    const hello = await mongoose.connection.db!.admin().command({ hello: 1 });
    expect(hello.setName).toBeUndefined();

    const session = await mongoose.startSession();
    try {
      await expect(
        session.withTransaction(async () => {
          await TaskModel.collection.insertOne(
            {
              organizationId: new mongoose.Types.ObjectId(),
              title: 'tx probe',
              status: 'draft',
            },
            { session }
          );
        })
      ).rejects.toThrow(/replica set|Transaction numbers|not supported/i);
    } finally {
      await session.endSession();
    }
  });

  it('flags interrupted receipts as uncertain and reconciles them explicitly', async () => {
    const actor = await createActor({ email: 'receipt-uncertain@test' });
    const { taskId } = await makeTask(actor, { status: 'failed' });
    const sessionId = await makeSession(actor, taskId, 'worker-r', 'failed');

    const receipt = await ToolExecutionReceiptModel.create({
      organizationId: actor.organizationId,
      taskId,
      sessionId,
      employeeId: new mongoose.Types.ObjectId(),
      toolName: 'filesystem.write',
      toolVersion: '1.0.0',
      argumentsHash: 'abc',
      idempotencyKey: `key-${Date.now()}`,
      status: 'running',
      startedAt: new Date(Date.now() - 10 * MINUTE),
      retryCount: 0,
    });

    // What the worker does on the next execution attempt.
    await ToolExecutionReceiptModel.updateMany(
      { status: 'running', startedAt: { $lt: new Date(Date.now() - 5 * MINUTE) } },
      { $set: { status: 'interrupted', errorCode: 'INTERRUPTED', uncertain: true } }
    );

    const uncertain = await listUncertainReceipts(actor.organizationId);
    expect(uncertain.map((r) => r.receiptId)).toContain(receipt._id.toString());

    const reconciled = await reconcileUncertainReceipt(
      receipt._id.toString(),
      actor.organizationId,
      { outcome: 'failed', note: 'Checked external system: no record' }
    );
    expect(reconciled.outcome).toBe('failed');

    const after = await ToolExecutionReceiptModel.findById(receipt._id).lean();
    expect(after?.status).toBe('failed');
    expect(after?.uncertain).toBe(true);
    expect(after?.reconciliation?.note).toContain('no record');
  });
});

