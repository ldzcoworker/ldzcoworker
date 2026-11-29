// =============================================================================
// INTEGRATION — P29-3g.3 recovery decisions, checkpoint resume & lease repair
// =============================================================================
// Real MongoDB + the real recovery service. Tasks are seeded in the exact state
// a crash would leave behind (no sleeps, no timing assumptions).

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

async function makeRunningTask(actor: Actor, options: { workerId?: string; generation?: number } = {}) {
  const employeeId = await createEmployee(actor.organizationId, actor.userId);
  const task = await TaskModel.create({
    organizationId: actor.organizationId,
    createdBy: actor.userId,
    title: `Recovery ${new mongoose.Types.ObjectId().toString()}`,
    description: 'recovery checkpoint test',
    status: 'running',
    priority: 'normal',
    executionMode: 'manual',
    assignedEmployeeId: employeeId,
    startedAt: new Date(Date.now() - 30 * MINUTE),
    executionGeneration: options.generation ?? 1,
    executionOwner: options.workerId ?? 'worker-dead',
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

/** Persist an authoritative checkpoint whose referenced progress exists. */
async function commitProgress(
  actor: Actor,
  taskId: string,
  sessionId: string,
  options: { generation?: number; status?: 'in_progress' | 'awaiting_approval'; messageCount?: number } = {}
) {
  const messageCount = options.messageCount ?? 1;
  for (let index = 0; index < messageCount; index += 1) {
    await AgentMessageModel.create({
      organizationId: actor.organizationId,
      taskId,
      sessionId,
      role: index % 2 === 0 ? 'assistant' : 'tool',
      content: `committed-${index}`,
      step: index + 1,
      ...(index % 2 === 1 ? { toolCallId: `call-${index}` } : {}),
    });
  }
  const result = await commitCheckpoint({
    taskId,
    organizationId: actor.organizationId,
    executionGeneration: options.generation ?? 1,
    workerId: 'worker-dead',
    sessionId,
    lastCommittedStep: messageCount,
    messageCursor: messageCount,
    status: options.status ?? 'in_progress',
    ...(options.status === 'awaiting_approval' ? { pendingApprovalId: 'approval-1' } : {}),
  });
  if (!result.ok) throw new Error(`checkpoint commit failed: ${result.reason}`);
  return result.version;
}

async function makePendingApproval(actor: Actor, taskId: string, sessionId: string) {
  return ApprovalModel.create({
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
}

describe('INTEGRATION: P29-3g.3 recovery decisions', () => {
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

  // Crash B / F — committed progress is resumed, not failed.
  it('resumes a crashed task from its authoritative checkpoint', async () => {
    const actor = await createActor({ email: 'rec-cp@test' });
    const { taskId, sessionId } = await makeRunningTask(actor);
    const version = await commitProgress(actor, taskId, sessionId);

    const report = await sweepStuckRunningTasks(settings);

    expect(report.resumedFromCheckpoint).toEqual([taskId]);
    expect(report.failedTasks).toEqual([]);

    const task = await TaskModel.findById(taskId).lean();
    expect(task?.status).toBe('queued');
    expect(task?.error).toBeUndefined();

    const session = await AgentSessionModel.findById(sessionId).lean();
    expect(session?.status).toBe('failed');

    const checkpoint = await RuntimeCheckpointModel.findOne({ taskId }).lean();
    expect(checkpoint?.restoredAt).toBeInstanceOf(Date);
    expect(checkpoint?.version).toBe(version);

    const events = await TaskEventModel.find({ taskId, eventType: 'task.queued' }).lean();
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({ recovery: 'RESUME_FROM_CHECKPOINT' });
  });

  // Crash C / D — an in-flight or interrupted receipt blocks resume.
  it('refuses to resume while a tool receipt is unresolved', async () => {
    const actor = await createActor({ email: 'rec-receipt@test' });
    const { taskId, sessionId } = await makeRunningTask(actor);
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
    expect(task?.error).toContain('RECOVERY_RECONCILIATION_REQUIRED');

    const receipt = await ToolExecutionReceiptModel.findOne({ taskId }).lean();
    expect(receipt?.status).toBe('interrupted');
    expect(receipt?.uncertain).toBe(true);
  });

  // Crash I — a pending approval is preserved, never bypassed.
  it('returns a task with a pending approval to waiting_for_input', async () => {
    const actor = await createActor({ email: 'rec-approval@test' });
    const { taskId, sessionId } = await makeRunningTask(actor);
    await commitProgress(actor, taskId, sessionId, { status: 'awaiting_approval' });
    await makePendingApproval(actor, taskId, sessionId);

    const report = await sweepStuckRunningTasks(settings);

    expect(report.awaitingApproval).toEqual([taskId]);
    expect(report.resumedFromCheckpoint).toEqual([]);
    expect(report.failedTasks).toEqual([]);

    const task = await TaskModel.findById(taskId).lean();
    expect(task?.status).toBe('waiting_for_input');

    const approval = await ApprovalModel.findOne({ taskId }).lean();
    expect(approval?.status).toBe('pending');
    expect(approval?.consumedAt).toBeUndefined();

    const session = await AgentSessionModel.findById(sessionId).lean();
    expect(session?.status).toBe('suspended');
  });

  // Budget exhaustion is a terminal, machine-readable outcome.
  it('fails a stuck task whose durable budget is exhausted', async () => {
    const actor = await createActor({ email: 'rec-budget@test' });
    const { taskId, sessionId } = await makeRunningTask(actor);
    await commitProgress(actor, taskId, sessionId);
    await ExecutionBudgetModel.create({
      taskId,
      organizationId: actor.organizationId,
      executionGeneration: 1,
      limits: {
        turns: 2,
        providerCalls: 1,
        inputTokens: 100,
        outputTokens: 100,
        totalTokens: 200,
        costMicros: 1_000,
        toolCalls: 2,
      },
      consumed: {
        turns: 2,
        providerCalls: 1,
        inputTokens: 100,
        outputTokens: 100,
        totalTokens: 200,
        costMicros: 1_000,
        toolCalls: 0,
      },
      status: 'exhausted',
      exhaustedReason: 'MAX_PROVIDER_CALLS_EXCEEDED',
    });

    const report = await sweepStuckRunningTasks(settings);

    expect(report.resumedFromCheckpoint).toEqual([]);
    expect(report.failedTasks).toEqual([taskId]);
    const task = await TaskModel.findById(taskId).lean();
    expect(task?.status).toBe('failed');
    expect(task?.error).toBe('Execution limit reached: MAX_PROVIDER_CALLS_EXCEEDED');
  });

  // Crash H — an expired lease is charged conservatively, then work resumes.
  it('reconciles an expired budget lease before deciding, without losing the charge', async () => {
    const actor = await createActor({ email: 'rec-lease@test' });
    const { taskId, sessionId } = await makeRunningTask(actor);
    await commitProgress(actor, taskId, sessionId);
    await ExecutionBudgetModel.create({
      taskId,
      organizationId: actor.organizationId,
      executionGeneration: 1,
      limits: {
        turns: 3,
        providerCalls: 3,
        inputTokens: 1_000,
        outputTokens: 1_000,
        totalTokens: 2_000,
        costMicros: 10_000,
        toolCalls: 3,
      },
      consumed: {
        turns: 0,
        providerCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costMicros: 0,
        toolCalls: 0,
      },
      // A crashed attempt's reservation, already past its TTL.
      activeLease: {
        leaseId: 'crashed-lease',
        estimated: {
          turns: 1,
          providerCalls: 1,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          costMicros: 0,
          toolCalls: 0,
        },
        createdAt: new Date(Date.now() - 60_000),
        expiresAt: new Date(Date.now() - 5_000),
      },
      status: 'active',
      uncertain: false,
    });

    const report = await sweepStuckRunningTasks(settings);

    expect(report.reconciledBudgets).toEqual([taskId]);
    expect(report.resumedFromCheckpoint).toEqual([taskId]);

    const budget = await ExecutionBudgetModel.findOne({ taskId }).lean();
    expect(budget?.activeLease).toBeNull();
    expect(budget?.uncertain).toBe(true);
    expect(budget?.consumed.providerCalls).toBe(1);
    expect(budget?.lastReconciled?.leaseId).toBe('crashed-lease');
  });

  it('never steals a budget lease that has not expired', async () => {
    const actor = await createActor({ email: 'rec-livelease@test' });
    const { taskId, sessionId } = await makeRunningTask(actor);
    await commitProgress(actor, taskId, sessionId);
    await ExecutionBudgetModel.create({
      taskId,
      organizationId: actor.organizationId,
      executionGeneration: 1,
      limits: {
        turns: 3,
        providerCalls: 3,
        inputTokens: 1_000,
        outputTokens: 1_000,
        totalTokens: 2_000,
        costMicros: 10_000,
        toolCalls: 3,
      },
      consumed: {
        turns: 0,
        providerCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costMicros: 0,
        toolCalls: 0,
      },
      activeLease: {
        leaseId: 'live-lease',
        estimated: {
          turns: 1,
          providerCalls: 1,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          costMicros: 0,
          toolCalls: 0,
        },
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 10 * MINUTE),
      },
      status: 'active',
      uncertain: false,
    });

    const report = await sweepStuckRunningTasks(settings);

    expect(report.skippedBudgetLease).toBeGreaterThanOrEqual(1);
    expect(report.resumedFromCheckpoint).toEqual([]);
    expect(report.failedTasks).toEqual([]);
    const task = await TaskModel.findById(taskId).lean();
    expect(task?.status).toBe('running');
    const budget = await ExecutionBudgetModel.findOne({ taskId }).lean();
    expect(budget?.activeLease?.leaseId).toBe('live-lease');
  });

  // Crash J — two recovery workers race; exactly one wins.
  it('lets exactly one of two concurrent sweeps resume a task', async () => {
    const actor = await createActor({ email: 'rec-race@test' });
    const { taskId, sessionId } = await makeRunningTask(actor);
    await commitProgress(actor, taskId, sessionId);

    const [first, second] = await Promise.all([
      sweepStuckRunningTasks(settings),
      sweepStuckRunningTasks(settings),
    ]);

    const resumed = [...first.resumedFromCheckpoint, ...second.resumedFromCheckpoint];
    expect(resumed.filter((id) => id === taskId)).toHaveLength(1);

    const task = await TaskModel.findById(taskId).lean();
    expect(task?.status).toBe('queued');
    const events = await TaskEventModel.find({ taskId, eventType: 'task.queued' }).lean();
    expect(events).toHaveLength(1);
  });

  // Tenant isolation — another tenant's checkpoint data is never used.
  it('ignores a checkpoint document that belongs to another organization', async () => {
    const actor = await createActor({ email: 'rec-tenant@test' });
    const foreign = await createActor({ email: 'rec-tenant-foreign@test' });
    const { taskId, sessionId } = await makeRunningTask(actor);
    await AgentMessageModel.create({
      organizationId: actor.organizationId,
      taskId,
      sessionId,
      role: 'assistant',
      content: 'progress',
      step: 1,
    });

    // A checkpoint row for the same task id but a foreign organization.
    const foreignCheckpoint = await RuntimeCheckpointModel.create({
      taskId,
      organizationId: foreign.organizationId,
      executionGeneration: 1,
      version: 1,
      sessionId,
      lastCommittedStep: 1,
      messageCursor: 1,
      status: 'in_progress',
    });
    // The task pointer names it (as a corrupted/cross-tenant state would).
    await TaskModel.updateOne(
      { _id: taskId },
      {
        $set: {
          activeCheckpoint: {
            generation: 1,
            version: 1,
            checkpointId: foreignCheckpoint._id,
            lastCommittedStep: 1,
            activatedAt: new Date(),
          },
        },
      }
    );

    const report = await sweepStuckRunningTasks(settings);

    expect(report.resumedFromCheckpoint).toEqual([]);
    expect(report.failedTasks).toEqual([taskId]);
    const task = await TaskModel.findById(taskId).lean();
    expect(task?.status).toBe('failed');
    expect(task?.error).toContain('RECOVERY_RECONCILIATION_REQUIRED');

    // The foreign checkpoint was never modified.
    const untouched = await RuntimeCheckpointModel.findById(foreignCheckpoint._id).lean();
    expect(untouched?.restoredAt).toBeUndefined();
    expect(untouched?.organizationId.toString()).toBe(foreign.organizationId);
  });

  // No committed progress: the pre-existing conservative failure is preserved.
  it('fails a crashed task with no checkpoint (explicit retry required)', async () => {
    const actor = await createActor({ email: 'rec-nocp@test' });
    const { taskId } = await makeRunningTask(actor);

    const report = await sweepStuckRunningTasks(settings);

    expect(report.resumedFromCheckpoint).toEqual([]);
    expect(report.failedTasks).toEqual([taskId]);
    const task = await TaskModel.findById(taskId).lean();
    expect(task?.status).toBe('failed');
    expect(task?.error).toContain('Execution interrupted');
  });
});
