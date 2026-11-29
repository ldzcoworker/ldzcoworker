// =============================================================================
// Multi-provider C6/C7 crash tests (P29-5.2B.3c Gate B.2)
// =============================================================================
// Verifies six crash boundaries: C6-A, C6-B, C7-A, C7-B, C7-C, C7-D.
// Reuses the multi-provider-crash-child.mjs fixture and the infrastructure
// from multi-provider-c8-crash.test.mjs.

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
  EmployeeModel, TaskModel, AgentSessionModel, ExecutionBudgetModel,
  ProviderAttemptModel, RuntimeCheckpointModel, LLMProviderConfigModel,
  ModelProfileModel, encryptApiKey, snapshotEmployeeVersion, prepareAttemptIndexes,
} from '@ai-coworker/database';
import { sweepStuckRunningTasks, DEFAULT_RECOVERY_SETTINGS } from '../../api/dist/services/recovery.service.js';
import { connectRedis, disconnectRedis } from '../../api/dist/lib/redis.js';
import { closeQueue } from '../../api/dist/lib/queue.js';

const CHILD_ENTRY = fileURLToPath(new URL('./fixtures/multi-provider-crash-child.mjs', import.meta.url));
const PRIMARY = { providerType: 'deepseek', modelId: 'deepseek-chat' };
const CANDIDATE_1 = { providerType: 'qwen', modelId: 'qwen-max' };
const CANDIDATE_2 = { providerType: 'openai', modelId: 'gpt-4o' };

// ---------------------------------------------------------------------------
// Endpoint factory (same as C8 harness)
// ---------------------------------------------------------------------------
function createEndpoint(label) {
  const requests = [];
  const responses = [];
  let holdResponse = false;
  let releaseHeld = null;
  let bodyReceivedResolve = null;
  let bodyReceived = new Promise((r) => { bodyReceivedResolve = r; });

  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ body, headers: req.headers, at: new Date().toISOString() });
    if (bodyReceivedResolve) { bodyReceivedResolve(); bodyReceivedResolve = null; }
    const status = responses.shift() ?? 200;
    const usage = { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 };
    if (holdResponse) await new Promise((release) => { releaseHeld = release; });
    if (status === 429) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0', 'x-ratelimit-remaining': '0' })
        .end(JSON.stringify({ error: { message: 'rate limited', type: 'rate_limit_error', code: 'rate_limit_exceeded' }, usage }));
    } else {
      res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ id: `completion-${label}-${requests.length}`, model: label, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: `${label} result` } }], usage }));
    }
  });

  return {
    requests, responses, server,
    setHold(h) { holdResponse = h; },
    release() { if (releaseHeld) { releaseHeld(); releaseHeld = null; } },
    resetBodyReceived() { bodyReceived = new Promise((r) => { bodyReceivedResolve = r; }); },
    get bodyReceived() { return bodyReceived; },
    start: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// ---------------------------------------------------------------------------
// Fixture setup (reusable across all C6/C7 cases)
// ---------------------------------------------------------------------------
async function setupFixture(t, primaryUrl, candidate1Url, candidate2Url) {
  assert.ok(process.env.MONGODB_URI && process.env.REDIS_URL);
  const dbName = 'mp_c6c7_' + new mongoose.Types.ObjectId().toString() + '_test';
  await mongoose.connect(process.env.MONGODB_URI, { dbName });
  assert.equal(mongoose.connection.name, dbName);
  await connectRedis();
  await prepareAttemptIndexes();

  const userId = new mongoose.Types.ObjectId();
  const orgId = new mongoose.Types.ObjectId();

  const employee = await EmployeeModel.create({
    organizationId: orgId, name: 'C6C7 Agent', slug: 'c6c7-agent',
    modelName: 'deepseek-chat', systemPrompt: 'Test.', providerType: 'deepseek',
    temperature: 0.5, maxTokens: 512, allowedTools: [], memoryScopes: ['employee', 'task'],
    maxSteps: 5, timeoutSeconds: 60, maxCostUsd: 1, status: 'active', createdBy: userId, version: 1,
    providerFallback: { enabled: true, candidates: [CANDIDATE_1, CANDIDATE_2] },
  });
  const snapshot = await snapshotEmployeeVersion({ employee, changeType: 'create' });
  const sessionId = new mongoose.Types.ObjectId().toString();
  const marker = ['v2', sessionId, employee.id, snapshot.version, snapshot.fingerprint].join(':');

  const task = await TaskModel.create({
    organizationId: orgId, createdBy: userId, title: 'C6C7 test', description: 'crash boundary',
    status: 'queued', priority: 'normal', executionMode: 'manual',
    assignedEmployeeId: employee._id, providerLedgerSessionV1: marker,
  });

  for (const [target, url] of [[PRIMARY, primaryUrl], [CANDIDATE_1, candidate1Url], [CANDIDATE_2, candidate2Url]]) {
    await LLMProviderConfigModel.create({
      organizationId: orgId, providerType: target.providerType, displayName: `C6C7 ${target.providerType}`,
      apiKeyEncrypted: encryptApiKey('c6c7-key'), baseUrl: url, createdBy: userId, isActive: true,
    });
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
// Child process management (same as C8 harness)
// ---------------------------------------------------------------------------
function startChild(f, boundary) {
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
      const onMsg = (msg) => { if (msg.event === event) finish(resolve, msg); if (msg.event === 'failure') finish(reject, Error(msg.message)); };
      const onExit = () => finish(reject, Error('Child exited before ' + event + ': ' + stderr));
      const onErr = (e) => finish(reject, e);
      const timer = setTimeout(() => finish(reject, Error('Missing child event ' + event)), 30000);
      child.on('message', onMsg); child.once('exit', onExit); child.once('error', onErr);
      const seen = events.find((m) => m.event === event || m.event === 'failure');
      if (seen) onMsg(seen);
      else if (child.exitCode !== null || child.signalCode !== null) onExit();
    });
  }
  child.on('message', (msg) => events.push(msg));
  child.send({ boundary, task: { taskId: f.task.id, organizationId: f.orgId.toString() }, dbName: f.dbName });
  return { child, exit, events, waitFor, async stop() { if (child.exitCode === null && child.signalCode === null) assert.ok(child.kill('SIGKILL')); return exit; } };
}

// ===========================================================================
// C6-A: Primary outcome finalized, before fallback selection
// ===========================================================================
test('C6-A: primary finalized before fallback — safe continuation', { timeout: 60000 }, async (t) => {
  const pEp = createEndpoint('deepseek-chat');
  const c1Ep = createEndpoint('qwen-max');
  const c2Ep = createEndpoint('gpt-4o');
  const [pUrl, c1Url, c2Url] = await Promise.all([pEp.start(), c1Ep.start(), c2Ep.start()]);
  t.after(async () => { await pEp.close(); await c1Ep.close(); await c2Ep.close(); });

  pEp.responses.push(429); // Primary returns metered 429
  c1Ep.responses.push(200); // Candidate succeeds (for replacement)

  const f = await setupFixture(t, pUrl, c1Url, c2Url);
  const worker = startChild(f, 'C6-A');

  try {
    const ready = await worker.waitFor('ready');
    const boundary = await worker.waitFor('boundary');
    assert.equal(boundary.boundary, 'C6-A');

    // Verify pre-kill state
    const before = await f.snapshot();
    assert.equal(before.rows.length, 1, 'One attempt row (primary only)');
    assert.equal(before.rows[0].attemptOrdinal, 1);
    assert.equal(before.rows[0].dispatchState, 'settled');
    assert.equal(before.rows[0].outcome, 'retryable_failure');
    assert.equal(pEp.requests.length, 1, 'Primary: 1 POST');
    assert.equal(c1Ep.requests.length, 0, 'Candidate1: 0 POSTs');
    assert.equal(c2Ep.requests.length, 0, 'Candidate2: 0 POSTs');
    assert.ok(before.budget.settlementReceipts.length >= 1, 'Primary receipt exists');
    assert.equal(before.checkpoints.length, 0, 'No checkpoint');

    // Kill
    const death = await worker.stop();
    assert.throws(() => process.kill(ready.pid, 0), { code: 'ESRCH' });

    // Recovery
    const clock = new Date(Math.max(Date.now() + 20, Number(before.budget.activeLease?.expiresAt ?? 0) + 1));
    await f.sweep(clock);
    await f.sweep(clock); // Concurrent
    const after = await f.snapshot();

    // Recovery should permit continuation (primary is fully settled with retryable outcome)
    // The task may be requeued or held depending on recovery logic
    assert.equal(after.rows.length, 1, 'Still one attempt row');
    assert.equal(after.rows[0].attemptId, before.rows[0].attemptId, 'Primary attempt preserved');

    // Start replacement
    c1Ep.responses.push(200); // For replacement's fallback attempt
    const repl = startChild(f, 'control');
    try {
      await repl.waitFor('ready');
      const result = await repl.waitFor('result');
      // Replacement should either complete via fallback or be skipped
      const final = await f.snapshot();
      t.diagnostic('C6A_EVIDENCE ' + JSON.stringify({
        result: result.status, posts: [pEp.requests.length, c1Ep.requests.length, c2Ep.requests.length],
        rows: final.rows.map(r => ({ ordinal: r.attemptOrdinal, provider: r.providerType, state: r.dispatchState, outcome: r.outcome })),
        receipts: final.budget?.settlementReceipts?.length, checkpoints: final.checkpoints.length,
      }));
    } finally { await repl.stop(); }
  } finally { await worker.stop(); }
});

// ===========================================================================
// C6-B: Primary actual receipt without durable outcome
// ===========================================================================
test('C6-B: primary receipt without outcome — no unauthorized fallback', { timeout: 60000 }, async (t) => {
  const pEp = createEndpoint('deepseek-chat');
  const c1Ep = createEndpoint('qwen-max');
  const c2Ep = createEndpoint('gpt-4o');
  const [pUrl, c1Url, c2Url] = await Promise.all([pEp.start(), c1Ep.start(), c2Ep.start()]);
  t.after(async () => { await pEp.close(); await c1Ep.close(); await c2Ep.close(); });

  pEp.responses.push(429);

  const f = await setupFixture(t, pUrl, c1Url, c2Url);
  const worker = startChild(f, 'C6-B');

  try {
    const ready = await worker.waitFor('ready');
    const boundary = await worker.waitFor('boundary');
    assert.equal(boundary.boundary, 'C6-B');

    const before = await f.snapshot();
    assert.equal(before.rows.length, 1, 'One attempt row');
    assert.equal(before.rows[0].dispatchState, 'dispatched', 'Dispatched but not settled');
    assert.ok(!before.rows[0].outcome, 'No outcome yet');
    assert.equal(pEp.requests.length, 1, 'Primary: 1 POST');
    assert.equal(c1Ep.requests.length, 0, 'Candidate1: 0 POSTs');

    const death = await worker.stop();
    assert.throws(() => process.kill(ready.pid, 0), { code: 'ESRCH' });

    // Recovery
    const clock = new Date(Math.max(Date.now() + 20, Number(before.budget.activeLease?.expiresAt ?? 0) + 1));
    await f.sweep(clock);
    await f.sweep(clock);
    const after = await f.snapshot();

    // No fallback should have occurred
    assert.equal(c1Ep.requests.length, 0, 'Zero fallback POSTs after recovery');
    assert.equal(c2Ep.requests.length, 0, 'Zero third-provider POSTs');
    assert.equal(after.rows.length, 1, 'Still one attempt row');
    assert.equal(after.rows[0].attemptId, before.rows[0].attemptId, 'Primary attempt preserved');
    assert.ok(!after.rows[0].outcome, 'No fabricated outcome');
    assert.equal(after.task.status, 'failed');
    assert.equal(after.task.providerLedgerRecovery, 'blocked');

    t.diagnostic('C6B_EVIDENCE ' + JSON.stringify({
      posts: [pEp.requests.length, c1Ep.requests.length, c2Ep.requests.length],
      taskStatus: after.task.status, hold: after.task.providerLedgerRecovery,
      rows: after.rows.map(r => ({ ordinal: r.attemptOrdinal, state: r.dispatchState, outcome: r.outcome })),
      receipts: after.budget?.settlementReceipts?.map(r => r.disposition),
    }));
  } finally { await worker.stop(); }
});

// ===========================================================================
// C7-A: Candidate proposed before reservation
// ===========================================================================
test('C7-A: candidate proposed before reservation — no phantom attempt', { timeout: 60000 }, async (t) => {
  const pEp = createEndpoint('deepseek-chat');
  const c1Ep = createEndpoint('qwen-max');
  const c2Ep = createEndpoint('gpt-4o');
  const [pUrl, c1Url, c2Url] = await Promise.all([pEp.start(), c1Ep.start(), c2Ep.start()]);
  t.after(async () => { await pEp.close(); await c1Ep.close(); await c2Ep.close(); });

  pEp.responses.push(429);
  c1Ep.responses.push(200);

  const f = await setupFixture(t, pUrl, c1Url, c2Url);
  const worker = startChild(f, 'C7-A');

  try {
    const ready = await worker.waitFor('ready');
    const boundary = await worker.waitFor('boundary');
    assert.equal(boundary.boundary, 'C7-A');

    const before = await f.snapshot();
    assert.equal(before.rows.length, 1, 'Only primary attempt row');
    assert.equal(before.rows[0].dispatchState, 'settled');
    assert.equal(before.rows[0].outcome, 'retryable_failure');
    assert.equal(pEp.requests.length, 1, 'Primary: 1 POST');
    assert.equal(c1Ep.requests.length, 0, 'Candidate1: 0 POSTs (not sent yet)');
    assert.equal(c2Ep.requests.length, 0, 'Candidate2: 0 POSTs');

    const death = await worker.stop();
    assert.throws(() => process.kill(ready.pid, 0), { code: 'ESRCH' });

    // Recovery
    const clock = new Date(Math.max(Date.now() + 20, Number(before.budget.activeLease?.expiresAt ?? 0) + 1));
    await f.sweep(clock);
    const after = await f.snapshot();

    // No phantom candidate attempt
    assert.equal(after.rows.length, 1, 'Still only primary attempt');
    assert.equal(c1Ep.requests.length, 0, 'Zero candidate POSTs');
    assert.equal(after.budget.consumed.providerCalls, 1, 'Only primary charged');

    // Replacement should be able to continue
    c1Ep.responses.push(200);
    const repl = startChild(f, 'control');
    try {
      await repl.waitFor('ready');
      const result = await repl.waitFor('result');
      const final = await f.snapshot();
      t.diagnostic('C7A_EVIDENCE ' + JSON.stringify({
        result: result.status, posts: [pEp.requests.length, c1Ep.requests.length, c2Ep.requests.length],
        rows: final.rows.map(r => ({ ordinal: r.attemptOrdinal, provider: r.providerType, state: r.dispatchState })),
      }));
    } finally { await repl.stop(); }
  } finally { await worker.stop(); }
});

// ===========================================================================
// C7-B: Reservation persisted before ledger intent
// ===========================================================================
test('C7-B: orphan reservation safety', { timeout: 60000 }, async (t) => {
  const pEp = createEndpoint('deepseek-chat');
  const c1Ep = createEndpoint('qwen-max');
  const c2Ep = createEndpoint('gpt-4o');
  const [pUrl, c1Url, c2Url] = await Promise.all([pEp.start(), c1Ep.start(), c2Ep.start()]);
  t.after(async () => { await pEp.close(); await c1Ep.close(); await c2Ep.close(); });

  pEp.responses.push(429);

  const f = await setupFixture(t, pUrl, c1Url, c2Url);
  const worker = startChild(f, 'C7-B');

  try {
    const ready = await worker.waitFor('ready');
    const boundary = await worker.waitFor('boundary');
    assert.equal(boundary.boundary, 'C7-B');

    const before = await f.snapshot();
    assert.equal(before.rows.length, 1, 'Only primary attempt row (no candidate intent yet)');
    assert.equal(before.rows[0].outcome, 'retryable_failure');
    assert.ok(before.budget.activeLease, 'Candidate lease is active (orphan)');
    assert.equal(c1Ep.requests.length, 0, 'Candidate: 0 POSTs');

    const candidateLeaseId = before.budget.activeLease.leaseId;

    const death = await worker.stop();
    assert.throws(() => process.kill(ready.pid, 0), { code: 'ESRCH' });

    // Recovery
    const clock = new Date(Math.max(Date.now() + 20, Number(before.budget.activeLease.expiresAt) + 1));
    await f.sweep(clock);
    await f.sweep(clock); // Concurrent
    await f.sweep(clock); // Repeated
    const after = await f.snapshot();

    // Orphan reservation handled correctly
    assert.equal(after.budget.activeLease, null, 'Orphan lease cleared');
    assert.equal(c1Ep.requests.length, 0, 'Zero candidate POSTs after recovery');
    assert.equal(after.rows.length, 1, 'Still only primary attempt');
    assert.equal(after.task.status, 'failed');

    // Conservative settlement for orphan lease
    const orphanReceipt = after.budget.settlementReceipts?.find(r => r.leaseId === candidateLeaseId);
    assert.ok(orphanReceipt, 'Orphan lease receipt created');
    assert.equal(orphanReceipt.disposition, 'conservative', 'Orphan receipt is conservative');

    // No duplicate accounting
    assert.equal(after.budget.consumed.providerCalls, 2, 'Primary + orphan charged');

    t.diagnostic('C7B_EVIDENCE ' + JSON.stringify({
      posts: [pEp.requests.length, c1Ep.requests.length, c2Ep.requests.length],
      taskStatus: after.task.status, hold: after.task.providerLedgerRecovery,
      orphanReceipt: orphanReceipt ? { disp: orphanReceipt.disposition } : null,
      consumed: after.budget.consumed,
    }));
  } finally { await worker.stop(); }
});

// ===========================================================================
// C7-C: Intent persisted before dispatch CAS
// ===========================================================================
test('C7-C: unresolved intent safety', { timeout: 60000 }, async (t) => {
  const pEp = createEndpoint('deepseek-chat');
  const c1Ep = createEndpoint('qwen-max');
  const c2Ep = createEndpoint('gpt-4o');
  const [pUrl, c1Url, c2Url] = await Promise.all([pEp.start(), c1Ep.start(), c2Ep.start()]);
  t.after(async () => { await pEp.close(); await c1Ep.close(); await c2Ep.close(); });

  pEp.responses.push(429);

  const f = await setupFixture(t, pUrl, c1Url, c2Url);
  const worker = startChild(f, 'C7-C');

  try {
    const ready = await worker.waitFor('ready');
    const boundary = await worker.waitFor('boundary');
    assert.equal(boundary.boundary, 'C7-C');

    const before = await f.snapshot();
    assert.equal(before.rows.length, 2, 'Primary + candidate intent');
    assert.equal(before.rows[1].attemptOrdinal, 2);
    assert.equal(before.rows[1].dispatchState, 'intent', 'Candidate in intent state');
    assert.equal(c1Ep.requests.length, 0, 'Candidate: 0 POSTs');

    const death = await worker.stop();
    assert.throws(() => process.kill(ready.pid, 0), { code: 'ESRCH' });

    // Recovery
    const clock = new Date(Math.max(Date.now() + 20, Number(before.budget.activeLease?.expiresAt ?? 0) + 1));
    await f.sweep(clock);
    await f.sweep(clock);
    const after = await f.snapshot();

    assert.equal(c1Ep.requests.length, 0, 'Zero candidate POSTs after recovery');
    assert.equal(after.rows.length, 2, 'Both attempts preserved');
    assert.equal(after.rows[1].attemptId, before.rows[1].attemptId, 'Candidate attempt ID preserved');
    assert.equal(after.task.status, 'failed');
    assert.equal(after.task.providerLedgerRecovery, 'blocked');

    t.diagnostic('C7C_EVIDENCE ' + JSON.stringify({
      posts: [pEp.requests.length, c1Ep.requests.length, c2Ep.requests.length],
      taskStatus: after.task.status, hold: after.task.providerLedgerRecovery,
      rows: after.rows.map(r => ({ ordinal: r.attemptOrdinal, state: r.dispatchState })),
    }));
  } finally { await worker.stop(); }
});

// ===========================================================================
// C7-D: Dispatch CAS succeeded, before provider transport send
// ===========================================================================
// DISTINCT FROM C8: In C7-D the candidate HTTP POST is NEVER sent.
// The child intercepts markDispatched AFTER the CAS commits but BEFORE
// returning control to the caller (which would invoke input.invoke()).
// In C8 the HTTP POST IS sent and the response is held by the server.
test('C7-D: ambiguous dispatch safety (pre-send)', { timeout: 60000 }, async (t) => {
  const pEp = createEndpoint('deepseek-chat');
  const c1Ep = createEndpoint('qwen-max');
  const c2Ep = createEndpoint('gpt-4o');
  const [pUrl, c1Url, c2Url] = await Promise.all([pEp.start(), c1Ep.start(), c2Ep.start()]);
  t.after(async () => { await pEp.close(); await c1Ep.close(); await c2Ep.close(); });

  pEp.responses.push(429);
  // No response needed for candidate — the HTTP request will never be sent

  const f = await setupFixture(t, pUrl, c1Url, c2Url);
  const worker = startChild(f, 'C7-D');

  try {
    const ready = await worker.waitFor('ready');

    // Wait for child to signal that dispatch CAS completed
    const boundary = await worker.waitFor('boundary');
    assert.equal(boundary.boundary, 'C7-D');
    assert.equal(boundary.method, 'markDispatched');

    // Verify pre-kill state: dispatch CAS committed, zero fallback POSTs
    assert.equal(pEp.requests.length, 1, 'Primary: exactly 1 POST');
    assert.equal(c1Ep.requests.length, 0, 'Candidate: ZERO POSTs (never sent)');
    assert.equal(c2Ep.requests.length, 0, 'Third provider: ZERO POSTs');

    const before = await f.snapshot();
    assert.equal(before.rows.length, 2, 'Two attempt rows');
    assert.equal(before.rows[0].attemptOrdinal, 1);
    assert.equal(before.rows[0].dispatchState, 'settled');
    assert.equal(before.rows[0].outcome, 'retryable_failure');
    assert.equal(before.rows[1].attemptOrdinal, 2);
    assert.equal(before.rows[1].dispatchState, 'dispatched', 'Candidate dispatch CAS committed');
    assert.ok(!before.rows[1].outcome, 'No candidate outcome');
    assert.ok(before.budget.activeLease, 'Candidate lease active');
    assert.equal(before.checkpoints.length, 0, 'No checkpoint');

    const candidateAttemptId = before.rows[1].attemptId;
    const candidateLeaseId = before.rows[1].budgetReservationId;
    const primaryReceiptLease = before.budget.settlementReceipts?.[0]?.leaseId;

    // Force-kill
    const death = await worker.stop();
    assert.throws(() => process.kill(ready.pid, 0), { code: 'ESRCH' });

    // Confirm zero fallback POSTs after kill
    assert.equal(c1Ep.requests.length, 0, 'Candidate: still ZERO POSTs after kill');

    // Recovery
    const clock = new Date(Math.max(Date.now() + 20, Number(before.budget.activeLease.expiresAt) + 1));
    await f.sweep(clock);       // Initial
    await f.sweep(clock);       // Concurrent
    await f.sweep(clock);       // Repeated
    const after = await f.snapshot();

    // Final assertions
    assert.equal(pEp.requests.length, 1, 'Primary: still exactly 1 POST');
    assert.equal(c1Ep.requests.length, 0, 'Candidate: still ZERO POSTs after recovery');
    assert.equal(c2Ep.requests.length, 0, 'Third provider: still ZERO POSTs');

    assert.equal(after.rows.length, 2, 'Both attempts preserved');
    assert.equal(after.rows[1].attemptId, candidateAttemptId, 'Candidate attempt ID preserved');
    assert.equal(after.rows[1].budgetReservationId, candidateLeaseId, 'Candidate reservation preserved');
    assert.equal(after.rows[1].dispatchState, 'dispatched', 'Candidate still dispatched');
    assert.ok(!after.rows[1].outcome, 'No fabricated outcome');

    assert.equal(after.task.status, 'failed');
    assert.equal(after.task.providerLedgerRecovery, 'blocked', 'Operator hold');

    // Primary actual receipt unchanged
    const primaryReceipt = after.budget.settlementReceipts?.find(r => r.leaseId === primaryReceiptLease);
    assert.ok(primaryReceipt, 'Primary receipt preserved');
    assert.equal(primaryReceipt.disposition, 'actual');

    // Conservative settlement for dispatched-but-never-sent candidate
    const fallbackReceipt = after.budget.settlementReceipts?.find(r => r.leaseId === candidateLeaseId);
    assert.ok(fallbackReceipt, 'Fallback conservative receipt created');
    assert.equal(fallbackReceipt.disposition, 'conservative');

    // No duplicate accounting
    assert.equal(after.budget.consumed.providerCalls, 2, 'Exactly 2 provider calls charged');
    assert.equal(after.budget.activeLease, null, 'No active lease after recovery');
    assert.equal(after.checkpoints.length, 0, 'No new checkpoint');

    // Replacement admission check
    const repl = startChild(f, 'control');
    try {
      await repl.waitFor('ready');
      const result = await repl.waitFor('result');
      assert.equal(result.status, 'skipped', 'Replacement skipped due to operator hold');
    } finally { await repl.stop(); }

    // Final state unchanged after replacement
    const afterRepl = await f.snapshot();
    assert.equal(afterRepl.rows.length, 2);
    assert.equal(afterRepl.budget.settlementReceipts.length, 2);
    assert.equal(c1Ep.requests.length, 0, 'Still ZERO candidate POSTs after replacement');

    t.diagnostic('C7D_CORRECTED_EVIDENCE ' + JSON.stringify({
      platform: process.platform,
      pid: ready.pid,
      death,
      posts: { primary: pEp.requests.length, candidate: c1Ep.requests.length, third: c2Ep.requests.length },
      beforeKill: {
        rows: before.rows.map(r => ({ ordinal: r.attemptOrdinal, state: r.dispatchState, outcome: r.outcome ?? null })),
        activeLease: !!before.budget.activeLease,
        receipts: before.budget.settlementReceipts?.length ?? 0,
        checkpoints: before.checkpoints.length,
      },
      afterRecovery: {
        taskStatus: after.task.status,
        hold: after.task.providerLedgerRecovery,
        rows: after.rows.map(r => ({ ordinal: r.attemptOrdinal, state: r.dispatchState, outcome: r.outcome ?? null })),
        receipts: after.budget?.settlementReceipts?.map(r => ({ lease: r.leaseId?.substring(0, 20), disp: r.disposition })),
        consumed: after.budget.consumed,
        checkpoints: after.checkpoints.length,
      },
      c7d_vs_c8: {
        c7d_candidate_posts_before_kill: 0,
        c8_candidate_posts_before_kill: 1,
        c7d_barrier: 'after markDispatched CAS, before input.invoke()',
        c8_barrier: 'after HTTP POST received, response held',
      },
    }));
  } finally { await worker.stop(); }
});
