import './fixtures/recovery-environment.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import mongoose from 'mongoose';
import { fallbackFixture, primary, second } from './fixtures/fallback-execution.mjs';
import { barrier } from './fixtures/pinned-recovery.mjs';
import { createWorkerRuntime } from '../dist/runtime/host.js';
import {
  createFallbackProviderProtocol,
  createProviderLedgerProtocol,
} from '../dist/runtime/attempt-ledger.js';
import { PassiveProviderRecorder } from '@ai-coworker/agent-runtime';
import {
  LLMProviderConfigModel as Config,
  ModelProfileModel,
  RuntimeCheckpointModel,
  TaskModel,
  encryptApiKey,
} from '@ai-coworker/database';
import {
  createWorkerPassiveRecorder,
  passiveHealthMetrics,
} from '../dist/observability/provider-observations.js';
import { startObservabilityServer } from '../dist/observability/server.js';

function observer(bounds, fault) {
  const events = [],
    drops = [];
  const recorder = new PassiveProviderRecorder(
    {
      observed: (provider, kind) => {
        events.push([provider, kind]);
        if (fault === 'sink') throw Error('metric');
      },
      discarded: (r) => drops.push(r),
    },
    undefined,
    bounds
  );
  if (fault && fault !== 'sink')
    recorder[fault] = () => {
      throw Error('telemetry');
    };
  return { events, drops, recorder };
}
async function fixture(body, held) {
  const cleanup = [];
  try {
    const f = await fallbackFixture({ after: (fn) => cleanup.push(fn) }, undefined, held);
    const bindings = [];
    for (const doc of await Config.find({ organizationId: f.scope.organizationId }).lean()) {
      const configRevision = randomUUID();
      await Config.updateOne({ _id: doc._id }, { $set: { configRevision } });
      bindings.push({
        status: 'verified',
        organizationId: f.scope.organizationId,
        providerType: doc.providerType,
        providerConfigId: String(doc._id),
        configRevision,
        modelId:
          doc.providerType === 'deepseek'
            ? primary.modelId
            : doc.providerType === 'qwen'
              ? second.modelId
              : 'gpt-4o',
      });
    }
    await body(f, bindings);
  } finally {
    for (const fn of cleanup.reverse()) await fn();
  }
}
const execute = (f, obs) =>
  createWorkerRuntime(createFallbackProviderProtocol(obs?.recorder)).executeTask(f.scope);
async function state(f) {
  const { task, session, rows, budget } = await f.state();
  const receipts = budget?.settlementReceipts ?? [],
    cp = task.activeCheckpoint;
  for (const row of rows) assert.equal(row.logicalTurnId, f.scope.sessionId + ':1');
  assert.equal(new Set(rows.map((r) => r.attemptId)).size, rows.length);
  const checks = await RuntimeCheckpointModel.find(f.filter).lean();
  return {
    status: task.status,
    error: task.error,
    output: task.result?.output,
    usage: task.result?.usage,
    session: session?.status,
    sessionStep: session?.currentStep,
    generation: task.executionGeneration,
    posts: [f.provider.count(), ...f.endpoints.map((e) => e.requests.length)],
    rows: rows.map((r) => [
      r.providerType,
      r.modelId,
      r.executionGeneration,
      r.attemptOrdinal,
      r.dispatchState,
      r.outcome,
      r.usage,
    ]),
    budget: budget && [
      budget.status,
      budget.version,
      budget.consumed,
      budget.uncertain,
      !!budget.activeLease,
    ],
    receipts: receipts.map((r) => [
      rows.findIndex((row) => row.budgetReservationId === r.leaseId),
      r.disposition,
      r.charged,
      r.executionGeneration,
    ]),
    checkpoint: cp && [
      cp.generation,
      cp.version,
      cp.lastCommittedStep,
      checks.some((c) => String(c._id) === String(cp.checkpointId)),
    ],
    checkpointCount: checks.length,
  };
}
for (const [reply, expected, posts, status] of [
  ['success', [['deepseek', 'success']], [1, 0, 0], 'completed'],
  [
    'metered429',
    [
      ['deepseek', 'service_failure'],
      ['qwen', 'success'],
    ],
    [1, 1, 0],
    'completed',
  ],
  ['unknown429', [['deepseek', 'service_failure']], [1, 0, 0], 'failed'],
  ['unavailable', [['deepseek', 'service_failure']], [1, 0, 0], 'failed'],
]) {
  test('I01-I04/I15 differential ' + reply, async () => {
    let baseline;
    for (const obs of [undefined, observer()])
      await fixture(async (f, bindings) => {
        f.provider.responses.push(reply);
        const deadline = new Date(Date.now() + 45000);
        await TaskModel.updateOne(
          { _id: f.scope.taskId, organizationId: f.scope.organizationId },
          { $set: { deadlineAt: deadline } }
        );
        await execute(f, obs);
        const result = await state(f);
        assert.equal(+(await f.state()).task.deadlineAt, +deadline);
        assert.deepEqual(result.posts, posts);
        assert.equal(result.status, status);
        if (obs) {
          assert.deepEqual(result, baseline);
          assert.deepEqual(obs.events, expected);
          for (const [provider, kind] of expected)
            assert.deepEqual(
              obs.recorder.snapshot(bindings.find((b) => b.providerType === provider))?.kind,
              kind
            );
        } else baseline = result;
      });
  });
}
test('I05 refused connection records endpoint failure and conservative accounting', async () => {
  await fixture(async (f) => {
    await Config.updateOne(
      { organizationId: f.scope.organizationId, providerType: 'deepseek' },
      { $set: { baseUrl: 'http://127.0.0.1:19219' } }
    );
    const o = observer();
    await execute(f, o);
    const s = await state(f);
    assert.equal(s.status, 'failed');
    assert.deepEqual(s.posts, [0, 0, 0]);
    assert.equal(s.receipts[0][1], 'conservative');
    assert.deepEqual(o.events, [['deepseek', 'service_failure']]);
  });
});
for (const mode of ['config', 'storage', 'after-cas', 'missing', 'invalid']) {
  test('I06-I09 ' + mode, async (t) =>
    fixture(async (f) => {
      const obs = observer(),
        p = createFallbackProviderProtocol(obs.recorder);
      const filter = { organizationId: f.scope.organizationId, providerType: 'deepseek' };
      if (mode === 'config') await Config.updateOne(filter, { $set: { isActive: false } });
      if (mode === 'missing') await Config.updateOne(filter, { $unset: { configRevision: 1 } });
      if (mode === 'invalid')
        await Config.collection.updateOne(
          {
            organizationId: new mongoose.Types.ObjectId(filter.organizationId),
            providerType: 'deepseek',
          },
          { $set: { configRevision: null } }
        );
      if (mode === 'storage')
        t.mock.method(ModelProfileModel, 'findOne', () => {
          throw Object.assign(Error('storage'), { status: 503 });
        });
      if (mode === 'after-cas') {
        const resolve = p.fallback.resolve;
        p.fallback.resolve = async (...args) => ({
          ...(await resolve(...args)),
          invoke: async () => {
            throw Object.assign(Error('local wrapper'), { status: 503 });
          },
        });
      }
      await createWorkerRuntime(p).executeTask(f.scope);
      const s = await state(f);
      assert.deepEqual(obs.events, []);
      const sent = ['missing', 'invalid'].includes(mode);
      assert.deepEqual(s.posts, [sent ? 1 : 0, 0, 0]);
      assert.equal(s.status, sent ? 'completed' : 'failed');
      if (sent) assert.deepEqual(obs.drops, ['binding']);
      if (mode === 'after-cas') {
        assert.equal(s.rows.length, 1);
        assert.equal(s.receipts[0][1], 'conservative');
      }
    })
  );
}
test('I10 rotation while a complete primary POST is held retains original subject', async () => {
  const hold = barrier();
  await fixture(async (f, bindings) => {
    const o = observer(),
      old = bindings.find((x) => x.providerType === 'deepseek'),
      running = execute(f, o);
    await hold.entered;
    const revision = randomUUID();
    try {
      await Config.updateOne(
        { _id: old.providerConfigId },
        {
          $set: {
            configRevision: revision,
            apiKeyEncrypted: encryptApiKey(randomUUID()),
            baseUrl: 'http://127.0.0.1:1',
          },
        }
      );
    } finally {
      hold.release();
    }
    await running;
    assert.equal(o.recorder.snapshot(old).count, 1);
    assert.equal(o.recorder.snapshot({ ...old, configRevision: revision }), undefined);
  }, hold.pause);
});
test('I11-I13 isolated tenants, counted failures and saturated telemetry never veto POST', async () => {
  const o = observer(),
    keys = [];
  for (let i = 0; i < 2; i++)
    await fixture(async (f, bindings) => {
      keys.push(bindings.find((b) => b.providerType === 'deepseek'));
      f.provider.responses.push('unavailable');
      await execute(f, o);
    });
  assert.notEqual(keys[0].organizationId, keys[1].organizationId);
  for (const key of keys) assert.equal(o.recorder.snapshot(key).count, 1);
  await fixture(async (f, bindings) => {
    const s = bindings.find((b) => b.providerType === 'deepseek');
    const template = await TaskModel.findById(f.scope.taskId).lean();
    for (let i = 0; i < 4; i++) {
      const sid = new mongoose.Types.ObjectId().toString();
      const task = await TaskModel.create({
        ...template,
        _id: new mongoose.Types.ObjectId(),
        providerLedgerSessionV1: template.providerLedgerSessionV1.replace(f.scope.sessionId, sid),
      });
      f.provider.responses.push('unavailable');
      assert.equal(
        (
          await createWorkerRuntime(createFallbackProviderProtocol(o.recorder)).executeTask({
            taskId: task.id,
            organizationId: f.scope.organizationId,
          })
        ).status,
        'failed'
      );
    }
    await execute(f, o);
    assert.equal(o.recorder.snapshot(s).count, 5);
    assert.equal(f.provider.count(), 5);
  });
  await fixture(async (f, bindings) => {
    const busy = observer({ handles: 1 });
    busy.recorder.begin(bindings[0]);
    await execute(f, busy);
    assert.equal((await state(f)).status, 'completed');
    assert.equal(f.provider.count(), 1);
    assert.ok(busy.drops.includes('capacity'));
  });
});
test('I14 two tasks on one tenant and config enter transport concurrently', async () => {
  const both = barrier(),
    first = barrier();
  let posts = 0;
  await fixture(
    async (f, bindings) => {
      const a = await TaskModel.findById(f.scope.taskId).lean();
      const sid = new mongoose.Types.ObjectId().toString();
      const b = await TaskModel.create({
        ...a,
        _id: new mongoose.Types.ObjectId(),
        providerLedgerSessionV1: a.providerLedgerSessionV1.replace(f.scope.sessionId, sid),
      });
      const o = observer();
      const one = execute(f, o),
        two = createWorkerRuntime(createFallbackProviderProtocol(o.recorder)).executeTask({
          taskId: b.id,
          organizationId: f.scope.organizationId,
        });
      await both.entered;
      assert.equal(posts, 2);
      first.release();
      both.release();
      const results = await Promise.all([one, two]);
      assert.deepEqual(
        results.map((r) => r.status),
        ['completed', 'completed']
      );
      assert.equal(
        o.recorder.snapshot(bindings.find((b) => b.providerType === 'deepseek')).count,
        2
      );
    },
    async () => {
      if (++posts === 1) await first.pause();
      else await both.pause();
    }
  );
});
test('I16 differential telemetry exceptions leave fallback, settlement and checkpoint unchanged', async () => {
  let baseline;
  for (const fault of [undefined, 'begin', 'capture', 'settled', 'finish', 'sink'])
    await fixture(async (f) => {
      f.provider.responses.push('metered429');
      await execute(f, fault ? observer(undefined, fault) : undefined);
      const s = await state(f);
      if (fault) assert.deepEqual(s, baseline);
      else baseline = s;
    });
});
for (const reason of ['cancel', 'shutdown', 'deadline']) {
  test('I17/I19 ' + reason + ' with independent endpoint held', async () => {
    let reference;
    for (const enabled of [false, true]) {
      const held = barrier();
      await fixture(async (f) => {
        const o = observer(),
          mgr = createWorkerRuntime(
            createFallbackProviderProtocol(enabled ? o.recorder : undefined)
          );
        if (reason === 'deadline')
          await TaskModel.updateOne(
            { _id: f.scope.taskId, organizationId: f.scope.organizationId },
            { $set: { deadlineAt: new Date(Date.now() + 1800) } }
          );
        const run = mgr.executeTask(f.scope);
        await held.entered;
        try {
          if (reason === 'cancel') assert.equal(mgr.cancel(f.scope.taskId), true);
          if (reason === 'shutdown') await mgr.shutdown();
          const result = await run;
          assert.notEqual(result.status, 'completed');
          const comparable = await state(f);
          if (enabled) assert.deepEqual(comparable, reference);
          else reference = comparable;
          assert.equal(f.provider.count(), 1);
          assert.deepEqual(o.events, []);
          assert.equal(o.recorder.sizes.handles, 0);
        } finally {
          held.release();
        }
      }, held.pause);
    }
  });
}
test('I19 late real body-reader finalization cannot publish after task cancellation', async (t) => {
  await fixture(async (f) => {
    const body = barrier(),
      finished = barrier(),
      originalFetch = globalThis.fetch;
    const obs = observer(),
      protocol = createFallbackProviderProtocol(obs.recorder);
    const resolve = protocol.fallback.resolve;
    protocol.fallback.resolve = async (...args) => {
      const adapter = await resolve(...args);
      return {
        ...adapter,
        invoke: async (request) => {
          try {
            return await adapter.invoke(request);
          } finally {
            await finished.pause();
          }
        },
      };
    };
    t.mock.method(globalThis, 'fetch', async (...args) => {
      const response = await originalFetch(...args);
      const read = response.json.bind(response);
      response.json = async () => {
        const parsed = await read();
        await body.pause();
        return parsed;
      };
      return response;
    });
    const manager = createWorkerRuntime(protocol),
      running = manager.executeTask(f.scope);
    await body.entered;
    try {
      assert.equal(manager.cancel(f.scope.taskId), true);
      const result = await running;
      assert.notEqual(result.status, 'completed');
      assert.deepEqual(obs.events, []);
      assert.equal(obs.recorder.sizes.handles, 0);
    } finally {
      body.release();
      finished.release();
    }
    await finished.entered;
    assert.deepEqual(obs.events, []);
    assert.equal(obs.recorder.sizes.handles, 0);
    assert.equal(f.provider.count(), 1);
  });
});
test('I18/I22 live worker loses ownership before actual late response publication', async () => {
  const env = { ...process.env, PASSIVE_RACE_FIXTURE: '1' };
  delete env.NODE_TEST_CONTEXT;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      '--test',
      '--test-name-pattern=C10-B: live',
      'apps/worker/test/multi-provider-c9-c10-crash.test.mjs',
    ],
    {
      env,
      maxBuffer: 4 * 1024 * 1024,
    }
  );
  const match = stdout.split(/\r?\n/).find((s) => s.includes('R3 {'));
  assert.ok(match);
  const r = JSON.parse(match.slice(match.indexOf('R3 ') + 3));
  assert.deepEqual(r.result.passiveEvents, [
    ['deepseek', 'service_failure'],
    ['discard', 'ownership'],
  ]);
  assert.equal(r.success.aborted, false);
  assert.equal(r.held.task.providerLedgerRecovery, 'blocked');
  assert.deepEqual(r.held, r.after);
});
test('I20 legacy and pinned v1 do not consume an injected v2 recorder', async () => {
  await fixture(async (f) => {
    const o = observer(),
      runtime = createWorkerRuntime(createFallbackProviderProtocol(o.recorder));
    for (const pin of [false, true]) {
      const task = await f.provider.task(pin);
      assert.equal((await runtime.executeTask(task)).status, 'completed');
    }
    assert.deepEqual(o.recorder.sizes, { subjects: 0, handles: 0 });
    assert.deepEqual(o.events, []);
    assert.deepEqual(o.drops, []);
  });
});
test('I20/I21 default composition and v1 lack observer; real scrape permits bounded labels only', async () => {
  assert.equal(createWorkerRuntime().deps.providerLedger, undefined);
  assert.equal(createProviderLedgerProtocol().fallback, undefined);
  const o = createWorkerPassiveRecorder();
  await fixture(async (f) => {
    await execute(f, { recorder: o });
  });
  const server = await startObservabilityServer(async () => ({ ready: true }));
  try {
    const sink = passiveHealthMetrics();
    sink.observed('unsafe-config-id', 'unbounded-model');
    sink.discarded('unsafe-config-id');
    const res = await fetch('http://127.0.0.1:' + server.port + '/metrics');
    assert.equal(res.status, 200);
    const lines = (await res.text())
      .split('\n')
      .filter((s) => s.startsWith('ai_coworker_provider_health_'));
    assert.ok(lines.some((s) => s.includes('provider="deepseek"') && s.includes('kind="success"')));
    for (const line of lines)
      assert.doesNotMatch(
        line,
        /unsafe|unbounded|configRevision|organizationId|modelId|https?:|Bearer/
      );
  } finally {
    await server.close();
  }
});
