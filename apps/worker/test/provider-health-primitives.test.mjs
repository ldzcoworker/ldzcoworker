import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const core=resolve('packages/agent-runtime/dist/core');
const url=pathToFileURL(resolve(core,'circuit-breaker.js')).href;
const {CircuitBreaker}=await import(url);
console.log('Native ESM',import.meta.resolve(url));
test('compiled local admission, epoch, capacity and sole trial',()=>{
  let now=0;
  const store=new CircuitBreaker(()=>now,{maxTickets:2});
  const s={organizationId:'o',providerType:'qwen',providerConfigId:'c',configRevision:'r',modelId:'m'};
  const stale=store.admit(s);
  for(let i=0;i<3;i++){
    const a=store.admit(s);assert.equal(a.kind,'ALLOW');
    assert.equal(store.admit(s).kind,'BYPASS_UNAVAILABLE');
    store.observe(s,a.ticket,{source:'http',status:503});
  }
  assert.equal(store.admit(s).kind,'REJECT_OPEN');
  assert.equal(store.observe(s,stale.ticket,{source:'response',result:'parsed_success'}),'ignored');
  now=30000;
  const t=store.admit(s);assert.equal(t.trial,true);
  assert.equal(store.admit(s).kind,'REJECT_OPEN');
  store.startTrial(s,t.ticket);
  store.finalizeTrial(s,t.ticket,{source:'response',result:'parsed_success'});
  assert.equal(store.snapshot(s).health,'healthy');
});

