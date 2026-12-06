import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { DeepSeekAdapter } from '../../../../packages/agent-runtime/dist/adapters/deepseek.adapter.js';
import { trackAttemptTimers } from './http-attempt-timers.mjs';

export const completion = JSON.stringify({
  choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});
export const request = { messages: [{ role: 'user', content: 'local timer verification' }] };

export async function endpoint(reply) {
  let posts = 0;
  const server = http.createServer(async (req, res) => {
    for await (const chunk of req) {
      /* receive the complete POST */
    }
    assert.equal(req.method, 'POST');
    res.setHeader('connection', 'close');
    reply(++posts, req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    posts: () => posts,
    async close() {
      if (!server.listening) return;
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
export function adapter(url, observation, options = {}) {
  return new DeepSeekAdapter({
    apiKey: 'fixture',
    baseUrl: url,
    maxRetries: 0,
    passiveAttempt: observation,
    ...options,
  });
}

export async function mixedBatch(pairs) {
  const timers = trackAttemptTimers();
  const server = await endpoint((n, req, res) =>
    n % 2 ? req.socket.destroy() : res.end(completion)
  );
  let entered = 0,
    settled = 0;
  const client = adapter(server.url, {
    entered() {
      entered++;
    },
    capture() {},
    settled() {
      settled++;
    },
  });
  try {
    for (let i = 0; i < pairs; i++) {
      await assert.rejects(client.chatCompletion(request), { name: 'ProviderError' });
      assert.equal((await client.chatCompletion(request)).content, 'ok');
    }
    const result = { ...(await timers.snapshot()), posts: server.posts(), entered, settled };
    assert.deepEqual(result, {
      allocated: 2 * pairs,
      referenced: 0,
      posts: 2 * pairs,
      entered: 2 * pairs,
      settled: 2 * pairs,
    });
    return result;
  } finally {
    timers.close();
    await server.close();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await mixedBatch(12);
  const closed = performance.now();
  process.once('beforeExit', () =>
    console.log(
      JSON.stringify({ ...result, pid: process.pid, idleDelayMs: performance.now() - closed })
    )
  );
}
