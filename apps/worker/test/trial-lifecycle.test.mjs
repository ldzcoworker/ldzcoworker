import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { CircuitBreaker } from '../../../packages/agent-runtime/dist/core/circuit-breaker.js';
import { DeepSeekAdapter } from '../../../packages/agent-runtime/dist/adapters/deepseek.adapter.js';

for (const name of ['core/circuit-breaker', 'adapters/deepseek.adapter'])
  console.log(import.meta.resolve('../../../packages/agent-runtime/dist/' + name + '.js'));

const subject = { organizationId: 'org', providerType: 'deepseek', providerConfigId: 'cfg',
  configRevision: '9f6ea705-38af-4fa2-ab17-09e3e7115f9e', modelId: 'deepseek-chat' };
const success = { source: 'response', result: 'parsed_success' };
function trial() {
  let now = 0;
  const breaker = new CircuitBreaker(() => now);
  for (let i = 0; i < 3; i++) {
    const a = breaker.admit(subject);
    breaker.observe(subject, a.ticket, { source: 'http', status: 503 });
  }
  now = 30000;
  const a = breaker.admit(subject);
  assert.equal(a.trial, true);
  return { breaker, ticket: a.ticket, advance: time => { now = time; } };
}
const message = { messages: [{ role: 'user', content: 'local' }] };
const body = JSON.stringify({ id: 'local', choices: [{ message: {role: 'assistant', content: 'ok'}, finish_reason: 'stop' }] });
for (const schedule of ['expiry before fetch', 'expiry after native fetch returns', 'outer cancellation during body processing']) {
  test(schedule, { timeout: 15000 }, async t => {
    const { breaker, ticket, advance } = trial();
    const receipt = Promise.withResolvers(), reading = Promise.withResolvers(), release = Promise.withResolvers();
    let posts = 0, finalized = false, entry;
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      assert.equal(req.method, 'POST');
      assert.equal(JSON.parse(Buffer.concat(chunks)).model, subject.modelId);
      posts++; receipt.resolve(res);
      if (schedule.startsWith('outer')) res.end(body);
    });
    server.listen(0,'127.0.0.1'); await once(server,'listening');
    const nativeFetch = globalThis.fetch;
    t.after(async () => {
      globalThis.fetch = nativeFetch; release.resolve();
      server.closeAllConnections(); await new Promise(done => server.close(done));
    });
    const heldBody = schedule.startsWith('outer');
    if (schedule === 'expiry before fetch') {
      advance(90000);
      assert.equal(breaker.snapshot(subject).openUntil, 90000);
      assert.equal(breaker.admit(subject).kind, 'REJECT_OPEN');
    } else advance(59999);
    globalThis.fetch = (...args) => {
      const pending = nativeFetch(...args);
      if (!heldBody) {
        if (schedule.startsWith('expiry after')) advance(60000);
        return pending;
      }
      return pending.then(response => {
        const json = response.json.bind(response);
        response.json = async () => { reading.resolve(); await release.promise; return json(); };
        return response;
      });
    };
    const controller = new AbortController();
    const adapter = new DeepSeekAdapter({baseUrl: 'http://127.0.0.1:'+server.address().port,
      apiKey:'fixture', maxRetries:0, passiveAttempt:{
        entered(){ entry = breaker.startTrial(subject, ticket); },
        capture(){}, settled(){ finalized = true; }
      }});
    const request = adapter.chatCompletion({...message, signal: controller.signal});
    const observed = request.then(value => ({ value }), error => ({ error }));
    const res = await receipt.promise;
    assert.equal(entry, heldBody ? 'current' : 'unobservable');
    if (heldBody) {
      await reading.promise;
      const outer = Promise.race([request, new Promise((_, reject) =>
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once:true }))]);
      controller.abort(Error('caller cancelled'));
      await assert.rejects(outer,/caller cancelled/);
    }
    advance(120000);
    assert.equal(breaker.admit(subject).kind, 'REJECT_OPEN');
    assert.equal(breaker.sizes.tickets, 1);
    assert.equal(posts, 1); assert.equal(finalized, false);
    if (heldBody) release.resolve(); else res.end(body);
    const result = await observed;
    if (!heldBody) assert.equal(result.value.content,'ok');
    assert.equal(finalized, true);
    assert.equal(breaker.finalizeTrial(subject,ticket,heldBody ? undefined : success),'ignored');
    assert.equal(breaker.snapshot(subject).lastSuccess,undefined);
    assert.equal(breaker.sizes.tickets,0);
    assert.equal(breaker.admit(subject).trial,true);
    console.log(schedule, {posts, entry, finalized});
  });
}

test('definitive pre-send exit after expiry and synchronous fetch throw', async t => {
  const {breaker,ticket,advance} = trial(); advance(91000);
  const nativeFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = nativeFetch; });
  globalThis.fetch = () => { throw Error('synchronous transport construction failure'); };
  let entered = false, settled = false;
  const adapter = new DeepSeekAdapter({apiKey:'fixture',baseUrl:'http://127.0.0.1:1',maxRetries:0,
    passiveAttempt:{entered(){entered=true;},settled(){settled=true;},capture(){}}});
  await assert.rejects(adapter.chatCompletion(message));
  assert.equal(entered,false); assert.equal(settled,false);
  breaker.abandonTrial(subject,ticket);
  assert.equal(breaker.admit(subject).trial,true);
});

test('asynchronous native fetch rejection requires finalization', async () => {
  const {breaker,ticket} = trial();
  const server=http.createServer(); server.listen(0,'127.0.0.1'); await once(server,'listening');
  const url='http://127.0.0.1:'+server.address().port;
  await new Promise(done=>server.close(done));
  const events=[];
  const adapter=new DeepSeekAdapter({apiKey:'fixture',baseUrl:url,maxRetries:0,passiveAttempt:{
    entered(){events.push(breaker.startTrial(subject,ticket));}, settled(){events.push('settled');},capture(){}
  }});
  await assert.rejects(adapter.chatCompletion(message));
  assert.deepEqual(events,['current','settled']);
  assert.equal(breaker.abandonTrial(subject,ticket),'ignored');
  assert.equal(breaker.finalizeTrial(subject,ticket),'accepted');
  assert.equal(breaker.sizes.tickets,0);
});
