import {waitForBoundary,waitForTaskBarrier} from './fixtures/wait-for-boundary.mjs';
import {trackAttemptTimers} from './fixtures/http-attempt-timers.mjs';
import { PassiveProviderRecorder } from '@ai-coworker/agent-runtime';
import { EmployeeModel, snapshotEmployeeVersion } from '@ai-coworker/database';
import { ledgerProviderFixture } from '../dist/__integration__/fixtures/ledger-provider.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { fallbackFixture } from './fixtures/fallback-execution.mjs';
import { getQueueCounts } from '../../api/dist/lib/queue.js';
import { barrier } from './fixtures/pinned-recovery.mjs';
import { createWorkerRuntime, getWorkerRegistry } from '../dist/runtime/host.js';
import {
  createEnforcingProviderProtocol,
  createFallbackProviderProtocol,
} from '../dist/runtime/attempt-ledger.js';
import { budgetPort } from '../dist/runtime/budget-port.js';
import { admissionMetrics } from '../dist/observability/provider-admission.js';
import { startObservabilityServer } from '../dist/observability/server.js';
import {
  RuntimeCheckpointModel,
  AgentSessionModel,
  TaskModel,
  LLMProviderConfigModel as Config,
  ProviderAttemptModel,
  ExecutionBudgetModel,
  ModelProfileModel,
  encryptApiKey,
  ToolExecutionReceiptModel,
} from '@ai-coworker/database';

async function harness(t, bounds = {}, sink) {
  const f = await fallbackFixture(t, undefined, async () => {}),
    template = await TaskModel.findById(f.scope.taskId).lean();
  for (const config of await Config.find({ organizationId: f.scope.organizationId }))
    await Config.updateOne({ _id: config._id }, { $set: { configRevision: randomUUID() } });
  let now = 0;
  const events = [],
    signals = new Map();
  const protocol = createEnforcingProviderProtocol({
    clock: () => now,
    bounds,
    sink: (event) => {
      events.push(event);
      signals.get(event)?.resolve();
      return sink?.(event);
    },
  });
  const worker = createWorkerRuntime(protocol);
  const stats = { reserve: 0, intent: 0, dispatch: 0, fetch: 0 };
  for (const [obj, key, field] of [
    [budgetPort, 'reserve', 'reserve'],
    [protocol.ledger, 'beginAttempt', 'intent'],
    [protocol.ledger, 'markDispatched', 'dispatch'],
    [globalThis, 'fetch', 'fetch'],
  ]) {
    const original = obj[key].bind(obj);
    t.mock.method(obj, key, (...args) => {
      stats[field]++;
      return original(...args);
    });
  }
  async function fresh() {
    const sid = new mongoose.Types.ObjectId().toString();
    const task = await TaskModel.create({
      ...template,
      _id: new mongoose.Types.ObjectId(),
      providerLedgerSessionV1: template.providerLedgerSessionV1.replace(f.scope.sessionId, sid),
    });
    return { taskId: task.id, organizationId: f.scope.organizationId };
  }
  const posts = () => [f.provider.count(), ...f.endpoints.map((ep) => ep.requests.length)];
  async function state(scope) {
    const rows = await ProviderAttemptModel.find(scope).sort({ attemptOrdinal: 1 }).lean();
    const budget = await ExecutionBudgetModel.findOne(scope).lean();
    const task = await TaskModel.findById(scope.taskId).lean();
    const checkpoint = await RuntimeCheckpointModel.findOne(scope).lean();
    const ref = task.activeCheckpoint;
    if (ref) assert.equal(String(ref.checkpointId), String(checkpoint?._id));
    const sessionId = task.providerLedgerSessionV1.split(':')[1];
    const session = await AgentSessionModel.findById(sessionId).lean();
    if (session) {
      assert.equal(String(session.taskId), scope.taskId);
      assert.equal(String(session.organizationId), scope.organizationId);
    }
    for (const row of rows) {
      assert.equal(String(row.sessionId), sessionId);
      assert.equal(String(row.taskId), scope.taskId);
      assert.equal(String(row.organizationId), scope.organizationId);
    }
    return {
      linkage: {
        localOwner: task.executionOwner === getWorkerRegistry().workerId,
        ownerPresent: Boolean(task.executionOwner),
        budgetGeneration: budget?.executionGeneration,
        session: session && [session.employeeVersion, session.status, session.currentStep],
        rows: rows.map(r => [r.executionGeneration, r.logicalTurnId.replace(sessionId, '$session')]),
        receipts: budget?.settlementReceipts?.map(r => [String(r.sessionId) === sessionId, r.executionGeneration]) ?? [],
      },
      checkpointState: checkpoint && {
        generation: checkpoint.executionGeneration,
        version: checkpoint.version,
        budgetVersion: checkpoint.budgetVersion,
        step: checkpoint.lastCommittedStep,
        cursor: checkpoint.messageCursor,
        status: checkpoint.status,
        receipt: checkpoint.lastReceiptId,
        approval: checkpoint.pendingApprovalId,
        taskRef: ref && [ref.generation, ref.version, ref.lastCommittedStep],
      },
      status: task.status,
      error: task.error,
      result: task.result && (({ durationMs, ...value }) => value)(task.result),
      checkpoint: task.activeCheckpoint?.lastCommittedStep,
      generation: task.executionGeneration,
      recovery: task.providerLedgerRecovery,
      rows: rows.map((r) => [
        r.providerType,
        r.modelId,
        r.attemptOrdinal,
        r.dispatchState,
        r.outcome,
        r.usage,
      ]),
      consumed: budget?.consumed,
      lease: !!budget?.activeLease,
      uncertain: budget?.uncertain,
      receipts:
        budget?.settlementReceipts?.map((r) => [
          rows.findIndex((row) => row.budgetReservationId === r.leaseId),
          r.disposition,
          r.charged,
        ]) ?? [],
    };
  }
  async function run(reply, manager = worker) {
    if (reply) f.provider.responses.push(reply);
    const scope = await fresh();
    await manager.executeTask(scope);
    return state(scope);
  }
  async function warm() {
    for (let i = 0; i < 3; i++) assert.equal((await run('unavailable')).status, 'failed');
    assert.equal(events.filter((e) => e === 'service_failure').length, 3);
  }
  async function rejected(cause) {
    const before = { ...stats },
      counts = posts();
    const queue = await getQueueCounts(),
      s = await run();
    assert.deepEqual(await getQueueCounts(), queue);
    assert.equal(s.error, 'PROVIDER_ADMISSION_OPEN');
    assert.equal(s.status, 'failed');
    assert.deepEqual(s.rows, []);
    assert.deepEqual(s.receipts, []);
    assert.equal(s.lease, false);
    assert.equal(s.checkpoint, undefined);
    assert.equal(s.recovery, undefined);
    assert.deepEqual(stats, before);
    assert.deepEqual(posts(), counts);
    assert.equal(events.at(-1), cause);
    console.log(
      'ADMISSION_REJECT',
      JSON.stringify({ cause, before, after: stats, counts, state: s })
    );
  }
  return {
    f,
    protocol,
    worker,
    events,
    stats,
    run,
    state,
    posts,
    fresh,
    warm,
    rejected,
    clock: (v) => {
      now = v;
    },
    waitFor: (event) => {
      const s = Promise.withResolvers();
      signals.set(event, s);
      return s.promise;
    },
  };
}

for (const first of ['success', 'failure']) {
  test('H01 real concurrent completion order, first ' + first, async (t) => {
    const h = await harness(t);
    for (let i = 0; i < 2; i++) await h.run('unavailable');
    const native = globalThis.fetch;
    const gates = [barrier(), barrier()];
    let entered = 0;
    t.mock.method(globalThis, 'fetch', async (...args) => {
      const gate = gates[entered++];
      const response = await native(...args);
      if (gate) await gate.pause();
      return response;
    });
    const calls = [];
    try {
      calls.push(h.run('success'));
      await waitForTaskBarrier(gates[0], calls[0], 'first HTTP response');
      calls.push(h.run('unavailable'));
      await waitForTaskBarrier(gates[1], calls[1], 'second HTTP response');
      const order = first === 'success' ? [0, 1] : [1, 0];
      for (const i of order) {
        gates[i].release();
        assert.equal((await calls[i]).status, i === 0 ? 'completed' : 'failed');
      }
      if (first === 'failure') {
        assert.equal(h.events.at(-1), 'discarded');
        await h.rejected('OPEN_COOLDOWN');
      } else {
        assert.equal((await h.run('unavailable')).status, 'failed');
        assert.equal((await h.run()).status, 'completed');
        assert.equal(h.events.at(-1), 'success');
      }
    } finally {
      for (const gate of gates) gate.release();
      await Promise.allSettled(calls);
    }
  });
}

for (const phase of ['A', 'B', 'C', 'fetch-entry'])
  test('H30 ' + phase + ' single trial in the compiled worker', { timeout: 45000 }, async (t) => {
    const h = await harness(t);
    await h.warm();
    await h.rejected('OPEN_COOLDOWN');
    h.clock(30000);
    const gate = barrier(),
      scope = await h.fresh(),
      baseline = { ...h.stats },
      before = h.posts();
    const timers=trackAttemptTimers();
    t.after(()=>timers.close());
    let pause = true;
    if (phase === 'A') {
      const reserve = budgetPort.reserve.bind(budgetPort);
      t.mock.method(budgetPort, 'reserve', async (input) => {
        if (input.taskId === scope.taskId) await gate.pause();
        return reserve(input);
      });
    } else if (phase === 'B') {
      const resolve = h.protocol.fallback.resolve;
      h.protocol.fallback.resolve = async (...args) => {
        const adapter = await resolve(...args);
        return {
          ...adapter,
          invoke: async (request) => {
            if (pause) {
              pause = false;
              await gate.pause();
              assert.equal(request.signal.aborted, true);
            }
            return adapter.invoke(request);
          },
        };
      };
    } else {
      const native = globalThis.fetch;
      t.mock.method(globalThis, 'fetch', (...args) => {
        const promise = native(...args);
        if (!pause) return promise;
        pause = false;
        if (phase === 'fetch-entry') h.clock(60000);
        return promise.then((response) => {
          const read = response.json.bind(response);
          response.json = async () => {
            const parsed = await read();
            await gate.pause();
            return parsed;
          };
          return response;
        });
      });
    }
    const run = h.worker.executeTask(scope);
    await waitForTaskBarrier(gate,run,t.name);
    try {
      h.clock(95000);
      const terminal = h.waitFor(phase === 'B' ? 'trial_abandoned' : 'trial_finalized');
      if (phase === 'B' || phase === 'C') {
        assert.equal(h.worker.cancel(scope.taskId), true);
        assert.notEqual((await run).status, 'completed');
      }
      await h.rejected('TRIAL_OCCUPIED');
      assert.equal(h.stats.fetch - baseline.fetch, phase === 'A' || phase === 'B' ? 0 : 1);
      assert.equal(h.posts()[0] - before[0], phase === 'A' || phase === 'B' ? 0 : 1);
      assert.ok(!h.events.includes('trial_finalized') && !h.events.includes('trial_abandoned'));
      gate.release();
      await run;
      await waitForBoundary(terminal,'H30 original retirement');
      const deadlines=await timers.snapshot();
      assert.deepEqual(deadlines,{allocated:1,referenced:0});
      console.log('H30_TIMERS',phase,JSON.stringify(deadlines));
      assert.equal(h.stats.fetch - baseline.fetch, phase === 'B' ? 0 : 1);
      assert.equal(h.posts()[0] - before[0], phase === 'B' ? 0 : 1);
      assert.equal(h.events.includes('trial_started'), phase !== 'B');
      assert.equal(h.events.includes('success'), false);
      const s = await h.state(scope);
      console.log(
        'H30_DURABLE',
        JSON.stringify({
          phase,
          scope,
          task: await TaskModel.findById(scope.taskId).lean(),
          budget: await ExecutionBudgetModel.findOne(scope).lean(),
          rows: await ProviderAttemptModel.find(scope).lean(),
          endpointCounts: h.posts(),
          baseline,
          nativeFetch: h.stats.fetch,
        })
      );
      console.log(
        'H30_RESULT',
        JSON.stringify({ phase, stats: h.stats, posts: h.posts(), events: h.events, state: s })
      );
      assert.equal((await h.run()).status, 'completed');
      assert.equal(h.events.at(-1), 'success');
    } finally {
      gate.release();
    }
  });

test('metered predecessor is preserved when immediate candidate is OPEN', async (t) => {
  const h = await harness(t);
  for (let i = 0; i < 3; i++) {
    await Config.updateOne(
      { organizationId: h.f.scope.organizationId, providerType: 'deepseek' },
      { $set: { configRevision: randomUUID() } }
    );
    h.f.endpoints[0].responses.push(503);
    await h.run('metered429');
  }
  const before = { ...h.stats },
    posts = h.posts(),
    s = await h.run('metered429');
  assert.equal(s.error, 'PROVIDER_ADMISSION_OPEN');
  assert.equal(s.rows.length, 1);
  assert.equal(s.rows[0][4], 'retryable_failure');
  assert.equal(s.receipts.length, 1);
  assert.deepEqual(s.receipts[0].slice(0, 2), [0, 'actual']);
  for (const key of Object.keys(before)) assert.equal(h.stats[key] - before[key], 1);
  assert.deepEqual(h.posts(), [posts[0] + 1, posts[1], 0]);
});

for (const fault of ['reserve', 'beginAttempt', 'markDispatched', 'fetch'])
  test('unused trial retired after ' + fault, async (t) => {
    const h = await harness(t);
    await h.warm();
    h.clock(30000);
    const before = h.posts();
    const obj =
      fault === 'reserve' ? budgetPort : fault === 'fetch' ? globalThis : h.protocol.ledger;
    t.mock.method(
      obj,
      fault,
      () => {
        throw Error('local fault');
      },
      { times: 1 }
    );
    const s = await h.run();
    assert.equal(s.status, 'failed');
    assert.deepEqual(h.posts(), before);
    assert.equal(h.events.includes('trial_started'), false);
    assert.equal(h.events.at(-1), 'trial_abandoned');
    assert.equal((await h.run()).status, 'completed');
    assert.equal(h.events.at(-1), 'success');
    console.log('UNUSED', fault, JSON.stringify(s));
  });

for (const [reply, event] of [
  ['success', 'success'],
  ['forbidden', 'configuration'],
  ['unavailable', 'service_failure'],
]) {
  test('current trial outcome ' + reply, async (t) => {
    const h = await harness(t);
    await h.warm();
    h.clock(30000);
    await h.run(reply);
    assert.deepEqual(h.events.slice(-4), [
      'trial_granted',
      'trial_started',
      'trial_finalized',
      event,
    ]);
    if (reply === 'success') {
      await h.run();
      assert.deepEqual(h.events.slice(-2), ['allowed', 'success']);
    } else await h.rejected('OPEN_COOLDOWN');
  });
}

test('worker scrape and throwing sink preserve execution and rejection', async (t) => {
  const record = admissionMetrics(),
    h = await harness(t, {}, (e) => {
      record(e);
      throw Error('broken sink');
    });
  await h.warm();
  await h.rejected('OPEN_COOLDOWN');
  const server = await startObservabilityServer(async () => ({ ready: true }));
  try {
    const text = await (await fetch('http://127.0.0.1:' + server.port + '/metrics')).text();
    const lines = text
      .split('\n')
      .filter((s) => s.startsWith('ai_coworker_provider_admission_events_total{'));
    assert.ok(lines.some((s) => s.includes('event="OPEN_COOLDOWN"')));
    for (const line of lines)
      assert.match(
        line,
        /^ai_coworker_provider_admission_events_total\{event="(?:OPEN_COOLDOWN|allowed|service_failure)"\} \d+$/
      );
    console.log('WORKER_SCRAPE', JSON.stringify(lines));
  } finally {
    await server.close();
  }
});

for (const reply of ['success', 'metered429', 'unavailable', 'unknown429', 'storage', 'transport'])
  test('permitted differential ' + reply, async (t) => {
    const h = await harness(t),
      disabled = createWorkerRuntime(createFallbackProviderProtocol());
    if (reply === 'storage')
      t.mock.method(ModelProfileModel, 'findOne', () => {
        throw Object.assign(Error('local'), { status: 503 });
      });
    if (reply === 'transport')
      await Config.updateOne(
        { organizationId: h.f.scope.organizationId, providerType: 'deepseek' },
        { $set: { baseUrl: 'http://127.0.0.1:1' } }
      );
    async function execute(worker) {
      const before = h.posts(),
        queue = await getQueueCounts(),
        reservations = h.stats.reserve,
        calls = h.stats.fetch;
      const state = await h.run(
        ['storage', 'transport'].includes(reply) ? undefined : reply,
        worker
      );
      assert.deepEqual(await getQueueCounts(), queue);
      return {
        state,
        reservations: h.stats.reserve - reservations,
        posts: h.posts().map((n, i) => n - before[i]),
        fetch: h.stats.fetch - calls,
      };
    }
    const a = await execute(disabled),
      b = await execute(h.worker);
    assert.deepEqual(a, b);
    console.log('DIFFERENTIAL', reply, JSON.stringify(b));
    if (reply === 'storage') assert.deepEqual(h.events, []);
    if (reply === 'unavailable' || reply === 'unknown429') assert.deepEqual(b.posts, [1, 0, 0]);
  });

for (const variant of ['cancel', 'deadline', 'shutdown'])
  test('control differential ' + variant, async (t) => {
    const h = await harness(t);
    const original = globalThis.fetch;
    let body;
    t.mock.method(globalThis, 'fetch', async (...args) => {
      const res = await original(...args);
      const json = res.json.bind(res);
      res.json = async () => {
        const value = await json();
        await body.pause();
        return value;
      };
      return res;
    });
    async function execute(mgr) {
      const before = h.posts(),
        calls = h.stats.fetch,
        reservations = h.stats.reserve,
        queue = await getQueueCounts();
      body = barrier();
      const scope = await h.fresh();
      if (variant === 'deadline')
        await TaskModel.updateOne(
          { _id: scope.taskId },
          { $set: { deadlineAt: new Date(Date.now() + 1800) } }
        );
      const run = mgr.executeTask(scope);
      try {
        await waitForTaskBarrier(body,run,variant+' differential response body');
      } catch (error) {
        const state=await h.state(scope);
        throw new Error(error.message+'; persisted '+JSON.stringify(state),{cause:error});
      }
      try {
        if (variant === 'cancel') assert.equal(mgr.cancel(scope.taskId), true);
        if (variant === 'shutdown') await mgr.shutdown();
        await run;
        assert.deepEqual(await getQueueCounts(), queue);
        return {
          state: await h.state(scope),
          posts: h.posts().map((n, i) => n - before[i]),
          fetch: h.stats.fetch - calls,
          reservations: h.stats.reserve - reservations,
        };
      } finally {
        body.release();
      }
    }
    const base = await execute(createWorkerRuntime(createFallbackProviderProtocol()));
    const observed = await execute(h.worker);
    assert.deepEqual(base, observed);
    assert.ok(!h.events.includes('success'));
    console.log('DIFFERENTIAL', variant, JSON.stringify(observed));
  });

test('revision rotation while primary trial owns actual response', async (t) => {
  const h = await harness(t);
  await h.warm();
  h.clock(30000);
  const gate = barrier(),
    native = globalThis.fetch;
  t.mock.method(
    globalThis,
    'fetch',
    async (...args) => {
      const res = await native(...args);
      const json = res.json.bind(res);
      res.json = async () => {
        const v = await json();
        await gate.pause();
        return v;
      };
      return res;
    },
    { times: 1 }
  );
  const old = h.run();
  await waitForTaskBarrier(gate,old,t.name);
  try {
    await Config.updateOne(
      { organizationId: h.f.scope.organizationId, providerType: 'deepseek' },
      {
        $set: {
          configRevision: randomUUID(),
          apiKeyEncrypted: encryptApiKey(randomUUID()),
          baseUrl: 'http://127.0.0.1:1',
        },
      }
    );
    const current = await h.run();
    assert.equal(current.status, 'failed');
    assert.equal(h.events.at(-2), 'allowed');
  } finally {
    gate.release();
  }
  assert.equal((await old).status, 'completed');
  assert.deepEqual(h.events.slice(-2), ['trial_finalized', 'success']);
});

for (const type of ['missing', 'invalid', 'clock'])
  test('advisory bypass ' + type, async (t) => {
    const h = await harness(t);
    const filter = { organizationId: h.f.scope.organizationId, providerType: 'deepseek' };
    if (type === 'clock') h.clock(NaN);
    else if (type === 'missing') await Config.updateOne(filter, { $unset: { configRevision: 1 } });
    else
      await Config.collection.updateOne(
        { ...filter, organizationId: new mongoose.Types.ObjectId(filter.organizationId) },
        { $set: { configRevision: null } }
      );
    assert.equal((await h.run()).status, 'completed');
    assert.deepEqual(h.events, ['bypass']);
  });

test('unrelated capacity bypass while original trial stays occupied', async (t) => {
  const h = await harness(t, { maxTickets: 1 });
  await h.warm();
  h.clock(30000);
  const gate = barrier(),
    reserve = budgetPort.reserve.bind(budgetPort);
  t.mock.method(
    budgetPort,
    'reserve',
    async (...args) => {
      await gate.pause();
      return reserve(...args);
    },
    { times: 1 }
  );
  const original = h.run();
  await waitForTaskBarrier(gate,original,t.name);
  try {
    await h.rejected('TRIAL_OCCUPIED');
    await Config.updateOne(
      { organizationId: h.f.scope.organizationId, providerType: 'deepseek' },
      { $set: { configRevision: randomUUID() } }
    );
    assert.equal((await h.run()).status, 'completed');
    assert.equal(h.events.at(-1), 'bypass');
  } finally {
    gate.release();
  }
  assert.equal((await original).status, 'completed');
});

test('fresh enforcing instance, disabled v2, legacy and v1 ignore prior OPEN', async (t) => {
  const h = await harness(t);
  await h.warm();
  await h.rejected('OPEN_COOLDOWN');
  const before = h.events.length;
  for (const pin of [false, true])
    assert.equal((await h.worker.executeTask(await h.f.provider.task(pin))).status, 'completed');
  assert.equal(
    (await h.run(undefined, createWorkerRuntime(createFallbackProviderProtocol()))).status,
    'completed'
  );
  assert.equal(
    (await h.run(undefined, createWorkerRuntime(createEnforcingProviderProtocol()))).status,
    'completed'
  );
  assert.equal(h.events.length, before);
  assert.equal(createWorkerRuntime().deps.providerLedger, undefined);
});

for (const variant of ['reserve-refusal', 'cancel', 'deadline'])
  test('admitted pre-send unwind ' + variant, async (t) => {
    const h = await harness(t);
    await h.warm();
    h.clock(30000);
    const scope = await h.fresh(),
      gate = barrier(),
      before = h.posts();
    if (variant === 'reserve-refusal')
      t.mock.method(
        budgetPort,
        'reserve',
        async () => ({ ok: false, code: 'BUDGET_NOT_CURRENT_GENERATION' }),
        { times: 1 }
      );
    else {
      const begin = h.protocol.ledger.beginAttempt.bind(h.protocol.ledger);
      h.protocol.ledger.beginAttempt = async (input) => {
        const result = await begin(input);
        await gate.pause();
        return result;
      };
      if (variant === 'deadline')
        await TaskModel.updateOne(
          { _id: scope.taskId },
          { $set: { deadlineAt: new Date(Date.now() + 1800) } }
        );
    }
    const run = h.worker.executeTask(scope);
    if (variant !== 'reserve-refusal') {
      await waitForTaskBarrier(gate,run,t.name);
      if (variant === 'cancel') h.worker.cancel(scope.taskId);
      else await new Promise((r) => setTimeout(r, 1900));
      gate.release();
    }
    await run;
    assert.deepEqual(h.posts(), before);
    assert.equal(h.events.at(-1), 'trial_abandoned');
    assert.equal((await h.run()).status, 'completed');
  });

test('prior passive observations cannot seed fresh enforcing state', async (t) => {
  const h = await harness(t),
    observed = [];
  const recorder = new PassiveProviderRecorder({
    observed: (_, kind) => observed.push(kind),
    discarded: () => {},
  });
  const passive = createWorkerRuntime(createFallbackProviderProtocol(recorder));
  for (let i = 0; i < 3; i++) await h.run('unavailable', passive);
  assert.deepEqual(observed, ['service_failure', 'service_failure', 'service_failure']);
  assert.equal((await h.run()).status, 'completed');
  assert.deepEqual(h.events, ['allowed', 'success']);
});

test('one grant survives OPEN after durable reservation', async (t) => {
  const h = await harness(t),
    scope = await h.fresh(),
    gate = barrier();
  const begin = h.protocol.ledger.beginAttempt;
  h.protocol.ledger.beginAttempt = async (input) => {
    if (input.taskId === scope.taskId) await gate.pause();
    return begin(input);
  };
  const run = h.worker.executeTask(scope);
  await waitForTaskBarrier(gate,run,t.name);
  try {
    await h.warm();
    await h.rejected('OPEN_COOLDOWN');
  } finally {
    gate.release();
  }
  assert.equal((await run).status, 'completed');
  assert.equal((await h.state(scope)).rows.length, 1);
  assert.deepEqual(h.posts(), [4, 0, 0]);
});

for (const boundary of ['beginAttempt', 'markDispatched', 'HTTP']) {
  test('H23 permitted attempt survives later OPEN at ' + boundary, async (t) => {
    const h = await harness(t), scope = await h.fresh(), gate = barrier();
    let hold = true;
    if (boundary === 'HTTP') {
      const native = globalThis.fetch;
      t.mock.method(globalThis, 'fetch', async (...args) => {
        const response = await native(...args);
        if (hold) {
          hold = false;
          await gate.pause();
        }
        return response;
      });
    } else {
      const original = h.protocol.ledger[boundary];
      h.protocol.ledger[boundary] = async input => {
        const result = await original(input);
        if ((input.taskId ?? input.scope?.taskId) === scope.taskId) await gate.pause();
        return result;
      };
    }
    const run = h.worker.executeTask(scope);
    try {
      await waitForTaskBarrier(gate, run, boundary);
      const held = await h.state(scope);
      assert.equal(held.lease, true);
      assert.equal(held.rows[0][3], boundary === 'beginAttempt' ? 'intent' : 'dispatched');
      assert.equal(h.posts()[0], Number(boundary === 'HTTP'));
      await h.warm();
      await h.rejected('OPEN_COOLDOWN');
    } finally {
      gate.release();
      await waitForBoundary(run, 'original attempt completion');
    }
    const state = await h.state(scope);
    assert.equal(state.status, 'completed');
    assert.equal(state.rows.length, 1);
    assert.deepEqual(state.receipts[0].slice(0, 2), [0, 'actual']);
    assert.deepEqual(h.posts(), [4, 0, 0]);
  });
}

for (const guard of ['history', 'tool', 'cancellation', 'deadline', 'ownership'])
  test('OPEN preserves prior guard ' + guard, async (t) => {
    const h = await harness(t);
    await h.warm();
    const scope = await h.fresh(),
      before = { ...h.stats },
      posts = h.posts(),
      count = h.events.length;
    if (guard === 'history') {
      const read = h.protocol.fallback.read;
      h.protocol.fallback.read = async (...args) => ({
        ...(await read(...args)),
        historyComplete: false,
      });
    } else if (guard === 'tool') {
      const task = await TaskModel.findById(scope.taskId).lean();
      await ToolExecutionReceiptModel.create({
        ...scope,
        sessionId: task.providerLedgerSessionV1.split(':')[1],
        executionGeneration: 1,
        employeeId: h.f.employee._id,
        toolName: 'write',
        toolVersion: '1',
        argumentsHash: 'test',
        idempotencyKey: scope.taskId,
        status: 'running',
      });
    } else {
      if (guard === 'deadline')
        await TaskModel.updateOne(
          { _id: scope.taskId },
          { $set: { deadlineAt: new Date(Date.now() + 1800) } }
        );
      const resolve = h.protocol.fallback.resolve;
      h.protocol.fallback.resolve = async (...args) => {
        const adapter = await resolve(...args);
        if (guard === 'cancellation') h.worker.cancel(scope.taskId);
        if (guard === 'deadline') await new Promise((r) => setTimeout(r, 1900));
        if (guard === 'ownership')
          t.mock.method(h.worker.deps.fence, 'assertOwned', async () => false);
        return adapter;
      };
    }
    assert.notEqual((await h.worker.executeTask(scope)).status, 'completed');
    const state = await h.state(scope);
    assert.notEqual(state.error, 'PROVIDER_ADMISSION_OPEN');
    assert.equal(h.events.length, count);
    assert.deepEqual(h.stats, before);
    assert.deepEqual(h.posts(), posts);
    console.log('PRECEDENCE', guard, JSON.stringify(state));
  });

test('OPEN terminal task remains terminal through API recovery sweep', async (t) => {
  const h = await harness(t);
  await h.warm();
  const scope = await h.fresh(),
    queue = await getQueueCounts();
  await h.worker.executeTask(scope);
  const prior = await h.state(scope);
  assert.equal(prior.error, 'PROVIDER_ADMISSION_OPEN');
  await h.f.sweep();
  assert.deepEqual(await h.state(scope), prior);
  assert.deepEqual(await getQueueCounts(), queue);
});

async function pin(scope, patch) {
  const task = await TaskModel.findById(scope.taskId).lean();
  const employee = await EmployeeModel.findByIdAndUpdate(
    task.assignedEmployeeId,
    { $set: patch, $inc: { version: 1 } },
    { new: true }
  ).orFail();
  const snap = await snapshotEmployeeVersion({ employee, changeType: 'update' });
  const marker = [
    'v2',
    new mongoose.Types.ObjectId(),
    employee.id,
    snap.version,
    snap.fingerprint,
  ].join(':');
  const pinned = await TaskModel.create({
    ...task,
    _id: new mongoose.Types.ObjectId(),
    providerLedgerSessionV1: marker,
  });
  return { taskId: pinned.id, organizationId: scope.organizationId };
}

test('OPEN is isolated across exact models on the same configuration', async (t) => {
  const h = await harness(t);
  async function run(modelId) {
    const scope = await pin(await h.fresh(), {
      providerType: 'openai',
      modelName: modelId,
      providerFallback: { enabled: true, candidates: [] },
    });
    await h.worker.executeTask(scope);
    return h.state(scope);
  }
  for (let i = 0; i < 3; i++) {
    h.f.endpoints[1].responses.push(503);
    const state = await run('gpt-4o');
    assert.equal(state.rows[0]?.[1], 'gpt-4o');
    assert.equal(h.events.at(-1), 'service_failure');
  }
  assert.equal((await run('gpt-4o')).error, 'PROVIDER_ADMISSION_OPEN');
  assert.equal((await run('gpt-4o-mini')).status, 'completed');
  assert.equal((await run('gpt-4o')).error, 'PROVIDER_ADMISSION_OPEN');
});

test('OPEN is isolated across configurations with the same revision', async (t) => {
  const h = await harness(t);
  await h.warm();
  const original = await Config.findOne({
    organizationId: h.f.scope.organizationId,
    providerType: 'deepseek',
  })
    .select('+apiKeyEncrypted +configRevision')
    .lean();
  await Config.deleteOne({ _id: original._id });
  await Config.collection.insertOne({ ...original, _id: new mongoose.Types.ObjectId() });
  assert.equal((await h.run()).status, 'completed');
  assert.equal(h.events.at(-2), 'allowed');
});

test('OPEN is isolated across organizations in the same worker', async (t) => {
  const h = await harness(t);
  await h.warm();
  const other = await ledgerProviderFixture(async () => {});
  t.after(() => other.close());
  const scope = await other.task();
  const original = await Config.findOne({
    organizationId: h.f.scope.organizationId,
    providerType: 'deepseek',
  })
    .select('+configRevision')
    .lean();
  await Config.updateOne(
    { organizationId: scope.organizationId },
    { $set: { configRevision: original.configRevision } }
  );
  const pinned = await pin(scope, { providerFallback: { enabled: true, candidates: [] } });
  assert.equal((await h.worker.executeTask(pinned)).status, 'completed');
  assert.equal(h.events.at(-2), 'allowed');
  assert.equal(other.count(), 1);
  await h.rejected('OPEN_COOLDOWN');
});

test('known OPEN cannot claim trial at capacity, then admits after release', async (t) => {
  const h = await harness(t, { maxTickets: 1 }, admissionMetrics());
  await h.warm();
  h.clock(30000);
  const filter = { organizationId: h.f.scope.organizationId, providerType: 'deepseek' };
  const original = await Config.findOne(filter).select('+configRevision').lean();
  await Config.updateOne(filter, { $set: { configRevision: randomUUID() } });
  const gate = barrier(),
    reserve = budgetPort.reserve.bind(budgetPort);
  t.mock.method(
    budgetPort,
    'reserve',
    async (input) => {
      await gate.pause();
      return reserve(input);
    },
    { times: 1 }
  );
  const other = h.run();
  await waitForTaskBarrier(gate,other,t.name);
  try {
    await Config.updateOne(filter, { $set: { configRevision: original.configRevision } });
    await h.rejected('TRIAL_CAPACITY_UNAVAILABLE');
  } finally {
    gate.release();
  }
  await other;
  assert.equal((await h.run()).status, 'completed');
  const server = await startObservabilityServer(async () => ({ ready: true }));
  try {
    const body = await (await fetch('http://127.0.0.1:' + server.port + '/metrics')).text();
    const lines = body
      .split('\n')
      .filter((s) => s.startsWith('ai_coworker_provider_admission_events_total{'));
    assert.ok(lines.some((s) => s.includes('event="TRIAL_CAPACITY_UNAVAILABLE"')));
    assert.ok(lines.some((s) => s.includes('event="trial_finalized"')));
    console.log('WORKER_SCRAPE', JSON.stringify(lines));
  } finally {
    await server.close();
  }
});

test('actual recovery before dispatch retires unused original trial', async (t) => {
  const h = await harness(t);
  await h.warm();
  h.clock(30000);
  const scope = await h.fresh(),
    before = h.posts(),
    gate = barrier(),
    begin = h.protocol.ledger.beginAttempt;
  const reserve = budgetPort.reserve.bind(budgetPort);
  t.mock.method(budgetPort, 'reserve', (input) => reserve({ ...input, ttlMs: 1500 }));
  h.protocol.ledger.beginAttempt = async (input) => {
    const intent = await begin(input);
    await gate.pause();
    return intent;
  };
  const run = h.worker.executeTask(scope);
  await waitForTaskBarrier(gate,run,t.name);
  try {
    const budget = await ExecutionBudgetModel.findOne(scope).lean();
    await new Promise((r) =>
      setTimeout(r, Math.max(0, budget.activeLease.expiresAt - Date.now() + 50))
    );
    await h.f.sweep(new Date());
    const task = await TaskModel.findById(scope.taskId).lean();
    assert.equal(task.executionOwner, undefined);
  } finally {
    gate.release();
    await run;
  }
  assert.deepEqual(h.posts(), before);
  assert.equal(h.events.at(-1), 'trial_abandoned');
  assert.ok(!h.events.includes('trial_started'));
});

test('credential rotation differential keeps the in-flight adapter snapshot', async (t) => {
  const h = await harness(t),
    filter = { organizationId: h.f.scope.organizationId, providerType: 'qwen' };
  const config = h.f.endpoints[0].config,
    endpoint = h.f.endpoints[0];
  async function rotate(mgr, protocol) {
    const resolve = protocol.fallback.resolve;
    const gate = barrier();
    protocol.fallback.resolve = async (...args) => {
      const selected = await resolve(...args);
      if (args[1].providerType === 'qwen') await gate.pause();
      return selected;
    };
    const before = h.posts(),
      fetch = h.stats.fetch,
      queue = await getQueueCounts();
    const running = h.run('metered429', mgr);
    await waitForTaskBarrier(gate,running,t.name);
    try {
      await Config.updateOne(filter, {
        $set: {
          configRevision: randomUUID(),
          apiKeyEncrypted: encryptApiKey('changed'),
          baseUrl: 'http://127.0.0.1:1',
        },
      });
    } finally {
      gate.release();
    }
    const state = await running;
    assert.equal(state.status, 'completed');
    assert.equal(endpoint.requests.at(-1).fixtureKeyMatched, true);
    assert.deepEqual(await getQueueCounts(), queue);
    await Config.updateOne(filter, {
      $set: {
        configRevision: randomUUID(),
        baseUrl: config.baseUrl,
        apiKeyEncrypted: encryptApiKey('local-key'),
      },
    });
    protocol.fallback.resolve = resolve;
    return { state, posts: h.posts().map((n, i) => n - before[i]), fetch: h.stats.fetch - fetch };
  }
  const plain = createFallbackProviderProtocol();
  const a = await rotate(createWorkerRuntime(plain), plain),
    b = await rotate(h.worker, h.protocol);
  assert.deepEqual(b, a);
  console.log('DIFFERENTIAL rotation', JSON.stringify(b));
});
