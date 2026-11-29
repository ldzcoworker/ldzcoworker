// =============================================================================
// INTEGRATION — Approval expiry/cancellation vs recovery and claims
// =============================================================================
// Deterministic interleavings: concurrent promises (single DB ops) and direct
// state transitions. No sleeps.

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
  ApprovalModel,
  ToolExecutionReceiptModel,
  AgentSessionModel,
  claimApprovalGrant,
  consumeApprovalGrant,
} from '@ai-coworker/database';
import { cancelPendingApprovalsForTask } from '../services/approval.service.js';
import {
  sweepExpiredApprovals,
  sweepStuckRunningTasks,
  sweepApprovedAwaitingResume,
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

async function makeTask(actor: Actor, status: string, startedAt?: Date) {
  const employeeId = await createEmployee(actor.organizationId, actor.userId);
  const task = await TaskModel.create({
    organizationId: actor.organizationId,
    createdBy: actor.userId,
    title: `Race ${new mongoose.Types.ObjectId().toString()}`,
    description: 'race',
    status,
    priority: 'normal',
    executionMode: 'manual',
    assignedEmployeeId: employeeId,
    ...(startedAt ? { startedAt } : {}),
  });
  return task._id.toString();
}

async function makeApproval(
  actor: Actor,
  taskId: string,
  overrides: Record<string, unknown> = {}
) {
  return ApprovalModel.create({
    organizationId: actor.organizationId,
    taskId,
    sessionId: new mongoose.Types.ObjectId(),
    employeeId: new mongoose.Types.ObjectId(),
    toolName: 'filesystem.write',
    toolVersion: '1.0.0',
    toolCallId: 'call_race',
    arguments: { path: 'a.txt', content: 'x' },
    riskLevel: 'write_reversible',
    reason: 'race',
    status: 'approved',
    requestedAt: new Date(),
    decidedAt: new Date(),
    expiresAt: new Date(Date.now() + 10 * MINUTE),
    ...overrides,
  });
}

describe('INTEGRATION: approval expiry/cancellation races', () => {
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
      TaskModel.deleteMany({}),
      ApprovalModel.deleteMany({}),
      ToolExecutionReceiptModel.deleteMany({}),
      AgentSessionModel.deleteMany({}),
    ]);
  });

  it('cancelling pending approvals prevents any later claim', async () => {
    const actor = await createActor({ email: 'race-cancel@test' });
    const taskId = await makeTask(actor, 'waiting_for_input');
    const approval = await makeApproval(actor, taskId, { status: 'pending' });

    const cancelled = await cancelPendingApprovalsForTask(taskId, actor.organizationId);
    expect(cancelled).toBe(1);

    const claim = await claimApprovalGrant(approval._id.toString(), {
      sessionId: approval.sessionId.toString(),
      toolCallId: 'call_race',
      generation: 1,
    });
    expect(claim.ok).toBe(false);
    expect(claim).toMatchObject({ reason: 'NOT_APPROVED' });

    const task = await TaskModel.findById(taskId).lean();
    expect(task?.status).toBe('waiting_for_input');
  });

  it('cancellation does not touch an already claimed grant (execution already authorized)', async () => {
    const actor = await createActor({ email: 'race-cancel-claimed@test' });
    const taskId = await makeTask(actor, 'running');
    const approval = await makeApproval(actor, taskId, {
      claimedAt: new Date(),
      claimedGeneration: 1,
      claimedToolCallId: 'call_race',
    });

    const cancelled = await cancelPendingApprovalsForTask(taskId, actor.organizationId);
    expect(cancelled).toBe(0);
    expect((await ApprovalModel.findById(approval._id).lean())?.status).toBe('approved');
  });

  it('expiry sweep racing a claim has exactly one winner', async () => {
    const actor = await createActor({ email: 'race-expire@test' });
    const taskId = await makeTask(actor, 'waiting_for_input');
    const approval = await makeApproval(actor, taskId, {
      status: 'pending',
      decidedAt: undefined,
      expiresAt: new Date(Date.now() - 1_000),
    });

    const [claim, expired] = await Promise.all([
      claimApprovalGrant(approval._id.toString(), {
        sessionId: approval.sessionId.toString(),
        toolCallId: 'call_race',
        generation: 1,
      }),
      sweepExpiredApprovals(settings),
    ]);

    // The grant was already past its window: claim must lose. Depending on
    // which statement wins, the rejection is EXPIRED (still pending) or
    // NOT_APPROVED (already expired by the sweep).
    expect(claim.ok).toBe(false);
    const reason = claim.ok ? undefined : claim.reason;
    expect(['EXPIRED', 'NOT_APPROVED']).toContain(reason);
    expect(expired.expiredApprovals).toContain(approval._id.toString());

    const final = await ApprovalModel.findById(approval._id).lean();
    expect(final?.status).toBe('expired');
    expect(
      await consumeApprovalGrant(approval._id.toString(), {
        sessionId: approval.sessionId.toString(),
        toolCallId: 'call_race',
        generation: 1,
      })
    ).toBe(false);
  });

  it('recovery marks in-flight receipts uncertain when it fails a dead worker', async () => {
    const actor = await createActor({ email: 'race-rec-receipt@test' });
    const taskId = await makeTask(actor, 'running', new Date(Date.now() - 10 * MINUTE));

    await AgentSessionModel.create({
      organizationId: actor.organizationId,
      taskId,
      employeeId: new mongoose.Types.ObjectId(),
      status: 'active',
      startedAt: new Date(),
      lastActivityAt: new Date(),
      currentStep: 1,
      metadata: { workerId: 'worker-dead' },
    });

    const receipt = await ToolExecutionReceiptModel.create({
      organizationId: actor.organizationId,
      taskId,
      sessionId: new mongoose.Types.ObjectId(),
      employeeId: new mongoose.Types.ObjectId(),
      toolName: 'filesystem.write',
      toolVersion: '1.0.0',
      argumentsHash: 'hash',
      idempotencyKey: `key-${Date.now()}`,
      status: 'running',
      startedAt: new Date(Date.now() - MINUTE),
      retryCount: 0,
      executionGeneration: 1,
    });

    const report = await sweepStuckRunningTasks(settings);
    expect(report.failedTasks).toEqual([taskId]);

    const after = await ToolExecutionReceiptModel.findById(receipt._id).lean();
    expect(after?.status).toBe('interrupted');
    expect(after?.uncertain).toBe(true);
    expect(after?.errorCode).toBe('INTERRUPTED');
  });

  it('recovery does not reclaim a task while a tool side effect is in flight', async () => {
    const actor = await createActor({ email: 'race-side-effect@test' });
    const taskId = await makeTask(actor, 'running', new Date(Date.now() - 10 * MINUTE));

    await TaskModel.updateOne(
      { _id: taskId },
      {
        $set: {
          executionGeneration: 1,
          executionOwner: 'worker-A',
          executionLockedUntil: new Date(Date.now() + MINUTE),
        },
      }
    );

    const report = await sweepStuckRunningTasks(settings);

    expect(report.failedTasks).toHaveLength(0);
    expect(report.skippedActiveExecution).toBe(1);
    expect((await TaskModel.findById(taskId).lean())?.status).toBe('running');
  });

  it('recovery proceeds once the side-effect lease has expired', async () => {
    const actor = await createActor({ email: 'race-side-effect-expired@test' });
    const taskId = await makeTask(actor, 'running', new Date(Date.now() - 10 * MINUTE));

    await TaskModel.updateOne(
      { _id: taskId },
      {
        $set: {
          executionGeneration: 1,
          executionOwner: 'worker-A',
          executionLockedUntil: new Date(Date.now() - 1_000),
        },
      }
    );

    const report = await sweepStuckRunningTasks(settings);
    expect(report.failedTasks).toEqual([taskId]);
  });

  it('recovery never resumes a task whose approval already expired', async () => {
    const actor = await createActor({ email: 'race-rec-expired@test' });
    const taskId = await makeTask(actor, 'waiting_for_input');
    await makeApproval(actor, taskId, {
      status: 'approved',
      expiresAt: new Date(Date.now() - 1_000),
    });

    const report = await sweepApprovedAwaitingResume(settings);
    expect(report.resumedTasks).toHaveLength(0);
    expect((await TaskModel.findById(taskId).lean())?.status).toBe('waiting_for_input');
  });

  it('recovery does not resume a task whose grant was already consumed', async () => {
    const actor = await createActor({ email: 'race-rec-consumed@test' });
    const taskId = await makeTask(actor, 'waiting_for_input');
    await makeApproval(actor, taskId, {
      status: 'approved',
      consumedAt: new Date(),
    });

    const report = await sweepApprovedAwaitingResume(settings);
    expect(report.resumedTasks).toHaveLength(0);
    expect((await TaskModel.findById(taskId).lean())?.status).toBe('waiting_for_input');
  });
});
