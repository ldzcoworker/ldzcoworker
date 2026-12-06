import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fallbackFixture } from './fixtures/fallback-execution.mjs';
import { BaseHttpAdapter } from '../../../packages/agent-runtime/dist/adapters/base-http.adapter.js';
import { createWorkerRuntime } from '../dist/runtime/host.js';
import {
  createFallbackProviderProtocol,
  createProviderLedgerProtocol,
} from '../dist/runtime/attempt-ledger.js';
import { PassiveProviderRecorder } from '@ai-coworker/agent-runtime';
import { TaskModel, ProviderAttemptModel, ExecutionBudgetModel } from '@ai-coworker/database';

for (const mode of ['legacy', 'v1', 'disabled-v2', 'passive-v2']) {
  test('pre-send cancellation preserves durable behavior in ' + mode, async (t) => {
    const f = await fallbackFixture(t);
    const events = [];
    const recorder = new PassiveProviderRecorder({
      observed: (...args) => events.push(args),
      discarded() {},
    });
    const v2 = mode.endsWith('v2');
    const scope = v2 ? f.scope : await f.provider.task(mode === 'v1');
    const runtime = createWorkerRuntime(
      v2
        ? createFallbackProviderProtocol(mode === 'passive-v2' ? recorder : undefined)
        : mode === 'v1'
          ? createProviderLedgerProtocol()
          : undefined
    );
    const original = BaseHttpAdapter.prototype.fetchWithRetry;
    let calls = 0,
      attempts = 0;
    const nativeFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (...args) => {
      calls++;
      return nativeFetch(...args);
    });
    t.mock.method(BaseHttpAdapter.prototype, 'fetchWithRetry', function (url, body, signal) {
      attempts++;
      assert.equal(runtime.cancel(scope.taskId), true);
      assert.equal(signal.aborted, true);
      return original.call(this, url, body, signal);
    });
    const result = await runtime.executeTask(scope);
    const task = await TaskModel.findById(scope.taskId).lean().orFail();
    const filter = { taskId: scope.taskId, organizationId: scope.organizationId };
    const budget = await ExecutionBudgetModel.findOne(filter).lean().orFail();
    const rows = await ProviderAttemptModel.find(filter).sort({ attemptOrdinal: 1 }).lean();
    const projection = {
      mode,
      result: result.status,
      status: task.status,
      error: task.error,
      checkpointStep: task.activeCheckpoint?.lastCommittedStep,
      budget: budget.status,
      consumed: budget.consumed,
      uncertain: budget.uncertain,
      lease: !!budget.activeLease,
      receipts: budget.settlementReceipts?.map((r) => [r.disposition, r.charged]),
      rows: rows.map((r) => [
        r.providerType,
        r.modelId,
        r.attemptOrdinal,
        r.dispatchState,
        r.outcome,
      ]),
      posts: [f.provider.count(), ...f.endpoints.map((e) => e.requests.length)],
      events,
    };
    console.log('R2_DURABLE', JSON.stringify(projection));
    assert.equal(attempts, 1);
    assert.equal(calls, 0);
    assert.deepEqual(projection.posts, [0, 0, 0]);
    assert.deepEqual(events, []);
    const legacy = mode === 'legacy';
    assert.equal(task.status, legacy ? 'cancelled' : 'failed');
    assert.equal(result.status, task.status);
    assert.equal(task.error, legacy ? undefined : 'PROVIDER_OUTCOME_UNKNOWN');
    assert.equal(projection.checkpointStep, undefined);
    assert.deepEqual(
      projection.rows,
      legacy ? [] : [['deepseek', 'deepseek-chat', 1, 'uncertain', 'unknown']]
    );
    assert.equal(budget.uncertain, true);
    assert.equal(projection.lease, false);
    assert.equal(budget.consumed.providerCalls, 1);
    assert.deepEqual(projection.receipts, [['conservative', budget.consumed]]);
  });
}
