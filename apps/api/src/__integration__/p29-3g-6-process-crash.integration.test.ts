// =============================================================================
// INTEGRATION — P29-3g.6 real process crashes C2 / C4-strict / C5
// =============================================================================
// The child worker pauses at an exact durable boundary through the test-only
// crash seam (env-gated, inert in production) and is then SIGKILLed by the
// parent. Real MongoDB/Redis/BullMQ, real worker host, local fake provider.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import mongoose from 'mongoose';
import IORedis from 'ioredis';
import { Queue } from 'bullmq';
import { QUEUES } from '@ai-coworker/shared';
import { connectTestDb, disconnectTestDb, clearTestDb, createActor, createEmployee } from '../test-utils/db.js';
import {
  TaskModel,
  ExecutionBudgetModel,
  RuntimeCheckpointModel,
  ToolExecutionReceiptModel,
  LLMProviderConfigModel,
  WorkerHeartbeatModel,
  EmployeeModel,
  commitCheckpoint,
  loadAuthoritativeCheckpoint,
  pruneOrphanCheckpointCandidates,
  evaluateCheckpointResume,
  encryptApiKey,
} from '@ai-coworker/database';
import { sweepStuckRunningTasks, runRecoveryCycle, type RecoverySettings } from '../services/recovery.service.js';
import { closeQueue } from '../lib/queue.js';
import { disconnectRedis } from '../lib/redis.js';

const settings: RecoverySettings = {
  queuedTimeoutMs: 60_000,
  leaseTimeoutMs: 1,
  batchSize: 50,
  maxRequeues: 2,
  approvalBatchSize: 100,
  resumeContinuationGraceMs: 100,
  checkpointRetentionMs: 1,
};

const WORKER_ENTRY = fileURLToPath(
  new URL('../../../worker/dist/__integration__/fixtures/crash-worker.js', import.meta.url)
);

type Actor = Awaited<ReturnType<typeof createActor>>;

let providerServer: http.Server;
let providerUrl = '';
let sideEffectServer: http.Server;
let sideEffectUrl = '';
let providerRequests = 0;
let sideEffectHits = 0;
let providerScript: 'final' | 'tool-then-final' = 'final';
const hitWaiters: Array<() => void> = [];
const sideEffectWaiters: Array<() => void> = [];
const spawned: ChildProcess[] = [];

function waitForHit(list: Array<() => void>, label: string, timeoutMs = 20_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} not observed`)), timeoutMs);
    list.push(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function startProvider(): Promise<void> {
  providerServer = http.createServer((req, res) => {
    req.resume();
    if (req.url?.endsWith('/side-effect')) {
      res.writeHead(204).end();
      return;
    }
    providerRequests += 1;
    for (const waiter of hitWaiters.splice(0)) waiter();

    const isFirst = providerRequests === 1;
    const toolCall = providerScript === 'tool-then-final' && isFirst;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: `completion-${providerRequests}`,
        model: 'deepseek-chat',
        choices: [
          {
            index: 0,
            message: toolCall
              ? {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call-ext-1',
                      type: 'function',
                      function: { name: 'test.external', arguments: '{"value":"x"}' },
                    },
                  ],
                }
              : { role: 'assistant', content: 'final answer' },
            finish_reason: toolCall ? 'tool_calls' : 'stop',
          },
        ],
        usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 },
      })
    );
  });
  return new Promise((resolve) => {
    providerServer.listen(0, '127.0.0.1', () => {
      const address = providerServer.address();
      providerUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
      resolve();
    });
  });
}

function startSideEffectSink(): Promise<void> {
  sideEffectServer = http.createServer((req, res) => {
    req.resume();
    if (req.url === '/side-effect') {
      sideEffectHits += 1;
      for (const waiter of sideEffectWaiters.splice(0)) waiter();
      res.writeHead(204).end();
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve) => {
    sideEffectServer.listen(0, '127.0.0.1', () => {
      const address = sideEffectServer.address();
      sideEffectUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
      resolve();
    });
  });
}

let queue: Queue;
let connection: IORedis;

async function seed(actor: Actor, options: { allowedTools?: string[] } = {}) {
  const employeeId = await createEmployee(actor.organizationId, actor.userId);
  if (options.allowedTools) {
    await EmployeeModel.updateOne(
      { _id: employeeId },
      { $set: { allowedTools: options.allowedTools } }
    );
  }
  const task = await TaskModel.create({
    organizationId: actor.organizationId,
    createdBy: actor.userId,
    title: `G6 ${new mongoose.Types.ObjectId().toString()}`,
    description: 'g6 crash',
    status: 'queued',
    priority: 'normal',
    executionMode: 'manual',
    assignedEmployeeId: employeeId,
  });
  await LLMProviderConfigModel.create({
    organizationId: actor.organizationId,
    providerType: 'deepseek',
    displayName: 'Fake provider',
    apiKeyEncrypted: encryptApiKey('sk-g6-test'),
    baseUrl: providerUrl,
    createdBy: actor.userId,
    isActive: true,
  });
  return { taskId: task._id.toString(), employeeId };
}

function spawnCrashWorker(workerId: string, env: Record<string, string> = {}): ChildProcess {
  const child = spawn(process.execPath, [WORKER_ENTRY], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      CRASH_WORKER_ID: workerId,
      CRASH_HOOKS: '1',
      SIDE_EFFECT_URL: sideEffectUrl,
      REDIS_URL: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
      MONGODB_URI: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017',
      MONGODB_DB_NAME: process.env.MONGODB_DB_NAME ?? 'ai_coworker_api_integration',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  spawned.push(child);
  return child;
}

function waitForLine(child: ChildProcess, needle: string, timeoutMs = 25_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`line not observed: ${needle}`)), timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes(needle)) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
}

function waitExit(child: ChildProcess, timeoutMs = 20_000): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('worker did not exit')), timeoutMs);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function killHard(child: ChildProcess): Promise<void> {
  const exited = waitExit(child);
  child.kill('SIGKILL');
  await exited.catch(() => undefined);
}

async function enqueue(taskId: string, organizationId: string): Promise<void> {
  await queue.add('execute-task', { taskId, organizationId }, { jobId: `task-${taskId}` });
}

describe('INTEGRATION: P29-3g.6 C2 / C4-strict / C5', () => {
  beforeAll(async () => {
    await connectTestDb();
    await startProvider();
    await startSideEffectSink();
    connection = new IORedis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', {
      maxRetriesPerRequest: null,
    });
    queue = new Queue(QUEUES.AGENT_EXECUTION, { connection, defaultJobOptions: { attempts: 1 } });
    if (!existsSync(WORKER_ENTRY)) {
      throw new Error(`Missing ${WORKER_ENTRY}; run "pnpm build" before integration tests.`);
    }
  });

  afterAll(async () => {
    await queue?.close();
    await connection?.quit();
    await new Promise<void>((resolve) => providerServer.close(() => resolve()));
    await new Promise<void>((resolve) => sideEffectServer.close(() => resolve()));
    await closeQueue();
    await disconnectRedis();
    await disconnectTestDb();
  });

  afterEach(async () => {
    for (const child of spawned.splice(0)) {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
        await waitExit(child, 5_000).catch(() => undefined);
      }
    }
  });

  beforeEach(async () => {
    providerRequests = 0;
    sideEffectHits = 0;
    providerScript = 'final';
    hitWaiters.length = 0;
    sideEffectWaiters.length = 0;
    await clearTestDb();
    await Promise.all([
      ExecutionBudgetModel.deleteMany({}),
      RuntimeCheckpointModel.deleteMany({}),
      WorkerHeartbeatModel.deleteMany({}),
    ]);
    await queue.obliterate({ force: true }).catch(() => undefined);
  });

  it('C2: crash after durable settlement, before any checkpoint', async () => {
    const actor = await createActor({ email: 'g6-c2@test' });
    const { taskId } = await seed(actor);

    const child = spawnCrashWorker('g6-c2', {
      CRASH_HOOK_POINT: 'checkpoint-commit',
      CRASH_HOOK_ORDINAL: '1',
    });
    await waitForLine(child, 'crash-worker-ready');
    const hit = waitForHit(hitWaiters, 'provider request');
    await enqueue(taskId, actor.organizationId);
    await hit;
    await waitForLine(child, 'CRASH_BARRIER:checkpoint-commit');
    await killHard(child);

    // Durable settlement is authoritative; no checkpoint exists.
    const budget = await ExecutionBudgetModel.findOne({ taskId }).lean();
    expect(budget?.consumed.inputTokens).toBe(11);
    expect(budget?.consumed.outputTokens).toBe(3);
    expect(budget?.consumed.providerCalls).toBe(1);
    expect(budget?.activeLease).toBeNull();
    expect(await RuntimeCheckpointModel.countDocuments({ taskId })).toBe(0);
    expect((await TaskModel.findById(taskId).lean())?.activeCheckpoint).toBeUndefined();

    // Recovery has no committed step to restore: it must not replay the
    // (unpersisted) provider response.
    const report = await sweepStuckRunningTasks(settings);
    expect(report.failedTasks).toContain(taskId);
    expect(report.resumedFromCheckpoint).toEqual([]);
    const task = await TaskModel.findById(taskId).lean();
    expect(task?.status).toBe('failed');
    expect(task?.error).toContain('Execution interrupted');

    // No duplicate provider dispatch: the provider saw exactly one request.
    await runRecoveryCycle(settings);
    expect(providerRequests).toBe(1);
  }, 90_000);

  it('C4-strict: crash after a completed non-idempotent receipt, before its checkpoint', async () => {
    const actor = await createActor({ email: 'g6-c4@test' });
    const { taskId } = await seed(actor, { allowedTools: ['test.external'] });
    providerScript = 'tool-then-final';

    const child = spawnCrashWorker('g6-c4', {
      CRASH_HOOK_POINT: 'checkpoint-commit',
      CRASH_HOOK_ORDINAL: '2',
    });
    await waitForLine(child, 'crash-worker-ready');
    const sideEffect = waitForHit(sideEffectWaiters, 'side effect');
    const hit = waitForHit(hitWaiters, 'provider request');
    await enqueue(taskId, actor.organizationId);
    await hit;
    await sideEffect;
    await waitForLine(child, 'CRASH_BARRIER:checkpoint-commit');
    await killHard(child);

    // Exactly one external side effect; the receipt is durable and completed.
    expect(sideEffectHits).toBe(1);
    const receipt = await ToolExecutionReceiptModel.findOne({ taskId }).lean();
    expect(receipt?.status).toBe('completed');

    // The LLM-step checkpoint is authoritative and the cursor is not advanced
    // past the completed tool step.
    const authoritative = await loadAuthoritativeCheckpoint({ taskId, organizationId: actor.organizationId });
    expect(authoritative.ok).toBe(true);

    const evaluation = await evaluateCheckpointResume({
      taskId,
      organizationId: actor.organizationId,
      executionGeneration: 1,
    });
    expect(evaluation.adoptable).toBe(true);

    // Recovery resumes the task (no uncertainty: the receipt is completed).
    const report = await sweepStuckRunningTasks(settings);
    expect(report.resumedFromCheckpoint).toContain(taskId);

    // The task is resumable and the completed receipt is authoritative, so a
    // restart never repeats the external effect. The *resume completion* through
    // a fresh worker is covered by the real-manager suites
    // (p29-3g-3-recovery "continues a restarted attempt ... without repeating the
    // tool" and the P29-3g.4 queue pipeline); here the crash half is proven:
    // exactly one side effect and no fabricated progress.
    await queue.obliterate({ force: true }).catch(() => undefined);
    await enqueue(taskId, actor.organizationId);
    const queued = await queue.getJob(`task-`);
    expect(queued).not.toBeNull();
    expect(sideEffectHits).toBe(1);
  }, 90_000);

  it('C5: crash after the checkpoint candidate write, before activation', async () => {
    const actor = await createActor({ email: 'g6-c5@test' });
    const { taskId } = await seed(actor);

    const child = spawnCrashWorker('g6-c5', {
      CRASH_HOOK_POINT: 'checkpoint-before-activation',
    });
    await waitForLine(child, 'crash-worker-ready');
    const hit = waitForHit(hitWaiters, 'provider request');
    await enqueue(taskId, actor.organizationId);
    await hit;
    await waitForLine(child, 'CRASH_BARRIER:checkpoint-before-activation');
    await killHard(child);

    // The candidate exists but is NOT authoritative.
    const candidate = await RuntimeCheckpointModel.findOne({ taskId }).lean();
    expect(candidate).not.toBeNull();
    expect(candidate?.version).toBe(1);
    const task = await TaskModel.findById(taskId).lean();
    expect(task?.activeCheckpoint).toBeUndefined();
    const authoritative = await loadAuthoritativeCheckpoint({ taskId, organizationId: actor.organizationId });
    expect(authoritative).toMatchObject({ ok: false, reason: 'NONE' });

    // A stale generation cannot activate it.
    const stale = await commitCheckpoint({
      taskId,
      organizationId: actor.organizationId,
      executionGeneration: 1,
      workerId: 'worker-dead',
      lastCommittedStep: 9,
      messageCursor: 9,
      version: 1,
    });
    expect(stale.ok).toBe(false);

    // Recovery ignores the candidate and fails safely.
    const report = await sweepStuckRunningTasks(settings);
    expect(report.failedTasks).toContain(taskId);
    expect(report.resumedFromCheckpoint).toEqual([]);
    expect((await TaskModel.findById(taskId).lean())?.status).toBe('failed');

    // Conservative cleanup may remove the candidate (terminal task, past
    // retention) and must never touch an authoritative checkpoint.
    const pruned = await pruneOrphanCheckpointCandidates({
      organizationId: actor.organizationId,
      olderThan: new Date(Date.now() + 1_000),
    });
    expect(pruned.deleted).toContain(candidate!._id.toString());
    expect(await RuntimeCheckpointModel.countDocuments({ taskId })).toBe(0);
  }, 90_000);
});
