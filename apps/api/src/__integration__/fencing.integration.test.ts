// =============================================================================
// INTEGRATION — Execution Fencing, Grant Lifecycle, Receipt Integrity
// =============================================================================
// Real MongoDB. Simulates independent workers by calling the same persistence
// primitives the worker ports use; no mocks and no timing-dependent sleeps.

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
  claimTaskExecution,
  assertTaskOwnership,
  describeTaskOwnership,
  completeTaskExecution,
  failTaskExecution,
  findApprovalGrant,
  claimApprovalGrant,
  consumeApprovalGrant,
  grantStillValid,
} from '@ai-coworker/database';
import { allowedSourceStates } from '@ai-coworker/shared';
import { sweepApprovedAwaitingResume, sweepStuckRunningTasks, type RecoverySettings } from '../services/recovery.service.js';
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

async function makeTask(actor: Actor, overrides: Record<string, unknown> = {}) {
  const employeeId = await createEmployee(actor.organizationId, actor.userId);
  const task = await TaskModel.create({
    organizationId: actor.organizationId,
    createdBy: actor.userId,
    title: `Fence ${new mongoose.Types.ObjectId().toString()}`,
    description: 'fencing test',
    status: 'queued',
    priority: 'normal',
    executionMode: 'manual',
    assignedEmployeeId: employeeId,
    ...overrides,
  });
  return task._id.toString();
}

/** Queue a task again through the policy (simulates the retry endpoint). */
async function requeueViaPolicy(taskId: string): Promise<boolean> {
  await TaskModel.updateOne(
    { _id: taskId, status: { $in: allowedSourceStates('pending') } },
    { $set: { status: 'pending', error: undefined } }
  );
  const queued = await TaskModel.findOneAndUpdate(
    { _id: taskId, status: { $in: allowedSourceStates('queued') } },
    { $set: { status: 'queued' } },
    { new: true }
  );
  return Boolean(queued);
}

async function makeApproval(
  actor: Actor,
  taskId: string,
  sessionId: string,
  overrides: Record<string, unknown> = {}
) {
  return ApprovalModel.create({
    organizationId: actor.organizationId,
    taskId,
    sessionId,
    employeeId: new mongoose.Types.ObjectId(),
    toolName: 'filesystem.write',
    toolVersion: '1.0.0',
    toolCallId: 'call_fence_1',
    arguments: { path: 'a.txt', content: 'x' },
    riskLevel: 'write_reversible',
    reason: 'test',
    status: 'approved',
    requestedAt: new Date(),
    decidedAt: new Date(),
    expiresAt: new Date(Date.now() + 10 * MINUTE),
    ...overrides,
  });
}

describe('INTEGRATION: execution fencing and grant lifecycle', () => {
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
    ]);
  });

  // ---------------------------------------------------------------------------
  // Fencing
  // ---------------------------------------------------------------------------

  it('claim assigns a monotonic generation and the owning worker', async () => {
    const actor = await createActor({ email: 'fence-claim@test' });
    const taskId = await makeTask(actor);

    const first = await claimTaskExecution(taskId, actor.organizationId, 'worker-A');
    expect(first?.generation).toBe(1);

    const ownership = await describeTaskOwnership(taskId, actor.organizationId);
    expect(ownership).toMatchObject({ status: 'running', generation: 1, owner: 'worker-A' });

    expect(
      await assertTaskOwnership({
        taskId,
        organizationId: actor.organizationId,
        generation: 1,
        workerId: 'worker-A',
      })
    ).toBe(true);
    expect(
      await assertTaskOwnership({
        taskId,
        organizationId: actor.organizationId,
        generation: 1,
        workerId: 'worker-B',
      })
    ).toBe(false);
  });

  it('concurrent claims produce exactly one winner and one generation bump', async () => {
    const actor = await createActor({ email: 'fence-race@test' });
    const taskId = await makeTask(actor);

    const results = await Promise.all([
      claimTaskExecution(taskId, actor.organizationId, 'worker-A'),
      claimTaskExecution(taskId, actor.organizationId, 'worker-B'),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    const ownership = await describeTaskOwnership(taskId, actor.organizationId);
    expect(ownership?.generation).toBe(1);
  });

  it('recovery invalidates the old worker; its terminal writes are refused', async () => {
    const actor = await createActor({ email: 'fence-recovery@test' });
    const taskId = await makeTask(actor);
    const claim = await claimTaskExecution(taskId, actor.organizationId, 'worker-A');
    expect(claim?.generation).toBe(1);

    await AgentSessionModel.create({
      organizationId: actor.organizationId,
      taskId,
      employeeId: new mongoose.Types.ObjectId(),
      status: 'active',
      startedAt: new Date(),
      lastActivityAt: new Date(),
      currentStep: 1,
      metadata: { workerId: 'worker-A' },
    });

    // No heartbeat for worker-A → lease is dead.
    await TaskModel.updateOne(
      { _id: taskId },
      { $set: { startedAt: new Date(Date.now() - 10 * MINUTE) } }
    );
    const report = await sweepStuckRunningTasks(settings);
    expect(report.failedTasks).toEqual([taskId]);

    const staleFence = {
      taskId,
      organizationId: actor.organizationId,
      generation: 1,
      workerId: 'worker-A',
    };

    expect(await assertTaskOwnership(staleFence)).toBe(false);
    expect(
      await completeTaskExecution(staleFence, {
        output: 'stale',
        usage: {},
        durationMs: 1,
      })
    ).toBe(false);
    expect(await failTaskExecution(staleFence, 'stale failure')).toBe(false);

    const task = await TaskModel.findById(taskId).lean();
    expect(task?.status).toBe('failed');
    expect(task?.error).toContain('lease expired');
  });

  it('worker B reclaims; worker A cannot complete or fail B’s execution', async () => {
    const actor = await createActor({ email: 'fence-reclaim@test' });
    const taskId = await makeTask(actor);
    await claimTaskExecution(taskId, actor.organizationId, 'worker-A');

    // Recovery of A, then an explicit retry puts the task back in the queue.
    await TaskModel.updateOne(
      { _id: taskId },
      { $set: { startedAt: new Date(Date.now() - 10 * MINUTE) } }
    );
    await sweepStuckRunningTasks(settings);
    expect(await requeueViaPolicy(taskId)).toBe(true);

    const claimB = await claimTaskExecution(taskId, actor.organizationId, 'worker-B');
    expect(claimB?.generation).toBe(2);

    const staleA = {
      taskId,
      organizationId: actor.organizationId,
      generation: 1,
      workerId: 'worker-A',
    };
    const freshB = {
      taskId,
      organizationId: actor.organizationId,
      generation: 2,
      workerId: 'worker-B',
    };

    expect(await assertTaskOwnership(staleA)).toBe(false);
    expect(await completeTaskExecution(staleA, { output: 'a', usage: {}, durationMs: 1 })).toBe(
      false
    );
    expect(await failTaskExecution(staleA, 'a fails b')).toBe(false);

    expect((await TaskModel.findById(taskId).lean())?.status).toBe('running');
    expect(await completeTaskExecution(freshB, { output: 'b', usage: {}, durationMs: 2 })).toBe(
      true
    );
    expect((await TaskModel.findById(taskId).lean())?.status).toBe('completed');
  });

  it('cancellation invalidates ownership even for the claiming worker', async () => {
    const actor = await createActor({ email: 'fence-cancel@test' });
    const taskId = await makeTask(actor);
    await claimTaskExecution(taskId, actor.organizationId, 'worker-A');

    await TaskModel.updateOne(
      { _id: taskId, status: 'running' },
      { $set: { status: 'cancelled', cancelledAt: new Date() } }
    );

    expect(
      await assertTaskOwnership({
        taskId,
        organizationId: actor.organizationId,
        generation: 1,
        workerId: 'worker-A',
      })
    ).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // Grant lifecycle
  // ---------------------------------------------------------------------------

  it('claims a grant atomically; a concurrent claim loses', async () => {
    const actor = await createActor({ email: 'grant-claim@test' });
    const taskId = await makeTask(actor);
    const sessionId = new mongoose.Types.ObjectId().toString();
    const approval = await makeApproval(actor, taskId, sessionId);

    const binding = { sessionId, toolCallId: 'call_fence_1', generation: 1 };
    const [first, second] = await Promise.all([
      claimApprovalGrant(approval._id.toString(), binding),
      claimApprovalGrant(approval._id.toString(), binding),
    ]);

    const wins = [first, second].filter((r) => r.ok);
    expect(wins).toHaveLength(1);
    const loser = [first, second].find((r) => !r.ok);
    expect(loser).toMatchObject({ ok: false, reason: 'CLAIMED_BY_CURRENT_ATTEMPT' });
  });

  it('re-claims after a crash only for a newer generation', async () => {
    const actor = await createActor({ email: 'grant-reclaim@test' });
    const taskId = await makeTask(actor);
    const sessionId = new mongoose.Types.ObjectId().toString();
    const approval = await makeApproval(actor, taskId, sessionId);

    expect(
      (await claimApprovalGrant(approval._id.toString(), {
        sessionId,
        toolCallId: 'call_fence_1',
        generation: 1,
      })).ok
    ).toBe(true);

    // Same generation: still claimed.
    expect(
      (await claimApprovalGrant(approval._id.toString(), {
        sessionId,
        toolCallId: 'call_fence_1',
        generation: 1,
      })).ok
    ).toBe(false);

    // New execution generation after recovery: allowed.
    expect(
      (await claimApprovalGrant(approval._id.toString(), {
        sessionId,
        toolCallId: 'call_fence_1',
        generation: 2,
      })).ok
    ).toBe(true);
  });

  it('cannot claim a grant for a different tool call or session', async () => {
    const actor = await createActor({ email: 'grant-binding@test' });
    const taskId = await makeTask(actor);
    const sessionId = new mongoose.Types.ObjectId().toString();
    const approval = await makeApproval(actor, taskId, sessionId);

    const wrongTool = await claimApprovalGrant(approval._id.toString(), {
      sessionId,
      toolCallId: 'call_other',
      generation: 1,
    });
    expect(wrongTool).toMatchObject({ ok: false, reason: 'BINDING_MISMATCH' });

    const wrongSession = await claimApprovalGrant(approval._id.toString(), {
      sessionId: new mongoose.Types.ObjectId().toString(),
      toolCallId: 'call_fence_1',
      generation: 1,
    });
    expect(wrongSession).toMatchObject({ ok: false, reason: 'BINDING_MISMATCH' });

    expect(await findApprovalGrant(taskId, actor.organizationId, sessionId)).toMatchObject({
      approvalId: approval._id.toString(),
    });
  });

  it('refuses expired grants and consumes exactly once per generation', async () => {
    const actor = await createActor({ email: 'grant-consume@test' });
    const taskId = await makeTask(actor);
    const sessionId = new mongoose.Types.ObjectId().toString();

    const expired = await makeApproval(actor, taskId, sessionId, {
      toolCallId: 'call_expired',
      expiresAt: new Date(Date.now() - MINUTE),
    });
    const expiredClaim = await claimApprovalGrant(expired._id.toString(), {
      sessionId,
      toolCallId: 'call_expired',
      generation: 1,
    });
    expect(expiredClaim.ok).toBe(false);
    expect(expiredClaim).toMatchObject({ reason: 'EXPIRED' });

    const live = await makeApproval(actor, taskId, sessionId);
    const binding = { sessionId, toolCallId: 'call_fence_1', generation: 1 };
    await claimApprovalGrant(live._id.toString(), binding);

    expect(await grantStillValid(live._id.toString(), binding)).toBe(true);
    expect(await consumeApprovalGrant(live._id.toString(), binding)).toBe(true);
    expect(await consumeApprovalGrant(live._id.toString(), binding)).toBe(false);
    expect(await grantStillValid(live._id.toString(), binding)).toBe(false);

    // A newer generation cannot consume an older attempt's grant.
    expect(
      await consumeApprovalGrant(live._id.toString(), { ...binding, generation: 2 })
    ).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // Recovery with grants and uncertain receipts
  // ---------------------------------------------------------------------------

  it('re-queues a claimed-but-unexecuted grant for the next generation', async () => {
    const actor = await createActor({ email: 'grant-crash@test' });
    const taskId = await makeTask(actor, { status: 'waiting_for_input' });
    const sessionId = new mongoose.Types.ObjectId().toString();
    const approval = await makeApproval(actor, taskId, sessionId);
    await claimApprovalGrant(approval._id.toString(), {
      sessionId,
      toolCallId: 'call_fence_1',
      generation: 1,
    });

    const report = await sweepApprovedAwaitingResume(settings);

    expect(report.resumedTasks).toEqual([taskId]);
    expect((await TaskModel.findById(taskId).lean())?.status).toBe('queued');
    expect((await ApprovalModel.findById(approval._id).lean())?.consumedAt).toBeUndefined();
  });

  it('never re-runs an approved execution with an uncertain receipt', async () => {
    const actor = await createActor({ email: 'grant-uncertain@test' });
    const taskId = await makeTask(actor, { status: 'waiting_for_input' });
    const sessionId = new mongoose.Types.ObjectId().toString();
    const approval = await makeApproval(actor, taskId, sessionId);
    await claimApprovalGrant(approval._id.toString(), {
      sessionId,
      toolCallId: 'call_fence_1',
      generation: 1,
    });

    await ToolExecutionReceiptModel.create({
      organizationId: actor.organizationId,
      taskId,
      sessionId,
      employeeId: new mongoose.Types.ObjectId(),
      toolName: 'filesystem.write',
      toolVersion: '1.0.0',
      argumentsHash: 'hash',
      idempotencyKey: `key-${Date.now()}`,
      status: 'interrupted',
      uncertain: true,
      startedAt: new Date(Date.now() - MINUTE),
      retryCount: 0,
    });

    const report = await sweepApprovedAwaitingResume(settings);

    expect(report.resumedTasks).toHaveLength(0);
    expect(report.reportUncertain).toEqual([taskId]);
    const task = await TaskModel.findById(taskId).lean();
    // waiting_for_input + uncertain outcome → cancelled by policy, with reason.
    expect(task?.status).toBe('cancelled');
    expect(task?.error).toContain('uncertain');
    // The operator must reconcile; the grant is not consumed or reissued.
    expect((await ApprovalModel.findById(approval._id).lean())?.consumedAt).toBeUndefined();
  });

  it('does not resume an approved task that was cancelled meanwhile', async () => {
    const actor = await createActor({ email: 'grant-cancel-race@test' });
    const taskId = await makeTask(actor, { status: 'waiting_for_input' });
    const sessionId = new mongoose.Types.ObjectId().toString();
    await makeApproval(actor, taskId, sessionId);

    await TaskModel.updateOne(
      { _id: taskId, status: 'waiting_for_input' },
      { $set: { status: 'cancelled', cancelledAt: new Date() } }
    );

    const report = await sweepApprovedAwaitingResume(settings);
    expect(report.resumedTasks).toHaveLength(0);
    expect((await TaskModel.findById(taskId).lean())?.status).toBe('cancelled');
  });

  // ---------------------------------------------------------------------------
  // Receipt DB guarantees (B3)
  // ---------------------------------------------------------------------------

  async function makeReceipt(actor: Actor, taskId: string, overrides: Record<string, unknown> = {}) {
    const sessionId = new mongoose.Types.ObjectId();
    return ToolExecutionReceiptModel.create({
      organizationId: actor.organizationId,
      taskId,
      sessionId,
      employeeId: new mongoose.Types.ObjectId(),
      toolName: 'filesystem.write',
      toolVersion: '1.0.0',
      argumentsHash: 'hash-1',
      idempotencyKey: `key-${new mongoose.Types.ObjectId().toString()}`,
      status: 'running',
      startedAt: new Date(),
      retryCount: 0,
      executionGeneration: 1,
      ...overrides,
    });
  }

  it('enforces the unique idempotency key at the database level', async () => {
    const actor = await createActor({ email: 'receipt-unique@test' });
    const taskId = await makeTask(actor, { status: 'running' });
    const key = 'fixed-key-1';

    await makeReceipt(actor, taskId, { idempotencyKey: key });
    await expect(makeReceipt(actor, taskId, { idempotencyKey: key })).rejects.toMatchObject({
      code: 11000,
    });
  });

  it('allows exactly one concurrent insert per idempotency key', async () => {
    const actor = await createActor({ email: 'receipt-race@test' });
    const taskId = await makeTask(actor, { status: 'running' });
    const key = 'fixed-key-race';

    const results = await Promise.allSettled([
      makeReceipt(actor, taskId, { idempotencyKey: key }),
      makeReceipt(actor, taskId, { idempotencyKey: key }),
      makeReceipt(actor, taskId, { idempotencyKey: key }),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      results.filter((r) => r.status === 'rejected').every((r) => (r as PromiseRejectedResult).reason?.code === 11000)
    ).toBe(true);
  });

  it('keeps terminal receipts immutable and exposes uncertain ones', async () => {
    const actor = await createActor({ email: 'receipt-terminal@test' });
    const taskId = await makeTask(actor, { status: 'running' });
    const receipt = await makeReceipt(actor, taskId, { status: 'completed' });

    // Only a running receipt may be completed.
    const updated = await ToolExecutionReceiptModel.findOneAndUpdate(
      { _id: receipt._id, status: 'running' },
      { $set: { status: 'failed' } },
      { new: true }
    );
    expect(updated).toBeNull();

    const uncertainReceipt = await makeReceipt(actor, taskId, {
      status: 'interrupted',
      uncertain: true,
    });
    const found = await ToolExecutionReceiptModel.findOne({
      organizationId: actor.organizationId,
      status: 'interrupted',
    }).lean();
    expect(found?._id.toString()).toBe(uncertainReceipt._id.toString());
    expect(found?.executionGeneration).toBe(1);
  });
});
