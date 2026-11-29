// =============================================================================
// INTEGRATION — Stale worker cannot act after losing ownership
// =============================================================================
// Exercises the real worker ports against MongoDB. Worker identity is switched
// to simulate two processes; no sleeps and no mocked persistence.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import {
  OrganizationModel,
  UserModel,
  EmployeeModel,
  TaskModel,
  ApprovalModel,
  ToolExecutionReceiptModel,
  claimTaskExecution,
} from '@ai-coworker/database';
import {
  setWorkerIdentity,
  assertExecutionOwnership,
  receiptPort,
  taskLifecyclePort,
  approvalPort,
} from '../runtime/ports.js';

const DB_NAME = 'ai_coworker_worker_integration';
const USAGE = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

async function seed() {
  const user = await UserModel.create({
    email: `worker-${Date.now()}@test.local`,
    passwordHash: 'x'.repeat(40),
    name: 'Worker Test',
  });
  const org = await OrganizationModel.create({
    name: 'Worker Test Org',
    slug: `worker-${Date.now()}`,
    ownerId: user._id,
  });
  const employee = await EmployeeModel.create({
    organizationId: org._id,
    createdBy: user._id,
    name: 'Test Employee',
    systemPrompt: 'test',
    providerType: 'deepseek',
    modelName: 'deepseek-chat',
    temperature: 0.5,
    maxTokens: 256,
    maxSteps: 3,
    timeoutSeconds: 60,
    allowedTools: [],
    status: 'active',
  });
  const task = await TaskModel.create({
    organizationId: org._id,
    createdBy: user._id,
    title: 'Stale worker task',
    description: 'fencing',
    status: 'queued',
    priority: 'normal',
    executionMode: 'manual',
    assignedEmployeeId: employee._id,
  });

  return {
    organizationId: org._id.toString(),
    employeeId: employee._id.toString(),
    taskId: task._id.toString(),
  };
}

describe('INTEGRATION: stale worker ports', () => {
  beforeAll(async () => {
    const uri = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
    await mongoose.connect(uri, { dbName: DB_NAME });
    await mongoose.connection.dropDatabase();
    await TaskModel.syncIndexes();
    await ToolExecutionReceiptModel.syncIndexes();
    await ApprovalModel.syncIndexes();
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    await TaskModel.deleteMany({});
    await ApprovalModel.deleteMany({});
    await ToolExecutionReceiptModel.deleteMany({});
  });

  it('lets worker A claim, then rejects A once worker B owns a newer generation', async () => {
    const { organizationId, taskId } = await seed();

    setWorkerIdentity('worker-A');
    const claim = await claimTaskExecution(taskId, organizationId, 'worker-A');
    expect(claim?.generation).toBe(1);

    // Recovery fails A's task and an explicit retry re-queues it.
    await TaskModel.updateOne(
      { _id: taskId },
      { $set: { status: 'queued', error: undefined, startedAt: undefined } }
    );

    setWorkerIdentity('worker-B');
    const claimB = await claimTaskExecution(taskId, organizationId, 'worker-B');
    expect(claimB?.generation).toBe(2);

    // Worker A is back (or paused and resumed): ownership is gone.
    setWorkerIdentity('worker-A');
    expect(
      await assertExecutionOwnership({ taskId, organizationId, generation: 1 })
    ).toBe(false);

    // A cannot complete the task B owns.
    await taskLifecyclePort.markCompleted(
      taskId,
      organizationId,
      { output: 'stale', usage: USAGE, durationMs: 1 },
      { generation: 1 }
    );

    const task = await TaskModel.findById(taskId).lean();
    expect(task?.status).toBe('running');
    expect(task?.executionGeneration).toBe(2);
    expect(task?.executionOwner).toBe('worker-B');

    // A cannot fail it either.
    await taskLifecyclePort.markFailed(taskId, organizationId, 'stale', { generation: 1 });
    expect((await TaskModel.findById(taskId).lean())?.status).toBe('running');
  });

  it('refuses to write an execution receipt after ownership is lost', async () => {
    const { organizationId, taskId, employeeId } = await seed();

    setWorkerIdentity('worker-A');
    await claimTaskExecution(taskId, organizationId, 'worker-A');

    // Ownership moves to B.
    await TaskModel.updateOne(
      { _id: taskId },
      { $set: { status: 'queued', executionGeneration: 1, executionOwner: 'worker-A' } }
    );
    setWorkerIdentity('worker-B');
    await claimTaskExecution(taskId, organizationId, 'worker-B');
    setWorkerIdentity('worker-A');

    await expect(
      receiptPort.begin({
        organizationId,
        taskId,
        sessionId: new mongoose.Types.ObjectId().toString(),
        employeeId,
        toolName: 'filesystem.write',
        toolVersion: '1.0.0',
        argumentsHash: 'hash',
        idempotencyKey: `key-${Date.now()}`,
        executionGeneration: 1,
      })
    ).rejects.toThrow('EXECUTION_FENCE_LOST');

    expect(await ToolExecutionReceiptModel.countDocuments({})).toBe(0);
  });

  it('refuses to complete a receipt written by an older generation', async () => {
    const { organizationId, taskId, employeeId } = await seed();

    // Task is owned by B at generation 2.
    await TaskModel.updateOne(
      { _id: taskId },
      {
        $set: {
          status: 'running',
          executionGeneration: 2,
          executionOwner: 'worker-B',
          assignedEmployeeId: employeeId,
        },
      }
    );

    const receipt = await ToolExecutionReceiptModel.create({
      organizationId,
      taskId,
      sessionId: new mongoose.Types.ObjectId(),
      employeeId,
      toolName: 'filesystem.write',
      toolVersion: '1.0.0',
      argumentsHash: 'hash',
      idempotencyKey: `key-${Date.now()}`,
      status: 'running',
      startedAt: new Date(),
      retryCount: 0,
      executionGeneration: 1,
    });

    setWorkerIdentity('worker-A');
    await receiptPort.complete(receipt._id.toString(), {
      status: 'completed',
      output: 'stale completion',
    });

    const after = await ToolExecutionReceiptModel.findById(receipt._id).lean();
    expect(after?.status).toBe('running');
  });

  it('refuses to claim an approval grant bound to a newer generation', async () => {
    const { organizationId, taskId, employeeId } = await seed();
    const sessionId = new mongoose.Types.ObjectId().toString();

    const approval = await ApprovalModel.create({
      organizationId,
      taskId,
      sessionId,
      employeeId,
      toolName: 'filesystem.write',
      toolVersion: '1.0.0',
      toolCallId: 'call_1',
      arguments: { path: 'a.txt', content: 'x' },
      riskLevel: 'write_reversible',
      reason: 'test',
      status: 'approved',
      requestedAt: new Date(),
      decidedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      claimedAt: new Date(),
      claimedGeneration: 2,
      claimedSessionId: sessionId,
      claimedToolCallId: 'call_1',
    });

    const claim = await approvalPort.claim(approval._id.toString(), {
      sessionId,
      toolCallId: 'call_1',
      generation: 1,
    });
    expect(claim.ok).toBe(false);

    const consume = await approvalPort.consume(approval._id.toString(), {
      sessionId,
      toolCallId: 'call_1',
      generation: 2,
    });
    // Consume succeeds only for the owning generation.
    expect(consume).toBe(true);
  });
});
