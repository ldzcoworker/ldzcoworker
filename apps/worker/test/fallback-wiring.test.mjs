import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fallbackFixture, primary, second, third } from './fixtures/fallback-execution.mjs';
import { createWorkerRuntime } from '../dist/runtime/host.js';
import { createFallbackProviderProtocol } from '../dist/runtime/attempt-ledger.js';
import { RuntimeCheckpointModel } from '@ai-coworker/database';

async function evidence(t, f) {
  const { task, session, rows, budget } = await f.state();
  const posts = [f.provider.count(), ...f.endpoints.map((e) => e.requests.length)];
  const receipts = budget?.settlementReceipts ?? [];
  const checkpoints = await RuntimeCheckpointModel.find(f.filter).lean();
  t.diagnostic(
    'B3B_EVIDENCE ' +
      JSON.stringify({
        name: t.name,
        posts,
        status: task.status,
        error: task.error,
        session: session?.status,
        generation: task.executionGeneration,
        result: task.result,
        checkpoint: task.activeCheckpoint,
        checkpoints: checkpoints.map((c) => String(c._id)),
        rows: rows.map((r) => ({
          id: r.attemptId,
          ordinal: r.attemptOrdinal,
          generation: r.executionGeneration,
          provider: r.providerType,
          model: r.modelId,
          lease: r.budgetReservationId,
          state: r.dispatchState,
          outcome: r.outcome,
        })),
        budgetVersion: budget?.version,
        consumed: budget?.consumed,
        receipts,
      })
  );
  return { posts, rows, task, session, budget, receipts, checkpoints };
}
const execute = (f, p = createFallbackProviderProtocol()) =>
  createWorkerRuntime(p).executeTask(f.scope);
test('F1 metered primary rejection advances to exact candidate', async (t) => {
  const f = await fallbackFixture(t);
  f.provider.responses.push('metered429');
  await execute(f);
  const { posts, rows, task, receipts, checkpoints } = await evidence(t, f);
  assert.deepEqual(posts, [1, 1, 0], task.error);
  assert.equal(task.status, 'completed');
  assert.match(JSON.stringify(task.result), /candidate result/);
  assert.ok(checkpoints.length);
  assert.deepEqual(f.endpoints[0].requests, [{ model: second.modelId, fixtureKeyMatched: true }]);
  assert.deepEqual(
    rows.map((r) => [r.attemptOrdinal, r.providerType, r.modelId, r.outcome]),
    [
      [1, primary.providerType, primary.modelId, 'retryable_failure'],
      [2, second.providerType, second.modelId, 'success'],
    ]
  );
  assert.deepEqual(
    receipts.map((r) => [r.disposition, r.charged.costMicros]),
    [
      ['actual', 3],
      ['actual', 12],
    ]
  );
  assert.equal(task.activeCheckpoint.checkpointId.toString(), checkpoints[0]._id.toString());
  assert.equal(new Set(rows.map((r) => r.budgetReservationId)).size, 2);
  assert.deepEqual(
    receipts.map((r) => r.leaseId),
    rows.map((r) => r.budgetReservationId)
  );
});

import mongoose from 'mongoose';
import {
  ExecutionBudgetModel,
  EmployeeModel,
  LLMProviderConfigModel,
  ProviderAttemptModel,
  ModelProfileModel,
  TaskModel,
  ToolExecutionReceiptModel,
} from '@ai-coworker/database';
import { barrier } from './fixtures/pinned-recovery.mjs';
import { budgetPort } from '../dist/runtime/budget-port.js';
import { messagePort } from '../dist/runtime/ports.js';
import { ensureBudget } from '../dist/runtime/execution-budget.js';

function intercept(t, obj, key, ordinal, at) {
  const original = obj[key].bind(obj);
  let calls = 0;
  return t.mock.method(obj, key, (...args) =>
    ++calls === ordinal ? at(() => original(...args), args) : original(...args)
  );
}
for (const [reply, state, outcome, disposition] of [
  ['unavailable', 'uncertain', 'unknown', 'conservative'],
  ['unknown429', 'settled', 'retryable_failure', 'conservative'],
  ['invalid429', 'settled', 'retryable_failure', 'conservative'],
  ['forbidden', 'settled', 'permanent_failure', 'conservative'],
])
  test('F1-N/F2/F3 ' + reply, async (t) => {
    const f = await fallbackFixture(t);
    f.provider.responses.push(reply);
    await execute(f);
    const e = await evidence(t, f);
    assert.deepEqual(e.posts, [1, 0, 0]);
    assert.equal(e.rows.length, 1);
    assert.equal(e.rows[0].dispatchState, state);
    assert.equal(e.rows[0].outcome, outcome);
    assert.equal(e.receipts[0].disposition, disposition);
    assert.equal(e.task.status, 'failed');
    assert.doesNotMatch(e.task.error, /Bearer|local-key|forbidden/i);
  });
for (const variant of ['three success', 'ceiling', 'disabled', 'empty'])
  test('B1-B5 ' + variant, async (t) => {
    const enabled = variant !== 'disabled';
    const f = await fallbackFixture(t, {
      enabled,
      candidates:
        variant === 'empty' || !enabled
          ? []
          : [second, third, { providerType: 'qwen', modelId: 'qwen-plus' }],
    });
    f.provider.responses.push('metered429');
    f.endpoints[0].responses.push(429);
    if (variant === 'ceiling') f.endpoints[1].responses.push(429);
    await execute(f);
    const e = await evidence(t, f);
    const expected = !enabled ? [2, 0, 0] : variant === 'empty' ? [1, 0, 0] : [1, 1, 1];
    assert.deepEqual(e.posts, expected, e.task.error);
    assert.deepEqual(
      e.rows.map((r) => r.attemptOrdinal),
      Array.from({ length: expected.reduce((a, b) => a + b) }, (_, i) => i + 1)
    );
    assert.deepEqual(
      e.rows.map((r) => r.modelId),
      (!enabled
        ? [primary, primary]
        : variant === 'empty'
          ? [primary]
          : [primary, second, third]
      ).map((p) => p.modelId)
    );
    assert.equal(
      e.task.status,
      ['three success', 'disabled'].includes(variant) ? 'completed' : 'failed'
    );
    assert.equal(e.receipts.length, e.rows.length);
  });
for (const variant of [
  'missing',
  'ambiguous',
  'unusable',
  'missing capability metadata',
  'mismatched receipt',
  'side effect',
  'cost limit',
  'deadline',
  'cancel request',
  'cancel resolution',
  'cancel backoff',
  'owner resolution',
  'owner intent',
  'owner dispatch',
  'duplicate intent',
  'ambiguous dispatch acknowledgement',
  'intent write error',
  'settlement error',
  'outcome write error',
  'history unavailable',
  'credential unavailable',
  'default host',
  'unknown protocol',
])
  test('dispatch safety ' + variant, async (t) => {
    let f;
    const mutateTask = (fields) => TaskModel.updateOne({ _id: f.task._id }, { $set: fields });
    const cancel = () => mutateTask({ status: 'cancelled' });
    const fence = () => mutateTask({ executionOwner: 'replacement-owner', executionGeneration: 2 });
    f = await fallbackFixture(t, undefined, variant === 'cancel request' ? cancel : undefined);
    const p = createFallbackProviderProtocol(),
      cfg = f.endpoints[0].config;
    f.provider.responses.push('metered429');
    if (variant === 'missing') await cfg.updateOne({ isActive: false });
    if (variant === 'ambiguous')
      await LLMProviderConfigModel.create({
        ...cfg.toObject(),
        _id: new mongoose.Types.ObjectId(),
      });
    if (variant === 'unusable') await cfg.updateOne({ apiKeyEncrypted: 'corrupted' });
    if (variant === 'missing capability metadata') {
      await ModelProfileModel.collection.insertOne({
        ...second,
        displayName: 'incomplete fixture',
        status: 'available',
        capabilities: { toolCalling: true },
        limits: { contextWindow: 32000, maxOutputTokens: 8192 },
        pricing: { inputPer1M: 1, outputPer1M: 3, currency: 'USD' },
      });
    }
    if (variant === 'mismatched receipt')
      intercept(t, p.fallback, 'read', 2, async (next) => {
        await ExecutionBudgetModel.updateOne(f.filter, {
          $set: { 'settlementReceipts.0.sessionId': new mongoose.Types.ObjectId() },
        });
        return next();
      });
    if (variant === 'side effect')
      intercept(t, p.fallback, 'resolve', 2, async (next) => {
        const result = await next();
        await ToolExecutionReceiptModel.create({
          ...f.scope,
          employeeId: f.employee._id,
          toolName: 'write',
          toolVersion: '1',
          argumentsHash: 'hash',
          idempotencyKey: f.scope.taskId,
          status: 'running',
        });
        return result;
      });
    if (variant === 'cost limit') await ensureBudget({ ...f.filter, limits: { costMicros: 250 } });
    if (variant === 'deadline') {
      const until = Date.now() + 2400;
      await mutateTask({ deadlineAt: new Date(until) });
      intercept(t, p.fallback, 'resolve', 2, async (next) => {
        const target = await next();
        await new Promise((r) => setTimeout(r, Math.max(0, until - Date.now() + 10)));
        return target;
      });
    }
    if (variant === 'cancel resolution' || variant === 'owner resolution')
      intercept(t, p.fallback, 'resolve', 2, async (next) => {
        const result = await next();
        await (variant === 'cancel resolution' ? cancel() : fence());
        return result;
      });
    if (variant === 'cancel backoff') f.provider.responses[0] = 'delayed429';
    if (variant === 'cancel backoff')
      intercept(t, p.ledger, 'settleAttempt', 1, async (next) => {
        const result = await next();
        setTimeout(() => cancel().exec(), 100);
        return result;
      });
    if (['owner intent', 'owner dispatch'].includes(variant))
      intercept(
        t,
        p.ledger,
        variant === 'owner intent' ? 'beginAttempt' : 'markDispatched',
        2,
        async (next) => {
          const result = await next();
          await fence();
          return result;
        }
      );
    if (variant === 'duplicate intent')
      intercept(t, p.ledger, 'beginAttempt', 1, async (next) => {
        await next();
        return next();
      });
    if (variant === 'ambiguous dispatch acknowledgement')
      intercept(t, p.ledger, 'markDispatched', 1, async (next) => {
        await next();
        return { ok: false, reason: 'DISPATCH_UNKNOWN' };
      });
    if (variant === 'intent write error')
      intercept(t, p.ledger, 'beginAttempt', 1, () => {
        throw Error('injected write failure');
      });
    if (variant === 'settlement error')
      intercept(t, budgetPort, 'settle', 1, () => {
        throw Error('injected storage failure');
      });
    if (variant === 'outcome write error')
      intercept(t, p.ledger, 'settleAttempt', 1, () => {
        throw Error('injected outcome write failure');
      });
    if (variant === 'history unavailable')
      intercept(t, p.fallback, 'read', 2, () => {
        throw Error('injected storage failure');
      });
    if (variant === 'credential unavailable')
      intercept(t, p.fallback, 'resolve', 2, async (next) => {
        t.mock.method(LLMProviderConfigModel, 'find', () => {
          throw Error('injected credential read failure');
        });
        return next();
      });
    if (variant === 'unknown protocol')
      await TaskModel.collection.updateOne(
        { _id: f.task._id },
        { $set: { providerLedgerSessionV1: f.marker.replace('v2:', 'v9:') } }
      );
    if (variant === 'default host') await createWorkerRuntime().executeTask(f.scope);
    else await execute(f, p);
    const e = await evidence(t, f);
    const zero = [
      'default host',
      'unknown protocol',
      'duplicate intent',
      'ambiguous dispatch acknowledgement',
      'intent write error',
    ].includes(variant);
    assert.deepEqual(e.posts, [zero ? 0 : 1, 0, 0], e.task.error);
    assert.notEqual(e.task.status, 'completed');
    if (
      [
        'missing',
        'ambiguous',
        'unusable',
        'side effect',
        'cost limit',
        'deadline',
        'mismatched receipt',
      ].includes(variant)
    )
      assert.equal(e.rows.length, 1);
    if (variant === 'missing capability metadata') assert.equal(e.rows.length, 1);
    if (variant === 'ambiguous dispatch acknowledgement')
      assert.equal(e.rows[0].dispatchState, 'dispatched');
    if (variant === 'cost limit') assert.equal(e.budget.consumed.costMicros, 3);
    if (variant.startsWith('cancel')) assert.equal(e.task.status, 'cancelled');
    if (variant === 'owner intent' || variant === 'owner dispatch')
      assert.equal(e.rows[1].dispatchState, variant === 'owner intent' ? 'intent' : 'dispatched');
    if (variant === 'settlement error' || variant === 'outcome write error') {
      assert.equal(e.rows[0].dispatchState, 'dispatched');
      assert.equal(e.receipts.length, variant === 'settlement error' ? 0 : 1);
    }
  });

for (const boundary of [
  'C6',
  'C7',
  'C8',
  'C9',
  'C10',
  'actual without outcome',
  'invalid transition recovery',
])
  test('deterministic ' + boundary, async (t) => {
    const f = await fallbackFixture(t, {
      enabled: true,
      candidates: [second, third, { providerType: 'qwen', modelId: 'qwen-plus' }],
    });
    const p = createFallbackProviderProtocol(),
      gate = barrier();
    const methods = {
      C6: [p.fallback, 'read', 2],
      C7: [p.fallback, 'resolve', 2],
      C8: [budgetPort, 'settle', 2],
      C9: [messagePort, 'append', 1],
      C10: [p.fallback, 'resolve', 2],
      'invalid transition recovery': [p.fallback, 'read', 2],
      'actual without outcome': [p.ledger, 'settleAttempt', 2],
    };
    const [obj, key, count] = methods[boundary];
    intercept(t, obj, key, count, async (next) => {
      await gate.pause();
      return next();
    });
    const reserve = budgetPort.reserve.bind(budgetPort);
    t.mock.method(budgetPort, 'reserve', (input) => reserve({ ...input, ttlMs: 3000 }));
    f.provider.responses.push('metered429');
    if (boundary === 'C10') {
      f.endpoints[0].responses.push(429);
      f.endpoints[1].responses.push(429);
    }
    const old = execute(f, p);
    let final;
    try {
      await Promise.race([
        gate.entered,
        old.then((result) => {
          throw Error('missed ' + boundary + ' ' + JSON.stringify(result));
        }),
      ]);
      if (boundary === 'invalid transition recovery')
        await ProviderAttemptModel.updateOne(f.filter, {
          $set: { providerType: third.providerType, modelId: third.modelId },
        });
      const before = await f.state();
      const at = new Date(
        Math.max(Date.now() + 100, Number(before.budget.activeLease?.expiresAt ?? 0) + 2)
      );
      await f.sweep(at);
      const swept = await f.state();
      assert.deepEqual(swept.rows, before.rows);
      if (
        ['C8', 'C9', 'invalid transition recovery', 'actual without outcome'].includes(boundary)
      ) {
        assert.equal(swept.task.providerLedgerRecovery, 'blocked', swept.task.error);
        assert.equal(swept.task.status, 'failed');
        if (boundary === 'C8') {
          assert.equal(swept.rows[1].dispatchState, 'dispatched');
          assert.equal(swept.budget.settlementReceipts[1].disposition, 'conservative');
        }
        if (boundary === 'actual without outcome') {
          assert.equal(swept.rows[1].dispatchState, 'dispatched');
          assert.equal(swept.budget.settlementReceipts[1].disposition, 'actual');
          assert.match(swept.task.error, /DISPATCHED_ACTUAL/);
        }
        if (boundary === 'C9') {
          assert.equal(swept.rows[1].outcome, 'success');
          assert.equal(swept.task.activeCheckpoint, undefined);
        }
        if (boundary === 'invalid transition recovery')
          assert.match(swept.task.error, /INVALID_CANDIDATE_SEQUENCE/);
        await execute(f);
      } else {
        assert.equal(swept.task.status, 'queued', swept.task.error);
        await EmployeeModel.updateOne(
          { _id: f.employee._id },
          { $set: { providerFallback: { enabled: false, candidates: [] }, version: 2 } }
        );
        await execute(f);
        const after = await f.state();
        assert.equal(
          after.task.status,
          boundary === 'C10' ? 'failed' : 'completed',
          after.task.error
        );
        assert.deepEqual(
          after.rows.map((r) => [r.attemptOrdinal, r.executionGeneration, r.modelId]),
          [
            [1, 1, primary.modelId],
            [2, 2, second.modelId],
            ...(boundary === 'C10' ? [[3, 2, third.modelId]] : []),
          ]
        );
        if (boundary === 'C10') {
          const target = { attemptId: after.rows[1].attemptId, scope: f.scope, outcome: 'success' };
          const stale = await p.ledger.settleAttempt(target).catch(() => ({ ok: false }));
          assert.equal(stale.ok, false);
        }
      }
      final = await f.state();
    } finally {
      gate.release();
      await old;
    }
    const e = await evidence(t, f);
    assert.deepEqual(
      e.posts,
      boundary === 'invalid transition recovery'
        ? [1, 0, 0]
        : boundary === 'C10'
          ? [1, 1, 1]
          : [1, 1, 0]
    );
    assert.deepEqual(e.rows, final.rows);
    assert.deepEqual(e.budget, final.budget);
    assert.deepEqual(e.task.activeCheckpoint, final.task.activeCheckpoint);
    assert.deepEqual(e.task.result, final.task.result);
  });
test('B14 worker rejects an authenticated but impossible transition', async (t) => {
  const f = await fallbackFixture(t),
    p = createFallbackProviderProtocol();
  f.provider.responses.push('metered429');
  intercept(t, p.fallback, 'read', 2, async (next) => {
    await ProviderAttemptModel.updateOne(f.filter, {
      $set: { providerType: third.providerType, modelId: third.modelId },
    });
    return next();
  });
  await execute(f, p);
  const e = await evidence(t, f);
  assert.deepEqual(e.posts, [1, 0, 0]);
  assert.equal(e.task.status, 'failed');
});
test('F12 candidate uses the rotated tenant endpoint and key', async (t) => {
  const f = await fallbackFixture(t),
    p = createFallbackProviderProtocol();
  const { encryptApiKey } = await import('@ai-coworker/database');
  const secret = 'rotated-local-fixture';
  f.provider.responses.push('metered429');
  intercept(t, p.ledger, 'settleAttempt', 1, async (next) => {
    const result = await next();
    f.endpoints[1].expectKey(secret);
    await f.endpoints[0].config.updateOne({
      baseUrl: f.endpoints[1].config.baseUrl,
      apiKeyEncrypted: encryptApiKey(secret),
    });
    return result;
  });
  await execute(f, p);
  const e = await evidence(t, f);
  assert.deepEqual(e.posts, [1, 0, 1]);
  assert.deepEqual(f.endpoints[1].requests, [{ model: second.modelId, fixtureKeyMatched: true }]);
  assert.equal(e.task.status, 'completed');
  assert.equal(JSON.stringify(e).includes(secret), false);
});

test('F1-N uncertain in-flight timeout prevents fallback', async (t) => {
  const gate = barrier(),
    f = await fallbackFixture(t, undefined, gate.pause);
  await TaskModel.updateOne(
    { _id: f.task._id },
    { $set: { deadlineAt: new Date(Date.now() + 2200) } }
  );
  const running = execute(f);
  try {
    await Promise.race([
      gate.entered,
      running.then(() => {
        throw Error('primary POST was never reached');
      }),
    ]);
    await running;
    const e = await evidence(t, f);
    assert.deepEqual(e.posts, [1, 0, 0]);
    assert.equal(e.task.status, 'failed');
    assert.equal(e.rows.length, 1);
    assert.equal(e.receipts[0].disposition, 'conservative');
  } finally {
    gate.release();
    await running;
  }
});
for (const corrupt of [false, true])
  test('authenticated committed tool turn ' + (corrupt ? 'corrupt' : 'valid'), async (t) => {
    const f = await fallbackFixture(t),
      p = createFallbackProviderProtocol();
    f.provider.responses.push('tool', 'success');
    if (corrupt)
      intercept(t, p.fallback, 'read', 2, async (next) => {
        await ProviderAttemptModel.updateOne(f.filter, {
          $set: { providerType: third.providerType, modelId: third.modelId },
        });
        return next();
      });
    await execute(f, p);
    const e = await evidence(t, f);
    assert.deepEqual(e.posts, corrupt ? [1, 0, 0] : [2, 0, 0], e.task.error);
    assert.equal(e.task.status, corrupt ? 'failed' : 'completed');
    assert.equal(e.task.activeCheckpoint.lastCommittedStep, corrupt ? 1 : 2);
  });
