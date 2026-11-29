import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { barrier, recoveryFixture } from './fixtures/pinned-recovery.mjs';

const entry = fileURLToPath(new URL('./fixtures/provider-crash-child.mjs', import.meta.url));
function start(f, boundary) {
  const child = spawn(process.execPath, [entry], {
    shell: false,
    windowsHide: true,
    env: { ...process.env, MONGODB_DB_NAME: f.dbName },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const events = [];
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-3000);
  });
  const exit = once(child, 'exit').then(([code, signal]) => ({
    code,
    signal,
    at: new Date().toISOString(),
  }));
  function waitFor(event) {
    return new Promise((resolve, reject) => {
      const finish = (fn, value) => {
        clearTimeout(timer);
        child.off('message', onMessage);
        child.off('exit', onExit);
        child.off('error', onError);
        fn(value);
      };
      const onMessage = (msg) => {
        if (msg.event === event) finish(resolve, msg);
        if (msg.event === 'failure') finish(reject, Error(msg.message));
      };
      const onExit = () => finish(reject, Error('Child exited before ' + event + ': ' + stderr));
      const onError = (e) => finish(reject, e);
      const timer = setTimeout(() => finish(reject, Error('Missing child event ' + event)), 20000);
      child.on('message', onMessage);
      child.once('exit', onExit);
      child.once('error', onError);
      const seen = events.find((msg) => msg.event === event || msg.event === 'failure');
      if (seen) onMessage(seen);
      else if (child.exitCode !== null || child.signalCode !== null) onExit();
    });
  }
  child.on('message', (msg) => events.push(msg));
  child.send({ boundary, task: f.task, dbName: f.dbName });
  return {
    child,
    exit,
    events,
    waitFor,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) assert.ok(child.kill('SIGKILL'));
      return exit;
    },
  };
}

function describe(s) {
  return {
    task: String(s.task._id),
    organization: String(s.task.organizationId),
    generation: s.task.executionGeneration,
    owner: s.task.executionOwner ?? null,
    status: s.task.status,
    hold: s.task.providerLedgerRecovery ?? null,
    reason: s.task.error ?? null,
    pinned: String(s.task.providerLedgerSessionV1),
    session: String(s.session._id),
    sessionStatus: s.session.status,
    covered: s.session.attemptHistoryFromStart,
    step: s.session.currentStep,
    checkpoint: s.task.activeCheckpoint ?? null,
    checkpointRows: s.checkpoints.length,
    rows: s.rows.map((r) => ({
      id: r.attemptId,
      generation: r.executionGeneration,
      turn: r.logicalTurnId,
      ordinal: r.attemptOrdinal,
      lease: r.budgetReservationId,
      state: r.dispatchState,
      outcome: r.outcome ?? null,
    })),
    active: s.budget.activeLease ?? null,
    version: s.budget.version,
    consumed: s.budget.consumed,
    receipts: s.budget.settlementReceipts ?? [],
  };
}

for (const [boundary, calls, state, disposition] of [
  ['C3', 1, 'dispatched', 'conservative'],
  ['C1', 0, null, 'conservative'],
  ['C2', 0, 'intent', 'conservative'],
  ['C4', 1, 'dispatched', 'conservative'],
  ['C5', 1, 'dispatched', 'actual'],
  ['success', 1, 'settled', 'actual'],
])
  test(boundary + ' native process death and replacement', { timeout: 60000 }, async (t) => {
    const remote = barrier();
    let received;
    const f = await recoveryFixture(
      t,
      boundary === 'C3'
        ? async () => {
            received = {
              event: 'remote-post-body-received',
              at: new Date().toISOString(),
              pid: process.pid,
            };
            await remote.pause();
          }
        : undefined
    );
    const worker = start(f, boundary);
    let replacement;
    try {
      const ready = await worker.waitFor('ready');
      assert.equal(ready.pid, worker.child.pid);
      assert.equal(ready.dbName, f.dbName);
      let observed;
      if (boundary === 'C3') {
        let timer;
        try {
          await Promise.race([
            remote.entered,
            worker.exit.then(() => {
              throw Error('Worker exited before remote POST');
            }),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(Error('Remote POST not observed')), 20000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        observed = received;
        assert.notEqual(received.pid, ready.pid);
      } else observed = await worker.waitFor('boundary');
      const live = await f.snapshot();
      assert.equal(live.task.executionOwner, ready.workerId);
      assert.equal(live.task.status, 'running');
      assert.equal(String(live.task.providerLedgerSessionV1), String(live.session._id));
      assert.equal(live.session.attemptHistoryFromStart, true);
      assert.equal(f.provider.count(), calls);
      const death = await worker.stop();
      assert.throws(() => process.kill(ready.pid, 0), { code: 'ESRCH' });
      const before = await f.snapshot();
      assert.deepEqual(before, live);
      assert.deepEqual(
        before.rows.map((r) => r.dispatchState),
        state ? [state] : []
      );
      assert.equal(before.task.activeCheckpoint ?? null, null);
      assert.equal(before.checkpoints.length, 0);
      const lease =
        before.budget.activeLease?.leaseId ?? before.budget.settlementReceipts[0].leaseId;
      if (state) {
        assert.equal(before.rows[0].attemptOrdinal, 1);
        assert.equal(before.rows[0].executionGeneration, 1);
        assert.equal(before.rows[0].budgetReservationId, lease);
        assert.equal(before.rows[0].outcome ?? null, state === 'settled' ? 'success' : null);
      }
      if (disposition === 'conservative') {
        assert.equal(before.budget.activeLease.executionGeneration, 1);
        assert.equal(before.budget.settlementReceipts?.length ?? 0, 0);
      } else assert.equal(before.budget.settlementReceipts.length, 1);
      const clock = new Date(
        Math.max(Date.now() + 20, Number(before.budget.activeLease?.expiresAt ?? 0) + 1)
      );
      const reports = await Promise.all([f.sweep(clock), f.sweep(clock)]);
      assert.deepEqual(
        reports.flatMap((r) => r.errors),
        []
      );
      const after = await f.snapshot();
      assert.equal(after.task.providerLedgerRecovery, 'blocked');
      assert.equal(after.task.status, 'failed');
      assert.equal(String(after.task.providerLedgerSessionV1), f.task.sessionId);
      assert.equal(after.budget.activeLease, null);
      assert.equal(after.budget.consumed.providerCalls, 1);
      assert.equal(after.budget.settlementReceipts.length, 1);
      const receipt = after.budget.settlementReceipts[0];
      assert.deepEqual(
        [receipt.leaseId, receipt.executionGeneration, receipt.sessionId, receipt.disposition],
        [lease, 1, f.task.sessionId, disposition]
      );
      assert.equal(
        after.budget.version,
        before.budget.version + (disposition === 'conservative' ? 1 : 0)
      );
      assert.deepEqual(after.rows, before.rows);
      assert.deepEqual(after.checkpoints, before.checkpoints);
      remote.release();
      replacement = start(f, 'replacement');
      const next = await replacement.waitFor('ready');
      assert.notEqual(next.workerId, ready.workerId);
      const result = await replacement.waitFor('result');
      assert.equal(result.status, 'skipped');
      const restartExit = await replacement.exit;
      assert.equal(restartExit.code, 0);
      await f.sweep(clock);
      assert.deepEqual(await f.snapshot(), after);
      assert.equal(f.provider.count(), calls);
      t.diagnostic(
        'B2C_CRASH_EVIDENCE ' +
          JSON.stringify({
            platform: process.platform,
            boundary,
            ready,
            observed,
            death,
            parent: process.pid,
            recoveryModule: import.meta.resolve('../../api/dist/services/recovery.service.js'),
            clock,
            before: describe(before),
            after: describe(after),
            replacement: next,
            result,
            restartExit,
            posts: f.provider.count(),
          })
      );
    } finally {
      remote.release();
      await worker.stop();
      if (replacement) await replacement.stop();
    }
  });
