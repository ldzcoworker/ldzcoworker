// =============================================================================
// INTEGRATION — P29-3g.4 real pipeline: BullMQ → worker processor → runtime
// =============================================================================
// Uses the PRODUCTION job processor (`agentExecutionProcessor`) and the real
// worker host (`getRuntimeManager`), a real BullMQ queue, and a local fake
// OpenAI-compatible provider server. No live model API.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import mongoose from 'mongoose';
import IORedis from 'ioredis';
import { Queue } from 'bullmq';
import { QUEUES } from '@ai-coworker/shared';
import {
  OrganizationModel,
  UserModel,
  EmployeeModel,
  TaskModel,
  AgentSessionModel,
  AgentMessageModel,
  AgentExecutionStepModel,
  ApprovalModel,
  ToolExecutionReceiptModel,
  LLMProviderConfigModel,
  ExecutionBudgetModel,
  RuntimeCheckpointModel,
  encryptApiKey,
} from '@ai-coworker/database';
import { agentExecutionProcessor } from '../workers/agent-execution.worker.js';
import { setWorkerIdentity } from '../runtime/ports.js';

const DB_NAME = 'ai_coworker_worker_integration';

let server: http.Server;
let baseUrl = '';
let requests = 0;
/** Behaviour for the next request: 'ok' or 'rate_limited_then_ok'. */
let mode: 'ok' | 'rate_limited_then_ok' = 'ok';

function startProvider(): Promise<void> {
  server = http.createServer((req, res) => {
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
      res.writeHead(404).end('{}');
      return;
    }
    requests += 1;
    if (mode === 'rate_limited_then_ok' && requests === 1) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
      res.end(JSON.stringify({ error: { message: 'rate limited' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'completion-1',
        model: 'deepseek-chat',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'pipeline done' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
      })
    );
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
}

interface Seed {
  organizationId: string;
  taskId: string;
}

async function seed(options: { deadlineAt?: Date } = {}): Promise<Seed> {
  const user = await UserModel.create({
    email: `p293g4-pipe-${Date.now()}-${Math.random().toString(16).slice(2)}@test.local`,
    name: 'Pipe',
    passwordHash: 'x'.repeat(60),
  });
  const org = await OrganizationModel.create({
    name: `Org ${Date.now()}`,
    slug: `org-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    ownerId: user._id,
  });
  const employee = await EmployeeModel.create({
    organizationId: org._id,
    createdBy: user._id,
    name: 'Pipeline Employee',
    systemPrompt: 'Do work.',
    providerType: 'deepseek',
    modelName: 'deepseek-chat',
    temperature: 0.2,
    maxTokens: 128,
    maxSteps: 3,
    timeoutSeconds: 30,
    maxCostUsd: 1,
    allowedTools: [],
    status: 'active',
  });
  const task = await TaskModel.create({
    organizationId: org._id,
    createdBy: user._id,
    title: 'Pipeline task',
    description: 'pipeline',
    status: 'queued',
    priority: 'normal',
    executionMode: 'manual',
    assignedEmployeeId: employee._id,
    ...(options.deadlineAt ? { deadlineAt: options.deadlineAt } : {}),
  });
  await LLMProviderConfigModel.create({
    organizationId: org._id,
    providerType: 'deepseek',
    displayName: 'Fake provider',
    apiKeyEncrypted: encryptApiKey('sk-pipeline-test'),
    baseUrl,
    createdBy: user._id,
    isActive: true,
  });
  return { organizationId: org._id.toString(), taskId: task._id.toString() };
}

let queue: Queue;
let connection: IORedis;

async function processTask(seedRef: Seed): Promise<void> {
  const jobId = `task-${seedRef.taskId}`;
  await queue.add(
    'execute-task',
    { taskId: seedRef.taskId, organizationId: seedRef.organizationId },
    { jobId }
  );
  const job = await queue.getJob(jobId);
  if (!job) throw new Error('job not found');
  await agentExecutionProcessor(job);
}

beforeAll(async () => {
  const uri = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
  await mongoose.connect(uri, { dbName: DB_NAME });
  await mongoose.connection.dropDatabase();
  await startProvider();

  connection = new IORedis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', {
    maxRetriesPerRequest: null,
  });
  // Mirrors apps/api/src/lib/queue.ts: attempts:1 — BullMQ must never retry an
  // agent execution; the runtime owns retry semantics.
  queue = new Queue(QUEUES.AGENT_EXECUTION, {
    connection,
    defaultJobOptions: { attempts: 1 },
  });
  setWorkerIdentity('worker-A');
});

afterAll(async () => {
  await queue?.close();
  await connection?.quit();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

beforeEach(async () => {
  requests = 0;
  mode = 'ok';
  await Promise.all([
    TaskModel.deleteMany({}),
    RuntimeCheckpointModel.deleteMany({}),
    ExecutionBudgetModel.deleteMany({}),
    ToolExecutionReceiptModel.deleteMany({}),
    ApprovalModel.deleteMany({}),
    AgentSessionModel.deleteMany({}),
    AgentMessageModel.deleteMany({}),
    AgentExecutionStepModel.deleteMany({}),
    LLMProviderConfigModel.deleteMany({}),
    OrganizationModel.deleteMany({}),
    UserModel.deleteMany({}),
    EmployeeModel.deleteMany({}),
  ]);
  await queue.obliterate({ force: true }).catch(() => undefined);
  setWorkerIdentity('worker-A');
});

describe('INTEGRATION: queue → worker processor → runtime', () => {
  it('executes a queued task through the production processor with durable accounting', async () => {
    const seedRef = await seed();
    await processTask(seedRef);

    const task = await TaskModel.findById(seedRef.taskId).lean();
    expect(task?.status).toBe('completed');
    expect(task?.result).toMatchObject({ output: 'pipeline done' });

    const budget = await ExecutionBudgetModel.findOne({ taskId: seedRef.taskId }).lean();
    expect(budget?.consumed.providerCalls).toBe(1);
    expect(budget?.consumed.inputTokens).toBe(12);
    expect(budget?.consumed.outputTokens).toBe(4);
    expect(budget?.activeLease).toBeNull();

    const checkpoint = await RuntimeCheckpointModel.findOne({ taskId: seedRef.taskId }).lean();
    expect(checkpoint?.status).toBe('completed');

    // The durable deadline was established before execution and is in the future.
    expect(task?.deadlineAt).toBeInstanceOf(Date);
    expect(task?.deadlineAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it('uses the runtime retry policy for a rate-limited provider and charges every attempt', async () => {
    mode = 'rate_limited_then_ok';
    const seedRef = await seed();
    await processTask(seedRef);

    expect(requests).toBe(2);
    const task = await TaskModel.findById(seedRef.taskId).lean();
    expect(task?.status).toBe('completed');

    const budget = await ExecutionBudgetModel.findOne({ taskId: seedRef.taskId }).lean();
    // Two physical dispatches, two durable provider calls.
    expect(budget?.consumed.providerCalls).toBe(2);
  });

  it('refuses to execute an expired task and starts no provider request', async () => {
    const seedRef = await seed({ deadlineAt: new Date(Date.now() - 60_000) });
    await processTask(seedRef);

    expect(requests).toBe(0);
    const task = await TaskModel.findById(seedRef.taskId).lean();
    expect(task?.status).toBe('failed');
    expect(task?.error).toContain('EXECUTION_DEADLINE_EXCEEDED');
    // The deadline is unchanged: a new attempt never receives a new window.
    expect(task?.deadlineAt!.getTime()).toBeLessThan(Date.now());
  });

  it('does not retry a task through BullMQ (attempts: 1)', async () => {
    const seedRef = await seed();
    const jobId = `task-${seedRef.taskId}`;
    await queue.add(
      'execute-task',
      { taskId: seedRef.taskId, organizationId: seedRef.organizationId },
      { jobId }
    );
    const job = await queue.getJob(jobId);
    expect(job?.opts.attempts).toBe(1);
  });
});
