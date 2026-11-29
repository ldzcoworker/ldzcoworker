import assert from 'node:assert/strict';
import { test } from 'node:test';
import mongoose from 'mongoose';

test('native compiled settlement persists the charged dimensions with the exact lease', async (t) => {
  const { MONGODB_URI, MONGODB_DB_NAME } = process.env;
  assert.ok(MONGODB_URI);
  assert.match(MONGODB_DB_NAME ?? '', /_(?:integration|test)$/);
  await import('../dist/test-utils/env.js');
  const url = import.meta.resolve('../dist/runtime/execution-budget.js');
  t.diagnostic(url);
  const { ensureBudget, acquireBudgetLease, settleBudgetLease } = await import(url);
  const { ExecutionBudgetModel } = await import('@ai-coworker/database');
  await mongoose.connect(MONGODB_URI, { dbName: MONGODB_DB_NAME });
  t.after(() => mongoose.disconnect());
  assert.equal(mongoose.connection.name, MONGODB_DB_NAME);
  const scope = { organizationId: new mongoose.Types.ObjectId().toString(),
    taskId: new mongoose.Types.ObjectId().toString(), executionGeneration: 1, leaseId: 'native' };
  try {
    await ensureBudget({ ...scope, limits: { providerCalls: 1 } });
    assert.ok((await acquireBudgetLease({ ...scope, estimated: { providerCalls: 1 } })).ok);
    assert.ok((await settleBudgetLease({ ...scope, actual: { providerCalls: 1 } })).ok);
    assert.equal((await settleBudgetLease(scope)).ok, false);
    const doc = await ExecutionBudgetModel.findOne({ taskId: scope.taskId }).lean().orFail();
    assert.equal(doc.activeLease, null);
    assert.equal(doc.consumed.providerCalls, 1);
    assert.equal(doc.settlementReceipts.length, 1);
    const [receipt] = doc.settlementReceipts;
    assert.equal(receipt.leaseId, 'native');
    assert.equal(receipt.executionGeneration, 1);
    assert.equal(receipt.disposition, 'actual');
    assert.deepEqual(receipt.charged, doc.consumed);
  } finally { await ExecutionBudgetModel.deleteOne({ taskId: scope.taskId, organizationId: scope.organizationId }); }
});

test('compiled ensureBudget returns the existing budget and only tightens limits', {
  timeout: 10_000,
}, async (t) => {
  const { MONGODB_URI, MONGODB_DB_NAME } = process.env;
  assert.ok(MONGODB_URI, 'Set MONGODB_URI to a disposable MongoDB instance');
  assert.match(MONGODB_DB_NAME ?? '', /_(?:integration|test)$/);

  await import('../dist/test-utils/env.js');
  const moduleUrl = import.meta.resolve('../dist/runtime/execution-budget.js');
  t.diagnostic(moduleUrl);
  const { ensureBudget } = await import(moduleUrl);
  const { ExecutionBudgetModel } = await import('@ai-coworker/database');

  await mongoose.connect(MONGODB_URI, { dbName: MONGODB_DB_NAME, serverSelectionTimeoutMS: 3000 });
  t.after(() => mongoose.disconnect());
  assert.equal(mongoose.connection.name, MONGODB_DB_NAME);
  await ExecutionBudgetModel.init();
  const create = t.mock.method(ExecutionBudgetModel, 'create');
  const identity = {
    taskId: new mongoose.Types.ObjectId().toString(),
    organizationId: new mongoose.Types.ObjectId().toString(),
  };
  try {
    const created = await ensureBudget({ ...identity, limits: { turns: 3, providerCalls: 4 } });
    assert.equal(created.limits.turns, 3);
    assert.equal(created.limits.providerCalls, 4);
    assert.equal(created.consumed.turns, 0);
    assert.equal(created.version, 0);

    const updated = await ensureBudget({ ...identity, limits: { turns: 30, providerCalls: 2 } });
    assert.equal(String(updated._id), String(created._id));
    assert.equal(updated.limits.turns, 3);
    assert.equal(updated.limits.providerCalls, 2);
    assert.equal(updated.version, 1);
    assert.equal(create.mock.callCount(), 1);
    assert.equal(await ExecutionBudgetModel.countDocuments(identity), 1);
  } finally {
    await ExecutionBudgetModel.deleteOne(identity);
  }
});
