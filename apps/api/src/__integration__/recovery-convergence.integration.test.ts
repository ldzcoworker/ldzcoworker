// =============================================================================
// INTEGRATION — P29-3g.5 recovery convergence (real MongoDB + Redis)
// =============================================================================
// A crash between the resume transitions must converge without manual action.
// The tests construct the exact durable state a crash would leave at each step.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearTestDb, createActor, createEmployee } from '../test-utils/db.js';
import {
  TaskModel,
  TaskEventModel,
  AgentSessionModel,
  AgentMessageModel,
  ExecutionBudgetModel,
  RuntimeCheckpointModel,
  commitCheckpoint,
} from '@ai-coworker/database';
import {
  runRecoveryCycle,
  sweepResumeContinuation,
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
  resumeContinuationGraceMs: 100,
};

const OLD = () => new Date(Date.now() - 60_000);
type Actor = Awaited<ReturnType<typeof createActor>>;

async function makeTaskWithCheckpoint(actor: Actor, options: { deadlineAt?: Date } = {}) {
  const employeeId = await createEmployee(actor.organizationId, actor.userId);
  const task = await TaskModel.create({
    organizationId: actor.organizationId,
    createdBy: actor.userId,
    title: `Convergence ${new mongoose.Types.ObjectId().toString()}`,
    description: 'convergence test',
    status: 'running',
    priority: 'normal',
    executionMode: 'manual',
    assignedEmployeeId: employeeId,
    startedAt: OLD(),
    executionGeneration: 1,
    executionOwner: 'worker-dead',
    ...(options.deadlineAt ? { deadlineAt: options.deadlineAt } : {}),
  });
  const session = await AgentSessionModel.create({
    organizationId: actor.organizationId,
    taskId: task._id,
    employeeId,
    employeeVersion: 1,
    status: 'failed',
    currentStep: 1,
    startedAt: OLD(),
    lastActivityAt: OLD(),
    metadata: { workerId: 'worker-dead' },
  });
  await AgentMessageModel.create({
    organizationId: actor.organizationId,
    taskId: task._id,
    sessionId: session._id,
    role: 'assistant',
    content: 'committed progress',
    step: 1,
  });
  const commit = await commitCheckpoint({
    taskId: task._id.toString(),
    organizationId: actor.organizationId,
    executionGeneration: 1,
    workerId: 'worker-dead',
    sessionId: session._id.toString(),
    lastCommittedStep: 1,
    messageCursor: 1,
    status: 'in_progress',
  });
  if (!commit.ok) throw new Error(`commit failed: ${commit.reason}`);

  return { taskId: task._id.toString(), version: commit.version };
}

/** Force the task into the state a crashed resume step would leave behind. */
async function setResumeState(
  taskId: string,
  status: 'failed' | 'pending' | 'queued',
  version: number,
  extra: Record<string, unknown> = {}
): Promise<void> {
  await TaskModel.collection.updateOne(
    { _id: new mongoose.Types.ObjectId(taskId) },
    {
      $set: {
        status,
        updatedAt: OLD(),
        'metadata.recoveryResumeCheckpoint': version,
        ...(extra as object),
      },
    }
  );
}

describe('INTEGRATION: P29-3g.5 recovery convergence', () => {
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
    await Promise.all([ExecutionBudgetModel.deleteMany({}), RuntimeCheckpointModel.deleteMany({})]);
  });

  it('finishes a resume that crashed after running → failed', async () => {
    const actor = await createActor({ email: 'conv-a@test' });
    const { taskId, version } = await makeTaskWithCheckpoint(actor);
    await setResumeState(taskId, 'failed', version, { failedAt: OLD() });

    const report = await sweepResumeContinuation(settings);

    expect(report.resumedFromCheckpoint).toEqual([taskId]);
    const task = await TaskModel.findById(taskId).lean();
    expect(task?.status).toBe('queued');
    // Marker cleared only after the job was published.
    expect(task?.metadata?.recoveryResumeCheckpoint).toBeUndefined();
    const events = await TaskEventModel.find({ taskId, eventType: 'task.queued' }).lean();
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({ phase: 'RESUME_CONTINUATION' });
  });

  it('finishes a resume that crashed after failed → pending', async () => {
    const actor = await createActor({ email: 'conv-b@test' });
    const { taskId, version } = await makeTaskWithCheckpoint(actor);
    await setResumeState(taskId, 'pending', version);

    const report = await sweepResumeContinuation(settings);

    expect(report.resumedFromCheckpoint).toEqual([taskId]);
    expect((await TaskModel.findById(taskId).lean())?.status).toBe('queued');
  });

  it('publishes a queued resume that crashed before queue publication', async () => {
    const actor = await createActor({ email: 'conv-c@test' });
    const { taskId, version } = await makeTaskWithCheckpoint(actor);
    await setResumeState(taskId, 'queued', version);

    const report = await sweepResumeContinuation(settings);

    // The continuation saw `queued` and published the (idempotent) job.
    expect(report.resumedFromCheckpoint).toEqual([taskId]);
    const task = await TaskModel.findById(taskId).lean();
    expect(task?.status).toBe('queued');
    expect(task?.metadata?.recoveryResumeCheckpoint).toBeUndefined();
  });

  it('converges exactly once when two continuations run concurrently', async () => {
    const actor = await createActor({ email: 'conv-d@test' });
    const { taskId, version } = await makeTaskWithCheckpoint(actor);
    await setResumeState(taskId, 'failed', version);

    const [first, second] = await Promise.all([
      sweepResumeContinuation(settings),
      sweepResumeContinuation(settings),
    ]);

    const resumed = new Set([...first.resumedFromCheckpoint, ...second.resumedFromCheckpoint]);
    expect([...resumed]).toEqual([taskId]);
    const task = await TaskModel.findById(taskId).lean();
    expect(task?.status).toBe('queued');
    // No duplicate queue publication event.
    expect(await TaskEventModel.countDocuments({ taskId, eventType: 'task.queued' })).toBe(1);
  });

  it('abandons a resume whose durable deadline expired', async () => {
    const actor = await createActor({ email: 'conv-e@test' });
    const { taskId, version } = await makeTaskWithCheckpoint(actor, {
      deadlineAt: new Date(Date.now() - 60_000),
    });
    await setResumeState(taskId, 'failed', version);

    const report = await sweepResumeContinuation(settings);

    expect(report.abandonedResumes).toContain(taskId);
    const task = await TaskModel.findById(taskId).lean();
    expect(task?.status).toBe('failed');
    expect(task?.metadata?.recoveryResumeCheckpoint).toBeUndefined();
    expect(task?.error).toContain('EXECUTION_DEADLINE_EXCEEDED');
  });

  it('abandons a resume whose checkpoint is no longer adoptable', async () => {
    const actor = await createActor({ email: 'conv-f@test' });
    const employeeId = await createEmployee(actor.organizationId, actor.userId);
    const task = await TaskModel.create({
      organizationId: actor.organizationId,
      createdBy: actor.userId,
      title: 'No checkpoint',
      description: 'no checkpoint',
      status: 'failed',
      priority: 'normal',
      executionMode: 'manual',
      assignedEmployeeId: employeeId,
      startedAt: OLD(),
      failedAt: OLD(),
      executionGeneration: 1,
      metadata: { recoveryResumeCheckpoint: 1 },
    });
    await TaskModel.collection.updateOne(
      { _id: task._id },
      { $set: { updatedAt: OLD() } }
    );

    const report = await sweepResumeContinuation(settings);

    expect(report.abandonedResumes).toContain(task._id.toString());
    expect((await TaskModel.findById(task._id).lean())?.status).toBe('failed');
  });

  it('recovers a crashed resume through the full recovery cycle', async () => {
    const actor = await createActor({ email: 'conv-g@test' });
    const { taskId, version } = await makeTaskWithCheckpoint(actor);
    await setResumeState(taskId, 'pending', version);

    const report = await runRecoveryCycle(settings);

    expect(report.resumedFromCheckpoint).toContain(taskId);
    expect((await TaskModel.findById(taskId).lean())?.status).toBe('queued');
  });
});
