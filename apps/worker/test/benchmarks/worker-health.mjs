import '../fixtures/recovery-environment.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import mongoose from 'mongoose';
import { TaskModel, LLMProviderConfigModel, ExecutionBudgetModel } from '@ai-coworker/database';
import { fallbackFixture } from '../fixtures/fallback-execution.mjs';
import { createWorkerRuntime } from '../../dist/runtime/host.js';
import {
  createFallbackProviderProtocol,
  createEnforcingProviderProtocol,
} from '../../dist/runtime/attempt-ledger.js';
import { createWorkerPassiveRecorder } from '../../dist/observability/provider-observations.js';
import { startObservabilityServer } from '../../dist/observability/server.js';

const [output, rotation] = process.argv.slice(2);
const cleanup = [];
const samples = [];
const modes = ['disabled', 'passive', 'enforcing'];
const timers = [];
const server = await startObservabilityServer(async () => ({ ready: true }));
try {
  const f = await fallbackFixture(
    { after: (callback) => cleanup.push(callback) },
    undefined,
    async () => {}
  );
  const template = await TaskModel.findById(f.scope.taskId).lean().orFail();
  for (const cfg of await LLMProviderConfigModel.find({ organizationId: f.scope.organizationId }))
    await LLMProviderConfigModel.updateOne(
      { _id: cfg._id },
      { $set: { configRevision: randomUUID() } }
    );
  let expectedCharge;
  for (let ix = 0; ix < 3; ix++) {
    const mode = modes[(ix + Number(rotation)) % 3];
    const protocol =
      mode === 'enforcing'
        ? createEnforcingProviderProtocol()
        : createFallbackProviderProtocol(
            mode === 'passive' ? createWorkerPassiveRecorder() : undefined
          );
    const resolve = protocol.fallback.resolve;
    protocol.fallback.resolve = async (...args) => {
      const selected = await resolve(...args);
      const invoke = selected.invoke;
      return {
        ...selected,
        invoke: async (...params) => {
          const start = performance.now();
          try {
            return await invoke(...params);
          } finally {
            timers.push(performance.now() - start);
          }
        },
      };
    };
    const manager = createWorkerRuntime(protocol);
    for (let i = 0; i < 17; i++) {
      const session = new mongoose.Types.ObjectId().toString();
      const task = await TaskModel.create({
        ...template,
        _id: new mongoose.Types.ObjectId(),
        providerLedgerSessionV1: template.providerLedgerSessionV1.replace(
          f.scope.sessionId,
          session
        ),
      });
      const posts = f.provider.count(),
        invocations = timers.length;
      let dbOps = 0;
      mongoose.set('debug', () => {
        dbOps++;
      });
      const cpu = process.cpuUsage(),
        start = performance.now();
      await manager.executeTask({ taskId: task.id, organizationId: f.scope.organizationId });
      const taskMs = performance.now() - start,
        used = process.cpuUsage(cpu);
      mongoose.set('debug', false);
      const budget = await ExecutionBudgetModel.findOne({ taskId: task.id }).lean().orFail();
      assert.equal((await TaskModel.findById(task.id)).status, 'completed');
      expectedCharge ??= budget.consumed;
      assert.deepEqual(budget.consumed, expectedCharge);
      assert.equal(f.provider.count() - posts, 1);
      assert.equal(timers.length - invocations, 1);
      samples.push({
        mode,
        warmup: i < 2,
        taskMs,
        providerMs: timers.at(-1),
        posts: 1,
        dbOps,
        cpu: used,
        ...process.memoryUsage(),
      });
    }
  }
  writeFileSync(
    output,
    JSON.stringify({
      pid: process.pid,
      node: process.version,
      database: f.dbName,
      exporter: server.port > 0,
      charge: expectedCharge,
      samples,
    })
  );
} finally {
  mongoose.set('debug', false);
  for (const close of cleanup.reverse()) await close();
  await server.close();
}
