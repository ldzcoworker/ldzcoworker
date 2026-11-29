// =============================================================================
// Multi-provider C8 crash test (P29-5.2B.3c Gate B.1)
// =============================================================================
// Verifies real forced process termination after fallback HTTP server receives
// the complete POST body. Uses three independent provider endpoints.
//
// Reuses: recoveryFixture, barrier helpers from pinned-recovery.mjs
// Extends: B.2c provider-recovery-crash.test.mjs pattern for multi-provider

// Load worker test environment FIRST (sets all required config env vars)
import '../dist/test-utils/env.js';
// Validate dedicated service ports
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

// Provider targets
const PRIMARY = { providerType: 'deepseek', modelId: 'deepseek-chat' };
const CANDIDATE_1 = { providerType: 'qwen', modelId: 'qwen-max' };
const CANDIDATE_2 = { providerType: 'openai', modelId: 'gpt-4o' };

// ---------------------------------------------------------------------------
// Independent HTTP endpoint factory with response-hold capability
// ---------------------------------------------------------------------------
function createProviderEndpoint(label) {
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

    if (bodyReceivedResolve) {
      bodyReceivedResolve();
      bodyReceivedResolve = null;
    }

    const status = responses.shift() ?? 200;
    const usage = { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 };

    if (holdResponse) {
      await new Promise((release) => { releaseHeld = release; });
    }

    if (status === 429) {
      res.writeHead(429, {
        'content-type': 'application/json',
        'retry-after': '0',
        'x-ratelimit-remaining': '0',
      }).end(JSON.stringify({
        error: { message: 'rate limited', type: 'rate_limit_error', code: 'rate_limit_exceeded' },
        usage,
      }));
    } else {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        id: `completion-${label}-${requests.length}`,
        model: label,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: `${label} result` } }],
        usage,
      }));
    }
  });

  return {
    requests, responses, server, holdResponse,
    setHold(hold) { holdResponse = hold; },
    release() { if (releaseHeld) { releaseHeld(); releaseHeld = null; } },
    resetBodyReceived() { bodyReceived = new Promise((r) => { bodyReceivedResolve = r; }); },
    get bodyReceived() { return bodyReceived; },
    start: () => new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        resolve(`http://127.0.0.1:${addr.port}`);
      });
    }),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// ---------------------------------------------------------------------------
// Test fixture setup
// ---------------------------------------------------------------------------
async function setupMultiProviderFixture(t, primaryEp, candidate1Ep, candidate2Ep) {
  assert.ok(process.env.MONGODB_URI && process.env.REDIS_URL);
  assert.match(process.env.MONGODB_DB_NAME ?? '', /_(test|integration)$/);

  const dbName = 'mp_c8_' + new mongoose.Types.ObjectId().toString() + '_test';
  await mongoose.connect(process.env.MONGODB_URI, { dbName });
  assert.equal(mongoose.connection.name, dbName);
  await connectRedis();
  await prepareAttemptIndexes();

  const userId = new mongoose.Types.ObjectId();
  const orgId = new mongoose.Types.ObjectId();

  // Create employee with fallback policy
  const employee = await EmployeeModel.create({
    organizationId: orgId,
    name: 'C8 Test Agent',
    slug: 'c8-test-agent',
    modelName: 'deepseek-chat',
    systemPrompt: 'You are a test assistant.',
    providerType: 'deepseek',
    temperature: 0.5,
    maxTokens: 512,
    allowedTools: [],
    memoryScopes: ['employee', 'task'],
    maxSteps: 5,
    timeoutSeconds: 60,
    maxCostUsd: 1,
    status: 'active',
    createdBy: userId,
    version: 1,
    providerFallback: { enabled: true, candidates: [CANDIDATE_1, CANDIDATE_2] },
  });

  const snapshot = await snapshotEmployeeVersion({ employee, changeType: 'create' });
  const sessionId = new mongoose.Types.ObjectId().toString();
  const marker = ['v2', sessionId, employee.id, snapshot.version, snapshot.fingerprint].join(':');

  const task = await TaskModel.create({
    organizationId: orgId,
    createdBy: userId,
    title: 'C8 crash test',
    description: 'multi-provider C8 verification',
    status: 'queued',
    priority: 'normal',
    executionMode: 'manual',
    assignedEmployeeId: employee._id,
    providerLedgerSessionV1: marker,
  });

  // Create provider configs
  for (const [target, ep] of [[PRIMARY, primaryEp], [CANDIDATE_1, candidate1Ep], [CANDIDATE_2, candidate2Ep]]) {
    const url = typeof ep === 'string' ? ep : ep.url;
    await LLMProviderConfigModel.create({
      organizationId: orgId,
      providerType: target.providerType,
      displayName: `C8 ${target.providerType}`,
      apiKeyEncrypted: encryptApiKey('c8-test-key'),
      baseUrl: url,
      createdBy: userId,
      isActive: true,
    });
  }

  // Create model profiles for candidates
  for (const target of [CANDIDATE_1, CANDIDATE_2]) {
    await ModelProfileModel.findOneAndUpdate(
      { providerType: target.providerType, modelId: target.modelId },
      {
        providerType: target.providerType, modelId: target.modelId,
        displayName: `${target.providerType} ${target.modelId}`,
        status: 'available',
        modalities: { input: ['text'], output: ['text'] },
        pricing: { currency: 'USD', inputPer1M: 3, outputPer1M: 12, source: 'static', updatedAt: new Date() },
        limits: { contextWindow: 32000, maxOutputTokens: 4096 },
        capabilities: { toolCalling: true },
      },
      { upsert: true, new: true },
    );
  }

  const scope = { taskId: task.id, organizationId: orgId.toString() };
  const snapshotFn = async () => ({
    task: await TaskModel.findById(task.id).lean(),
    session: await AgentSessionModel.findById(sessionId).lean(),
    budget: await ExecutionBudgetModel.findOne(scope).lean(),
    rows: await ProviderAttemptModel.find(scope).sort({ attemptOrdinal: 1 }).lean(),
    checkpoints: await RuntimeCheckpointModel.find(scope).lean(),
  });

  t.after(async () => {
    await closeQueue().catch(() => {});
    await disconnectRedis().catch(() => {});
    assert.equal(mongoose.connection.name, dbName);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  return {
    dbName, task, scope, sessionId, orgId, employee, snapshot: snapshotFn,
    sweep: async (at) => {
      const s = await snapshotFn();
      const now = at ?? new Date(Math.max(Date.now() + 20, Number(s.budget?.activeLease?.expiresAt ?? 0) + 1));
      return sweepStuckRunningTasks({ ...DEFAULT_RECOVERY_SETTINGS, leaseTimeoutMs: 1 }, now);
    },
  };
}

// ---------------------------------------------------------------------------
// Child process management
// ---------------------------------------------------------------------------
function startChild(f, boundary) {
  const child = spawn(process.execPath, [CHILD_ENTRY], {
    shell: false,
    windowsHide: true,
    env: { ...process.env, MONGODB_DB_NAME: f.dbName },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const events = [];
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-3000); });
  const exit = once(child, 'exit').then(([code, signal]) => ({ code, signal, at: new Date().toISOString() }));

  function waitFor(event) {
    return new Promise((resolve, reject) => {
      const finish = (fn, value) => {
        clearTimeout(timer);
        child.off('message', onMessage);
        child.off('exit', onExit);
        child.off('error', onError);
        fn(value);
      };
      const onMessage = (msg) => {
        if (msg.event === event) finish(resolve, msg);
        if (msg.event === 'failure') finish(reject, Error(msg.message));
      };
      const onExit = () => finish(reject, Error('Child exited before ' + event + ': ' + stderr));
      const onError = (e) => finish(reject, e);
      const timer = setTimeout(() => finish(reject, Error('Missing child event ' + event)), 30000);
      child.on('message', onMessage);
      child.once('exit', onExit);
      child.once('error', onError);
      const seen = events.find((msg) => msg.event === event || msg.event === 'failure');
      if (seen) onMessage(seen);
      else if (child.exitCode !== null || child.signalCode !== null) onExit();
    });
  }

  child.on('message', (msg) => events.push(msg));
  child.send({ boundary, task: { taskId: f.task.id, organizationId: f.orgId.toString() }, dbName: f.dbName });

  return {
    child, exit, events, waitFor,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) assert.ok(child.kill('SIGKILL'));
      return exit;
    },
  };
}

// ===========================================================================
// TESTS
// ===========================================================================

// ---------------------------------------------------------------------------
// Control: Normal multi-provider fallback execution
// ---------------------------------------------------------------------------
test('C8 control: normal multi-provider fallback execution', { timeout: 60000 }, async (t) => {
  const primaryEp = createProviderEndpoint('deepseek-chat');
  const candidate1Ep = createProviderEndpoint('qwen-max');
  const candidate2Ep = createProviderEndpoint('gpt-4o');

  const primaryUrl = await primaryEp.start();
  const candidate1Url = await candidate1Ep.start();
  const candidate2Url = await candidate2Ep.start();

  t.after(async () => {
    await primaryEp.close();
    await candidate1Ep.close();
    await candidate2Ep.close();
  });

  primaryEp.responses.push(429); // Primary returns metered 429
  candidate1Ep.responses.push(200); // Candidate succeeds

  const f = await setupMultiProviderFixture(t, primaryUrl, candidate1Url, candidate2Url);
  const worker = startChild(f, 'control');

  try {
    const ready = await worker.waitFor('ready');
    assert.ok(ready.workerId);

    const result = await worker.waitFor('result');
    assert.equal(result.status, 'completed', 'Task should complete via fallback');

    const finalState = await f.snapshot();

    // Verify HTTP counts
    assert.equal(primaryEp.requests.length, 1, 'Primary: exactly 1 POST');
    assert.equal(candidate1Ep.requests.length, 1, 'Candidate1: exactly 1 POST');
    assert.equal(candidate2Ep.requests.length, 0, 'Candidate2: zero POSTs');

    // Verify attempt ledger
    assert.equal(finalState.rows.length, 2, 'Two attempt rows');
    assert.equal(finalState.rows[0].attemptOrdinal, 1);
    assert.equal(finalState.rows[0].providerType, 'deepseek');
    assert.equal(finalState.rows[0].dispatchState, 'settled');
    assert.equal(finalState.rows[0].outcome, 'retryable_failure');
    assert.equal(finalState.rows[1].attemptOrdinal, 2);
    assert.equal(finalState.rows[1].providerType, 'qwen');
    assert.equal(finalState.rows[1].dispatchState, 'settled');
    assert.equal(finalState.rows[1].outcome, 'success');

    // Distinct leases
    assert.notEqual(finalState.rows[0].budgetReservationId, finalState.rows[1].budgetReservationId);

    // Budget accounting
    assert.equal(finalState.budget.consumed.providerCalls, 2);
    assert.equal(finalState.budget.settlementReceipts.length, 2);
    assert.ok(finalState.budget.settlementReceipts.every(r => r.disposition === 'actual'));

    // Checkpoint committed
    assert.ok(finalState.checkpoints.length >= 1, 'Authoritative checkpoint committed');

    t.diagnostic('C8_CONTROL_EVIDENCE ' + JSON.stringify({
      posts: [primaryEp.requests.length, candidate1Ep.requests.length, candidate2Ep.requests.length],
      rows: finalState.rows.map(r => ({ ordinal: r.attemptOrdinal, provider: r.providerType, state: r.dispatchState, outcome: r.outcome })),
      budget: { calls: finalState.budget.consumed.providerCalls, receipts: finalState.budget.settlementReceipts.length },
      checkpoints: finalState.checkpoints.length,
    }));
  } finally {
    await worker.stop();
  }
});

// ---------------------------------------------------------------------------
// C8: Real forced termination after fallback remote receipt
// ---------------------------------------------------------------------------
test('C8: real forced termination after fallback remote receipt', { timeout: 60000 }, async (t) => {
  const primaryEp = createProviderEndpoint('deepseek-chat');
  const candidate1Ep = createProviderEndpoint('qwen-max');
  const candidate2Ep = createProviderEndpoint('gpt-4o');

  const primaryUrl = await primaryEp.start();
  const candidate1Url = await candidate1Ep.start();
  const candidate2Url = await candidate2Ep.start();

  t.after(async () => {
    candidate1Ep.release(); // Ensure held response is released during cleanup
    await primaryEp.close();
    await candidate1Ep.close();
    await candidate2Ep.close();
  });

  // Primary returns metered 429
  primaryEp.responses.push(429);
  // Candidate endpoint holds its response (parent controls release)
  candidate1Ep.responses.push(200);
  candidate1Ep.setHold(true);
  candidate1Ep.resetBodyReceived();

  const f = await setupMultiProviderFixture(t, primaryUrl, candidate1Url, candidate2Url);
  const worker = startChild(f, 'C8');

  try {
    // Stage 1: Wait for worker ready
    const ready = await worker.waitFor('ready');
    assert.ok(ready.workerId);

    // Stage 2: Wait for fallback POST to be received by the independent endpoint
    await candidate1Ep.bodyReceived;

    // Verify primary completed
    assert.equal(primaryEp.requests.length, 1, 'Primary: exactly 1 POST');
    assert.equal(candidate1Ep.requests.length, 1, 'Candidate1: exactly 1 POST received');
    assert.equal(candidate2Ep.requests.length, 0, 'Candidate2: zero POSTs');

    // The child is now hanging waiting for the fallback HTTP response.
    // We need to verify that the dispatch CAS has been committed before killing.
    // Poll until the fallback attempt row appears as 'dispatched'.
    let dispatched = false;
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 500));
      const state = await f.snapshot();
      if (state.rows.length >= 2 && state.rows[1]?.dispatchState === 'dispatched') {
        dispatched = true;
        break;
      }
    }
    assert.ok(dispatched, 'Fallback attempt must be dispatched before kill');

    // Verify durable state BEFORE termination
    const beforeKill = await f.snapshot();
    assert.equal(beforeKill.task.status, 'running');
    assert.equal(beforeKill.rows.length, 2, 'Two attempt rows exist');
    assert.equal(beforeKill.rows[0].attemptOrdinal, 1);
    assert.equal(beforeKill.rows[0].dispatchState, 'settled');
    assert.equal(beforeKill.rows[0].outcome, 'retryable_failure');
    assert.equal(beforeKill.rows[1].attemptOrdinal, 2);
    assert.equal(beforeKill.rows[1].dispatchState, 'dispatched');
    assert.ok(!beforeKill.rows[1].outcome, 'No fallback outcome yet');
    assert.ok(beforeKill.budget.activeLease, 'Fallback lease is active');
    assert.notEqual(beforeKill.rows[0].budgetReservationId, beforeKill.rows[1].budgetReservationId);
    assert.equal(beforeKill.checkpoints.length, 0, 'No checkpoint advanced');

    const fallbackLeaseId = beforeKill.budget.activeLease.leaseId;
    const primaryReceiptLease = beforeKill.budget.settlementReceipts?.[0]?.leaseId;

    // Stage 3: Force-kill the worker
    const death = await worker.stop();
    assert.throws(() => process.kill(ready.pid, 0), { code: 'ESRCH' }, 'Process must be dead');

    // Stage 4: Recovery
    const clock = new Date(Math.max(Date.now() + 20, Number(beforeKill.budget.activeLease.expiresAt) + 1));

    // Initial recovery
    const report1 = await f.sweep(clock);
    // Concurrent recovery
    const report2 = await f.sweep(clock);
    // Repeated recovery
    const report3 = await f.sweep(clock);

    const afterRecovery = await f.snapshot();

    // Release the held response (server discards it since worker is dead)
    candidate1Ep.release();

    // Stage 5: Final assertions
    // HTTP counts unchanged
    assert.equal(primaryEp.requests.length, 1, 'Primary: still exactly 1 POST');
    assert.equal(candidate1Ep.requests.length, 1, 'Candidate1: still exactly 1 POST');
    assert.equal(candidate2Ep.requests.length, 0, 'Candidate2: still zero POSTs');

    // Task disposition
    assert.equal(afterRecovery.task.status, 'failed');
    assert.equal(afterRecovery.task.providerLedgerRecovery, 'blocked');

    // Attempt identities preserved
    assert.equal(afterRecovery.rows.length, 2);
    assert.equal(afterRecovery.rows[0].attemptId, beforeKill.rows[0].attemptId, 'Primary attempt ID preserved');
    assert.equal(afterRecovery.rows[1].attemptId, beforeKill.rows[1].attemptId, 'Fallback attempt ID preserved');
    assert.equal(afterRecovery.rows[1].budgetReservationId, fallbackLeaseId, 'Fallback reservation ID preserved');
    assert.equal(afterRecovery.rows[1].dispatchState, 'dispatched', 'Fallback still dispatched (not settled)');
    assert.ok(!afterRecovery.rows[1].outcome, 'No fabricated outcome');

    // Accounting: primary actual receipt unchanged, fallback conservative settlement
    assert.equal(afterRecovery.budget.activeLease, null, 'No active lease after recovery');
    assert.equal(afterRecovery.budget.settlementReceipts.length, 2, 'Two receipts total');

    const primaryReceipt = afterRecovery.budget.settlementReceipts.find(r => r.leaseId === primaryReceiptLease);
    assert.ok(primaryReceipt, 'Primary receipt preserved');
    assert.equal(primaryReceipt.disposition, 'actual', 'Primary receipt is actual');

    const fallbackReceipt = afterRecovery.budget.settlementReceipts.find(r => r.leaseId === fallbackLeaseId);
    assert.ok(fallbackReceipt, 'Fallback receipt created by recovery');
    assert.equal(fallbackReceipt.disposition, 'conservative', 'Fallback receipt is conservative');

    // No duplicate accounting
    assert.equal(afterRecovery.budget.consumed.providerCalls, 2, 'Exactly 2 provider calls charged');

    // No checkpoint advancement
    assert.equal(afterRecovery.checkpoints.length, 0, 'No new checkpoint');

    // Concurrent recovery convergence
    assert.deepEqual(report1.errors ?? [], []);
    assert.deepEqual(report2.errors ?? [], []);
    assert.deepEqual(report3.errors ?? [], []);

    // Replacement process startup
    const replacement = startChild(f, 'replacement');
    try {
      const nextReady = await replacement.waitFor('ready');
      assert.notEqual(nextReady.workerId, ready.workerId);
      const replResult = await replacement.waitFor('result');
      assert.equal(replResult.status, 'skipped', 'Replacement skips due to operator hold');
      const replExit = await replacement.exit;
      assert.equal(replExit.code, 0);
    } finally {
      await replacement.stop();
    }

    // Final state unchanged after replacement
    const afterReplacement = await f.snapshot();
    assert.deepEqual(afterReplacement.rows, afterRecovery.rows);
    assert.equal(afterReplacement.budget.settlementReceipts.length, 2);
    assert.equal(afterReplacement.budget.consumed.providerCalls, 2);

    t.diagnostic('C8_CRASH_EVIDENCE ' + JSON.stringify({
      platform: process.platform,
      ready: { pid: ready.pid, workerId: ready.workerId },
      death,
      parent: process.pid,
      beforeKill: {
        taskStatus: beforeKill.task.status,
        rows: beforeKill.rows.map(r => ({ ordinal: r.attemptOrdinal, state: r.dispatchState, outcome: r.outcome })),
        activeLease: !!beforeKill.budget.activeLease,
        receipts: beforeKill.budget.settlementReceipts?.length ?? 0,
        checkpoints: beforeKill.checkpoints.length,
      },
      afterRecovery: {
        taskStatus: afterRecovery.task.status,
        hold: afterRecovery.task.providerLedgerRecovery,
        rows: afterRecovery.rows.map(r => ({ ordinal: r.attemptOrdinal, state: r.dispatchState, outcome: r.outcome })),
        activeLease: !!afterRecovery.budget.activeLease,
        receipts: afterRecovery.budget.settlementReceipts.map(r => ({ lease: r.leaseId, disp: r.disposition })),
        consumed: afterRecovery.budget.consumed,
        checkpoints: afterRecovery.checkpoints.length,
      },
      posts: [primaryEp.requests.length, candidate1Ep.requests.length, candidate2Ep.requests.length],
    }));
  } finally {
    candidate1Ep.release();
    await worker.stop();
  }
});
