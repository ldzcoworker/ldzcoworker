// =============================================================================
// BOUNDED BENCHMARK — P29-3g.6 (API-side primitives)
// =============================================================================
// Local, reproducible microbenchmarks for claim, checkpoint commit/activation,
// recovery sweep and claim contention. These are measurements, NOT capacity
// guarantees; no SLO threshold is invented.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { connectTestDb, disconnectTestDb, clearTestDb, createActor, createEmployee } from '../test-utils/db.js';
import {
  TaskModel,
  AgentSessionModel,
  ExecutionBudgetModel,
  RuntimeCheckpointModel,
  WorkerHeartbeatModel,
  TaskEventModel,
  claimTaskExecution,
  commitCheckpoint,
} from '@ai-coworker/database';
import { sweepStuckRunningTasks, type RecoverySettings } from '../services/recovery.service.js';
import { closeQueue } from '../lib/queue.js';
import { disconnectRedis } from '../lib/redis.js';

const settings: RecoverySettings = {
  queuedTimeoutMs: 60_000,
  leaseTimeoutMs: 1,
  batchSize: 100,
  maxRequeues: 2,
  approvalBatchSize: 100,
};

type Actor = Awaited<ReturnType<typeof createActor>>;

function percentile(samples: number[], q: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return Number((sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0).toFixed(3));
}

function report(label: string, samples: number[]): void {
  const sorted = [...samples].sort((a, b) => a - b);
  const mean = sorted.reduce((a, b) => a + b, 0) / Math.max(1, sorted.length);
  // eslint-disable-next-line no-console
  console.log(
    `BENCH ${label}`,
    JSON.stringify({
      n: sorted.length,
      p50: percentile(samples, 0.5),
      p95: percentile(samples, 0.95),
      p99: percentile(samples, 0.99),
      mean: Number(mean.toFixed(3)),
    })
  );
}

async function makeTasks(actor: Actor, count: number, status: 'queued' | 'running' = 'queued') {
  const employeeId = await createEmployee(actor.organizationId, actor.userId);
  const docs = await TaskModel.insertMany(
    Array.from({ length: count }, () => ({
      organizationId: actor.organizationId,
      createdBy: actor.userId,
      title: `Bench ${new mongoose.Types.ObjectId().toString()}`,
      description: 'bench',
      status,
      priority: 'normal',
      executionMode: 'manual',
      assignedEmployeeId: employeeId,
      ...(status === 'running'
        ? { startedAt: new Date(Date.now() - 120_000), executionGeneration: 1, executionOwner: 'dead' }
        : {}),
    }))
  );
  return docs.map((doc) => doc._id.toString());
}

describe('BOUNDED BENCHMARK: claim / checkpoint / recovery', () => {
  beforeAll(async () => {
    await connectTestDb();
    const info = await mongoose.connection.db!.admin().serverInfo();
    // eslint-disable-next-line no-console
    console.log(
      'BENCH environment',
      JSON.stringify({
        node: process.version,
        mongo: info.version,
        cpu: `${os.cpus()[0]?.model ?? 'unknown'} x${os.cpus().length}`,
        ramGb: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
        platform: process.platform,
      })
    );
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

  it('measures claim latency and concurrent claim contention', async () => {
    const actor = await createActor({ email: 'bench-claim@test' });
    const taskIds = await makeTasks(actor, 50);

    const claims: number[] = [];
    for (const taskId of taskIds.slice(0, 30)) {
      const started = performance.now();
      await claimTaskExecution(taskId, actor.organizationId, 'worker-A');
      claims.push(performance.now() - started);
    }
    report('claim', claims);

    // Contention: 2 claimants race for each of the remaining 20 tasks.
    const contended = taskIds.slice(30, 50);
    const started = performance.now();
    const results = await Promise.all(
      contended.flatMap((taskId) => [
        claimTaskExecution(taskId, actor.organizationId, 'worker-A'),
        claimTaskExecution(taskId, actor.organizationId, 'worker-B'),
      ])
    );
    const elapsed = performance.now() - started;
    const winners = results.filter((result) => result !== null).length;
    // eslint-disable-next-line no-console
    console.log(
      'BENCH contention',
      JSON.stringify({
        tasks: contended.length,
        claimants: results.length,
        winners,
        durationMs: Number(elapsed.toFixed(1)),
        claimsPerSecond: Number(((results.length / elapsed) * 1000).toFixed(1)),
      })
    );
    expect(winners).toBe(contended.length);
  }, 60_000);

  it('measures checkpoint commit + activation latency', async () => {
    const actor = await createActor({ email: 'bench-checkpoint@test' });
    const taskIds = await makeTasks(actor, 30);
    const sessions = await AgentSessionModel.insertMany(
      taskIds.map((taskId) => ({
        organizationId: actor.organizationId,
        taskId,
        employeeId: new mongoose.Types.ObjectId(),
        employeeVersion: 1,
        status: 'failed',
        currentStep: 1,
        startedAt: new Date(),
        lastActivityAt: new Date(),
      }))
    );

    // Claim so activation is permitted.
    for (const taskId of taskIds) {
      await claimTaskExecution(taskId, actor.organizationId, 'worker-A');
    }

    const commits: number[] = [];
    for (let index = 0; index < taskIds.length; index += 1) {
      const taskId = taskIds[index]!;
      const started = performance.now();
      const result = await commitCheckpoint({
        taskId,
        organizationId: actor.organizationId,
        executionGeneration: 1,
        workerId: 'worker-A',
        sessionId: sessions[index]!._id.toString(),
        lastCommittedStep: 1,
        messageCursor: 1,
        status: 'in_progress',
      });
      commits.push(performance.now() - started);
      if (!result.ok) throw new Error(`commit failed: ${result.reason}`);
    }
    report('checkpoint-commit', commits);
    expect(commits).toHaveLength(30);
  }, 60_000);

  it('measures one recovery sweep over 50 stuck running tasks', async () => {
    const actor = await createActor({ email: 'bench-recovery@test' });
    await makeTasks(actor, 50, 'running');
    await Promise.all([
      TaskModel.updateMany({}, { $set: { deadlineAt: new Date(Date.now() + 3_600_000) } }),
      TaskEventModel.deleteMany({}),
    ]);

    const started = performance.now();
    const report = await sweepStuckRunningTasks(settings);
    const elapsed = performance.now() - started;
    // eslint-disable-next-line no-console
    console.log(
      'BENCH recovery-sweep',
      JSON.stringify({
        tasks: 50,
        durationMs: Number(elapsed.toFixed(1)),
        tasksPerSecond: Number(((50 / elapsed) * 1000).toFixed(1)),
        failed: report.failedTasks.length,
        errors: report.errors.length,
      })
    );
    expect(report.errors).toEqual([]);
  }, 60_000);
});
