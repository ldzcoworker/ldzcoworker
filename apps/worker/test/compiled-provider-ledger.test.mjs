import assert from 'node:assert/strict';
import { test } from 'node:test';
import mongoose from 'mongoose';

test('native worker retries a metered rejection with two distinct authorized leases', async t => {
  assert.ok(process.env.MONGODB_URI && process.env.REDIS_URL);
  assert.match(process.env.MONGODB_DB_NAME ?? '', /_(?:integration|test)$/);
  await import('../dist/test-utils/env.js');
  const host = import.meta.resolve('../dist/runtime/host.js');
  const adapter = import.meta.resolve('../dist/runtime/attempt-ledger.js');
  const runtime = import.meta.resolve('@ai-coworker/agent-runtime');
  for (const url of [host, adapter, runtime]) {
    assert.match(url, /\/dist\/.*\.js$/);
    t.diagnostic(url);
  }
  const { createWorkerRuntime, getWorkerRegistry } = await import(host);
  const { createProviderLedgerProtocol } = await import(adapter);
  const { prepareAttemptIndexes, ExecutionBudgetModel, ProviderAttemptModel } = await import('@ai-coworker/database');
  const { ledgerProviderFixture } = await import('../dist/__integration__/fixtures/ledger-provider.js');
  const { closePublisher } = await import('../dist/runtime/publisher.js');
  const dbName = 'ledger_native_' + new mongoose.Types.ObjectId().toString() + '_test';
  await mongoose.connect(process.env.MONGODB_URI, { dbName });
  t.after(async () => {
    await closePublisher();
    assert.equal(mongoose.connection.name, dbName);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await prepareAttemptIndexes();
  const provider = await ledgerProviderFixture();
  t.after(() => provider.close());
  const { taskId, organizationId } = await provider.task();
  provider.responses.push('metered429');
  getWorkerRegistry();
  const result = await createWorkerRuntime(createProviderLedgerProtocol()).executeTask({ taskId, organizationId });
  assert.equal(result.status, 'completed', result.error);
  assert.equal(provider.count(), 2);
  const rows = await ProviderAttemptModel.find({ taskId, organizationId }).sort({ attemptOrdinal: 1 }).lean();
  const budget = await ExecutionBudgetModel.findOne({ taskId, organizationId }).lean().orFail();
  assert.deepEqual(rows.map(row => [row.attemptOrdinal, row.dispatchState, row.outcome]),
    [[1, 'settled', 'retryable_failure'], [2, 'settled', 'success']]);
  assert.equal(new Set(rows.map(row => row.budgetReservationId)).size, 2);
  assert.deepEqual(budget.settlementReceipts.map(r => [r.leaseId, r.disposition]),
    rows.map(row => [row.budgetReservationId, 'actual']));
  assert.equal(budget.consumed.totalTokens, 10);
});
