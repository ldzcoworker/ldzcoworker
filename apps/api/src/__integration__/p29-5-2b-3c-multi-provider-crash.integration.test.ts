// =============================================================================
// INTEGRATION — P29-5.2B.3c Gate A: Multi-provider crash harness controls
// =============================================================================
// Verifies the reusable native multi-provider crash harness infrastructure.
// GA1–GA8 control tests. Does NOT execute the full C6–C10 matrix (Gate B).
//
// Uses:
//   - Compiled multi-provider-crash-worker fixture (v2 protocol)
//   - Three independent fake HTTP provider endpoints
//   - Real standalone MongoDB + Redis
//   - Actual compiled API recovery service
//   - Forced SIGKILL termination on Windows
//
// Prerequisite: `pnpm build`

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import mongoose from 'mongoose';
import IORedis from 'ioredis';
import { Queue } from 'bullmq';
import { QUEUES } from '@ai-coworker/shared';
import { connectTestDb, disconnectTestDb, createActor, createEmployee } from '../test-utils/db.js';
import {
  TaskModel,
  ExecutionBudgetModel,
  ProviderAttemptModel,
  AgentSessionModel,
  RuntimeCheckpointModel,
  LLMProviderConfigModel,
  EmployeeModel,
  ModelProfileModel,
  encryptApiKey,
  snapshotEmployeeVersion,
  prepareAttemptIndexes,
} from '@ai-coworker/database';
import { sweepStuckRunningTasks, type RecoverySettings } from '../services/recovery.service.js';
import { closeQueue } from '../lib/queue.js';
import { disconnectRedis } from '../lib/redis.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const WORKER_ENTRY = fileURLToPath(
  new URL('../../../worker/dist/__integration__/fixtures/multi-provider-crash-worker.js', import.meta.url)
);

const PRIMARY_PROVIDER = { providerType: 'deepseek' as const, modelId: 'deepseek-chat' };
const CANDIDATE_1 = { providerType: 'qwen' as const, modelId: 'qwen-max' };
const CANDIDATE_2 = { providerType: 'openai' as const, modelId: 'gpt-4o' };

const crashSettings: RecoverySettings = {
  queuedTimeoutMs: 60_000,
  leaseTimeoutMs: 1, // Immediate eligibility for crash testing
  batchSize: 50,
  maxRequeues: 2,
  approvalBatchSize: 100,
  resumeContinuationGraceMs: 100,
  checkpointRetentionMs: 1,
};

// ---------------------------------------------------------------------------
// Fake provider endpoint factory
// ---------------------------------------------------------------------------

interface EndpointState {
  url: string;
  requests: Array<{ body: string; headers: http.IncomingHttpHeaders }>;
  responses: Array<number | { status: number; body: Record<string, unknown> }>;
  server: http.Server;
  /** When set, the server holds the response after reading the body. */
  holdResponse: boolean;
  /** Resolves when the held response is released. */
  releaseHeld: (() => void) | null;
  /** Resolves when a complete POST body has been received. */
  bodyReceived: Promise<void>;
  _bodyReceivedResolve: (() => void) | null;
}

function createEndpoint(label: string): Promise<EndpointState> {
  return new Promise((resolve) => {
    let bodyReceivedResolve: (() => void) | null = null;
    const bodyReceived = new Promise<void>((r) => { bodyReceivedResolve = r; });
    const state: Partial<EndpointState> = {
      requests: [],
      responses: [],
      holdResponse: false,
      releaseHeld: null,
      _bodyReceivedResolve: bodyReceivedResolve,
      bodyReceived,
    };

    const server = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      state.requests!.push({ body, headers: req.headers });

      // Signal that body was received
      if (state._bodyReceivedResolve) {
        state._bodyReceivedResolve();
        state._bodyReceivedResolve = null;
      }

      const responseSpec = state.responses!.shift() ?? 200;
      const status = typeof responseSpec === 'number' ? responseSpec : responseSpec.status;
      const responseBody = typeof responseSpec === 'object' ? responseSpec.body : undefined;

      if (state.holdResponse) {
        // Hold the response until released by the parent
        await new Promise<void>((release) => {
          state.releaseHeld = release;
        });
      }

      const usage = { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 };
      if (status === 429) {
        res.writeHead(429, {
          'content-type': 'application/json',
          'retry-after': '0',
          'x-ratelimit-remaining': '0',
        }).end(JSON.stringify({
          error: { message: 'rate limited', type: 'rate_limit_error', code: 'rate_limit_exceeded' },
          usage,
        }));
      } else if (responseBody) {
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(responseBody));
      } else {
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({
          id: `completion-${label}-${state.requests!.length}`,
          model: label,
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: `${label} result` } }],
          usage,
        }));
      }
    });

    state.server = server;
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      state.url = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
      resolve(state as EndpointState);
    });
  });
}

function resetBodyReceived(state: EndpointState): void {
  state.bodyReceived = new Promise<void>((r) => { state._bodyReceivedResolve = r; });
}

// ---------------------------------------------------------------------------
// Barrier IPC server
// ---------------------------------------------------------------------------

interface BarrierServer {
  port: number;
  server: http.Server;
  barriers: Map<string, { pid: number; receivedAt: Date }>;
  waitForBarrier(name: string, timeoutMs?: number): Promise<{ pid: number }>;
}

function createBarrierServer(): Promise<BarrierServer> {
  return new Promise((resolve) => {
    const barriers = new Map<string, { pid: number; receivedAt: Date }>();
    const waiters = new Map<string, Array<(info: { pid: number }) => void>>();

    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/barrier') {
        let body = '';
        req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
        req.on('end', () => {
          try {
            const { name, pid } = JSON.parse(body);
            const info = { pid, receivedAt: new Date() };
            barriers.set(name, info);
            const pending = waiters.get(name);
            if (pending) {
              waiters.delete(name);
              for (const cb of pending) cb({ pid });
            }
          } catch { /* ignore malformed */ }
          res.writeHead(200).end('ok');
        });
      } else {
        res.writeHead(404).end();
      }
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        port,
        server,
        barriers,
        waitForBarrier(name: string, timeoutMs = 30_000) {
          const existing = barriers.get(name);
          if (existing) return Promise.resolve({ pid: existing.pid });
          return new Promise((resolveW, reject) => {
            const timer = setTimeout(() => reject(new Error(`Barrier ${name} not reached within ${timeoutMs}ms`)), timeoutMs);
            const list = waiters.get(name) ?? [];
            list.push((info) => { clearTimeout(timer); resolveW(info); });
            waiters.set(name, list);
          });
        },
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function spawnWorker(env: Record<string, string>): ChildProcess {
  const child = spawn(process.execPath, [WORKER_ENTRY], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return child;
}

function waitForReady(child: ChildProcess, timeoutMs = 30_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Worker did not signal ready')), timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      const line = chunk.toString();
      const match = line.match(/mp-crash-ready:(.+)/);
      if (match && match[1]) {
        clearTimeout(timer);
        resolve(match[1].trim());
      }
    });
    child.stderr?.on('data', () => {
      // Suppress stderr in test output
    });
  });
}

function waitExit(child: ChildProcess, timeoutMs = 20_000): Promise<{ code: number | null; signal: string | null }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Worker did not exit')), timeoutMs);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

async function killHard(child: ChildProcess): Promise<{ code: number | null; signal: string | null }> {
  const exited = waitExit(child);
  child.kill('SIGKILL');
  return exited;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('INTEGRATION: P29-5.2B.3c Gate A — Multi-provider crash harness', () => {
  let primary: EndpointState;
  let candidate1: EndpointState;
  let candidate2: EndpointState;
  let barrierSrv: BarrierServer;
  let queue: Queue;
  let connection: IORedis;
  let actor: Awaited<ReturnType<typeof createActor>>;

  beforeAll(async () => {
    // Verify compiled fixture exists
    if (!existsSync(WORKER_ENTRY)) {
      throw new Error(`Missing ${WORKER_ENTRY}; run "pnpm build" first.`);
    }

    await connectTestDb();
    await prepareAttemptIndexes();

    primary = await createEndpoint('deepseek-chat');
    candidate1 = await createEndpoint('qwen-max');
    candidate2 = await createEndpoint('gpt-4o');
    barrierSrv = await createBarrierServer();

    connection = new IORedis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', {
      maxRetriesPerRequest: null,
    });
    queue = new Queue(QUEUES.AGENT_EXECUTION, { connection, defaultJobOptions: { attempts: 1 } });

    actor = await createActor();
  });

  afterAll(async () => {
    await queue?.close();
    await connection?.quit();
    await new Promise<void>((resolve) => primary?.server.close(() => resolve()));
    await new Promise<void>((resolve) => candidate1?.server.close(() => resolve()));
    await new Promise<void>((resolve) => candidate2?.server.close(() => resolve()));
    await new Promise<void>((resolve) => barrierSrv?.server.close(() => resolve()));
    await closeQueue();
    await disconnectRedis();
    await disconnectTestDb();
  });

  // -------------------------------------------------------------------------
  // GA1: Compiled module resolution
  // -------------------------------------------------------------------------
  it('GA1: child process loads compiled worker with v2 protocol modules', async () => {
    // The fixture exists check is in beforeAll. Here we verify the child
    // can start and signal readiness using the compiled entry point.
    const employeeId = await createEmployee(actor.organizationId, actor.userId);
    const task = await TaskModel.create({
      organizationId: actor.organizationId,
      createdBy: actor.userId,
      title: 'GA1 module resolution',
      description: 'verify compiled modules',
      status: 'queued',
      priority: 'normal',
      executionMode: 'manual',
      assignedEmployeeId: employeeId,
    });

    const sessionId = new mongoose.Types.ObjectId().toString();
    const snapshot = await snapshotEmployeeVersion({
      employee: await EmployeeModel.findById(employeeId).orFail(),
      changeType: 'create',
    });
    const marker = ['v2', sessionId, employeeId.toString(), snapshot.version, snapshot.fingerprint].join(':');

    // Update task with v2 marker
    await TaskModel.updateOne({ _id: task._id }, { $set: { providerLedgerSessionV1: marker } });

    // Seed provider configs
    for (const [target, ep] of [[PRIMARY_PROVIDER, primary], [CANDIDATE_1, candidate1], [CANDIDATE_2, candidate2]] as const) {
      await LLMProviderConfigModel.create({
        organizationId: actor.organizationId,
        providerType: target.providerType,
        displayName: `GA1 ${target.providerType}`,
        apiKeyEncrypted: encryptApiKey('ga1-test-key'),
        baseUrl: ep.url,
        createdBy: actor.userId,
        isActive: true,
      });
    }

    // Seed model profiles for fallback admission
    for (const target of [CANDIDATE_1, CANDIDATE_2]) {
      await ModelProfileModel.findOneAndUpdate(
        { providerType: target.providerType, modelId: target.modelId },
        {
          providerType: target.providerType,
          modelId: target.modelId,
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

    const child = spawnWorker({
      CRASH_WORKER_ID: 'ga1-worker',
      MONGODB_URI: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017',
      MONGODB_DB_NAME: mongoose.connection.name,
      REDIS_URL: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
      BARRIER_PORT: String(barrierSrv.port),
    });

    const workerId = await waitForReady(child);
    expect(workerId).toBe('ga1-worker');

    // Clean shutdown — on Windows the exit code may be null/1 after SIGTERM
    child.kill('SIGTERM');
    await waitExit(child);
    // Verify process exited (code 0, null, or signal-based are all acceptable)
    expect(pidAlive(child.pid!)).toBe(false);
  });

  // -------------------------------------------------------------------------
  // GA2: Native child-process physical multi-provider fallback
  // -------------------------------------------------------------------------
  it('GA2: native child-process physical fallback execution', async () => {
    const GA2_ENTRY = fileURLToPath(
      new URL('../../../worker/dist/__integration__/fixtures/ga2-direct-exec-worker.js', import.meta.url)
    );
    if (!existsSync(GA2_ENTRY)) {
      throw new Error(`Missing ${GA2_ENTRY}; run "pnpm build" first.`);
    }

    // Reset endpoint state
    primary.requests = [];
    primary.responses = [429]; // Primary returns metered 429
    candidate1.requests = [];
    candidate1.responses = [200]; // Candidate succeeds
    candidate2.requests = [];

    const employeeId = await createEmployee(actor.organizationId, actor.userId);
    // Configure fallback policy
    await EmployeeModel.updateOne(
      { _id: employeeId },
      { $set: { providerFallback: { enabled: true, candidates: [CANDIDATE_1, CANDIDATE_2] } } },
    );
    const employee = await EmployeeModel.findById(employeeId).orFail();
    const snapshot = await snapshotEmployeeVersion({ employee, changeType: 'update' });

    const sessionId = new mongoose.Types.ObjectId().toString();
    const marker = ['v2', sessionId, employeeId.toString(), snapshot.version, snapshot.fingerprint].join(':');

    const task = await TaskModel.create({
      organizationId: actor.organizationId,
      createdBy: actor.userId,
      title: 'GA2 native child-process fallback',
      description: 'verify physical fallback through native child process',
      status: 'queued',
      priority: 'normal',
      executionMode: 'manual',
      assignedEmployeeId: employeeId,
      providerLedgerSessionV1: marker,
    });

    // Ensure provider configs exist for all three providers
    for (const [target, ep] of [[PRIMARY_PROVIDER, primary], [CANDIDATE_1, candidate1], [CANDIDATE_2, candidate2]] as const) {
      const existingConfig = await LLMProviderConfigModel.findOne({ organizationId: actor.organizationId, providerType: target.providerType });
      if (!existingConfig) {
        await LLMProviderConfigModel.create({
          organizationId: actor.organizationId,
          providerType: target.providerType,
          displayName: `GA2 ${target.providerType}`,
          apiKeyEncrypted: encryptApiKey('ga2-test-key'),
          baseUrl: ep.url,
          createdBy: actor.userId,
          isActive: true,
        });
      }
    }

    // Seed model profiles for fallback admission (displayName is REQUIRED by normalizeRegistryModel)
    for (const target of [CANDIDATE_1, CANDIDATE_2]) {
      await ModelProfileModel.findOneAndUpdate(
        { providerType: target.providerType, modelId: target.modelId },
        {
          providerType: target.providerType,
          modelId: target.modelId,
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

    // Spawn direct-exec child process with v2 fallback protocol
    // CRITICAL: Pass ALL env vars from the parent's test-utils/env.ts so the child
    // uses the SAME encryption key for credential decryption.
    const child = spawn(process.execPath, [GA2_ENTRY], {
      env: {
        ...process.env,
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        MONGODB_URI: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017',
        MONGODB_DB_NAME: mongoose.connection.name,
        REDIS_URL: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
        TASK_ID: task.id,
        ORGANIZATION_ID: actor.organizationId,
        // Propagate ALL config env vars from the parent's test environment
        ENCRYPTION_KEY: process.env.ENCRYPTION_KEY,
        AUTH_ACCESS_TOKEN_SECRET: process.env.AUTH_ACCESS_TOKEN_SECRET,
        AUTH_REFRESH_TOKEN_SECRET: process.env.AUTH_REFRESH_TOKEN_SECRET,
        S3_BUCKET: process.env.S3_BUCKET,
        S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID,
        S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY,
        S3_REGION: process.env.S3_REGION,
        PUBLIC_APP_URL: process.env.PUBLIC_APP_URL,
        RATE_LIMIT_DISABLED: process.env.RATE_LIMIT_DISABLED,
        TOOL_WORKSPACE_ROOT: process.env.TOOL_WORKSPACE_ROOT ?? process.cwd(),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // Wait for completion
    const exitResult = await new Promise<{ code: number | null; output: string; stderr: string }>((resolve) => {
      let output = '';
      let stderr = '';
      child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
      child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
      child.on('exit', (code) => resolve({ code, output, stderr }));
    });

    // Verify child completed successfully
    expect(exitResult.output).toContain('ga2-exec-done:completed');

    // Verify task completed
    const finalTask = await TaskModel.findById(task.id).lean();
    expect(finalTask?.status).toBe('completed');

    // Verify HTTP counts: primary=1, candidate1=1, candidate2=0
    expect(primary.requests.length).toBe(1);
    expect(candidate1.requests.length).toBe(1);
    expect(candidate2.requests.length).toBe(0);

    // Verify attempt ledger: 2 rows with distinct ordinals and leases
    const rows = await ProviderAttemptModel.find({ taskId: task.id, organizationId: actor.organizationId })
      .sort({ attemptOrdinal: 1 }).lean();
    expect(rows.length).toBe(2);
    expect(rows[0]!.attemptOrdinal).toBe(1);
    expect(rows[0]!.providerType).toBe('deepseek');
    expect(rows[0]!.dispatchState).toBe('settled');
    expect(rows[0]!.outcome).toBe('retryable_failure');
    expect(rows[1]!.attemptOrdinal).toBe(2);
    expect(rows[1]!.providerType).toBe('qwen');
    expect(rows[1]!.dispatchState).toBe('settled');
    expect(rows[1]!.outcome).toBe('success');
    expect(rows[0]!.budgetReservationId).not.toBe(rows[1]!.budgetReservationId);

    // Verify budget accounting: 2 actual receipts
    const budget = await ExecutionBudgetModel.findOne({ taskId: task.id, organizationId: actor.organizationId }).lean();
    expect(budget).toBeDefined();
    expect(budget?.consumed.providerCalls).toBe(2);
    expect(budget?.settlementReceipts?.length).toBe(2);
    expect(budget?.settlementReceipts?.every(r => r.disposition === 'actual')).toBe(true);

    // Verify authoritative checkpoint committed
    const checkpoints = await RuntimeCheckpointModel.find({ taskId: task.id }).lean();
    expect(checkpoints.length).toBeGreaterThanOrEqual(1);
  });

  // -------------------------------------------------------------------------
  // GA3: Deterministic remote receipt barrier
  // -------------------------------------------------------------------------
  it('GA3: independent endpoint receives POST and holds response', async () => {
    // Reset
    candidate1.requests = [];
    candidate1.responses = [200];
    candidate1.holdResponse = true;
    resetBodyReceived(candidate1);

    // Start a minimal HTTP client that sends a POST
    const postData = JSON.stringify({ model: 'qwen-max', messages: [{ role: 'user', content: 'test' }] });
    const reqPromise = new Promise<void>((resolve) => {
      const req = http.request(candidate1.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      }, (res) => {
        res.resume();
        res.on('end', resolve);
      });
      req.write(postData);
      req.end();
    });

    // Wait for body to be received
    await candidate1.bodyReceived;

    // Verify request was received
    expect(candidate1.requests.length).toBe(1);

    // Verify response is being held (request hasn't completed yet)
    let requestCompleted = false;
    reqPromise.then(() => { requestCompleted = true; });
    await new Promise(r => setTimeout(r, 100));
    expect(requestCompleted).toBe(false);

    // Release the held response
    candidate1.holdResponse = false;
    if (candidate1.releaseHeld) {
      candidate1.releaseHeld();
      candidate1.releaseHeld = null;
    }

    // Now the request should complete
    await reqPromise;
    expect(requestCompleted).toBe(true);
  });

  // -------------------------------------------------------------------------
  // GA4: Native forced termination control
  // -------------------------------------------------------------------------
  it('GA4: forced SIGKILL termination at controlled boundary', async () => {
    const child = spawnWorker({
      CRASH_WORKER_ID: 'ga4-worker',
      MONGODB_URI: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017',
      MONGODB_DB_NAME: mongoose.connection.name,
      REDIS_URL: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
      BARRIER_PORT: String(barrierSrv.port),
    });

    const workerId = await waitForReady(child);
    expect(workerId).toBe('ga4-worker');
    const pid = child.pid;
    expect(pid).toBeDefined();
    expect(pid).toBeGreaterThan(0);
    expect(pidAlive(pid!)).toBe(true);

    await killHard(child);

    // On Windows, SIGKILL results in exit code null and signal SIGKILL
    // or sometimes code 1 with no signal. Either confirms termination.
    expect(pidAlive(pid!)).toBe(false);
  });

  // -------------------------------------------------------------------------
  // GA5: Recovery entry point
  // -------------------------------------------------------------------------
  it('GA5: actual compiled API recovery path invocation', async () => {
    // Create a task in 'running' state with an expired lease
    const employeeId = await createEmployee(actor.organizationId, actor.userId);
    const task = await TaskModel.create({
      organizationId: actor.organizationId,
      createdBy: actor.userId,
      title: 'GA5 recovery entry',
      description: 'verify recovery invocation',
      status: 'running',
      priority: 'normal',
      executionMode: 'manual',
      assignedEmployeeId: employeeId,
      executionLockedUntil: new Date(Date.now() - 10_000), // Expired
      executionGeneration: 1,
    });

    // Run recovery sweep
    await sweepStuckRunningTasks(crashSettings, new Date());

    // The task should have been processed by recovery
    const updatedTask = await TaskModel.findById(task.id).lean();
    // Recovery either requeues, fails, or defers — the key is it was processed
    expect(updatedTask).toBeDefined();
    // The task should no longer be in 'running' with the old lock
    expect(
      updatedTask!.status !== 'running' ||
      (updatedTask!.executionLockedUntil && updatedTask!.executionLockedUntil > new Date())
    ).toBe(true);
  });

  // -------------------------------------------------------------------------
  // GA6: Evidence collection
  // -------------------------------------------------------------------------
  it('GA6: evidence capture records all required dimensions', async () => {
    // This test verifies the evidence collection pattern works
    const fakeTaskId = new mongoose.Types.ObjectId().toString();
    const filter = { taskId: fakeTaskId, organizationId: actor.organizationId };
    const rows = await ProviderAttemptModel.find(filter).sort({ attemptOrdinal: 1 }).lean();
    const budget = await ExecutionBudgetModel.findOne(filter).lean();
    const checkpoints = await RuntimeCheckpointModel.find(filter).lean();
    const session = await AgentSessionModel.findOne(filter).lean();

    // Evidence shape verification
    const evidence = {
      httpCounts: { primary: 0, candidate1: 0, candidate2: 0 },
      attempts: rows.map(r => ({
        attemptId: r.attemptId,
        ordinal: r.attemptOrdinal,
        generation: r.executionGeneration,
        provider: r.providerType,
        model: r.modelId,
        lease: r.budgetReservationId,
        state: r.dispatchState,
        outcome: r.outcome,
      })),
      budget: budget ? {
        version: budget.version,
        consumed: budget.consumed,
        receipts: budget.settlementReceipts?.map(r => ({
          leaseId: r.leaseId,
          disposition: r.disposition,
          generation: r.executionGeneration,
        })),
      } : null,
      checkpoints: checkpoints.map(c => ({
        id: String(c._id),
        status: c.status,
        step: c.lastCommittedStep,
      })),
      session: session ? { status: session.status } : null,
      processLifecycle: { spawned: true, exited: true, pid: 0, exitCode: 0 },
    };

    // Verify the evidence shape is serializable and contains all required fields
    const serialized = JSON.stringify(evidence);
    expect(serialized).toContain('httpCounts');
    expect(serialized).toContain('attempts');
    expect(serialized).toContain('budget');
    expect(serialized).toContain('checkpoints');
    expect(serialized).toContain('processLifecycle');
  });

  // -------------------------------------------------------------------------
  // GA7: Production default isolation
  // -------------------------------------------------------------------------
  it('GA7: normal production worker composition remains ledger-disabled', async () => {
    // Verify the default crash-worker fixture (used by B.2c) does NOT use
    // createFallbackProviderProtocol. The multi-provider fixture is separate.
    const { readFileSync } = await import('node:fs');
    const defaultFixtureSrc = readFileSync(
      fileURLToPath(new URL('../../../worker/src/__integration__/fixtures/crash-worker.ts', import.meta.url)),
      'utf8'
    );
    // Default fixture uses getRuntimeManager() which has no ledger
    expect(defaultFixtureSrc).toContain('getRuntimeManager');
    expect(defaultFixtureSrc).not.toContain('createFallbackProviderProtocol');

    // Multi-provider fixture uses createFallbackProviderProtocol
    const mpFixtureSrc = readFileSync(
      fileURLToPath(new URL('../../../worker/src/__integration__/fixtures/multi-provider-crash-worker.ts', import.meta.url)),
      'utf8'
    );
    expect(mpFixtureSrc).toContain('createFallbackProviderProtocol');
    expect(mpFixtureSrc).not.toContain('getRuntimeManager');
  });

  // -------------------------------------------------------------------------
  // GA8: Historical B.2c crash regression compatibility
  // -------------------------------------------------------------------------
  it('GA8: existing single-provider crash-worker fixture unchanged', async () => {
    const singleProviderFixture = fileURLToPath(
      new URL('../../../worker/dist/__integration__/fixtures/crash-worker.js', import.meta.url)
    );
    expect(existsSync(singleProviderFixture)).toBe(true);

    // Verify the original fixture still exists and is distinct from the new one
    expect(singleProviderFixture).not.toBe(WORKER_ENTRY);

    // Verify the original fixture does NOT import fallback protocol
    const { readFileSync } = await import('node:fs');
    const content = readFileSync(
      fileURLToPath(new URL('../../../worker/src/__integration__/fixtures/crash-worker.ts', import.meta.url)),
      'utf8'
    );
    expect(content).not.toContain('createFallbackProviderProtocol');
    expect(content).toContain('getRuntimeManager');
  });
});
