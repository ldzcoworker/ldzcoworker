// =============================================================================
// INTEGRATION — P29-3g.5 real process-level crash / restart (C1, C3, C7, C8)
// =============================================================================
// Spawns the real worker process (`dist/__integration__/fixtures/crash-worker.js`)
// against real MongoDB/Redis/BullMQ and a local fake provider. The parent kills
// the process at explicit barriers reported by the fake provider / fake tool.
//
// Prerequisite: `pnpm build` (the fixture is compiled into apps/worker/dist).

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
  ToolExecutionReceiptModel,
  LLMProviderConfigModel,
  ExecutionBudgetModel,
  RuntimeCheckpointModel,
  WorkerHeartbeatModel,
  EmployeeModel,
  encryptApiKey,
  claimTaskExecution,
} from '@ai-coworker/database';
import { sweepStuckRunningTasks, type RecoverySettings } from '../services/recovery.service.js';
import { closeQueue } from '../lib/queue.js';
import { disconnectRedis } from '../lib/redis.js';

const settings: RecoverySettings = {
  queuedTimeoutMs: 60_000,
  leaseTimeoutMs: 60_000,
  batchSize: 50,
  maxRequeues: 2,
  approvalBatchSize: 100,
  resumeContinuationGraceMs: 100,
};

// Crash tests age their own state, so any running task is immediately eligible.
const crashSettings: RecoverySettings = { ...settings, leaseTimeoutMs: 1 };

const WORKER_ENTRY = fileURLToPath(
  new URL('../../../worker/dist/__integration__/fixtures/crash-worker.js', import.meta.url)
);

type Actor = Awaited<ReturnType<typeof createActor>>;

// -----------------------------------------------------------------------------
// Fake provider (OpenAI-compatible) + side-effect sink
// -----------------------------------------------------------------------------

let providerServer: http.Server;
let providerUrl = '';
let sideEffectServer: http.Server;
let sideEffectUrl = '';
let providerRequests = 0;
let sideEffectHits = 0;
let providerMode: 'hang' | 'respond' | 'release' = 'respond';
let releaseProvider: (() => void) | null = null;
const providerHitWaiters: Array<() => void> = [];
const sideEffectWaiters: Array<() => void> = [];

function waitForProviderHit(timeoutMs = 20_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('provider request not observed')), timeoutMs);
    providerHitWaiters.push(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function waitForSideEffect(timeoutMs = 20_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('side effect not observed')), timeoutMs);
    sideEffectWaiters.push(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function startFakeProvider(): Promise<void> {
  providerServer = http.createServer((req, res) => {
    req.resume();
    if (req.url?.endsWith('/side-effect')) {
      res.writeHead(204).end();
      return;
    }
    providerRequests += 1;
    for (const waiter of providerHitWaiters.splice(0)) waiter();

    const respond = () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'completion-1',
          model: 'deepseek-chat',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call-ext-1',
                    type: 'function',
                    function: { name: 'test.external', arguments: '{"value":"x"}' },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 },
        })
      );
    };

    if (providerMode === 'hang') return; // never responds (worker will be killed)
    if (providerMode === 'release') {
      releaseProvider = respond;
      return;
    }
    respond();
  });
  return new Promise((resolve) => {
    providerServer.listen(0, '127.0.0.1', () => {
      const address = providerServer.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      providerUrl = `http://127.0.0.1:${port}`;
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
      const port = typeof address === 'object' && address ? address.port : 0;
      sideEffectUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
}

// -----------------------------------------------------------------------------
// Seeding / process management
// -----------------------------------------------------------------------------

let queue: Queue;
let connection: IORedis;
const spawned: ChildProcess[] = [];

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
    title: `Crash ${new mongoose.Types.ObjectId().toString()}`,
    description: 'process crash test',
    status: 'queued',
    priority: 'normal',
    executionMode: 'manual',
    assignedEmployeeId: employeeId,
  });
  await LLMProviderConfigModel.create({
    organizationId: actor.organizationId,
    providerType: 'deepseek',
    displayName: 'Fake provider',
    apiKeyEncrypted: encryptApiKey('sk-crash-test'),
    baseUrl: providerUrl,
    createdBy: actor.userId,
    isActive: true,
  });
  return { taskId: task._id.toString(), employeeId };
}

function spawnWorker(workerId: string): ChildProcess {
  const child = spawn(process.execPath, [WORKER_ENTRY], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      CRASH_WORKER_ID: workerId,
      SIDE_EFFECT_URL: sideEffectUrl,
      REDIS_URL: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
      MONGODB_URI: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017',
      MONGODB_DB_NAME: process.env.MONGODB_DB_NAME ?? 'ai_coworker_api_integration',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  spawned.push(child);
  return child;
}

function waitReady(child: ChildProcess, timeoutMs = 25_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('worker did not become ready')), timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('crash-worker-ready')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`worker exited before ready (${code})`));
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

async function enqueue(taskId: string, organizationId: string): Promise<void> {
  await queue.add('execute-task', { taskId, organizationId }, { jobId: `task-${taskId}` });
}

async function killHard(child: ChildProcess): Promise<void> {
  const exited = waitExit(child);
  child.kill('SIGKILL');
  await exited.catch(() => undefined);
}

describe('INTEGRATION: process-level crash/restart', () => {
  beforeAll(async () => {
    await connectTestDb();
    await startFakeProvider();
    await startSideEffectSink();
    connection = new IORedis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', {
      maxRetriesPerRequest: null,
    });
    queue = new Queue(QUEUES.AGENT_EXECUTION, {
      connection,
      defaultJobOptions: { attempts: 1 },
    });
    if (!existsSync(WORKER_ENTRY)) {
      throw new Error(
        `Missing ${WORKER_ENTRY}. Run "pnpm build" before integration tests (process-level crash tests need the compiled worker).`
      );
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
    // Never leak a child process across tests (a lingering worker would consume
    // the next test's job and make the crash window ambiguous).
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
    providerMode = 'respond';
    releaseProvider = null;
    providerHitWaiters.length = 0;
    sideEffectWaiters.length = 0;
    await clearTestDb();
    await Promise.all([
      ExecutionBudgetModel.deleteMany({}),
      RuntimeCheckpointModel.deleteMany({}),
      WorkerHeartbeatModel.deleteMany({}),
    ]);
    await queue.obliterate({ force: true }).catch(() => undefined);
  });

  it('C1: worker SIGKILLed during the provider request leaves a reconcilable reservation', async () => {
    const actor = await createActor({ email: 'crash-c1@test' });
    const { taskId } = await seed(actor);
    providerMode = 'hang';

    const child = spawnWorker('crash-c1');
    await waitReady(child);
    const hit = waitForProviderHit();
    await enqueue(taskId, actor.organizationId);
    await hit;

    await killHard(child);

    // No settlement happened: the reservation is still held, nothing committed.
    let budget = await ExecutionBudgetModel.findOne({ taskId }).lean();
    expect(budget?.activeLease).not.toBeNull();
    expect(budget?.consumed.providerCalls).toBe(0);
    const task = await TaskModel.findById(taskId).lean();
    expect(task?.status).toBe('running');
    expect(task?.activeCheckpoint).toBeUndefined();

    // Recovery skips a live lease, then reconciles it conservatively once the TTL
    // has elapsed in wall-clock terms (simulated by aging the persisted expiry).
    const skipped = await sweepStuckRunningTasks(crashSettings);
    expect(skipped.skippedBudgetLease).toBeGreaterThanOrEqual(1);

    await ExecutionBudgetModel.updateOne(
      { taskId },
      { $set: { 'activeLease.expiresAt': new Date(Date.now() - 1_000) } }
    );
    const reconciled = await sweepStuckRunningTasks(crashSettings);
    expect(reconciled.reconciledBudgets).toContain(taskId);

    budget = await ExecutionBudgetModel.findOne({ taskId }).lean();
    expect(budget?.activeLease).toBeNull();
    // Either settled conservatively or still reserved: never silently reset.
    expect((budget?.consumed.providerCalls ?? 0) + (budget?.activeLease ? 1 : 0)).toBeGreaterThanOrEqual(1);
    expect(budget?.consumed.providerCalls).toBe(1);
    // Generation untouched: the stale worker never committed.
    expect(budget?.executionGeneration).toBe(1);
  }, 90_000);

  it('C3/C4: worker SIGKILLed during a non-cooperative external tool; side effect occurs exactly once', async () => {
    const actor = await createActor({ email: 'crash-c3@test' });
    const { taskId } = await seed(actor, { allowedTools: ['test.external'] });
    const child = spawnWorker('crash-c3');
    await waitReady(child);
    const sideEffect = waitForSideEffect();
    const hit = waitForProviderHit();
    await enqueue(taskId, actor.organizationId);
    await hit;
    await sideEffect;

    await killHard(child);

    // The external effect happened once; the receipt is still running.
    expect(sideEffectHits).toBe(1);
    const receipt = await ToolExecutionReceiptModel.findOne({ taskId }).lean();
    expect(receipt?.status).toBe('running');

    // The dead process' leases are stale; age them so recovery proceeds
    // (recovery correctly skips live side-effect and budget leases).
    await TaskModel.updateOne(
      { _id: taskId },
      { $set: { executionLockedUntil: new Date(Date.now() - 1_000) } }
    );
    await ExecutionBudgetModel.updateOne(
      { taskId },
      { $set: { 'activeLease.expiresAt': new Date(Date.now() - 1_000) } }
    );

    // Recovery refuses unsafe replay and marks the receipt uncertain.
    const report = await sweepStuckRunningTasks(crashSettings);
    expect(report.failedTasks).toContain(taskId);
    const failedTask = await TaskModel.findById(taskId).lean();
    expect(failedTask?.status).toBe('failed');
    // The authoritative checkpoint exists (LLM step) and the unresolved receipt
    // blocks resume: recovery must demand reconciliation, never replay.
    expect(failedTask?.error).toContain('RECOVERY_RECONCILIATION_REQUIRED');
    const interrupted = await ToolExecutionReceiptModel.findOne({ taskId }).lean();
    expect(interrupted?.status).toBe('interrupted');
    expect(interrupted?.uncertain).toBe(true);

    // A replacement worker cannot re-execute the uncertain non-idempotent tool:
    // the integration suite proves the refusal at the manager level; here the
    // external side effect count is the invariant that matters.
    expect(sideEffectHits).toBe(1);
  }, 90_000);

  it('C7: graceful SIGTERM aborts the transport without cancelling the task', async () => {
    const actor = await createActor({ email: 'crash-c7@test' });
    const { taskId } = await seed(actor);
    providerMode = 'hang';

    const child = spawnWorker('crash-c7');
    await waitReady(child);
    const hit = waitForProviderHit();
    await enqueue(taskId, actor.organizationId);
    await hit;

    const exited = waitExit(child);
    child.kill('SIGTERM');
    await exited;

    const task = await TaskModel.findById(taskId).lean();
    expect(task?.status).not.toBe('cancelled');
    expect(task?.status).toBe('running');
    const budget = await ExecutionBudgetModel.findOne({ taskId }).lean();
    // Conservative accounting for the aborted dispatch: either settled
    // uncertainly or still holding the reservation — never reset, never dropped.
    // No completion and no fabricated success: the task is not terminal and no
    // completed checkpoint was written by the shutting-down worker.
    expect(task?.status).not.toBe('completed');
    const checkpoint = await RuntimeCheckpointModel.findOne({ taskId }).lean();
    expect(checkpoint?.status ?? 'in_progress').not.toBe('completed');
    // Either settled conservatively or still reserved: never silently reset.
    expect((budget?.consumed.providerCalls ?? 0) + (budget?.activeLease ? 1 : 0)).toBeGreaterThanOrEqual(1);
  }, 90_000);

  it('C8: a killed owner cannot commit after a newer generation takes the task', async () => {
    const actor = await createActor({ email: 'crash-c8@test' });
    const { taskId } = await seed(actor);
    providerMode = 'release';

    const child = spawnWorker('crash-c8');
    await waitReady(child);
    const hit = waitForProviderHit();
    await enqueue(taskId, actor.organizationId);
    await hit;

    // Worker B takes ownership while A is still waiting for the provider.
    await TaskModel.updateOne(
      { _id: taskId },
      { $set: { status: 'queued', executionOwner: undefined } }
    );
    const claim = await claimTaskExecution(taskId, actor.organizationId, 'worker-B');
    expect(claim?.generation).toBe(2);

    // Release the response to the (now stale) worker A.
    const release = releaseProvider;
    expect(release).toBeTypeOf('function');
    release!();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await killHard(child);

    // A's settlement was rejected by the generation fence: nothing committed.
    const budget = await ExecutionBudgetModel.findOne({ taskId }).lean();
    expect(budget?.consumed.providerCalls).toBe(0);
    const checkpoint = await RuntimeCheckpointModel.findOne({ taskId }).lean();
    expect(checkpoint).toBeNull();
    const task = await TaskModel.findById(taskId).lean();
    expect(task?.executionOwner).toBe('worker-B');
    expect(task?.executionGeneration).toBe(2);
    expect(task?.status).toBe('running');
  }, 90_000);
});
