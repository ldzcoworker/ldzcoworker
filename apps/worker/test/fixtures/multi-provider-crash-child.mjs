// =============================================================================
// Multi-provider crash child fixture (P29-5.2B.3c Gate B.1/B.2)
// =============================================================================
// Extends the single-provider provider-crash-child.mjs pattern with v2 fallback
// protocol composition. Supports selectable barriers at multi-provider execution
// boundaries for C6-A, C6-B, C7-A through C7-D, C8, and control.
//
// IPC protocol (same as B.2c):
//   Parent → Child: { boundary, task: { taskId, organizationId }, dbName }
//   Child → Parent: { event: 'ready'|'boundary'|'result'|'failure', ... }
//
// This fixture does NOT import test-utils/env.js to preserve parent-passed env vars.

import './recovery-environment.mjs';
import { trackAttemptTimers } from './http-attempt-timers.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import mongoose from 'mongoose';
import { createWorkerRuntime, getWorkerRegistry } from '../../dist/runtime/host.js';
import { createEnforcingProviderProtocol, createFallbackProviderProtocol } from '../../dist/runtime/attempt-ledger.js';
import { budgetPort } from '../../dist/runtime/budget-port.js';
import { checkpointPort } from '../../dist/runtime/checkpoint-port.js';
import { messagePort } from '../../dist/runtime/ports.js';
import { closePublisher } from '../../dist/runtime/publisher.js';

assert.ok(process.send, 'Launch with the native test parent');
const [job] = await once(process, 'message');
const send = (event, detail = {}) =>
  new Promise((resolve, reject) => {
    process.send({ event, pid: process.pid, at: new Date().toISOString(), ...detail }, (e) =>
      e ? reject(e) : resolve()
    );
  });

const registry = getWorkerRegistry();
try {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: job.dbName });
  assert.equal(mongoose.connection.name, process.env.MONGODB_DB_NAME);
  await registry.start();

  // Use fallback protocol for multi-provider execution
  let recorder;
  const passiveEvents = [];
  if (job.boundary === 'C10-B' && process.env.PASSIVE_RACE_FIXTURE === '1') {
    const { PassiveProviderRecorder } = await import('@ai-coworker/agent-runtime');
    const { backfillProviderConfigRevisions } = await import('../../../../packages/database/dist/provider-config-revision-backfill.js');
    await backfillProviderConfigRevisions(20);
    recorder = new PassiveProviderRecorder({
      observed: (provider, kind) => passiveEvents.push([provider, kind]),
      discarded: reason => passiveEvents.push(['discard', reason]),
    });
  }
  const enforcing = job.enforcing || process.env.ENFORCING_RACE_FIXTURE === '1';
  const enforcementEvents = [];
  let nativeFetchCount = 0;
  if (enforcing) {
    const nativeFetch = globalThis.fetch;
    globalThis.fetch = (...args) => { nativeFetchCount++; return nativeFetch(...args); };
  }
  let elapsed = 0;
  let trialState;
  if (enforcing) {
    const { backfillProviderConfigRevisions } = await import('../../../../packages/database/dist/provider-config-revision-backfill.js');
    await backfillProviderConfigRevisions(20);
    if (job.primingTasks) {
      // Read the actual subject selected by the compiled protocol. Only the real
      // worker can modify its health during this schedule.
      const { CircuitBreaker } = await import('@ai-coworker/agent-runtime');
      const admit = CircuitBreaker.prototype.admit;
      CircuitBreaker.prototype.admit = function(subject) {
        const decision = admit.call(this,subject);
        if (subject.providerType===job.trialProvider) {
          trialState = () => ({subject,view:this.snapshot(subject), sizes:this.sizes});
        }
        return decision;
      };
    } else if (job.boundary === 'C10-B') {
      // Seed only local breaker state. The existing process harness controls actual
      // dispatch, lease expiry, takeover and late delivery without any durable edits.
      const { CircuitBreaker } = await import('@ai-coworker/agent-runtime');
      const admit = CircuitBreaker.prototype.admit;
      CircuitBreaker.prototype.admit = function(subject) {
        if (subject.providerType === 'qwen') {
          CircuitBreaker.prototype.admit = admit;
          for (let i = 0; i < 3; i++) {
            const grant = admit.call(this, subject);
            this.observe(subject, grant.ticket, {source:'http',status:503});
          }
          elapsed = 30000;
          trialState = () => ({view:this.snapshot(subject), sizes:this.sizes});
        }
        return admit.call(this, subject);
      };
    }
  }
  const protocol = enforcing
    ? createEnforcingProviderProtocol({clock:() => elapsed, sink:event => enforcementEvents.push(event)})
    : createFallbackProviderProtocol(recorder);

  // Shorten lease TTL for crash testing (same as B.2c pattern)
  const originalReserve = budgetPort.reserve.bind(budgetPort);
  budgetPort.reserve = async input => { await send('reserve',{leaseId:input.leaseId}); return originalReserve({ ...input, ttlMs: 3000 }); };

  // ---------------------------------------------------------------------------
  // Barrier setup based on requested boundary
  // ---------------------------------------------------------------------------
  const boundary = job.boundary;

  if (boundary === 'C6-A') {
    // C6-A: After primary outcome finalized, before fallback selection begins.
    // Intercept settleAttempt (outcome finalization). After the first successful
    // call (primary), signal boundary and hang before the runtime can proceed
    // to select the fallback candidate.
    const originalSettleAttempt = protocol.ledger.settleAttempt.bind(protocol.ledger);
    let settleAttemptCount = 0;
    protocol.ledger.settleAttempt = async (input) => {
      const result = await originalSettleAttempt(input);
      settleAttemptCount++;
      if (settleAttemptCount === 1) {
        // Primary outcome just finalized. Signal and hang.
        await send('boundary', { boundary: 'C6-A', method: 'settleAttempt', count: settleAttemptCount });
        await new Promise(() => {});
      }
      return result;
    };
  }

  if (boundary === 'C6-B') {
    // C6-B: After primary actual settlement, before outcome persistence.
    // Intercept budgetPort.settle (accounting settlement). After the first call
    // succeeds (primary), signal boundary and hang before settleAttempt is called.
    const originalSettle = budgetPort.settle.bind(budgetPort);
    let settleCount = 0;
    budgetPort.settle = async (input) => {
      const result = await originalSettle(input);
      settleCount++;
      if (settleCount === 1) {
        // Primary accounting settled but outcome not yet persisted.
        await send('boundary', { boundary: 'C6-B', method: 'settle', count: settleCount });
        await new Promise(() => {});
      }
      return result;
    };
  }

  if (boundary === 'C7-A') {
    // C7-A: After candidate proposed, before reservation.
    // Intercept budgetPort.reserve. The first call is for primary (let it pass).
    // The second call would be for the candidate — signal and hang before it.
    let reserveCount = 0;
    budgetPort.reserve = async (input) => {
      reserveCount++;
      if (reserveCount === 2) {
        // Candidate about to reserve. Signal and hang.
        await send('boundary', { boundary: 'C7-A', method: 'reserve', count: reserveCount });
        await new Promise(() => {});
      }
      return originalReserve({ ...input, ttlMs: 3000 });
    };
  }

  if (boundary === 'C7-B') {
    // C7-B: After candidate reservation, before ledger intent.
    // Let reserve succeed for both primary and candidate. Intercept beginAttempt.
    // First call is primary (let it pass). Second call is candidate — signal and hang.
    const originalBeginAttempt = protocol.ledger.beginAttempt.bind(protocol.ledger);
    let beginCount = 0;
    protocol.ledger.beginAttempt = async (input) => {
      beginCount++;
      if (beginCount === 2) {
        // Candidate reservation exists but intent not yet written.
        await send('boundary', { boundary: 'C7-B', method: 'beginAttempt', count: beginCount });
        await new Promise(() => {});
      }
      return originalBeginAttempt(input);
    };
  }

  if (boundary === 'C7-C') {
    // C7-C: After candidate intent, before dispatch CAS.
    // Let beginAttempt succeed for both. Intercept markDispatched.
    // First call is primary (let it pass). Second call is candidate — signal and hang.
    const originalMarkDispatched = protocol.ledger.markDispatched.bind(protocol.ledger);
    let dispatchCount = 0;
    protocol.ledger.markDispatched = async (input) => {
      dispatchCount++;
      if (dispatchCount === 2) {
        // Candidate intent exists but dispatch CAS not yet done.
        await send('boundary', { boundary: 'C7-C', method: 'markDispatched', count: dispatchCount });
        await new Promise(() => {});
      }
      return originalMarkDispatched(input);
    };
  }

  if (boundary === 'C7-D') {
    // C7-D: After dispatch CAS succeeds, before provider transport send.
    // Let markDispatched complete for both primary and candidate so the CAS is
    // committed to MongoDB. Then signal the parent and hang BEFORE returning
    // control to the caller (which would proceed to input.invoke()).
    // This is distinct from C8 where the HTTP POST is actually sent.
    const originalMarkDispatched = protocol.ledger.markDispatched.bind(protocol.ledger);
    let dispatchCount = 0;
    protocol.ledger.markDispatched = async (input) => {
      const result = await originalMarkDispatched(input);
      dispatchCount++;
      if (dispatchCount === 2) {
        // Candidate dispatch CAS just succeeded. Signal and hang.
        // The provider transport (input.invoke()) will never execute.
        await send('boundary', { boundary: 'C7-D', method: 'markDispatched', count: dispatchCount });
        await new Promise(() => {});
      }
      return result;
    };
  }

  if (boundary === 'C9-A') {
    // C9-A: After fallback response received, before accounting settlement.
    // Intercept budgetPort.settle on the SECOND call (candidate's settlement).
    // The first call (primary) passes through. On the second, signal and hang.
    const originalSettle = budgetPort.settle.bind(budgetPort);
    let settleCount = 0;
    budgetPort.settle = async (input) => {
      settleCount++;
      if (settleCount === 2) {
        // Candidate response received but accounting not yet settled.
        await send('boundary', { boundary: 'C9-A', method: 'settle', count: settleCount });
        await new Promise(() => {});
      }
      return originalSettle(input);
    };
  }

  if (boundary === 'C9-B') {
    // C9-B: After durable success outcome, before checkpoint commit.
    // Let everything through settleAttempt (outcome finalized).
    // Intercept checkpointPort.commit to pause before checkpoint activation.
    const originalCommit = checkpointPort.commit.bind(checkpointPort);
    checkpointPort.commit = async (input) => {
      // Signal BEFORE committing — the outcome is durable but checkpoint is not.
      await send('boundary', { boundary: 'C9-B', method: 'commit' });
      await new Promise(() => {});
      return originalCommit(input);
    };
  }

  if (boundary === 'C9-CTRL') {
    const read = protocol.fallback.read.bind(protocol.fallback);
    protocol.fallback.read = async scope => {
      if (scope.logicalTurnId === scope.sessionId + ':2') {
        await send('boundary', {boundary, method:'read', logicalTurnId:scope.logicalTurnId});
        await new Promise(() => {});
      }
      return read(scope);
    };
  }

  if (boundary === 'C10-A') {
    // C10-A: Same as C6-A (kill after primary finalized) but the parent will
    // verify generation advancement on replacement. No additional child-side
    // barrier needed beyond C6-A's settleAttempt interception.
    const originalSettleAttempt = protocol.ledger.settleAttempt.bind(protocol.ledger);
    let settleAttemptCount = 0;
    protocol.ledger.settleAttempt = async (input) => {
      const result = await originalSettleAttempt(input);
      settleAttemptCount++;
      if (settleAttemptCount === 1) {
        await send('boundary', { boundary: 'C10-A', method: 'settleAttempt', count: settleAttemptCount });
        await new Promise(() => {});
      }
      return result;
    };
  }

  // C10-B: Live stale-worker race. This uses the same setup as C8 (HTTP hold)
  // but the worker stays alive while ownership is revoked via lease expiry.
  // No child-side barrier needed; parent controls timing.

  // C10-C: Cross-generation ceiling. Uses 'control' boundary with all providers
  // returning 429 to exhaust the ceiling naturally.

  // C8 and control: No child-side barrier needed (same as B.1).

  const modules = [
    import.meta.resolve('../../dist/runtime/host.js'),
    import.meta.resolve('../../dist/runtime/attempt-ledger.js'),
    import.meta.resolve('@ai-coworker/agent-runtime'),
    import.meta.resolve('@ai-coworker/database'),
  ];
  assert.ok(modules.every((url) => /\/dist\/.*\.js$/.test(url)));

  await send('ready', { workerId: registry.workerId, dbName: mongoose.connection.name, modules });

  const runtime = createWorkerRuntime(protocol);
  if (job.primingTasks) {
    const results=[];
    for(const task of job.primingTasks)results.push((await runtime.executeTask(task)).status);
    const proceed=once(process,'message');
    await send('primed',{results,enforcementEvents:[...enforcementEvents],nativeFetchCount,trialState:trialState()});
    const [command]=await proceed;
    assert.equal(command.action,'advance');
    elapsed=30000;
    nativeFetchCount=0;
    enforcementEvents.length=0;
    if (boundary==='trial-before-reserve' || boundary==='trial-after-dispatch') {
      const pre=boundary==='trial-before-reserve';
      const port=pre?budgetPort:protocol.ledger, method=pre?'reserve':'markDispatched';
      const original=port[method].bind(port);
      port[method]=async input=>{
        if(!pre)await original(input);
        await send('trial-held',{nativeFetchCount,enforcementEvents,trialState:trialState()});
        await new Promise(()=>{});
      };
    }
  }
  if (boundary === 'C10-B') {
    const resolve = protocol.fallback.resolve.bind(protocol.fallback);
    protocol.fallback.resolve = async (...args) => {
      const adapter = await resolve(...args);
      if (args[1].providerType !== 'qwen') return adapter;
      return {...adapter, invoke:async request=>{
        await send('transport-start',{aborted:request.signal.aborted});
        request.signal.addEventListener('abort',()=>void send('transport-abort',{reason:String(request.signal.reason)}),{once:true});
        const response=await adapter.invoke(request);
        await send('transport-success',{aborted:request.signal.aborted,usage:response.usage});
        return response;
      }};
    };
    const fence=runtime.deps.fence;
    const owned=fence.assertOwned.bind(fence);
    fence.assertOwned=async scope=>{
      const ok=await owned(scope);
      if(!ok) await send('fence-refused',{scope,stack:new Error().stack});
      return ok;
    };
    for(const [port,key] of [[budgetPort,'settle'],[protocol.ledger,'settleAttempt'],[checkpointPort,'commit']]){
      const call=port[key].bind(port);
      port[key]=async input=>{ await send('write',{key}); return call(input); };
    }
    const poll=runtime.deps.ports.tasks.isCancelRequested.bind(runtime.deps.ports.tasks);
    runtime.deps.ports.tasks.isCancelRequested=async (...args)=>{
      const cancel=await poll(...args); await send('cancel-check',{cancel}); return cancel;
    };
  }
  if(boundary==='trial-after-post'){
    const original=globalThis.fetch;
    globalThis.fetch=(...args)=>{
      const result=original(...args);
      void send('physical-fetch',{nativeFetchCount,trialState:trialState()});
      return result;
    };
  }
  const timers = enforcing && boundary === 'C10-B' ? trackAttemptTimers() : undefined;
  const result = await runtime.executeTask(job.task);
  const attemptTimers = await timers?.snapshot();
  timers?.close();
  await send('result', { status: result.status, reason: result.reason, ...(attemptTimers && {attemptTimers}), ...(recorder && {passiveEvents}), ...(enforcing && {nativeFetchCount,enforcementEvents,trialState:trialState?.()}) });
} catch (error) {
  await send('failure', { message: error.message }).catch(() => {});
  process.exitCode = 1;
} finally {
  await registry.stop().catch(() => {});
  await closePublisher().catch(() => {});
  await mongoose.disconnect().catch(() => {});
  process.disconnect();
}
