import './recovery-environment.mjs';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import '../../dist/test-utils/env.js';
import {
  ExecutionBudgetModel,
  ProviderAttemptModel,
  TaskModel,
  AgentSessionModel,
  RuntimeCheckpointModel,
  prepareAttemptIndexes,
} from '@ai-coworker/database';
import { ledgerProviderFixture } from '../../dist/__integration__/fixtures/ledger-provider.js';
import { createWorkerRuntime, getWorkerRegistry } from '../../dist/runtime/host.js';
import { createProviderLedgerProtocol } from '../../dist/runtime/attempt-ledger.js';
import { closePublisher } from '../../dist/runtime/publisher.js';
import {
  sweepStuckRunningTasks,
  DEFAULT_RECOVERY_SETTINGS,
} from '../../../api/dist/services/recovery.service.js';
import { closeQueue } from '../../../api/dist/lib/queue.js';
import { connectRedis, disconnectRedis } from '../../../api/dist/lib/redis.js';

export function barrier() {
  let reached, release;
  const entered = new Promise((resolve) => {
    reached = resolve;
  });
  const released = new Promise((resolve) => {
    release = resolve;
  });
  return {
    entered,
    release,
    pause: async () => {
      reached();
      await released;
    },
  };
}

export async function recoveryFixture(t, onRequest) {
  assert.ok(process.env.MONGODB_URI && process.env.REDIS_URL);
  assert.match(process.env.MONGODB_DB_NAME ?? '', /_(test|integration)$/);
  const dbName = 'ledger_recovery_' + new mongoose.Types.ObjectId().toString() + '_test';
  await mongoose.connect(process.env.MONGODB_URI, { dbName });
  assert.equal(mongoose.connection.name, dbName);
  await connectRedis();
  await prepareAttemptIndexes();
  const provider = await ledgerProviderFixture(onRequest);
  const task = await provider.task();
  const scope = { taskId: task.taskId, organizationId: task.organizationId };
  getWorkerRegistry();
  t.after(async () => {
    await provider.close();
    await closePublisher();
    await closeQueue();
    await disconnectRedis();
    assert.equal(mongoose.connection.name, dbName);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  const snapshot = async () => ({
    task: await TaskModel.findById(task.taskId).lean(),
    session: await AgentSessionModel.findById(task.sessionId).lean(),
    budget: await ExecutionBudgetModel.findOne(scope).lean(),
    rows: await ProviderAttemptModel.find(scope).sort({ attemptOrdinal: 1 }).lean(),
    checkpoints: await RuntimeCheckpointModel.find(scope).lean(),
  });
  const sweep = async (at) => {
    const persisted = await snapshot();
    const now =
      at ??
      new Date(
        Math.max(Date.now() + 20, Number(persisted.budget?.activeLease?.expiresAt ?? 0) + 1)
      );
    return sweepStuckRunningTasks({ ...DEFAULT_RECOVERY_SETTINGS, leaseTimeoutMs: 1 }, now);
  };
  return {
    dbName,
    task,
    scope,
    provider,
    snapshot,
    sweep,
    run: (protocol = createProviderLedgerProtocol()) =>
      createWorkerRuntime(protocol).executeTask(task),
  };
}
