import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { passiveAttempt } from '@ai-coworker/agent-runtime';
import { trackAttemptTimers } from './fixtures/http-attempt-timers.mjs';
import {
  adapter,
  completion,
  endpoint,
  mixedBatch,
  request,
} from './fixtures/http-timer-workload.mjs';

async function fixture(t, reply, options = {}) {
  const timers = trackAttemptTimers();
  t.after(() => timers.close());
  const server = await endpoint(reply);
  t.after(() => server.close());
  const counts = { entered: 0, settled: 0 };
  const evidence = [];
  const observation = {
    entered() {
      counts.entered++;
    },
    settled() {
      counts.settled++;
    },
    capture(e) {
      evidence.push(e);
    },
  };
  const client = adapter(server.url, observation, { timeoutMs: 10000, ...options });
  return {
    timers,
    server,
    counts,
    evidence,
    call: (signal) => client.chatCompletion({ ...request, signal }),
  };
}
async function ended(f, attempts = 1, entered = attempts) {
  assert.deepEqual(await f.timers.snapshot(), { allocated: attempts, referenced: 0 });
  assert.deepEqual(f.counts, { entered, settled: entered });
}
const ok = (n, req, res) => res.end(completion);
const reset = (n, req) => req.socket.destroy();
test('T01 parsed success retires the physical deadline', async (t) => {
  const f = await fixture(t, ok);
  assert.equal((await f.call()).content, 'ok');
  await ended(f);
  assert.equal(f.server.posts(), 1);
});
test('T02 complete POST reset before headers retires its deadline', async (t) => {
  const f = await fixture(t, reset);
  await assert.rejects(f.call(), { name: 'ProviderError', retryable: false });
  assert.equal(f.server.posts(), 1);
  await ended(f);
});
test('T03 native loopback refusal retains classification and retires deadline', async (t) => {
  const f = await fixture(t, ok);
  await f.server.close();
  await assert.rejects(
    f.call(),
    (e) => e.name === 'ProviderError' && e.cause?.cause?.code === 'ECONNREFUSED'
  );
  assert.deepEqual(f.evidence, [{ source: 'transport', reason: 'refused' }]);
  await ended(f);
});
test('T04 synchronous fetch throw has no transport entry', async (t) => {
  const f = await fixture(t, ok),
    error = Error('synchronous fetch fixture');
  const fetch = t.mock.method(globalThis, 'fetch', () => {
    throw error;
  });
  await assert.rejects(f.call(), (e) => e.name === 'ProviderError' && e.cause === error);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(f.server.posts(), 0);
  await ended(f, 1, 0);
});
test('T05 pre-aborted external signal retires timer without invoking fetch', async (t) => {
  const f = await fixture(t, ok),
    error = Error('cancelled before entry');
  const observed = t.mock.method(globalThis, 'fetch');
  await assert.rejects(f.call(AbortSignal.abort(error)), (e) => e.cause === error);
  assert.equal(observed.mock.callCount(), 0);
  assert.equal(f.server.posts(), 0);
  await ended(f, 1, 0);
});
test('T06 external abort during header wait settles actual transport', async (t) => {
  const received = Promise.withResolvers(),
    controller = new AbortController();
  const f = await fixture(t, () => received.resolve());
  const result = assert.rejects(f.call(controller.signal), { name: 'ProviderTimeoutError' });
  await received.promise;
  assert.equal((await f.timers.snapshot()).referenced, 1);
  controller.abort();
  await result;
  assert.equal(f.server.posts(), 1);
  await ended(f);
});
test('T07 physical deadline fires before headers and preserves timeout classification', async (t) => {
  const f = await fixture(t, () => {}, { timeoutMs: 500 });
  await assert.rejects(f.call(), { name: 'ProviderTimeoutError', statusCode: 408 });
  assert.equal(f.server.posts(), 1);
  assert.deepEqual(f.evidence, [{ source: 'transport', reason: 'timeout' }]);
  await ended(f);
});
test('T08 header receipt clears timer while original body continuation is pending', async (t) => {
  let response;
  const reading = Promise.withResolvers(),
    json = Response.prototype.json;
  t.mock.method(Response.prototype, 'json', function () {
    reading.resolve();
    return json.call(this);
  });
  const f = await fixture(t, (n, req, res) => {
    response = res;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.flushHeaders();
  });
  const result = f.call();
  await reading.promise;
  try {
    assert.deepEqual(await f.timers.snapshot(), { allocated: 1, referenced: 0 });
    assert.deepEqual(f.counts, { entered: 1, settled: 0 });
  } finally {
    response.end(completion);
  }
  assert.equal((await result).content, 'ok');
  await ended(f);
});
test('T09 malformed response body retains parsing error and releases timer', async (t) => {
  const f = await fixture(t, (n, req, res) => res.end('{'));
  await assert.rejects(
    f.call(),
    (e) => e.name === 'ProviderError' && e.cause instanceof SyntaxError
  );
  assert.deepEqual(f.evidence, [{ source: 'response', result: 'malformed' }]);
  await ended(f);
});
async function checkBackoff(f, number) {
  // Wait for the original adapter to allocate its real jittered backoff timer.
  // Neither the retry clock nor the original callback is replaced.
  const until = performance.now() + 6000;
  while (f.timers.backoffs.length < number && performance.now() < until) await sleep(5);
  assert.equal(f.timers.backoffs.length, number);
  assert.deepEqual(await f.timers.snapshot(), { allocated: number, referenced: 0 });
  assert.equal(f.server.posts(), number);
}
test('T10 failed attempt releases deadline before real retry backoff', async (t) => {
  const f = await fixture(t, (n, req, res) => (n === 1 ? reset(n, req) : ok(n, req, res)), {
    maxRetries: 1,
  });
  const outcome = f.call();
  await checkBackoff(f, 1);
  assert.equal((await outcome).content, 'ok');
  await ended(f, 2);
  assert.equal(new Set(f.timers.ids).size, 2);
});
test('T11 repeated failures release each deadline before the next retry', async (t) => {
  const f = await fixture(t, reset, { maxRetries: 2 });
  const done = assert.rejects(f.call(), {
    name: 'ProviderError',
    message: 'Request failed after 3 attempts',
  });
  await checkBackoff(f, 1);
  await checkBackoff(f, 2);
  await done;
  assert.equal(f.server.posts(), 3);
  await ended(f, 3);
});
test('T12 a failed concurrent attempt cannot clear a held sibling deadline', async (t) => {
  const held = Promise.withResolvers();
  let response;
  const f = await fixture(t, (n, req, res) => {
    if (n === 1) {
      response = res;
      held.resolve();
    } else reset(n, req);
  });
  const first = f.call();
  await held.promise;
  try {
    await assert.rejects(f.call(), { name: 'ProviderError' });
    assert.deepEqual(await f.timers.snapshot(), { allocated: 2, referenced: 1 });
    assert.deepEqual(f.counts, { entered: 2, settled: 1 });
  } finally {
    response.end(completion);
  }
  assert.equal((await first).content, 'ok');
  await ended(f, 2);
});
test('T13 supported observation bridge isolates throwing and rejecting settlement callbacks', async (t) => {
  const f = await fixture(t, reset);
  for (const asyncFailure of [false, true]) {
    let invoked = 0,
      discarded = 0;
    const recorder = {
      begin: () => Symbol(),
      capture() {},
      settled() {
        invoked++;
        if (asyncFailure) return Promise.reject(Error('observer rejected'));
        throw Error('observer threw');
      },
      discard() {
        discarded++;
      },
    };
    const observation = passiveAttempt(recorder, {
      status: 'verified',
      organizationId: 'org',
      providerType: 'deepseek',
      providerConfigId: 'config',
      configRevision: 'revision',
      modelId: 'deepseek-chat',
    });
    const client = adapter(f.server.url, observation);
    await assert.rejects(client.chatCompletion(request), {
      name: 'ProviderError',
      retryable: false,
    });
    assert.equal((await f.timers.snapshot()).referenced, 0);
    assert.equal(invoked, 1);
    assert.equal(discarded, 1);
  }
  assert.equal(f.server.posts(), 2);
  assert.equal(f.timers.ids.length, 2);
});
test('T14 default deadline does not retain a native child after resets', async () => {
  const file = fileURLToPath(new URL('./fixtures/http-timer-workload.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [file]);
  const r = JSON.parse(stdout);
  assert.equal(r.referenced, 0);
  assert.equal(r.posts, 24);
  assert.notEqual(r.pid, process.pid);
  assert.ok(r.idleDelayMs < 60000);
  console.log('T14_EXIT', stdout.trim());
});
test('T15 independent mixed batches retain no completed physical deadlines', async () => {
  for (let i = 0; i < 3; i++) console.log('T15_BATCH', i + 1, await mixedBatch(6));
});
