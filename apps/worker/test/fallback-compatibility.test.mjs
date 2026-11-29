import assert from 'node:assert/strict';
import { test } from 'node:test';
import mongoose from 'mongoose';
import { fallbackFixture, primary, second, third } from './fixtures/fallback-execution.mjs';
import { parseProviderExecution, readProviderPolicy } from '@ai-coworker/shared';
import { decideFallback } from '@ai-coworker/agent-runtime';
import {
  AgentSessionModel,
  EmployeeModel,
  EmployeeVersionModel,
  ExecutionBudgetModel,
  LLMProviderConfigModel,
  ModelProfileModel,
  ProviderAttemptModel,
  TaskModel,
  claimTaskExecution,
  deriveAttemptId,
  readProviderFrontier,
  fingerprintConfig,
  canonicalAgentConfig,
} from '@ai-coworker/database';
import { employeePort } from '../dist/runtime/ports.js';
import { createWorkerRuntime } from '../dist/runtime/host.js';
import { createProviderLedgerProtocol } from '../dist/runtime/attempt-ledger.js';
import { resolveFallbackCandidate } from '../dist/runtime/fallback-candidate.js';
import {
  ensureBudget,
  acquireBudgetLease,
  settleBudgetLease,
} from '../dist/runtime/execution-budget.js';
const request = {
  model: second.modelId,
  messages: [{ role: 'user', content: 'hello' }],
  maxTokens: 32,
};
for (const variant of [
  'legacy',
  'signed',
  'malformed',
  'live edit',
  'unknown protocol',
  'incompatible worker',
])
  test('immutable execution ' + variant, async (t) => {
    const f = await fallbackFixture(t),
      q = {
        employeeId: f.employee._id,
        organizationId: f.scope.organizationId,
        version: f.snapshot.version,
      };
    if (variant === 'unknown protocol')
      return assert.throws(() => parseProviderExecution(f.marker.replace('v2:', 'v3:')));
    if (variant === 'incompatible worker') {
      await createWorkerRuntime(createProviderLedgerProtocol()).executeTask(f.scope);
      assert.equal(f.provider.count(), 0);
      assert.equal((await f.state()).rows.length, 0);
      return;
    }
    const doc = await EmployeeVersionModel.findOne(q).lean().orFail();
    if (variant === 'legacy') {
      delete doc.snapshot.providerFallback;
      await EmployeeVersionModel.collection.updateOne(
        { _id: doc._id },
        {
          $set: {
            snapshot: doc.snapshot,
            fingerprintSchemaVersion: 1,
            fingerprint: fingerprintConfig(canonicalAgentConfig(doc.snapshot, 1)),
          },
        }
      );
    }
    if (variant === 'malformed') {
      doc.snapshot.providerFallback.extra = true;
      await EmployeeVersionModel.collection.updateOne(
        { _id: doc._id },
        { $set: { snapshot: doc.snapshot } }
      );
    }
    if (variant === 'live edit')
      await EmployeeModel.updateOne(
        { _id: f.employee._id },
        { $set: { providerFallback: { enabled: false }, version: 2 } }
      );
    if (variant === 'malformed')
      await assert.rejects(
        () =>
          employeePort.loadEmployee(
            f.employee.id,
            f.scope.organizationId,
            f.snapshot.version,
            doc.fingerprint
          ),
        /INVALID_PINNED_POLICY/
      );
    const e = await employeePort.loadEmployee(
      f.employee.id,
      f.scope.organizationId,
      f.snapshot.version
    );
    const raw = {
      providerType: e.providerType,
      modelName: e.modelName,
      providerFallback: e.providerFallback,
    };
    if (variant === 'malformed')
      assert.throws(
        () => readProviderPolicy(raw, e.fingerprintSchemaVersion),
        /INVALID_PINNED_POLICY/
      );
    else
      assert.deepEqual(
        readProviderPolicy(raw, e.fingerprintSchemaVersion).policy.candidates,
        variant === 'legacy' ? [] : [second, third]
      );
  });
for (const variant of [
  'unique',
  'missing',
  'duplicate',
  'foreign',
  'decrypt',
  'storage',
  'rotation',
  'tools',
  'context',
  'output',
  'endpoint',
])
  test('candidate admission ' + variant, async (t) => {
    const f = await fallbackFixture(t),
      config = f.endpoints[0].config;
    if (variant === 'missing') await config.updateOne({ isActive: false });
    if (variant === 'duplicate')
      await LLMProviderConfigModel.create({
        ...config.toObject(),
        _id: new mongoose.Types.ObjectId(),
      });
    if (variant === 'decrypt') await config.updateOne({ apiKeyEncrypted: 'bad' });
    if (variant === 'endpoint') await config.updateOne({ baseUrl: 'file:///invalid' });
    if (variant === 'tools')
      await ModelProfileModel.create({
        ...second,
        displayName: 'custom',
        limits: { maxOutputTokens: 128, contextWindow: 1000 },
      });
    if (variant === 'storage')
      t.mock.method(LLMProviderConfigModel, 'find', () => {
        throw Error('driver detail');
      });
    const org =
      variant === 'foreign' ? new mongoose.Types.ObjectId().toString() : f.scope.organizationId;
    const req = {
      ...request,
      ...(variant === 'tools' && { tools: [{ name: 'fixture' }] }),
      ...(variant === 'context' && { messages: [{ role: 'user', content: 'x'.repeat(150000) }] }),
      ...(variant === 'output' && { maxTokens: 20000 }),
    };
    if (['unique', 'rotation'].includes(variant)) {
      const first = await resolveFallbackCandidate(org, second, req);
      if (variant === 'rotation')
        await config.updateOne({ baseUrl: f.endpoints[1].config.baseUrl });
      const chosen = await resolveFallbackCandidate(org, second, req);
      await chosen.invoke(req);
      assert.deepEqual(f.endpoints[variant === 'rotation' ? 1 : 0].requests, [
        { model: second.modelId, fixtureKeyMatched: true },
      ]);
      assert.ok(first.estimateCost(1000, 100) > 0);
    } else await assert.rejects(() => resolveFallbackCandidate(org, second, req));
    assert.equal((await f.state()).rows.length, 0);
  });
for (const variant of [
  'valid',
  'repeat',
  'skip',
  'future',
  'invalid id',
  'foreign tenant',
  'wrong session',
  'wrong turn',
  'receipt',
  'duplicate receipt',
  'rotated',
  'v1 repeated',
])
  test('scoped recovery ' + variant, async (t) => {
    const f = await fallbackFixture(t),
      s = f.scope;
    if (variant === 'v1 repeated')
      await TaskModel.collection.updateOne(
        { _id: f.task._id },
        { $set: { providerLedgerSessionV1: new mongoose.Types.ObjectId(s.sessionId) } }
      );
    await claimTaskExecution(s.taskId, s.organizationId, 'absent-worker');
    await AgentSessionModel.create({
      ...f.filter,
      _id: s.sessionId,
      employeeId: f.employee._id,
      employeeVersion: f.snapshot.version,
      status: 'active',
      attemptHistoryFromStart: true,
    });
    await ensureBudget({ ...f.filter, limits: {} });
    for (const [index, target] of [
      primary,
      variant === 'repeat' || variant === 'v1 repeated'
        ? primary
        : variant === 'skip'
          ? third
          : second,
    ].entries()) {
      const leaseId = 'lease-' + index;
      assert.ok((await acquireBudgetLease({ ...s, leaseId, estimated: { providerCalls: 1 } })).ok);
      assert.ok((await settleBudgetLease({ ...s, leaseId, actual: { providerCalls: 1 } })).ok);
      const row = {
        ...s,
        ...target,
        attemptOrdinal: index + 1,
        budgetReservationId: leaseId,
        dispatchState: 'settled',
        outcome: 'retryable_failure',
      };
      if (index && variant === 'future') row.executionGeneration = 2;
      await ProviderAttemptModel.create({
        ...row,
        attemptId: variant === 'invalid id' && index ? 'corrupt' : deriveAttemptId(row),
      });
    }
    if (variant === 'receipt')
      await ExecutionBudgetModel.updateOne(f.filter, { $unset: { settlementReceipts: 1 } });
    if (variant === 'duplicate receipt') {
      const b = (await f.state()).budget;
      await ExecutionBudgetModel.updateOne(f.filter, {
        $push: { settlementReceipts: b.settlementReceipts[0] },
      });
    }
    if (variant === 'rotated')
      await LLMProviderConfigModel.deleteMany({ organizationId: s.organizationId });
    const before = await f.state();
    if (variant === 'foreign tenant' || variant === 'wrong session') {
      const key = variant === 'foreign tenant' ? 'organizationId' : 'sessionId';
      await assert.rejects(() =>
        readProviderFrontier({ ...s, [key]: new mongoose.Types.ObjectId().toString() })
      );
      return;
    }
    if (variant === 'wrong turn') {
      const scope = { ...s, logicalTurnId: 'foreign:1' };
      const evidence = await readProviderFrontier(scope);
      assert.equal(
        decideFallback({
          ...evidence,
          scope,
          eligible: [],
          ownershipValid: true,
          budgetAdmitted: true,
        }).reason,
        'INVALID_TURN_SCOPE'
      );
      return;
    }
    await f.sweep(new Date(Date.now() + 100));
    const after = await f.state();
    assert.deepEqual(after.rows, before.rows);
    assert.equal(
      after.task.status,
      ['valid', 'rotated', 'v1 repeated'].includes(variant) ? 'queued' : 'failed',
      after.task.error
    );
    assert.equal(f.provider.count(), 0);
  });
