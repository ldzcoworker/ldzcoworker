import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { AgentLoop } from '../../../packages/agent-runtime/dist/core/agent-loop.js';
import { CircuitBreaker } from '../../../packages/agent-runtime/dist/core/circuit-breaker.js';
import { DeepSeekAdapter } from '../../../packages/agent-runtime/dist/adapters/deepseek.adapter.js';

for (const module of [
  'core/agent-loop',
  'core/circuit-breaker',
  'adapters/base-http.adapter',
  'adapters/deepseek.adapter',
]) {
  console.log(import.meta.resolve('../../../packages/agent-runtime/dist/' + module + '.js'));
}

const subject = {
  organizationId: 'org',
  providerType: 'deepseek',
  providerConfigId: 'cfg',
  configRevision: '9f6ea705-38af-4fa2-ab17-09e3e7115f9e',
  modelId: 'deepseek-chat',
};

function open(breaker, key) {
  for (let i = 0; i < 3; i++) {
    const grant = breaker.admit(key);
    assert.equal(grant.kind, 'ALLOW');
    breaker.observe(key, grant.ticket, { source: 'http', status: 503 });
  }
}

test('identical OPEN snapshots report the original synchronous rejection branch', () => {
  let now = 0;
  const breaker = new CircuitBreaker(() => now);
  const other = { ...subject, modelId: 'other' };
  open(breaker, subject);
  open(breaker, other);
  now = 30000;
  assert.equal(breaker.admit(subject).trial, true);
  const abandoned = breaker.admit(other);
  now = 60000;
  breaker.abandonTrial(other, abandoned.ticket);
  assert.deepEqual(breaker.snapshot(subject), breaker.snapshot(other));
  for (const [key, cause] of [
    [subject, 'TRIAL_OCCUPIED'],
    [other, 'OPEN_COOLDOWN'],
  ]) {
    assert.deepEqual(breaker.admit(key), {
      kind: 'REJECT_OPEN',
      reason: 'PROVIDER_ADMISSION_OPEN',
      cause,
    });
  }
});

async function endpoint(t, status = 200) {
  let posts = 0;
  const server = http.createServer(async (req, res) => {
    for await (const chunk of req) {
      /* Drain the actual request body. */
    }
    posts++;
    res
      .writeHead(status, { 'content-type': 'application/json' })
      .end(
        JSON.stringify(
          status === 200
            ? {
                id: 'local',
                choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
              }
            : { error: { message: 'unavailable' } }
        )
      );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const nativeFetch = globalThis.fetch;
  const spy = t.mock.method(globalThis, 'fetch', (...args) => nativeFetch(...args));
  const events = [];
  const adapter = new DeepSeekAdapter({
    baseUrl: 'http://127.0.0.1:' + server.address().port,
    apiKey: 'fixture',
    maxRetries: 0,
    timeoutMs: 1000,
    passiveAttempt: {
      entered() {
        events.push('entered');
      },
      settled() {
        events.push('settled');
      },
      capture(evidence) {
        events.push(evidence);
      },
    },
  });
  return { adapter, events, counts: () => ({ fetch: spy.mock.callCount(), posts }) };
}

for (const reason of [
  'USER_REQUESTED',
  'WORKER_SHUTDOWN',
  'DEADLINE_EXCEEDED',
  'OWNERSHIP_LOST',
  'PROVIDER_TIMEOUT',
  'TOOL_TIMEOUT',
  'SYSTEM',
]) {
  test('held pre-fetch continuation terminates after outer ' + reason, async (t) => {
    const f = await endpoint(t);
    const controller = new AbortController();
    const loop = new AgentLoop({
      limits: { timeoutSeconds: 30 },
      signal: controller.signal,
      model: subject.modelId,
    });
    let now = 0;
    const breaker = new CircuitBreaker(() => now);
    open(breaker, subject);
    now = 30000;
    const trial = breaker.admit(subject);
    assert.equal(trial.trial, true);
    const release = Promise.withResolvers(),
      waiting = Promise.withResolvers(),
      done = Promise.withResolvers();
    let terminated = false;
    const outer = loop.callProvider(
      [{ role: 'user', content: 'test' }],
      subject.modelId,
      async (request) => {
        waiting.resolve();
        await release.promise;
        try {
          assert.equal(request.signal.aborted, true);
          return await f.adapter.chatCompletion(request);
        } finally {
          terminated = true;
          done.resolve();
        }
      }
    );
    await waiting.promise;
    controller.abort(reason);
    await assert.rejects(
      outer,
      reason === 'DEADLINE_EXCEEDED'
        ? { name: 'DeadlineExceededError', code: 'EXECUTION_DEADLINE_EXCEEDED' }
        : { name: 'CancelledError', reason }
    );
    assert.equal(terminated, false);
    assert.equal(breaker.admit(subject).cause, 'TRIAL_OCCUPIED');
    release.resolve();
    await done.promise;
    assert.equal(terminated, true);
    assert.deepEqual(f.counts(), { fetch: 0, posts: 0 });
    assert.deepEqual(f.events, []);
    assert.equal(breaker.abandonTrial(subject, trial.ticket), 'accepted');
    assert.equal(breaker.admit(subject).trial, true);
    assert.equal(breaker.abandonTrial(subject, trial.ticket), 'ignored');
    console.log('R2_CLOSURE', reason, { ...f.counts(), entered: 0, terminated });
  });
}

test('effective signal is checked after request serialization', async (t) => {
  const f = await endpoint(t);
  const c = new AbortController(),
    reason = Error('cancelled during serialization');
  const content = {
    toJSON() {
      c.abort(reason);
      return 'test';
    },
  };
  await assert.rejects(
    f.adapter.chatCompletion({ messages: [{ role: 'user', content }], signal: c.signal }),
    (e) => e.name === 'ProviderError' && e.cause === reason && !e.retryable
  );
  assert.deepEqual(f.counts(), { fetch: 0, posts: 0 });
  assert.deepEqual(f.events, []);
});

test('expired effective timeout preserves normalized error and skips transport', async (t) => {
  const f = await endpoint(t);
  const signal = AbortSignal.timeout(1);
  await once(signal, 'abort');
  await assert.rejects(
    f.adapter.chatCompletion({ messages: [], signal }),
    (e) => e.cause === signal.reason
  );
  const aborted = AbortSignal.abort();
  await assert.rejects(
    f.adapter.chatCompletion({ messages: [], signal: aborted }),
    (e) => e.name === 'ProviderTimeoutError' && e.cause === aborted.reason
  );
  assert.deepEqual(f.counts(), { fetch: 0, posts: 0 });
  assert.deepEqual(f.events, []);
});

for (const status of [200, 503]) {
  test('non-aborted HTTP ' + status + ' retains physical transport and evidence', async (t) => {
    const f = await endpoint(t, status);
    const request = f.adapter.chatCompletion({ messages: [{ role: 'user', content: 'test' }] });
    if (status === 200) assert.equal((await request).content, 'ok');
    else await assert.rejects(request, { statusCode: 503 });
    assert.deepEqual(f.counts(), { fetch: 1, posts: 1 });
    assert.deepEqual(
      f.events,
      status === 200
        ? ['entered', 'settled', { source: 'response', result: 'parsed_success' }]
        : ['entered', { source: 'http', status: 503 }, 'settled']
    );
  });
}
