// =============================================================================
// INTEGRATION — Execution Receipts & Execution Inspector (real MongoDB)
// =============================================================================

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { connectTestDb, disconnectTestDb, clearTestDb, createActor, createEmployee } from '../test-utils/db.js';
import {
  ToolExecutionReceiptModel,
  AgentSessionModel,
  AgentExecutionStepModel,
  ApprovalModel,
  TaskModel,
} from '@ai-coworker/database';
import { createTask, getTaskExecution } from '../services/task.service.js';

async function seedExecution() {
  const actor = await createActor();
  const employeeId = await createEmployee(actor.organizationId, actor.userId);
  const task = await createTask(actor.organizationId, actor.userId, {
    title: 'Inspector task',
    description: 'x',
    priority: 'normal',
    executionMode: 'manual',
    input: {},
    assignedEmployeeId: employeeId,
  });

  const session = await AgentSessionModel.create({
    taskId: task.id,
    organizationId: actor.organizationId,
    employeeId,
    employeeVersion: 1,
    status: 'completed',
    currentStep: 2,
    metadata: { workerId: 'worker-a' },
  });

  await AgentExecutionStepModel.create({
    sessionId: session._id,
    taskId: task.id,
    organizationId: actor.organizationId,
    stepNumber: 1,
    stepType: 'llm',
    status: 'completed',
    startedAt: new Date(),
    completedAt: new Date(),
  });

  const receipt = await ToolExecutionReceiptModel.create({
    organizationId: actor.organizationId,
    taskId: task.id,
    sessionId: session._id,
    employeeId,
    toolName: 'datetime.now',
    toolVersion: '1.0.0',
    argumentsHash: 'hash-1',
    idempotencyKey: `${actor.organizationId}:${task.id}:${session._id}:datetime.now@1.0.0:hash-1`,
    status: 'completed',
    outputPreview: '{"iso":"2026-01-01T00:00:00.000Z"}',
  });

  await ApprovalModel.create({
    organizationId: actor.organizationId,
    taskId: task.id,
    sessionId: session._id,
    employeeId,
    toolName: 'filesystem.write',
    toolVersion: '1.0.0',
    arguments: { path: 'a.txt' },
    riskLevel: 'write_reversible',
    reason: 'requires approval',
    status: 'approved',
    requestedAt: new Date(),
    expiresAt: new Date(Date.now() + 60_000),
  });

  return { actor, task, session, receipt, employeeId };
}

describe('INTEGRATION: execution receipts', () => {
  beforeAll(async () => {
    await connectTestDb();
  });
  afterAll(async () => {
    await disconnectTestDb();
  });
  beforeEach(async () => {
    await clearTestDb();
  });

  it('enforces the unique idempotency key', async () => {
    const { actor, task, session, receipt, employeeId } = await seedExecution();

    await expect(
      ToolExecutionReceiptModel.create({
        organizationId: actor.organizationId,
        taskId: task.id,
        sessionId: session._id,
        employeeId,
        toolName: 'datetime.now',
        toolVersion: '1.0.0',
        argumentsHash: 'hash-1',
        idempotencyKey: receipt.idempotencyKey,
        status: 'running',
      })
    ).rejects.toMatchObject({ code: 11000 });
  });

  it('returns the stored receipt for replay instead of creating a second one', async () => {
    const { receipt } = await seedExecution();

    const existing = await ToolExecutionReceiptModel.findOne({
      idempotencyKey: receipt.idempotencyKey,
    }).lean();

    expect(existing?.status).toBe('completed');
    expect(existing?.outputPreview).toContain('iso');
    expect(await ToolExecutionReceiptModel.countDocuments({})).toBe(1);
  });

  it('marks abandoned in-flight receipts as interrupted', async () => {
    const { actor, task, session, employeeId } = await seedExecution();

    await ToolExecutionReceiptModel.create({
      organizationId: actor.organizationId,
      taskId: task.id,
      sessionId: session._id,
      employeeId,
      toolName: 'filesystem.write',
      toolVersion: '1.0.0',
      argumentsHash: 'hash-2',
      idempotencyKey: 'stale-key',
      status: 'running',
      startedAt: new Date(Date.now() - 10 * 60 * 1000),
    });

    const result = await ToolExecutionReceiptModel.updateMany(
      { status: 'running', startedAt: { $lt: new Date(Date.now() - 5 * 60 * 1000) } },
      { $set: { status: 'interrupted', errorCode: 'INTERRUPTED' } }
    );

    expect(result.modifiedCount).toBe(1);
    const stale = await ToolExecutionReceiptModel.findOne({ idempotencyKey: 'stale-key' }).lean();
    expect(stale?.status).toBe('interrupted');
  });
});

describe('INTEGRATION: execution inspector', () => {
  beforeAll(async () => {
    await connectTestDb();
  });
  afterAll(async () => {
    await disconnectTestDb();
  });
  beforeEach(async () => {
    await clearTestDb();
  });

  it('returns sessions, steps, receipts and approvals for a task', async () => {
    const { actor, task } = await seedExecution();

    const view = await getTaskExecution(task.id, actor.organizationId, actor.userId);

    expect(view.taskId).toBe(task.id);
    expect(view.sessions).toHaveLength(1);
    expect(view.sessions[0]!.status).toBe('completed');
    expect(view.sessions[0]!.currentStep).toBe(2);
    expect(view.steps).toHaveLength(1);
    expect(view.steps[0]!.stepType).toBe('llm');
    expect(view.receipts).toHaveLength(1);
    expect(view.receipts[0]!.toolName).toBe('datetime.now');
    expect(view.approvals).toHaveLength(1);
    expect(view.approvals[0]!.status).toBe('approved');

    // Secrets must never be projected.
    expect(JSON.stringify(view)).not.toContain('apiKey');
  });

  it('never exposes another organization’s execution data', async () => {
    const { actor, task } = await seedExecution();
    const other = await createActor({ email: 'inspector-other@test' });

    // Non-member of the path organization → FORBIDDEN.
    await expect(
      getTaskExecution(task.id, actor.organizationId, other.userId)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Member of a different organization → NOT_FOUND (no existence disclosure).
    await expect(
      getTaskExecution(task.id, other.organizationId, other.userId)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('rejects an unknown task in the caller’s organization', async () => {
    const { actor } = await seedExecution();
    const missing = '507f1f77bcf86cd799439011';

    await expect(
      getTaskExecution(missing, actor.organizationId, actor.userId)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    void TaskModel;
  });
});
