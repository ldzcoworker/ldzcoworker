import assert from 'node:assert/strict';
import { test } from 'node:test';
import mongoose from 'mongoose';
import { barrier, recoveryFixture } from './fixtures/pinned-recovery.mjs';
import { createWorkerRuntime } from '../dist/runtime/host.js';
import { createProviderLedgerProtocol } from '../dist/runtime/attempt-ledger.js';
import { budgetPort } from '../dist/runtime/budget-port.js';
import { checkpointPort } from '../dist/runtime/checkpoint-port.js';
import { sessionPort, messagePort, taskLifecyclePort } from '../dist/runtime/ports.js';
import {
  acquireBudgetLease,
  releaseBudgetLease,
  ensureBudget,
} from '../dist/runtime/execution-budget.js';
import { recoverPinnedExecution } from '../../api/dist/services/provider-ledger-recovery.js';
import {
  AgentSessionModel,
  ExecutionBudgetModel,
  ProviderAttemptModel,
  TaskModel,
  SETTLEMENT_RECEIPT_LIMIT,
  completeTaskExecution,
  commitCheckpoint,
  WorkerHeartbeatModel,
} from '@ai-coworker/database';

function pauseBefore(t, obj, method, ordinal, gate) {
  let calls = 0;
  const original = obj[method].bind(obj);
  return t.mock.method(obj, method, async (...args) => {
    if (++calls === ordinal) await gate.pause();
    return original(...args);
  });
}

async function parked(t, boundary, options = {}) {
  const gate = barrier();
  const f = await recoveryFixture(t, boundary === 'C3' ? gate.pause : undefined);
  const protocol = createProviderLedgerProtocol();
  const methods = {
    C1: [protocol.ledger, 'beginAttempt'],
    C2: [protocol.ledger, 'markDispatched'],
    C4: [budgetPort, 'settle'],
    C5: [protocol.ledger, 'settleAttempt'],
    success: [messagePort, 'append'],
    message: [checkpointPort, 'commit'],
    checkpoint: [taskLifecyclePort, 'markCompleted'],
    session: [sessionPort, 'openLedgerSession'],
    next: [protocol.ledger, 'history'],
    first: [budgetPort, 'reserve'],
  };
  if (boundary !== 'C3') pauseBefore(t, ...methods[boundary], options.ordinal ?? 1, gate);
  if (options.response) f.provider.responses.push(options.response);
  if (options.prepare) await options.prepare(f);
  // Set the real reservation TTL below the task deadline so the sweep can evaluate both independently.
  const reserve = budgetPort.reserve.bind(budgetPort);
  t.mock.method(budgetPort, 'reserve', (input) => reserve({ ...input, ttlMs: 3000 }));
  const running = f.run(protocol);
  try {
    await Promise.race([
      gate.entered,
      running.then((r) => {
        throw Error('Boundary missed: ' + JSON.stringify(r));
      }),
    ]);
  } catch (e) {
    gate.release();
    throw e;
  }
  return {
    ...f,
    running,
    resumeOld: async () => {
      gate.release();
      return running;
    },
  };
}

for (const [boundary, calls, state, reason] of [
  ['C1', 0, null, 'ORPHAN_PROVIDER_RESERVATION'],
  ['C2', 0, 'intent', 'INTENT_CONSERVATIVE'],
  ['C3', 1, 'dispatched', 'DISPATCHED_CONSERVATIVE'],
  ['C4', 1, 'dispatched', 'DISPATCHED_CONSERVATIVE'],
  ['C5', 1, 'dispatched', 'DISPATCHED_ACTUAL'],
  ['success', 1, 'settled', 'CHECKPOINT_AUTHORITY_REQUIRED'],
  ['message', 1, 'settled', 'CHECKPOINT_CURSOR_CONFLICT'],
  ['checkpoint', 1, 'settled', 'COMMITTED_RESULT_REQUIRES_RECONCILIATION'],
])
  test(
    boundary + ' deterministic recovery, two sweepers and repeated accounting (A1/A2/A4/A8/A9)',
    async (t) => {
      const f = await parked(t, boundary);
      try {
        const before = await f.snapshot();
        if (before.budget.activeLease) {
          await f.sweep(new Date(before.budget.activeLease.createdAt.getTime() + 2));
          assert.equal((await f.snapshot()).budget.version, before.budget.version);
        }
        const reports = await Promise.all([f.sweep(), f.sweep()]);
        assert.deepEqual(
          reports.flatMap((r) => r.errors),
          []
        );
        const after = await f.snapshot();
        assert.equal(after.task.providerLedgerRecovery, 'blocked', after.task.error);
        assert.ok(after.task.error.includes(reason), after.task.error);
        assert.deepEqual(after.rows, before.rows);
        assert.deepEqual(
          after.rows.map((r) => r.dispatchState),
          state ? [state] : []
        );
        assert.equal(after.budget.consumed.providerCalls, 1);
        assert.equal(after.budget.settlementReceipts.length, 1);
        assert.equal(
          after.budget.settlementReceipts[0].leaseId,
          before.budget.activeLease?.leaseId ?? before.budget.settlementReceipts[0].leaseId
        );
        assert.equal(
          after.budget.settlementReceipts[0].disposition,
          before.budget.activeLease ? 'conservative' : 'actual'
        );
        await f.sweep();
        assert.deepEqual((await f.snapshot()).budget, after.budget);
        assert.notEqual((await f.run()).status, 'completed');
        assert.equal(f.provider.count(), calls);
      } finally {
        await f.resumeOld();
      }
      assert.equal(f.provider.count(), calls);
      const late = await f.snapshot();
      assert.deepEqual(
        late.rows.map((row) => row.dispatchState),
        state ? [state] : []
      );
      assert.equal(late.budget.settlementReceipts.length, 1);
      assert.equal(late.task.status, 'failed');
    }
  );

for (const variant of [
  'missing',
  'conflict',
  'foreign',
  'coverage',
  'storage',
  'deadline',
  'cancel',
  'legacy',
])
  test('recovery safety ' + variant + ' (A5/A6/A7/A11/A12/A13/A15)', async (t) => {
    const f = await parked(t, 'C5');
    try {
      const before = await f.snapshot();
      if (variant === 'missing')
        await ExecutionBudgetModel.updateOne(f.scope, { $unset: { settlementReceipts: 1 } });
      if (variant === 'conflict')
        await ExecutionBudgetModel.updateOne(f.scope, {
          $set: { 'settlementReceipts.0.executionGeneration': 9 },
        });
      if (variant === 'coverage')
        await AgentSessionModel.collection.updateOne(
          { _id: before.session._id },
          { $unset: { attemptHistoryFromStart: 1 } }
        );
      if (variant === 'foreign') {
        await recoverPinnedExecution(
          {
            ...f.task,
            organizationId: new mongoose.Types.ObjectId().toString(),
            executionGeneration: 1,
          },
          new Date(),
          new Date(),
          async () => false
        );
        assert.deepEqual(await f.snapshot(), before);
      }
      if (variant === 'cancel')
        await TaskModel.updateOne({ _id: f.task.taskId }, { $set: { status: 'cancelled' } });
      const fault =
        variant === 'storage'
          ? t.mock.method(ProviderAttemptModel, 'listIndexes', async () => {
              throw Error('storage offline');
            })
          : null;
      const sweep = await f.sweep(
        variant === 'deadline' ? new Date(+before.task.deadlineAt + 1) : undefined
      );
      if (fault) {
        assert.equal(sweep.errors.length, 1);
        assert.equal((await f.snapshot()).task.providerLedgerRecovery, 'inspecting');
        fault.mock.restore();
        await f.sweep();
      }
      const after = await f.snapshot();
      if (variant === 'cancel') assert.equal(after.task.status, 'cancelled');
      else assert.equal(after.task.providerLedgerRecovery, 'blocked');
      if (variant === 'deadline') assert.match(after.task.error, /DEADLINE_EXPIRED/);
      if (variant === 'coverage') assert.match(after.task.error, /COVERAGE/);
      if (variant === 'conflict' || variant === 'missing')
        assert.match(after.task.error, /UNVERIFIED/);
      if (variant === 'legacy') {
        await TaskModel.updateOne({ _id: f.task.taskId }, { $set: { status: 'queued' } });
        assert.equal((await createWorkerRuntime().executeTask(f.task)).status, 'skipped');
      }
      assert.deepEqual(after.rows, before.rows);
      assert.equal(after.budget.consumed.providerCalls, 1);
      assert.equal(f.provider.count(), 1);
    } finally {
      await f.resumeOld();
    }
  });

test('claim before pinned session creation requires an operator', async (t) => {
  const f = await parked(t, 'session');
  try {
    await f.sweep();
    const end = await f.snapshot();
    assert.match(end.task.error, /COVERAGE/);
    assert.equal(end.session, null);
    assert.equal(end.budget, null);
    assert.equal(f.provider.count(), 0);
  } finally {
    await f.resumeOld();
  }
  assert.equal((await f.snapshot()).session, null);
});

test('covered first turn without reservation or intent resumes under a fresh claim', async (t) => {
  const f = await parked(t, 'first');
  try {
    await f.sweep();
    assert.equal((await f.snapshot()).task.status, 'queued');
    assert.equal((await f.run()).status, 'completed');
    assert.equal((await f.snapshot()).rows[0].executionGeneration, 2);
  } finally {
    await f.resumeOld();
  }
  assert.equal(f.provider.count(), 1);
});

test('A3/A10 live stale owner cannot settle successor lease, commit a result or activate a checkpoint', async (t) => {
  const f = await parked(t, 'next', { ordinal: 2, response: 'tool' });
  const replacement = createProviderLedgerProtocol(),
    gate = barrier();
  let next;
  try {
    const before = await f.snapshot();
    assert.equal(before.task.activeCheckpoint.lastCommittedStep, 1);
    await f.sweep();
    pauseBefore(t, replacement.ledger, 'beginAttempt', 1, gate);
    next = f.run(replacement);
    await Promise.race([
      gate.entered,
      next.then((r) => {
        throw Error('replacement missed barrier ' + JSON.stringify(r));
      }),
    ]);
    const live = await f.snapshot(),
      lease = { ...f.task, executionGeneration: 1, leaseId: live.budget.activeLease.leaseId };
    assert.equal((await budgetPort.settle({ ...lease, actual: { providerCalls: 1 } })).ok, false);
    assert.equal(await budgetPort.release(lease), false);
    const fence = { ...f.scope, generation: 1, workerId: before.task.executionOwner };
    assert.equal(
      await completeTaskExecution(fence, { output: 'stale', usage: {}, durationMs: 0 }),
      false
    );
    assert.equal(
      (
        await commitCheckpoint({
          ...f.task,
          workerId: fence.workerId,
          executionGeneration: 1,
          lastCommittedStep: 99,
          messageCursor: 99,
        })
      ).ok,
      false
    );
    assert.deepEqual((await f.snapshot()).budget, live.budget);
    await f.resumeOld();
    await sessionPort.markTerminal(f.task.sessionId, 'failed', { error: 'stale' }, 1);
    assert.equal((await f.snapshot()).session.status, 'active');
    gate.release();
    assert.equal((await next).status, 'completed');
    const end = await f.snapshot();
    assert.deepEqual(end.rows.map((r) => [r.logicalTurnId, r.executionGeneration]).sort(), [
      [f.task.sessionId + ':1', 1],
      [f.task.sessionId + ':2', 2],
    ]);
    assert.equal(end.task.activeCheckpoint.generation, 2);
    assert.equal(f.provider.count(), 2);
  } finally {
    gate.release();
    await f.resumeOld();
    await next;
  }
});

test('H verified retryable accounting preserves ordinal and ceiling across recovery', async (t) => {
  const f = await parked(t, 'next', { ordinal: 2, response: 'metered429' });
  try {
    await f.sweep();
    f.provider.responses.push('metered429', 'metered429');
    await f.run();
    const end = await f.snapshot();
    assert.deepEqual(
      end.rows.map((r) => [r.attemptOrdinal, r.executionGeneration]),
      [
        [1, 1],
        [2, 2],
        [3, 2],
      ]
    );
    assert.equal(end.budget.consumed.providerCalls, 3);
    assert.equal(f.provider.count(), 3);
  } finally {
    await f.resumeOld();
  }
});

test('A14 last slot survives conservative orphan recovery', async (t) => {
  const f = await parked(t, 'C1', {
    prepare: async (context) => {
      await ensureBudget({ ...context.scope, limits: {} });
      for (let i = 0; i < SETTLEMENT_RECEIPT_LIMIT - 1; i++) {
        const lease = { ...context.task, executionGeneration: 1, leaseId: 'released-' + i };
        assert.ok((await acquireBudgetLease({ ...lease, estimated: {} })).ok);
        assert.ok(await releaseBudgetLease(lease));
      }
    },
  });
  try {
    await f.sweep();
    await f.sweep();
    const end = await f.snapshot();
    assert.equal(end.budget.settlementReceipts.length, 512);
    assert.equal(end.budget.settlementReceipts[0].leaseId, 'released-0');
    assert.equal(end.budget.settlementReceipts.at(-1).disposition, 'conservative');
    assert.equal(f.provider.count(), 0);
  } finally {
    await f.resumeOld();
  }
});

test('A16 intent with an authoritative unused release stays historical', async (t) => {
  const f = await parked(t, 'C2');
  try {
    const before = await f.snapshot();
    assert.ok(
      await budgetPort.release({
        ...f.task,
        executionGeneration: 1,
        leaseId: before.budget.activeLease.leaseId,
      })
    );
    await f.sweep();
    const end = await f.snapshot();
    assert.match(end.task.error, /INTENT_RELEASED_UNUSED/);
    assert.deepEqual(end.rows, before.rows);
    assert.equal(end.budget.consumed.providerCalls, 0);
    assert.equal(f.provider.count(), 0);
  } finally {
    await f.resumeOld();
  }
});

test('a fresh draining owner retains its in-flight attempt even after reservation expiry', async (t) => {
  const f = await parked(t, 'C3');
  try {
    const before = await f.snapshot(),
      now = new Date(+before.budget.activeLease.expiresAt + 1);
    await WorkerHeartbeatModel.create({
      workerId: before.task.executionOwner,
      hostname: 'fixture',
      pid: process.pid,
      status: 'draining',
      lastHeartbeatAt: now,
    });
    await f.sweep(now);
    assert.deepEqual(await f.snapshot(), before);
    await f.sweep(new Date(+now + 2));
    assert.equal((await f.snapshot()).task.providerLedgerRecovery, 'blocked');
  } finally {
    await f.resumeOld();
  }
  assert.equal(f.provider.count(), 1);
});
