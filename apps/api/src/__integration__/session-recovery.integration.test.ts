// =============================================================================
// INTEGRATION — Sessions, Suspend/Resume, Recovery Guards (real MongoDB)
// =============================================================================

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import {
  connectTestDb,
  disconnectTestDb,
  clearTestDb,
  createActor,
  createEmployee,
} from '../test-utils/db.js';
import { AgentSessionModel, AgentMessageModel, WorkerHeartbeatModel } from '@ai-coworker/database';
import { createTask } from '../services/task.service.js';

async function seedTask() {
  const actor = await createActor();
  const employeeId = await createEmployee(actor.organizationId, actor.userId);
  const task = await createTask(actor.organizationId, actor.userId, {
    title: 'Session task',
    description: 'x',
    priority: 'normal',
    executionMode: 'manual',
    input: {},
    assignedEmployeeId: employeeId,
  });
  return { actor, employeeId, task };
}

describe('INTEGRATION: agent sessions', () => {
  beforeAll(async () => {
    await connectTestDb();
  });
  afterAll(async () => {
    await disconnectTestDb();
  });
  beforeEach(async () => {
    await clearTestDb();
  });

  it('allows only one active session per task (unique partial index)', async () => {
    const { actor, employeeId, task } = await seedTask();

    await AgentSessionModel.create({
      taskId: task.id,
      organizationId: actor.organizationId,
      employeeId,
      employeeVersion: 1,
      status: 'active',
      metadata: { workerId: 'worker-a' },
    });

    await expect(
      AgentSessionModel.create({
        taskId: task.id,
        organizationId: actor.organizationId,
        employeeId,
        employeeVersion: 1,
        status: 'active',
        metadata: { workerId: 'worker-b' },
      })
    ).rejects.toThrow();
  });

  it('permits a new active session after the previous one is terminal', async () => {
    const { actor, employeeId, task } = await seedTask();

    const first = await AgentSessionModel.create({
      taskId: task.id,
      organizationId: actor.organizationId,
      employeeId,
      employeeVersion: 1,
      status: 'active',
    });
    await AgentSessionModel.updateOne({ _id: first._id }, { $set: { status: 'completed' } });

    const second = await AgentSessionModel.create({
      taskId: task.id,
      organizationId: actor.organizationId,
      employeeId,
      employeeVersion: 1,
      status: 'active',
    });
    expect(second.status).toBe('active');
  });

  it('suspends a session for approval and leaves it resumable', async () => {
    const { actor, employeeId, task } = await seedTask();

    const session = await AgentSessionModel.create({
      taskId: task.id,
      organizationId: actor.organizationId,
      employeeId,
      employeeVersion: 1,
      status: 'active',
      currentStep: 2,
      metadata: { workerId: 'worker-a' },
    });

    await AgentSessionModel.updateOne(
      { _id: session._id },
      { $set: { status: 'suspended', lastActivityAt: new Date() } }
    );

    const suspended = await AgentSessionModel.findOne({ taskId: task.id, status: 'suspended' }).lean();
    expect(suspended).not.toBeNull();
    expect(suspended?.currentStep).toBe(2);
    expect(suspended?.metadata?.workerId).toBe('worker-a');

    // Resume: same session id, active again, history intact.
    await AgentMessageModel.create({
      sessionId: session._id,
      taskId: task.id,
      organizationId: actor.organizationId,
      role: 'assistant',
      content: null,
      toolCalls: [{ id: 'call-1', name: 'filesystem.write', arguments: { path: 'a.txt' } }],
      step: 2,
    });

    const reactivated = await AgentSessionModel.findOneAndUpdate(
      { _id: session._id, status: 'suspended' },
      { $set: { status: 'active', lastActivityAt: new Date() }, $unset: { completedAt: 1 } },
      { new: true }
    ).lean();

    expect(reactivated?.status).toBe('active');
    const history = await AgentMessageModel.find({ sessionId: session._id }).lean();
    expect(history).toHaveLength(1);
    expect(history[0]!.toolCalls?.[0]?.id).toBe('call-1');

    // A suspended session must not block the active-session invariant.
    const activeCount = await AgentSessionModel.countDocuments({ taskId: task.id, status: 'active' });
    expect(activeCount).toBe(1);
  });

  it('finds stale active sessions by last activity', async () => {
    const { actor, employeeId, task } = await seedTask();
    await AgentSessionModel.create({
      taskId: task.id,
      organizationId: actor.organizationId,
      employeeId,
      employeeVersion: 1,
      status: 'active',
      lastActivityAt: new Date(Date.now() - 10 * 60 * 1000),
    });

    const stale = await AgentSessionModel.find({
      status: 'active',
      lastActivityAt: { $lt: new Date(Date.now() - 120_000) },
    }).lean();

    expect(stale).toHaveLength(1);
  });

  it('terminal transition only applies to active/suspended sessions', async () => {
    const { actor, employeeId, task } = await seedTask();
    const session = await AgentSessionModel.create({
      taskId: task.id,
      organizationId: actor.organizationId,
      employeeId,
      employeeVersion: 1,
      status: 'completed',
    });

    const result = await AgentSessionModel.updateOne(
      { _id: session._id, status: { $in: ['active', 'suspended'] } },
      { $set: { status: 'failed' } }
    );
    expect(result.modifiedCount).toBe(0);
  });
});

describe('INTEGRATION: worker heartbeat liveness', () => {
  beforeAll(async () => {
    await connectTestDb();
  });
  afterAll(async () => {
    await disconnectTestDb();
  });
  beforeEach(async () => {
    await clearTestDb();
  });

  it('distinguishes live, stale, and stopped workers', async () => {
    await WorkerHeartbeatModel.create({
      workerId: 'live',
      hostname: 'h',
      pid: 1,
      status: 'ready',
      lastHeartbeatAt: new Date(),
    });
    await WorkerHeartbeatModel.create({
      workerId: 'stale',
      hostname: 'h',
      pid: 2,
      status: 'ready',
      lastHeartbeatAt: new Date(Date.now() - 120_000),
    });
    await WorkerHeartbeatModel.create({
      workerId: 'stopped',
      hostname: 'h',
      pid: 3,
      status: 'stopped',
      lastHeartbeatAt: new Date(),
    });

    const live = await WorkerHeartbeatModel.find({
      status: { $in: ['starting', 'ready', 'draining'] },
      lastHeartbeatAt: { $gte: new Date(Date.now() - 30_000) },
    }).lean();

    expect(live.map((w) => w.workerId)).toEqual(['live']);
  });

  it('enforces unique worker ids', async () => {
    await WorkerHeartbeatModel.create({ workerId: 'dup', hostname: 'h', pid: 1, lastHeartbeatAt: new Date() });
    await expect(
      WorkerHeartbeatModel.create({ workerId: 'dup', hostname: 'h', pid: 2, lastHeartbeatAt: new Date() })
    ).rejects.toThrow();
  });
});
