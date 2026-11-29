// =============================================================================
// INTEGRATION — Task Lifecycle, Atomic Claim, Idempotency (real MongoDB)
// =============================================================================

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { connectTestDb, disconnectTestDb, clearTestDb, createActor, createEmployee, mongoose } from '../test-utils/db.js';
import { TaskModel, TaskEventModel } from '@ai-coworker/database';
import {
  createTask,
  queueTask,
  cancelTask,
  retryTask,
  updateTask,
  deleteTask,
} from '../services/task.service.js';

describe('INTEGRATION: task lifecycle', () => {
  beforeAll(async () => {
    await connectTestDb();
  });
  afterAll(async () => {
    await disconnectTestDb();
  });
  beforeEach(async () => {
    await clearTestDb();
  });

  it('persists a created task in draft with a creation event', async () => {
    const actor = await createActor();
    const task = await createTask(actor.organizationId, actor.userId, {
      title: 'Write report',
      description: 'Detailed description',
      priority: 'high',
      executionMode: 'immediate',
      input: { market: 'US' },
    });

    const stored = await TaskModel.findById(task.id).lean();
    expect(stored?.status).toBe('draft');
    expect(stored?.priority).toBe('high');

    const events = await TaskEventModel.find({ taskId: task.id }).lean();
    expect(events.map((e) => e.eventType)).toContain('task.created');
  });

  it('queues a draft task through pending → queued', async () => {
    const actor = await createActor();
    const employeeId = await createEmployee(actor.organizationId, actor.userId);
    const task = await createTask(actor.organizationId, actor.userId, {
      title: 'Queued',
      description: 'x',
      priority: 'normal',
      executionMode: 'manual',
      input: {},
      assignedEmployeeId: employeeId,
    });

    const queued = await queueTask(task.id, actor.organizationId, actor.userId);
    expect(queued.status).toBe('queued');

    const events = await TaskEventModel.find({ taskId: task.id }).sort({ timestamp: 1 }).lean();
    const types = events.map((e) => e.eventType);
    expect(types).toContain('task.queued');
  });

  it('is idempotent when queuing an already queued task', async () => {
    const actor = await createActor();
    const employeeId = await createEmployee(actor.organizationId, actor.userId);
    const task = await createTask(actor.organizationId, actor.userId, {
      title: 'Queue twice',
      description: 'x',
      priority: 'normal',
      executionMode: 'manual',
      input: {},
      assignedEmployeeId: employeeId,
    });

    await queueTask(task.id, actor.organizationId, actor.userId);
    const again = await queueTask(task.id, actor.organizationId, actor.userId);
    expect(again.status).toBe('queued');
  });

  it('refuses to queue a task without an assigned employee', async () => {
    const actor = await createActor();
    const task = await createTask(actor.organizationId, actor.userId, {
      title: 'No employee',
      description: 'x',
      priority: 'normal',
      executionMode: 'manual',
      input: {},
    });

    await expect(queueTask(task.id, actor.organizationId, actor.userId)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
  });

  it('cancels a draft task and refuses to resurrect it', async () => {
    const actor = await createActor();
    const task = await createTask(actor.organizationId, actor.userId, {
      title: 'Cancel me',
      description: 'x',
      priority: 'normal',
      executionMode: 'manual',
      input: {},
    });

    const cancelled = await cancelTask(task.id, actor.organizationId, actor.userId);
    expect(cancelled.status).toBe('cancelled');

    await expect(queueTask(task.id, actor.organizationId, actor.userId)).rejects.toMatchObject({
      code: 'INVALID_STATE_TRANSITION',
    });
    await expect(cancelTask(task.id, actor.organizationId, actor.userId)).rejects.toMatchObject({
      code: 'INVALID_STATE_TRANSITION',
    });
  });

  it('only retries failed tasks', async () => {
    const actor = await createActor();
    const task = await createTask(actor.organizationId, actor.userId, {
      title: 'Retry me',
      description: 'x',
      priority: 'normal',
      executionMode: 'manual',
      input: {},
    });

    await expect(retryTask(task.id, actor.organizationId, actor.userId)).rejects.toMatchObject({
      code: 'INVALID_STATE_TRANSITION',
    });

    await TaskModel.updateOne({ _id: task.id }, { $set: { status: 'failed', error: 'boom' } });
    const retried = await retryTask(task.id, actor.organizationId, actor.userId);
    expect(retried.status).toBe('pending');

    const stored = await TaskModel.findById(task.id).lean();
    expect(stored?.error).toBeUndefined();
  });

  it('does not allow editing a running task', async () => {
    const actor = await createActor();
    const task = await createTask(actor.organizationId, actor.userId, {
      title: 'Running',
      description: 'x',
      priority: 'normal',
      executionMode: 'manual',
      input: {},
    });
    await TaskModel.updateOne({ _id: task.id }, { $set: { status: 'running' } });

    await expect(
      updateTask(task.id, actor.organizationId, actor.userId, { title: 'changed' })
    ).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' });
  });

  it('deletes only draft or cancelled tasks', async () => {
    const actor = await createActor();
    const task = await createTask(actor.organizationId, actor.userId, {
      title: 'Delete',
      description: 'x',
      priority: 'normal',
      executionMode: 'manual',
      input: {},
    });

    await TaskModel.updateOne({ _id: task.id }, { $set: { status: 'completed' } });
    await expect(deleteTask(task.id, actor.organizationId, actor.userId)).rejects.toMatchObject({
      code: 'INVALID_STATE_TRANSITION',
    });

    await TaskModel.updateOne({ _id: task.id }, { $set: { status: 'draft' } });
    await deleteTask(task.id, actor.organizationId, actor.userId);
    expect(await TaskModel.findById(task.id).lean()).toBeNull();
  });

  it('enforces idempotency keys at the database level', async () => {
    const actor = await createActor();
    const first = await createTask(actor.organizationId, actor.userId, {
      title: 'Idempotent',
      description: 'x',
      priority: 'normal',
      executionMode: 'manual',
      input: {},
      idempotencyKey: 'key-1',
    });

    const second = await createTask(actor.organizationId, actor.userId, {
      title: 'Idempotent duplicate',
      description: 'y',
      priority: 'normal',
      executionMode: 'manual',
      input: {},
      idempotencyKey: 'key-1',
    });

    expect(second.id).toBe(first.id);
    expect(await TaskModel.countDocuments({ organizationId: actor.organizationId })).toBe(1);
  });
});

describe('INTEGRATION: atomic task claiming', () => {
  beforeAll(async () => {
    await connectTestDb();
  });
  afterAll(async () => {
    await disconnectTestDb();
  });
  beforeEach(async () => {
    await clearTestDb();
  });

  it('allows exactly one winner among concurrent claimants', async () => {
    const actor = await createActor();
    const task = await createTask(actor.organizationId, actor.userId, {
      title: 'Claim race',
      description: 'x',
      priority: 'normal',
      executionMode: 'manual',
      input: {},
    });
    await TaskModel.updateOne({ _id: task.id }, { $set: { status: 'queued' } });

    // Same conditional update the worker uses (queued -> running).
    const claim = () =>
      TaskModel.findOneAndUpdate(
        { _id: task.id, organizationId: actor.organizationId, status: 'queued' },
        { $set: { status: 'running', startedAt: new Date() } },
        { new: true }
      ).lean();

    const results = await Promise.all(Array.from({ length: 10 }, () => claim()));
    const winners = results.filter(Boolean);

    expect(winners).toHaveLength(1);
    const stored = await TaskModel.findById(task.id).lean();
    expect(stored?.status).toBe('running');
  });

  it('never claims a terminal task', async () => {
    const actor = await createActor();
    const task = await createTask(actor.organizationId, actor.userId, {
      title: 'Terminal',
      description: 'x',
      priority: 'normal',
      executionMode: 'manual',
      input: {},
    });
    await TaskModel.updateOne({ _id: task.id }, { $set: { status: 'completed' } });

    const claimed = await TaskModel.findOneAndUpdate(
      { _id: task.id, organizationId: actor.organizationId, status: 'queued' },
      { $set: { status: 'running' } },
      { new: true }
    ).lean();

    expect(claimed).toBeNull();
    expect(mongoose.connection.readyState).toBe(1);
  });
});
