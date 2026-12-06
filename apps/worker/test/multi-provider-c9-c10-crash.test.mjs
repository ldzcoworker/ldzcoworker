import {waitForBoundary} from './fixtures/wait-for-boundary.mjs';
// =============================================================================
// Multi-provider C9/C10 crash tests (P29-5.2B.3c Gate B.3)
// =============================================================================
// C9-A: Successful response before durable outcome
// C9-B: Durable success before authoritative checkpoint
// C9-Control: Committed checkpoint adoption
// C10-A: Dead-worker generation takeover
// C10-B: Live stale-worker late response
// C10-C: Cross-generation physical attempt ceiling

import '../dist/test-utils/env.js';
import './fixtures/recovery-environment.mjs';

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import mongoose from 'mongoose';
import {
  EmployeeModel, WorkerHeartbeatModel, TaskEventModel, TaskModel, AgentSessionModel, ExecutionBudgetModel,
  ProviderAttemptModel, RuntimeCheckpointModel, LLMProviderConfigModel,
  ModelProfileModel, encryptApiKey, snapshotEmployeeVersion, prepareAttemptIndexes,
} from '@ai-coworker/database';
import { sweepStuckRunningTasks, DEFAULT_RECOVERY_SETTINGS } from '../../api/dist/services/recovery.service.js';
import { resolveFallbackCandidate } from '../dist/runtime/fallback-candidate.js';
import { estimateMessagesTokens, estimateTokens } from '@ai-coworker/agent-runtime';
import { connectRedis, disconnectRedis } from '../../api/dist/lib/redis.js';
import { closeQueue } from '../../api/dist/lib/queue.js';

const CHILD_ENTRY = fileURLToPath(new URL('./fixtures/multi-provider-crash-child.mjs', import.meta.url));
const PRIMARY = { providerType: 'deepseek', modelId: 'deepseek-chat' };
const CANDIDATE_1 = { providerType: 'qwen', modelId: 'qwen-max' };
const CANDIDATE_2 = { providerType: 'openai', modelId: 'gpt-4o' };
const CANDIDATE_3 = { providerType: 'openai', modelId: 'gpt-4o-mini' }; // Fourth candidate for C10-C

// ---------------------------------------------------------------------------
// Endpoint factory
// ---------------------------------------------------------------------------
function createEndpoint(label) {
  const requests = [];
  const connections=[];
  const responses = [];
  let holdResponse = false;
  let releaseHeld = null;
  let bodyReceivedResolve = null;
  let bodyReceived = new Promise((r) => { bodyReceivedResolve = r; });
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ body, at: new Date().toISOString() });
    if (bodyReceivedResolve) { bodyReceivedResolve(); bodyReceivedResolve = null; }
    const status = responses.shift() ?? 200;
    const usage = { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 };
    if (holdResponse) res.once('close',()=>connections.push({at:new Date().toISOString(),finished:res.writableFinished}));
    if (holdResponse) await new Promise((release) => { releaseHeld = release; });
    if(status===503) {
      res.writeHead(503,{'content-type':'application/json'}).end(JSON.stringify({error:{message:'fixture unavailable'}}));
    } else if (status === 429) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0', 'x-ratelimit-remaining': '0' })
        .end(JSON.stringify({ error: { message: 'rate limited', type: 'rate_limit_error', code: 'rate_limit_exceeded' }, usage }));
    } else if (typeof status === 'object' && status.toolCall) {
      // Tool-call response for multi-turn scenarios
      res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({
          id: `completion-${label}-${requests.length}`, model: label,
          choices: [{ index: 0, finish_reason: 'tool_calls', message: {
            role: 'assistant', content: null,
            tool_calls: [{ id: `call_${requests.length}`, type: 'function', function: { name: status.toolCall.name, arguments: JSON.stringify(status.toolCall.arguments || {}) } }]
          }}],
          usage,
        }));
    } else {
      res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ id: `completion-${label}-${requests.length}`, model: label, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: `${label} result` } }], usage }));
    }
  });
  return {
    requests, responses, connections, server,
    setHold(h) { holdResponse = h; },
    release() { if (releaseHeld) { releaseHeld(); releaseHeld = null; } },
    resetBodyReceived() { bodyReceived = new Promise((r) => { bodyReceivedResolve = r; }); },
    get bodyReceived() { return bodyReceived; },
    start: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// ---------------------------------------------------------------------------
// Fixture setup
// ---------------------------------------------------------------------------
async function setupFixture(t, urls, policyOverride, allowedTools = []) {
  assert.ok(process.env.MONGODB_URI && process.env.REDIS_URL);
  const dbName = 'mp_c9c10_' + new mongoose.Types.ObjectId().toString() + '_test';
  await mongoose.connect(process.env.MONGODB_URI, { dbName });
  assert.equal(mongoose.connection.name, dbName);
  await connectRedis();
  await prepareAttemptIndexes();
  const userId = new mongoose.Types.ObjectId();
  const orgId = new mongoose.Types.ObjectId();
  const fallbackPolicy = policyOverride ?? { enabled: true, candidates: [CANDIDATE_1, CANDIDATE_2] };
  const employee = await EmployeeModel.create({
    organizationId: orgId, name: 'C9C10 Agent', slug: 'c9c10-agent',
    modelName: 'deepseek-chat', systemPrompt: 'Test.', providerType: 'deepseek',
    temperature: 0.5, maxTokens: 512, allowedTools, memoryScopes: ['employee', 'task'],
    maxSteps: 5, timeoutSeconds: 60, maxCostUsd: 1, status: 'active', createdBy: userId, version: 1,
    providerFallback: fallbackPolicy,
  });
  const snapshot = await snapshotEmployeeVersion({ employee, changeType: 'create' });
  const sessionId = new mongoose.Types.ObjectId().toString();
  const marker = ['v2', sessionId, employee.id, snapshot.version, snapshot.fingerprint].join(':');
  const task = await TaskModel.create({
    organizationId: orgId, createdBy: userId, title: 'C9C10 test', description: 'crash boundary',
    status: 'queued', priority: 'normal', executionMode: 'manual',
    assignedEmployeeId: employee._id, providerLedgerSessionV1: marker,
  });
  for (let i = 0; i < urls.length; i++) {
    const targets = [PRIMARY, CANDIDATE_1, CANDIDATE_2];
    if (i < targets.length) {
      await LLMProviderConfigModel.create({
        organizationId: orgId, providerType: targets[i].providerType, displayName: `C9C10 ${targets[i].providerType}`,
        apiKeyEncrypted: encryptApiKey('c9c10-key'), baseUrl: urls[i], createdBy: userId, isActive: true,
      });
    }
  }
  for (const target of [CANDIDATE_1, CANDIDATE_2]) {
    await ModelProfileModel.findOneAndUpdate(
      { providerType: target.providerType, modelId: target.modelId },
      { providerType: target.providerType, modelId: target.modelId, displayName: `${target.providerType} ${target.modelId}`,
        status: 'available', modalities: { input: ['text'], output: ['text'] },
        pricing: { currency: 'USD', inputPer1M: 3, outputPer1M: 12, source: 'static', updatedAt: new Date() },
        limits: { contextWindow: 32000, maxOutputTokens: 4096 }, capabilities: { toolCalling: true } },
      { upsert: true, new: true },
    );
  }
  const scope = { taskId: task.id, organizationId: orgId.toString() };
  const snap = async () => ({
    task: await TaskModel.findById(task.id).lean(),
    session: await AgentSessionModel.findById(sessionId).lean(),
    budget: await ExecutionBudgetModel.findOne(scope).lean(),
    rows: await ProviderAttemptModel.find(scope).sort({ attemptOrdinal: 1 }).lean(),
    checkpoints: await RuntimeCheckpointModel.find(scope).lean(),
  });
  t.after(async () => {
    await closeQueue().catch(() => {});
    await disconnectRedis().catch(() => {});
    assert.equal(mongoose.connection.name,dbName);
    await mongoose.connection.dropDatabase().catch(() => {});
    await mongoose.disconnect().catch(() => {});
  });
  return {
    dbName, task, scope, sessionId, orgId, snapshot: snap,
    sweep: async (at) => {
      const s = await snap();
      const now = at ?? new Date(Math.max(Date.now() + 20, Number(s.budget?.activeLease?.expiresAt ?? 0) + 1));
      return sweepStuckRunningTasks({ ...DEFAULT_RECOVERY_SETTINGS, leaseTimeoutMs: 1 }, now);
    },
  };
}

// ---------------------------------------------------------------------------
// Child process management
// ---------------------------------------------------------------------------
function startChild(f, boundary, options={}) {
  const child = spawn(process.execPath, [CHILD_ENTRY], {
    shell: false, windowsHide: true,
    env: { ...process.env, MONGODB_DB_NAME: f.dbName },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const events = [];
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-3000); });
  const exit = once(child, 'exit').then(([code, signal]) => ({ code, signal, at: new Date().toISOString() }));
  function waitFor(event) {
    return new Promise((resolve, reject) => {
      const finish = (fn, value) => { clearTimeout(timer); child.off('message', onMsg); child.off('exit', onExit); child.off('error', onErr); fn(value); };
      const onMsg = (msg) => { if (msg.event === event) finish(resolve, msg); if (msg.event === 'failure') finish(reject, Error(msg.message)); else if(msg.event==='result' && event!=='result')finish(reject,Error('Terminal task before '+event+': '+msg.status)); };
      const onExit = () => finish(reject, Error('Child exited before ' + event + ': ' + stderr));
      const onErr = (e) => finish(reject, e);
      const timer = setTimeout(() => finish(reject, Error('Missing child event ' + event)), 30000);
      child.on('message', onMsg); child.once('exit', onExit); child.once('error', onErr);
      const seen = events.find((m) => m.event === event || m.event === 'failure' || m.event==='result');
      if (seen) onMsg(seen);
      else if (child.exitCode !== null || child.signalCode !== null) onExit();
    });
  }
  child.on('message', (msg) => events.push(msg));
  child.send({ ...options, boundary, task: { taskId: f.task.id, organizationId: f.orgId.toString() }, dbName: f.dbName });
  return { child, exit, events, waitFor, async stop() { if (child.exitCode === null && child.signalCode === null && !events.some(e=>e.event==='result'||e.event==='failure')) child.kill('SIGKILL'); return exit; } };
}

// ===========================================================================
// C9-A: Successful response before durable outcome
// ===========================================================================
test('C9-A: successful response before durable outcome', { timeout: 60000 }, async (t) => {
  const pEp = createEndpoint('deepseek-chat');
  const c1Ep = createEndpoint('qwen-max');
  const c2Ep = createEndpoint('gpt-4o');
  const [pUrl, c1Url, c2Url] = await Promise.all([pEp.start(), c1Ep.start(), c2Ep.start()]);
  t.after(async () => { await pEp.close(); await c1Ep.close(); await c2Ep.close(); });
  pEp.responses.push(429);
  c1Ep.responses.push(200); // Candidate succeeds

  const f = await setupFixture(t, [pUrl, c1Url, c2Url]);
  const worker = startChild(f, 'C9-A');
  try {
    const ready = await worker.waitFor('ready');
    const boundary = await worker.waitFor('boundary');
    assert.equal(boundary.boundary, 'C9-A');

    const before = await f.snapshot();
    assert.equal(pEp.requests.length, 1, 'Primary: 1 POST');
    assert.equal(c1Ep.requests.length, 1, 'Candidate: 1 POST (response received)');
    assert.equal(c2Ep.requests.length, 0, 'Third: 0 POSTs');
    assert.equal(before.rows.length, 2, 'Two attempt rows');
    assert.equal(before.rows[1].dispatchState, 'dispatched', 'Candidate dispatched but not settled');

    const death = await worker.stop();
    assert.throws(() => process.kill(ready.pid, 0), { code: 'ESRCH' });

    // Recovery
    const clock = new Date(Math.max(Date.now() + 20, Number(before.budget.activeLease?.expiresAt ?? 0) + 1));
    await f.sweep(clock);
    await f.sweep(clock);
    const after = await f.snapshot();

    assert.equal(after.rows.length, 2);
    assert.ok(!after.rows[1].outcome, 'No fabricated outcome');
    assert.equal(after.task.status, 'failed');
    assert.equal(after.task.providerLedgerRecovery, 'blocked');
    assert.equal(c2Ep.requests.length, 0, 'No third-provider dispatch');

    t.diagnostic('C9A_EVIDENCE ' + JSON.stringify({
      posts: [pEp.requests.length, c1Ep.requests.length, c2Ep.requests.length],
      rows: after.rows.map(r => ({ ordinal: r.attemptOrdinal, state: r.dispatchState, outcome: r.outcome ?? null })),
      receipts: after.budget?.settlementReceipts?.map(r => r.disposition),
      taskStatus: after.task.status,
    }));
  } finally { await worker.stop(); }
});

// ===========================================================================
// C9-B: Durable success before authoritative checkpoint
// ===========================================================================
test('C9-B: durable success before checkpoint', { timeout: 60000 }, async (t) => {
  const pEp = createEndpoint('deepseek-chat');
  const c1Ep = createEndpoint('qwen-max');
  const c2Ep = createEndpoint('gpt-4o');
  const [pUrl, c1Url, c2Url] = await Promise.all([pEp.start(), c1Ep.start(), c2Ep.start()]);
  t.after(async () => { await pEp.close(); await c1Ep.close(); await c2Ep.close(); });
  pEp.responses.push(429);
  c1Ep.responses.push(200);

  const f = await setupFixture(t, [pUrl, c1Url, c2Url]);
  const worker = startChild(f, 'C9-B');
  try {
    const ready = await worker.waitFor('ready');
    const boundary = await worker.waitFor('boundary');
    assert.equal(boundary.boundary, 'C9-B');

    const before = await f.snapshot();
    assert.equal(pEp.requests.length, 1);
    assert.equal(c1Ep.requests.length, 1);
    assert.equal(before.rows.length, 2);
    assert.equal(before.rows[1].dispatchState, 'settled');
    assert.equal(before.rows[1].outcome, 'success', 'Durable success outcome exists');
    assert.equal(before.checkpoints.length, 0, 'No checkpoint yet');

    const death = await worker.stop();
    assert.throws(() => process.kill(ready.pid, 0), { code: 'ESRCH' });

    // Recovery
    const clock = new Date(Math.max(Date.now() + 20, Number(before.budget.activeLease?.expiresAt ?? 0) + 1));
    await f.sweep(clock);
    await f.sweep(clock);
    const after = await f.snapshot();

    assert.equal(after.rows.length, 2);
    assert.equal(after.rows[1].outcome, 'success', 'Success outcome preserved');
    assert.equal(after.checkpoints.length, 0, 'No fabricated checkpoint');
    assert.equal(after.task.status, 'failed');
    assert.equal(c2Ep.requests.length, 0, 'No third-provider dispatch');
    // Both actual receipts should exist
    assert.equal(after.budget.settlementReceipts.filter(r => r.disposition === 'actual').length, 2, 'Both actual receipts');

    t.diagnostic('C9B_EVIDENCE ' + JSON.stringify({
      posts: [pEp.requests.length, c1Ep.requests.length, c2Ep.requests.length],
      rows: after.rows.map(r => ({ ordinal: r.attemptOrdinal, state: r.dispatchState, outcome: r.outcome })),
      checkpoints: after.checkpoints.length,
      receipts: after.budget?.settlementReceipts?.map(r => r.disposition),
      taskStatus: after.task.status,
    }));
  } finally { await worker.stop(); }
});

// ===========================================================================
// C9-Control: Genuine checkpoint adoption after restart
// ===========================================================================
// Worker A completes turn 1 (primary 429 → fallback success with tool call),
// checkpoint is committed, then worker is killed via C9-CTRL barrier.
// Recovery requeues. Replacement worker B adopts the checkpoint and continues.
test('C9-Control: checkpoint adoption after restart', { timeout: 90000 }, async (t) => {
  const pEp = createEndpoint('deepseek-chat');
  const c1Ep = createEndpoint('qwen-max');
  const c2Ep = createEndpoint('gpt-4o');
  const [pUrl, c1Url, c2Url] = await Promise.all([pEp.start(), c1Ep.start(), c2Ep.start()]);
  t.after(async () => { await pEp.close(); await c1Ep.close(); await c2Ep.close(); });

  // Primary returns 429
  pEp.responses.push(429);
  // Fallback returns tool call (creates multi-step execution with checkpoint)
  c1Ep.responses.push({ toolCall: { name: 'datetime.now', arguments: {} } });
  // After tool execution, next provider call returns final answer
  c1Ep.responses.push(200);

  const f = await setupFixture(t, [pUrl, c1Url, c2Url], undefined, ['datetime.now']);

  // Worker A: runs with C9-CTRL barrier (pauses after first checkpoint commit)
  const workerA = startChild(f, 'C9-CTRL');
  try {
    const readyA = await workerA.waitFor('ready');
    const boundary = await workerA.waitFor('boundary');
    assert.equal(boundary.boundary, 'C9-CTRL');

    // Verify checkpoint was committed
    const beforeKill = await f.snapshot();
    assert.equal(beforeKill.checkpoints.length,1);
    const checkpointId = String(beforeKill.task.activeCheckpoint.checkpointId);
    const checkpointVersion = beforeKill.task.activeCheckpoint.version;

    // Verify turn 1 state
    assert.equal(pEp.requests.length, 1, 'Primary: 1 POST');
    assert.equal(c1Ep.requests.length, 1, 'Fallback: 1 POST (tool call response)');
    assert.ok(beforeKill.rows.length >= 2, 'At least 2 attempt rows (primary + fallback)');

    // Kill worker A
    const death = await workerA.stop();
    assert.throws(() => process.kill(readyA.pid, 0), { code: 'ESRCH' });

    // Recovery
    const clock = new Date(Math.max(Date.now() + 20, Number(beforeKill.budget?.activeLease?.expiresAt ?? 0) + 1));
    await f.sweep(clock);

    // Start replacement worker B
    // The next logical turn begins at the pinned primary.
    const workerB = startChild(f, 'control');
    try {
      const readyB = await workerB.waitFor('ready');
      const result = await workerB.waitFor('result');

      const final = await f.snapshot();

      const started = await TaskEventModel.find({...f.scope,eventType:'task.started'}).sort({_id:1}).lean();
      t.diagnostic('R1 '+JSON.stringify({readyA,readyB,death,boundary,result,started,beforeKill,final,posts:[pEp,c1Ep,c2Ep].map(ep=>ep.requests.length)}));
      assert.equal(result.status,'completed',final.task.error);
      const ref=beforeKill.task.activeCheckpoint;
      assert.equal(String(ref.checkpointId),checkpointId);
      assert.equal(ref.version,checkpointVersion);
      assert.equal(ref.lastCommittedStep,1);
      assert.equal(String(beforeKill.checkpoints[0]._id),checkpointId);
      assert.equal(beforeKill.checkpoints[0].version,checkpointVersion);
      assert.equal(beforeKill.checkpoints[0].sessionId.toString(),f.sessionId);
      assert.equal(started.at(-1)?.payload?.resumedFromCheckpoint,checkpointVersion);
      assert.equal(final.task.executionGeneration, beforeKill.task.executionGeneration+1);
      assert.equal(final.task.providerLedgerSessionV1,beforeKill.task.providerLedgerSessionV1);
      assert.equal(String(final.session._id),f.sessionId);
      assert.equal(final.session.employeeVersion,beforeKill.session.employeeVersion);
      assert.deepEqual(final.task.deadlineAt,beforeKill.task.deadlineAt);
      assert.deepEqual(final.rows.filter(r=>r.logicalTurnId===f.sessionId+':1'),beforeKill.rows);
      const next=final.rows.filter(r=>r.logicalTurnId===f.sessionId+':2');
      assert.equal(next.length,1);
      assert.equal(next[0].executionGeneration,final.task.executionGeneration);
      assert.equal(next[0].attemptOrdinal,1);
      assert.equal(final.rows.length,3);
      assert.deepEqual(final.budget.settlementReceipts.slice(0,beforeKill.budget.settlementReceipts.length),beforeKill.budget.settlementReceipts);
      assert.equal(final.budget.consumed.providerCalls,3);
      assert.deepEqual([pEp,c1Ep,c2Ep].map(ep=>ep.requests.length),[2,1,0]);
      assert.equal(final.task.activeCheckpoint.lastCommittedStep,2);
      assert.equal(final.task.activeCheckpoint.generation,final.task.executionGeneration);
      // Verify checkpoint adoption
      assert.ok(final.checkpoints.length >= 1, 'Checkpoint exists after replacement');

      // Verify previous attempt identities preserved
      for (const row of beforeKill.rows) {
        const preserved = final.rows.find(r => r.attemptId === row.attemptId);
        assert.ok(preserved, `Attempt ${row.attemptOrdinal} preserved`);
      }

      // Verify no duplicate accounting
      assert.ok(final.budget.settlementReceipts.length >= beforeKill.budget.settlementReceipts.length,
        'No receipt loss');

      t.diagnostic('C9CTRL_ADOPTION_EVIDENCE ' + JSON.stringify({
        checkpointId,
        checkpointVersion,
        beforeKill: { checkpoints: beforeKill.checkpoints.length, rows: beforeKill.rows.length, receipts: beforeKill.budget.settlementReceipts?.length },
        result: result.status,
        finalCheckpoints: final.checkpoints.length,
        finalRows: final.rows.map(r => ({ ordinal: r.attemptOrdinal, gen: r.executionGeneration })),
        finalReceipts: final.budget?.settlementReceipts?.length,
        posts: [pEp.requests.length, c1Ep.requests.length, c2Ep.requests.length],
      }));
    } finally { await workerB.stop(); }
  } finally { await workerA.stop(); }
});

// ===========================================================================
// C10-A: Dead-worker generation takeover
// ===========================================================================
test('C10-A: dead-worker generation takeover', { timeout: 60000 }, async (t) => {
  const pEp = createEndpoint('deepseek-chat');
  const c1Ep = createEndpoint('qwen-max');
  const c2Ep = createEndpoint('gpt-4o');
  const [pUrl, c1Url, c2Url] = await Promise.all([pEp.start(), c1Ep.start(), c2Ep.start()]);
  t.after(async () => { await pEp.close(); await c1Ep.close(); await c2Ep.close(); });
  pEp.responses.push(429);
  c1Ep.responses.push(200); // For replacement

  const f = await setupFixture(t, [pUrl, c1Url, c2Url]);
  const worker = startChild(f, 'C10-A');
  try {
    const ready = await worker.waitFor('ready');
    const boundary = await worker.waitFor('boundary');
    assert.equal(boundary.boundary, 'C10-A');

    const gen1Owner = ready.workerId;
    const before = await f.snapshot();
    assert.equal(before.task.executionGeneration, 1);
    assert.equal(before.rows.length, 1);
    assert.equal(before.rows[0].outcome, 'retryable_failure');

    const death = await worker.stop();
    assert.throws(() => process.kill(ready.pid, 0), { code: 'ESRCH' });

    // Recovery
    const clock = new Date(Math.max(Date.now() + 20, Number(before.budget.activeLease?.expiresAt ?? 0) + 1));
    await f.sweep(clock);

    // Replacement with new generation
    c1Ep.responses.push(200);
    const repl = startChild(f, 'control');
    try {
      const replReady = await repl.waitFor('ready');
      assert.notEqual(replReady.workerId, gen1Owner, 'Different worker');
      const result = await repl.waitFor('result');

      const after = await f.snapshot();
      // Verify generation advancement
      assert.ok(after.task.executionGeneration >= 2, 'Generation advanced');
      // Primary not replayed
      assert.equal(pEp.requests.length, 1, 'Primary: still 1 POST');
      // Original attempt preserved
      assert.equal(after.rows[0].attemptId, before.rows[0].attemptId);

      t.diagnostic('C10A_EVIDENCE ' + JSON.stringify({
        gen1Owner, gen2Owner: replReady.workerId,
        generation: after.task.executionGeneration,
        result: result.status,
        posts: [pEp.requests.length, c1Ep.requests.length, c2Ep.requests.length],
        rows: after.rows.map(r => ({ ordinal: r.attemptOrdinal, gen: r.executionGeneration, provider: r.providerType })),
      }));
    } finally { await repl.stop(); }
  } finally { await worker.stop(); }
});

// ===========================================================================
// C10-B: Live stale-worker late response
// ===========================================================================
for(const real of [false,true]) test(real?'5.3d real HTTP candidate C10-B':'C10-B: live stale-worker late response', { timeout: 90000 }, async (t) => {
  const pEp = createEndpoint('deepseek-chat');
  const c1Ep = createEndpoint('qwen-max');
  const c2Ep = createEndpoint('gpt-4o');
  const [pUrl, c1Url, c2Url] = await Promise.all([pEp.start(), c1Ep.start(), c2Ep.start()]);
  t.after(async () => { c1Ep.release(); await pEp.close(); await c1Ep.close(); await c2Ep.close(); });
  pEp.responses.push(429);
  if(!real)c1Ep.responses.push(200);
  c1Ep.setHold(!real);
  c1Ep.resetBodyReceived();

  const f = await setupFixture(t, [pUrl, c1Url, c2Url]);
  const options=real?await primeOptions(f,CANDIDATE_1,c2Ep,c1Ep):{};
  const worker = startChild(f, 'C10-B',options);
  const primeCounts=real?[0,3,3]:[0,0,0];
  let replacement;
  const heartbeat = workerId => WorkerHeartbeatModel.findOne({workerId}).select('lastHeartbeatAt status').lean();
  const stamp = () => new Date().toISOString();
  try {
    const ready = await worker.waitFor('ready');
    if(real){
      await verifyPriming(t,worker,f,options);
      assert.deepEqual([pEp,c1Ep,c2Ep].map(ep=>ep.requests.length),primeCounts);
      c1Ep.setHold(true);c1Ep.resetBodyReceived();
      worker.child.send({action:'advance'});
    }
    await worker.waitFor('transport-start');
    await waitForBoundary(c1Ep.bodyReceived,'candidate complete POST',{exit:worker.exit});
    const before=await f.snapshot();
    const lease=before.budget.activeLease;
    assert.equal(lease.leaseId,before.rows[1].budgetReservationId);
    assert.deepEqual(before.rows.map(r=>[r.dispatchState,r.outcome]),[['settled','retryable_failure'],['dispatched',undefined]]);
    assert.deepEqual(before.budget.settlementReceipts.map(r=>r.disposition),['actual']);
    assert.equal(before.task.activeCheckpoint,undefined);
    assert.equal(before.task.executionOwner,ready.workerId);
    const firstBeat=await heartbeat(ready.workerId);
    const earlyAt=new Date();
    assert.ok(earlyAt<lease.expiresAt);
    const early=await f.sweep(earlyAt);
    assert.equal(early.skippedBudgetLease,1);
    assert.deepEqual(early.errors,[]);
    assert.deepEqual((await f.snapshot()).budget,before.budget);
    assert.equal((await f.snapshot()).task.executionOwner,ready.workerId);
    await new Promise(r=>setTimeout(r,Math.max(0,lease.expiresAt-Date.now()+30)));
    const at=new Date();
    const lastBeat=await heartbeat(ready.workerId);
    assert.ok(at>lease.expiresAt && at<before.task.deadlineAt);
    const sweep=await f.sweep(at);
    const held=await f.snapshot();
    assert.equal(held.task.executionOwner,undefined);
    assert.equal(held.task.providerLedgerRecovery,'blocked');
    assert.match(held.task.error,/DISPATCHED_CONSERVATIVE/);
    assert.deepEqual(held.rows,before.rows);
    assert.equal(held.budget.activeLease??null,null);
    assert.deepEqual(held.budget.settlementReceipts.map(r=>[r.leaseId,r.disposition]),[
      [before.rows[0].budgetReservationId,'actual'],[lease.leaseId,'conservative']]);
    assert.equal(worker.child.exitCode,null);
    assert.equal(worker.child.signalCode,null);
    process.kill(ready.pid,0);
    const aliveAt=stamp();
    replacement=startChild(f,'control',{enforcing:real || process.env.ENFORCING_RACE_FIXTURE==='1'});
    const nextReady=await replacement.waitFor('ready');
    const next=await replacement.waitFor('result');
    assert.equal(next.status,'skipped');
    await replacement.exit;
    process.kill(ready.pid,0);
    const releasedAt=stamp();
    assert.equal(c1Ep.connections.length,0);
    const eventCursor=worker.events.length;
    c1Ep.release();
    const success=await worker.waitFor('transport-success');
    assert.equal(success.aborted,false);
    const denied=await worker.waitFor('fence-refused');
    assert.match(denied.stack,/durable-provider-turn\.js/);
    const result=await worker.waitFor('result');
    const exit=await worker.exit;
    assert.equal(exit.code,0);
    assert.equal(result.status,'failed');
    const late=worker.events.slice(eventCursor);
    assert.ok(late.indexOf(success)<late.indexOf(denied));
    assert.equal(late.some(e=>e.event==='write'||e.event==='transport-abort'),false);
    const after=await f.snapshot();
    assert.deepEqual(after,held);
    if (real || process.env.ENFORCING_RACE_FIXTURE === '1') {
      assert.deepEqual(result.enforcementEvents, ['allowed', 'service_failure', 'trial_granted',
        'trial_started', 'trial_finalized', 'discarded']);
      assert.deepEqual(next.enforcementEvents, []);
      assert.equal(result.nativeFetchCount, 2);
      assert.deepEqual(result.attemptTimers, {allocated: 2, referenced: 0});
      assert.equal(next.nativeFetchCount, 0);
      const {view, sizes} = result.trialState;
      assert.equal(view.state, 'OPEN');
      assert.equal(view.lastFailure, 0);
      assert.equal(view.observedAt, 0);
      assert.equal(view.lastSuccess, undefined);
      assert.equal(sizes.tickets, 0);
    }
    assert.deepEqual([pEp,c1Ep,c2Ep].map((ep,i)=>ep.requests.length-primeCounts[i]),[1,1,0]);
    t.diagnostic('R3 '+JSON.stringify({ready,before,earlyAt,early,firstBeat,lastBeat,at,sweep,held,aliveAt,nextReady,next,releasedAt,
      success,denied,result,exit,after,events:worker.events,connections:c1Ep.connections,posts:[1,1,0],primeCounts,postAt:c1Ep.requests[primeCounts[1]].at}));
  } finally {
    c1Ep.release();
    await worker.stop();
    if(replacement)await replacement.stop();
  }
});

// ===========================================================================
// C10-C: Cross-generation physical attempt ceiling with 4th candidate
// ===========================================================================
// Gen 1: primary 429 → kill after primary finalized.
// Gen 2: replacement executes candidates 1 and 2 (both 429).
// Ceiling prevents candidate 3 (4th identity) from being dispatched.
// Fourth candidate is VALID and CONFIGURED but blocked by ceiling.
test('C10-C: cross-generation attempt ceiling with 4th candidate', { timeout: 90000 }, async (t) => {
  const pEp = createEndpoint('deepseek-chat');
  const c1Ep = createEndpoint('qwen-max');
  const c2Ep = createEndpoint('gpt-4o');
  const [pUrl, c1Url, c2Url] = await Promise.all([pEp.start(), c1Ep.start(), c2Ep.start()]);
  t.after(async () => { await pEp.close(); await c1Ep.close(); await c2Ep.close(); });

  // Primary returns 429
  pEp.responses.push(429);
  // Candidates 1 and 2 return 429 for gen 2
  c1Ep.responses.push(429);
  c2Ep.responses.push(429);
  // Candidate 3 would succeed if reached (proves it's valid)
  // Both OpenAI identities resolve to the same active config. Count by request model.

  // Use 4-candidate fallback policy
  const policyOverride = { enabled: true, candidates: [CANDIDATE_1, CANDIDATE_2, CANDIDATE_3] };
  const f = await setupFixture(t, [pUrl, c1Url, c2Url], policyOverride);

  // Add model profile for 4th candidate
  await ModelProfileModel.findOneAndUpdate(
    { providerType: CANDIDATE_3.providerType, modelId: CANDIDATE_3.modelId },
    { providerType: CANDIDATE_3.providerType, modelId: CANDIDATE_3.modelId,
      displayName: `${CANDIDATE_3.providerType} ${CANDIDATE_3.modelId}`,
      status: 'available', modalities: { input: ['text'], output: ['text'] },
      pricing: { currency: 'USD', inputPer1M: 1, outputPer1M: 4, source: 'static', updatedAt: new Date() },
      limits: { contextWindow: 32000, maxOutputTokens: 4096 }, capabilities: { toolCalling: true } },
    { upsert: true, new: true },
  );

  // Stage 1: Gen 1 executes primary, gets 429, killed at C6-A boundary
  let original;
  const workerA = startChild(f, 'C6-A');
  try {
    const readyA = await workerA.waitFor('ready');
    const boundary = await workerA.waitFor('boundary');
    assert.equal(boundary.boundary, 'C6-A');

    const gen1State = await f.snapshot();
    original = gen1State;
    assert.equal(gen1State.rows.length, 1, 'Gen 1: one attempt');
    assert.equal(gen1State.rows[0].attemptOrdinal, 1);
    assert.equal(gen1State.rows[0].executionGeneration, 1);
    assert.equal(gen1State.rows[0].outcome, 'retryable_failure');
    assert.equal(pEp.requests.length, 1, 'Primary: 1 POST');
    assert.equal(c1Ep.requests.length, 0, 'No candidate POSTs yet');

    const death = await workerA.stop();
    assert.throws(() => process.kill(readyA.pid, 0), { code: 'ESRCH' });

    // Recovery
    const clock = new Date(Math.max(Date.now() + 20, Number(gen1State.budget.activeLease?.expiresAt ?? 0) + 1));
    await f.sweep(clock);
  } finally { await workerA.stop(); }

  // Stage 2: Gen 2 replacement executes candidates 1 and 2, hits ceiling
  const workerB = startChild(f, 'control');
  try {
    const readyB = await workerB.waitFor('ready');
    const result = await workerB.waitFor('result');

    const final = await f.snapshot();

    const wire = JSON.parse(c2Ep.requests[0].body);
    const request = {model:CANDIDATE_3.modelId, messages:wire.messages, maxTokens:wire.max_tokens,
      tools:(wire.tools??[]).map(tool=>tool.function)};
    const eligible = await resolveFallbackCandidate(String(f.orgId), CANDIDATE_3, request);
    const inputTokens = estimateMessagesTokens(request.messages) + estimateTokens(JSON.stringify(request.tools));
    const outputTokens = request.maxTokens;
    const estimate = {turns:1,providerCalls:1,inputTokens,outputTokens,totalTokens:inputTokens+outputTokens,
      costMicros:Math.ceil(eligible.estimateCost(inputTokens,outputTokens)*1e6),toolCalls:0};
    for (const [key,value] of Object.entries(estimate)) assert.ok(final.budget.consumed[key]+value<=final.budget.limits[key],key);
    assert.ok(final.task.deadlineAt.getTime()>Date.parse(result.at));
    assert.deepEqual(final.task.deadlineAt,original.task.deadlineAt);
    assert.equal(final.task.providerLedgerSessionV1,original.task.providerLedgerSessionV1);
    assert.equal(final.session.employeeVersion,original.session.employeeVersion);
    assert.deepEqual(final.rows[0],original.rows[0]);
    assert.deepEqual(final.budget.settlementReceipts.map(r=>r.leaseId),final.rows.map(r=>r.budgetReservationId));
    if (process.env.ENFORCING_RACE_FIXTURE === '1')
      assert.deepEqual(result.enforcementEvents,['allowed','service_failure','allowed','service_failure']);
    assert.equal(workerB.events.filter(e=>e.event==='reserve').length,2);
    t.diagnostic('R2 '+JSON.stringify({original,estimate,events:workerB.events,readyB,result,final,models:c2Ep.requests.map(r=>JSON.parse(r.body).model)}));
    assert.equal(final.task.error,'PHYSICAL_ATTEMPT_CEILING_REACHED');
    assert.equal(final.task.activeCheckpoint,undefined);
    assert.equal(final.task.status,'failed');
    assert.deepEqual(final.rows.map(r=>r.logicalTurnId),Array(3).fill(f.sessionId+':1'));
    assert.deepEqual(c2Ep.requests.map(r=>JSON.parse(r.body).model),['gpt-4o']);
    assert.equal(final.budget.consumed.providerCalls,3);
    assert.equal(final.budget.activeLease??null,null);
    // Verify generation transition
    assert.ok(final.task.executionGeneration >= 2, 'Generation advanced to 2+');

    // Verify exactly 3 total POSTs across generations
    assert.equal(pEp.requests.length, 1, 'Primary: 1 POST (gen 1)');
    assert.equal(c1Ep.requests.length, 1, 'Candidate1: 1 POST (gen 2)');
    assert.equal(c2Ep.requests.length, 1, 'Candidate2: 1 POST (gen 2)');
    const fourthPosts=c2Ep.requests.filter(r=>JSON.parse(r.body).model===CANDIDATE_3.modelId).length;
    assert.equal(fourthPosts, 0, 'Candidate3: ZERO POSTs (ceiling blocked)');

    // Verify 3 attempt rows
    assert.equal(final.rows.length, 3, 'Exactly 3 attempts');
    assert.equal(final.rows[0].attemptOrdinal, 1);
    assert.equal(final.rows[0].executionGeneration, 1, 'Ordinal 1 in gen 1');
    assert.equal(final.rows[1].attemptOrdinal, 2);
    assert.ok(final.rows[1].executionGeneration >= 2, 'Ordinal 2 in gen 2+');
    assert.equal(final.rows[2].attemptOrdinal, 3);
    assert.ok(final.rows[2].executionGeneration >= 2, 'Ordinal 3 in gen 2+');

    // All retryable failures
    assert.equal(final.rows[0].outcome, 'retryable_failure');
    assert.equal(final.rows[1].outcome, 'retryable_failure');
    assert.equal(final.rows[2].outcome, 'retryable_failure');

    // 3 distinct leases
    const leases = new Set(final.rows.map(r => r.budgetReservationId));
    assert.equal(leases.size, 3, 'Three distinct leases');

    // 3 actual receipts
    assert.equal(final.budget.settlementReceipts.filter(r => r.disposition === 'actual').length, 3);

    // No fourth attempt
    assert.equal(final.rows.filter(r => r.attemptOrdinal > 3).length, 0, 'No fourth attempt');

    // Task failed due to ceiling
    assert.equal(final.task.status, 'failed');

    t.diagnostic('C10C_CROSSGEN_EVIDENCE ' + JSON.stringify({
      result: result.status,
      generation: final.task.executionGeneration,
      posts: { primary: pEp.requests.length, c1: c1Ep.requests.length, c2: c2Ep.requests.length, c3: fourthPosts },
      rows: final.rows.map(r => ({ ordinal: r.attemptOrdinal, gen: r.executionGeneration, provider: r.providerType, model: r.modelId, outcome: r.outcome })),
      leases: leases.size,
      consumed: final.budget.consumed,
      receipts: final.budget.settlementReceipts?.length,
      fourth_candidate_configured: true,
      fourth_candidate_posted: false,
      ceiling_enforced: final.rows.length === 3,
    }));
  } finally { await workerB.stop(); }
});

async function pinnedTask(f, primary, candidates=[]) {
  const original=await EmployeeModel.findById(f.task.assignedEmployeeId).lean();
  const employee=await EmployeeModel.create({...original,_id:new mongoose.Types.ObjectId(),
    slug:'priming-'+new mongoose.Types.ObjectId(),providerType:primary.providerType,modelName:primary.modelId,
    providerFallback:{enabled:true,candidates}});
  const version=await snapshotEmployeeVersion({employee,changeType:'create'});
  return cloneTask(f,employee,version);
}
async function cloneTask(f,employee,version) {
  const session=new mongoose.Types.ObjectId().toString();
  const task=await TaskModel.create({...f.task.toObject(),_id:new mongoose.Types.ObjectId(),assignedEmployeeId:employee._id,
    providerLedgerSessionV1:['v2',session,employee.id,version.version,version.fingerprint].join(':')});
  return {taskId:task.id,organizationId:f.orgId.toString()};
}
async function primeOptions(f,target,predecessor,endpoint){
  const tasks=[];
  for(let i=0;i<3;i++)tasks.push(await pinnedTask(f,CANDIDATE_2,[target]));
  predecessor.responses.push(429,429,429);endpoint.responses.push(503,503,503);
  return {enforcing:true,primingTasks:tasks,trialProvider:target.providerType};
}
async function verifyPriming(t,child,f,options){
  const primed=await child.waitFor('primed');
  assert.deepEqual(primed.results,['failed','failed','failed']);
  assert.equal(primed.nativeFetchCount,6);
  assert.equal(primed.trialState.view.state,'OPEN');
  assert.equal(primed.trialState.view.failures,3);
  assert.equal(primed.trialState.subject.organizationId,f.orgId.toString());
  assert.equal(primed.trialState.subject.providerType,options.trialProvider);
  const priming=[];
  for(const scope of options.primingTasks){
    const rows=await ProviderAttemptModel.find(scope).sort({attemptOrdinal:1}).lean();
    const budget=await ExecutionBudgetModel.findOne(scope).lean();
    assert.deepEqual(rows.map(r=>[r.attemptOrdinal,r.providerType,r.outcome]),[
      [1,'openai','retryable_failure'],[2,options.trialProvider,'unknown']]);
    assert.deepEqual(budget.settlementReceipts.map(r=>r.disposition),['actual','conservative']);
    priming.push({scope,rows,budget});
  }
  t.diagnostic('REAL_HTTP_PRIMING '+JSON.stringify({primed,priming}));
  return primed;
}

for (const boundary of ['trial-before-reserve','trial-after-dispatch','trial-after-post']) {
  test('5.3d real process kill '+boundary,{timeout:90000},async t=>{
    const endpoints=['deepseek-chat','qwen-max','gpt-4o'].map(createEndpoint);
    const urls=await Promise.all(endpoints.map(ep=>ep.start()));
    t.after(async()=>{for(const ep of endpoints){ep.release();await ep.close();}});
    const f=await setupFixture(t,urls);
    const [primary,,predecessor]=endpoints;
    const options=await primeOptions(f,PRIMARY,predecessor,primary);
    const worker=startChild(f,boundary,options),children=[worker];
    const spawn=(scope=f)=>{const c=startChild(scope,'control',{enforcing:true});children.push(c);return c;};
    try{
      const ready=await worker.waitFor('ready');
      const primed=await verifyPriming(t,worker,f,options);
      const prime=primary.requests.length;assert.equal(prime,3);
      if(boundary==='trial-after-post'){primary.setHold(true);primary.resetBodyReceived();}
      worker.child.send({action:'advance'});
      const sent=boundary==='trial-after-post',unused=boundary==='trial-before-reserve';
      const boundaryEvent=await worker.waitFor(sent?'physical-fetch':'trial-held');
      if(sent)await waitForBoundary(primary.bodyReceived,'complete original POST',{exit:worker.exit});
      assert.equal(boundaryEvent.trialState.view.state,'HALF_OPEN');
      assert.deepEqual(boundaryEvent.trialState.subject,primed.trialState.subject);
      assert.equal(boundaryEvent.nativeFetchCount,Number(sent));
      const before=await f.snapshot();
      assert.equal(before.task.executionOwner,ready.workerId);
      assert.equal(before.rows.length,unused?0:1);
      assert.equal(!!before.budget.activeLease,!unused);
      assert.equal(before.budget.settlementReceipts,undefined);
      assert.equal(primary.requests.length-prime,Number(sent));
      if(!unused)assert.equal(before.rows[0].dispatchState,'dispatched');
      let independentPosts=0;
      if(unused){
        const competing=spawn();const same=await competing.waitFor('result');await competing.exit;
        assert.equal(same.status,'skipped');assert.equal(same.nativeFetchCount,0);
        const independent=await pinnedTask(f,PRIMARY);
        const other=spawn({...f,task:{id:independent.taskId}});
        const bReady=await other.waitFor('ready'),bResult=await other.waitFor('result');await other.exit;
        assert.notEqual(bReady.pid,ready.pid);assert.equal(bResult.status,'completed');
        assert.deepEqual(bResult.enforcementEvents,['allowed','success']);
        assert.equal(bResult.nativeFetchCount,1);independentPosts=1;
        t.diagnostic('INDEPENDENT_PROCESS '+JSON.stringify({bReady,bResult,same,independent}));
      }
      const death=await worker.stop();assert.throws(()=>process.kill(ready.pid,0),{code:'ESRCH'});
      if(sent)primary.release();
      if(!unused){
        const early=await f.sweep(new Date());
        assert.equal(early.skippedBudgetLease,1);
        await new Promise(r=>setTimeout(r,Math.max(0,before.budget.activeLease.expiresAt-Date.now()+40)));
      }
      const sweep=await f.sweep(new Date()),recovered=await f.snapshot();
      assert.deepEqual(sweep.errors,[]);
      const replacement=spawn();const nextReady=await replacement.waitFor('ready'),next=await replacement.waitFor('result');
      await replacement.exit;assert.notEqual(nextReady.pid,ready.pid);
      const final=await f.snapshot();await f.sweep(new Date());const repeated=await f.snapshot();
      assert.deepEqual(repeated,final);
      assert.equal(primary.requests.length,prime+Number(sent)+independentPosts+next.nativeFetchCount);
      if(unused){
        assert.equal(recovered.budget.settlementReceipts,undefined);
        assert.deepEqual(recovered.rows,[]);
        assert.equal(next.status,'completed');assert.deepEqual(next.enforcementEvents,['allowed','success']);
        assert.equal(next.nativeFetchCount,1);assert.equal(final.rows[0].attemptOrdinal,1);
        assert.ok(final.task.executionGeneration>before.task.executionGeneration);
      }else{
        assert.equal(recovered.task.providerLedgerRecovery,'blocked');
        assert.equal(recovered.task.activeCheckpoint,undefined);assert.equal(recovered.budget.activeLease??null,null);
        assert.equal(recovered.budget.settlementReceipts[0].disposition,'conservative');
        assert.equal(recovered.budget.settlementReceipts[0].leaseId,before.rows[0].budgetReservationId);
        assert.equal(next.nativeFetchCount,0);assert.deepEqual(next.enforcementEvents,[]);
        assert.deepEqual(recovered,final);
      }
      t.diagnostic('TRIAL_KILL '+JSON.stringify({boundary,ready,death,boundaryEvent,before,sweep,recovered,nextReady,next,final,prime,independentPosts,mainPosts:Number(sent),replacementPosts:next.nativeFetchCount}));
    }finally{primary.release();for(const c of children)await c.stop();}
  });
}


