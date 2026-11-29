// =============================================================================
// INTEGRATION — P29-3 durable budget CAS + fenced checkpoints (real MongoDB)
// =============================================================================

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import {
  OrganizationModel,
  UserModel,
  TaskModel,
  ExecutionBudgetModel,
  RuntimeCheckpointModel,
} from '@ai-coworker/database';
import {
  acquireBudgetLease,
  ensureBudget,
  getBudget,
  releaseBudgetLease,
  settleBudgetLease,
} from '../runtime/execution-budget.js';
import { loadCheckpoint, saveCheckpoint } from '../runtime/checkpoint.js';

const MONGO_URI = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const DB_NAME = process.env.MONGODB_DB_NAME ?? 'ai_coworker_worker_integration';

let orgId: string;
let taskId: string;

async function seedTask() {
  const org = await OrganizationModel.create({
    name: `Org ${Date.now()}`,
    slug: `org-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    ownerId: new mongoose.Types.ObjectId(),
  });
  orgId = org._id.toString();

  const user = await UserModel.create({
    email: `p293-${Date.now()}-${Math.floor(Math.random() * 1000)}@test.local`,
    name: 'P293',
    passwordHash: 'x'.repeat(60),
  });

  const task = await TaskModel.create({
    organizationId: org._id,
    createdBy: user._id,
    title: 'P29-3 budget task',
    description: 'test',
    status: 'running',
    priority: 'normal',
    executionMode: 'manual',
    assignedEmployeeId: new mongoose.Types.ObjectId(),
    executionGeneration: 1,
  });
  taskId = task._id.toString();
  await ensureBudget({
    taskId,
    organizationId: orgId,
    limits: { providerCalls: 2, inputTokens: 100, outputTokens: 100, totalTokens: 200, costMicros: 1000 },
  });
}

beforeAll(async () => {
  await mongoose.connect(MONGO_URI, { dbName: DB_NAME });
});

afterAll(async () => {
  await mongoose.disconnect();
});

beforeEach(async () => {
  await Promise.all([
    ExecutionBudgetModel.deleteMany({}),
    RuntimeCheckpointModel.deleteMany({}),
    TaskModel.deleteMany({}),
    OrganizationModel.deleteMany({}),
    UserModel.deleteMany({}),
  ]);
  await seedTask();
});

describe('durable execution budget', () => {
  it('allows exactly one concurrent lease and enforces capacity', async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        acquireBudgetLease({
          taskId,
          organizationId: orgId,
          executionGeneration: 1,
          leaseId: `lease-${i}`,
          estimated: { providerCalls: 1, inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        })
      )
    );

    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.reason === 'LEASE_HELD')).toHaveLength(7);

    const winner = results.find((r) => r.ok)!;
    const leaseId = (winner.budget as { activeLease: { leaseId: string } }).activeLease.leaseId;

    await expect(
      settleBudgetLease({
        taskId,
        organizationId: orgId,
        executionGeneration: 1,
        leaseId,
        actual: { providerCalls: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      })
    ).resolves.toMatchObject({ ok: true });

    const budget = await getBudget(taskId, orgId);
    expect(budget?.consumed.providerCalls).toBe(1);
    expect(budget?.consumed.totalTokens).toBe(15);
    expect(budget?.activeLease).toBeNull();
  });

  it('rejects a second lease when the budget cannot fit the reservation', async () => {
    const first = await acquireBudgetLease({
      taskId,
      organizationId: orgId,
      executionGeneration: 1,
      leaseId: 'lease-a',
      estimated: { providerCalls: 1, inputTokens: 80 },
    });
    expect(first.ok).toBe(true);
    await settleBudgetLease({
      taskId,
      organizationId: orgId,
      executionGeneration: 1,
      leaseId: 'lease-a',
      actual: { providerCalls: 1, inputTokens: 80 },
    });

    const second = await acquireBudgetLease({
      taskId,
      organizationId: orgId,
      executionGeneration: 1,
      leaseId: 'lease-b',
      estimated: { providerCalls: 1, inputTokens: 80 },
    });
    expect(second).toMatchObject({ ok: false, reason: 'BUDGET_EXHAUSTED' });
  });

  it('never raises limits on a later ensureBudget', async () => {
    await ensureBudget({
      taskId,
      organizationId: orgId,
      limits: { providerCalls: 99, inputTokens: 999_999 },
    });
    const budget = await getBudget(taskId, orgId);
    expect(budget?.limits.providerCalls).toBe(2);
    expect(budget?.limits.inputTokens).toBe(100);
  });

  it('charges the reservation and marks uncertainty when usage is unknown', async () => {
    await acquireBudgetLease({
      taskId,
      organizationId: orgId,
      executionGeneration: 1,
      leaseId: 'unknown-usage',
      estimated: { providerCalls: 1, totalTokens: 40 },
    });
    const settled = await settleBudgetLease({
      taskId,
      organizationId: orgId,
      executionGeneration: 1,
      leaseId: 'unknown-usage',
    });
    expect(settled.ok).toBe(true);
    expect(settled.budget?.uncertain).toBe(true);
    expect(settled.budget?.consumed.totalTokens).toBe(40);
  });

  it('a stale generation cannot settle or steal a lease', async () => {
    await acquireBudgetLease({
      taskId,
      organizationId: orgId,
      executionGeneration: 1,
      leaseId: 'gen-1-lease',
      estimated: { providerCalls: 1 },
    });
    await TaskModel.updateOne({ _id: taskId }, { $inc: { executionGeneration: 1 } });
    await ExecutionBudgetModel.updateOne({ taskId }, { $set: { executionGeneration: 2 } });

    await expect(
      settleBudgetLease({
        taskId,
        organizationId: orgId,
        executionGeneration: 1,
        leaseId: 'gen-1-lease',
      })
    ).resolves.toMatchObject({ ok: false });

    const staleAcquire = await acquireBudgetLease({
      taskId,
      organizationId: orgId,
      executionGeneration: 1,
      leaseId: 'stale',
    });
    expect(staleAcquire).toMatchObject({ ok: false, reason: 'NOT_CURRENT_GENERATION' });
  });

  it('releases only the matching lease', async () => {
    await acquireBudgetLease({
      taskId,
      organizationId: orgId,
      executionGeneration: 1,
      leaseId: 'good',
      estimated: { providerCalls: 1 },
    });
    await expect(
      releaseBudgetLease({
        taskId,
        organizationId: orgId,
        executionGeneration: 1,
        leaseId: 'other',
      })
    ).resolves.toBe(false);
    await expect(
      releaseBudgetLease({
        taskId,
        organizationId: orgId,
        executionGeneration: 1,
        leaseId: 'good',
      })
    ).resolves.toBe(true);
  });
});

describe('fenced runtime checkpoints', () => {
  it('advances only with the expected version', async () => {
    const first = await saveCheckpoint({
      taskId,
      organizationId: orgId,
      executionGeneration: 1,
      expectedVersion: 0,
      lastCommittedStep: 1,
      messageCursor: 2,
    });
    expect(first.ok).toBe(true);

    const second = await saveCheckpoint({
      taskId,
      organizationId: orgId,
      executionGeneration: 1,
      expectedVersion: 1,
      lastCommittedStep: 2,
      messageCursor: 4,
    });
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.checkpoint.version).toBe(2);

    const conflict = await saveCheckpoint({
      taskId,
      organizationId: orgId,
      executionGeneration: 1,
      expectedVersion: 1,
      lastCommittedStep: 3,
      messageCursor: 5,
    });
    expect(conflict).toMatchObject({ ok: false, reason: 'VERSION_CONFLICT' });

    const stored = await loadCheckpoint({ taskId, organizationId: orgId });
    expect(stored?.lastCommittedStep).toBe(2);
    expect(JSON.stringify(stored)).not.toContain('prompt');
  });

  it('rejects a stale generation and resets version on takeover', async () => {
    await saveCheckpoint({
      taskId,
      organizationId: orgId,
      executionGeneration: 1,
      expectedVersion: 0,
      lastCommittedStep: 3,
      messageCursor: 6,
    });

    await TaskModel.updateOne({ _id: taskId }, { $set: { executionGeneration: 2 } });

    const stale = await saveCheckpoint({
      taskId,
      organizationId: orgId,
      executionGeneration: 1,
      expectedVersion: 1,
      lastCommittedStep: 4,
      messageCursor: 7,
    });
    expect(stale).toMatchObject({ ok: false, reason: 'STALE_GENERATION' });

    const takeover = await saveCheckpoint({
      taskId,
      organizationId: orgId,
      executionGeneration: 2,
      expectedVersion: 1,
      lastCommittedStep: 4,
      messageCursor: 7,
      status: 'in_progress',
    });
    expect(takeover.ok).toBe(true);
    if (takeover.ok) expect(takeover.checkpoint.version).toBe(1);
  });

  it('is organization-scoped', async () => {
    await saveCheckpoint({
      taskId,
      organizationId: orgId,
      executionGeneration: 1,
      expectedVersion: 0,
      lastCommittedStep: 1,
      messageCursor: 1,
    });
    const other = new mongoose.Types.ObjectId().toString();
    expect(await loadCheckpoint({ taskId, organizationId: other })).toBeNull();
    await expect(
      saveCheckpoint({
        taskId,
        organizationId: other,
        executionGeneration: 1,
        expectedVersion: 1,
        lastCommittedStep: 2,
        messageCursor: 2,
      })
    ).resolves.toMatchObject({ ok: false, reason: 'STALE_GENERATION' });
  });
});
