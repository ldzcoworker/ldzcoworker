// =============================================================================
// INTEGRATION — P29-3g.4 durable deadlines, cancellation & retry (real Mongo)
// =============================================================================
// Real adapters, deterministic barriers (no sleeps as proof of correctness),
// fake provider. Time-based waits only bound a hanging dispatch that is then
// aborted explicitly.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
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
  TaskEventModel,
  claimTaskExecution,
  ensureTaskDeadline,
  extendTaskDeadline,
  readTaskDeadline,
  encryptApiKey,
} from '@ai-coworker/database';
import {
  AgentRuntimeManager,
  ProviderRateLimitError,
  type ChatCompletionResponse,
  type ChatCompletionRequest,
} from '@ai-coworker/agent-runtime';
import {
  setWorkerIdentity,
  assertExecutionOwnership,
  taskLifecyclePort,
  employeePort,
  providerCredentialPort,
  sessionPort,
  messagePort,
  stepPort,
  approvalPort,
} from '../runtime/ports.js';
import { budgetPort } from '../runtime/budget-port.js';
import { checkpointPort } from '../runtime/checkpoint-port.js';

const DB_NAME = 'ai_coworker_worker_integration';
const USAGE = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

interface Seed {
  organizationId: string;
  employeeId: string;
  taskId: string;
}

async function seed(options: { timeoutSeconds?: number } = {}): Promise<Seed> {
  const user = await UserModel.create({
    email: `p293g4-${Date.now()}-${Math.random().toString(16).slice(2)}@test.local`,
    name: 'P293g4',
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
    name: 'Deadline Employee',
    systemPrompt: 'Do work.',
    providerType: 'deepseek',
    modelName: 'deepseek-chat',
    temperature: 0.2,
    maxTokens: 256,
    maxSteps: 4,
    timeoutSeconds: options.timeoutSeconds ?? 60,
    maxCostUsd: 1,
    allowedTools: [],
    status: 'active',
  });
  const task = await TaskModel.create({
    organizationId: org._id,
    createdBy: user._id,
    title: 'Deadline integration task',
    description: 'deadline',
    status: 'queued',
    priority: 'normal',
    executionMode: 'manual',
    assignedEmployeeId: employee._id,
  });
  await LLMProviderConfigModel.create({
    organizationId: org._id,
    providerType: 'deepseek',
    displayName: 'Test provider',
    apiKeyEncrypted: encryptApiKey('sk-test-not-a-real-key'),
    createdBy: user._id,
    isActive: true,
  });
  return {
    organizationId: org._id.toString(),
    employeeId: employee._id.toString(),
    taskId: task._id.toString(),
  };
}

function finalAnswer(content = 'Done.'): ChatCompletionResponse {
  return {
    id: 'r',
    content,
    toolCalls: [],
    finishReason: 'stop',
    usage: USAGE,
    model: 'deepseek-chat',
  };
}

function providerWith(
  handler: (attempt: number, request: ChatCompletionRequest) => Promise<ChatCompletionResponse>,
  options: { hangUntilAborted?: boolean } = {}
) {
  let markStarted: () => void = () => {};
  const provider = {
    providerId: 'fake',
    calls: 0,
    aborted: false,
    started: new Promise<void>((resolve) => {
      markStarted = resolve;
    }),
    async chatCompletion(request: ChatCompletionRequest) {
      provider.calls += 1;
      markStarted();
      if (options.hangUntilAborted) {
        await new Promise<void>((resolve) => {
          if (request.signal?.aborted) return resolve();
          request.signal?.addEventListener(
            'abort',
            () => {
              provider.aborted = true;
              resolve();
            },
            { once: true }
          );
        });
        throw new DOMException('aborted', 'AbortError');
      }
      return handler(provider.calls, request);
    },
    // eslint-disable-next-line require-yield
    async *chatCompletionStream() {
      throw new Error('not used');
    },
    async testConnection() {
      return { success: true, latencyMs: 1 };
    },
    async listModels() {
      return ['deepseek-chat'];
    },
  };
  return provider;
}

function buildManager(
  provider: unknown,
  options: { workerId?: string; cancelPollMs?: number } = {}
) {
  return new AgentRuntimeManager({
    ports: {
      tasks: taskLifecyclePort,
      employees: employeePort,
      providers: providerCredentialPort,
      sessions: sessionPort,
      messages: messagePort,
      steps: stepPort,
      approvals: approvalPort,
    },
    budget: budgetPort,
    checkpoints: checkpointPort,
    createProvider: () => provider as never,
    tools: [],
    fence: { assertOwned: (input) => assertExecutionOwnership(input) },
    workerId: options.workerId ?? 'worker-A',
    costEstimator: () => 0.0001,
    cancelPollMs: options.cancelPollMs ?? 10_000_000,
  });
}

async function requeue(taskId: string): Promise<void> {
  await TaskModel.updateOne(
    { _id: taskId },
    { $set: { status: 'queued', error: undefined, executionOwner: undefined } }
  );
}

beforeAll(async () => {
  const uri = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
  await mongoose.connect(uri, { dbName: DB_NAME });
  await mongoose.connection.dropDatabase();
  for (const model of [
    TaskModel,
    RuntimeCheckpointModel,
    ExecutionBudgetModel,
    ToolExecutionReceiptModel,
    ApprovalModel,
    AgentSessionModel,
    AgentMessageModel,
    AgentExecutionStepModel,
    TaskEventModel,
    LLMProviderConfigModel,
    OrganizationModel,
    UserModel,
    EmployeeModel,
  ]) {
    await model.syncIndexes();
  }
});

afterAll(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

beforeEach(async () => {
  await Promise.all([
    TaskModel.deleteMany({}),
    RuntimeCheckpointModel.deleteMany({}),
    ExecutionBudgetModel.deleteMany({}),
    ToolExecutionReceiptModel.deleteMany({}),
    ApprovalModel.deleteMany({}),
    AgentSessionModel.deleteMany({}),
    AgentMessageModel.deleteMany({}),
    AgentExecutionStepModel.deleteMany({}),
    TaskEventModel.deleteMany({}),
    LLMProviderConfigModel.deleteMany({}),
    OrganizationModel.deleteMany({}),
    UserModel.deleteMany({}),
    EmployeeModel.deleteMany({}),
  ]);
  setWorkerIdentity('worker-A');
});

// -----------------------------------------------------------------------------
// Test A — deadline survives restart/takeover
// -----------------------------------------------------------------------------

describe('INTEGRATION: durable deadline authority', () => {
  it('establishes the deadline once and never resets it across attempts', async () => {
    const seedRef = await seed({ timeoutSeconds: 60 });

    // Attempt 1: hangs until cancelled, so the task stays resumable.
    setWorkerIdentity('worker-A');
    const provider = providerWith(async () => finalAnswer(), { hangUntilAborted: true });
    const manager = buildManager(provider);
    const run = manager.executeTask({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
    });
    await provider.started;
    manager.cancel(seedRef.taskId);
    const first = await run;
    expect(first.status).toBe('cancelled');
    expect(first.reason).toBe('USER_REQUESTED');

    const stored = await TaskModel.findById(seedRef.taskId).lean();
    expect(stored?.deadlineAt).toBeInstanceOf(Date);
    const originalDeadline = stored!.deadlineAt!.getTime();

    // Attempt 2 (new generation) must inherit the SAME absolute deadline.
    await requeue(seedRef.taskId);
    setWorkerIdentity('worker-A');
    const generation = await claimTaskExecution(
      seedRef.taskId,
      seedRef.organizationId,
      'worker-A'
    );
    expect(generation?.generation).toBe(2);

    const afterTakeover = await readTaskDeadline({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
    });
    expect(afterTakeover?.deadlineAt?.getTime()).toBe(originalDeadline);

    // Even an explicit ensure cannot move it.
    const attempted = await ensureTaskDeadline({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: 2,
      deadlineAt: new Date(Date.now() + 999_999),
    });
    expect(attempted?.getTime()).toBe(originalDeadline);
  });

  it('refuses to start when the durable deadline already expired', async () => {
    const seedRef = await seed();
    setWorkerIdentity('worker-A');
    await claimTaskExecution(seedRef.taskId, seedRef.organizationId, 'worker-A');
    await TaskModel.updateOne(
      { _id: seedRef.taskId },
      { $set: { deadlineAt: new Date(Date.now() - 60_000), status: 'queued', executionOwner: undefined } }
    );

    const provider = providerWith(async () => finalAnswer());
    const outcome = await buildManager(provider).executeTask({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
    });

    expect(provider.calls).toBe(0);
    expect(outcome.status).toBe('limit_reached');
    expect(outcome.error).toContain('EXECUTION_DEADLINE_EXCEEDED');

    const task = await TaskModel.findById(seedRef.taskId).lean();
    expect(task?.status).toBe('failed');
    expect(task?.error).toContain('EXECUTION_DEADLINE_EXCEEDED');
  });

  it('keeps deadline mutations tenant- and generation-fenced', async () => {
    const orgA = await seed();
    const orgB = await seed();
    setWorkerIdentity('worker-A');
    const genA = await claimTaskExecution(orgA.taskId, orgA.organizationId, 'worker-A');
    const deadline = await ensureTaskDeadline({
      taskId: orgA.taskId,
      organizationId: orgA.organizationId,
      executionGeneration: genA!.generation,
      deadlineAt: new Date(Date.now() + 60_000),
    });
    expect(deadline).toBeInstanceOf(Date);

    // Cross-tenant mutation denied.
    expect(
      await extendTaskDeadline({
        taskId: orgA.taskId,
        organizationId: orgB.organizationId,
        executionGeneration: genA!.generation,
        deadlineAt: new Date(Date.now() + 120_000),
      })
    ).toBe(false);

    // Stale generation denied (a newer takeover owns the task).
    await TaskModel.updateOne(
      { _id: orgA.taskId },
      { $set: { status: 'queued', executionOwner: undefined } }
    );
    await claimTaskExecution(orgA.taskId, orgA.organizationId, 'worker-B');
    expect(
      await extendTaskDeadline({
        taskId: orgA.taskId,
        organizationId: orgA.organizationId,
        executionGeneration: genA!.generation,
        deadlineAt: new Date(Date.now() + 120_000),
      })
    ).toBe(false);

    const stored = await readTaskDeadline({
      taskId: orgA.taskId,
      organizationId: orgA.organizationId,
    });
    expect(stored?.deadlineAt?.getTime()).toBe(deadline!.getTime());
  });
});

// -----------------------------------------------------------------------------
// Test G/H — retry accounting through the production manager
// -----------------------------------------------------------------------------

describe('INTEGRATION: retry accounting', () => {
  it('accounts for every physical provider attempt and preserves consumed budget', async () => {
    const seedRef = await seed();
    setWorkerIdentity('worker-A');
    const provider = providerWith(async (attempt) => {
      if (attempt === 1) throw new ProviderRateLimitError('deepseek', 'slow down', 1);
      return finalAnswer('after retry');
    });

    const outcome = await buildManager(provider).executeTask({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
    });

    expect(outcome.status).toBe('completed');
    expect(outcome.output).toBe('after retry');
    expect(provider.calls).toBe(2);

    const budget = await ExecutionBudgetModel.findOne({ taskId: seedRef.taskId }).lean();
    // Two physical dispatches → two durable provider calls consumed.
    expect(budget?.consumed.providerCalls).toBe(2);
    expect(budget?.consumed.turns).toBe(2);
    expect(budget?.activeLease).toBeNull();
  });

  it('does not reset consumed budget when the retry is refused by the budget', async () => {
    const seedRef = await seed();
    setWorkerIdentity('worker-A');
    await claimTaskExecution(seedRef.taskId, seedRef.organizationId, 'worker-A');
    await ExecutionBudgetModel.create({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: 1,
      limits: {
        turns: 4,
        providerCalls: 1,
        inputTokens: 100_000,
        outputTokens: 50_000,
        totalTokens: 150_000,
        costMicros: 1_000_000,
        toolCalls: 8,
      },
      consumed: {
        turns: 0,
        providerCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costMicros: 0,
        toolCalls: 0,
      },
      status: 'active',
      uncertain: false,
    });
    await requeue(seedRef.taskId);

    const provider = providerWith(async () => {
      throw new ProviderRateLimitError('deepseek', 'slow down', 1);
    });
    const outcome = await buildManager(provider).executeTask({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
    });

    expect(provider.calls).toBe(1);
    expect(outcome.status).toBe('limit_reached');
    expect(outcome.budgetStopReason).toBe('MAX_PROVIDER_CALLS_EXCEEDED');
    const budget = await ExecutionBudgetModel.findOne({ taskId: seedRef.taskId }).lean();
    expect(budget?.consumed.providerCalls).toBe(1);
  });
});

// -----------------------------------------------------------------------------
// Test I — graceful shutdown vs user cancellation
// -----------------------------------------------------------------------------

describe('INTEGRATION: shutdown and cancellation', () => {
  it('a shutdown aborts the provider call without cancelling or completing the task', async () => {
    const seedRef = await seed();
    setWorkerIdentity('worker-A');
    const provider = providerWith(async () => finalAnswer(), { hangUntilAborted: true });
    const manager = buildManager(provider);

    const run = manager.executeTask({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
    });
    await provider.started;
    await manager.shutdown();
    const outcome = await run;

    expect(outcome.status).toBe('cancelled');
    expect(outcome.reason).toBe('WORKER_SHUTDOWN');
    expect(provider.aborted).toBe(true);

    const task = await TaskModel.findById(seedRef.taskId).lean();
    // Not a user cancellation: the task stays resumable for recovery.
    expect(task?.status).toBe('running');
    const session = await AgentSessionModel.findOne({ taskId: seedRef.taskId }).lean();
    expect(session?.status).toBe('active');

    // The dispatch was aborted, so its reservation stays charged and uncertain.
    const budget = await ExecutionBudgetModel.findOne({ taskId: seedRef.taskId }).lean();
    expect(budget?.consumed.providerCalls).toBe(1);
    expect(budget?.uncertain).toBe(true);
  });

  it('a user cancellation marks the task cancelled and aborts the request', async () => {
    const seedRef = await seed();
    setWorkerIdentity('worker-A');
    const provider = providerWith(async () => finalAnswer(), { hangUntilAborted: true });
    const manager = buildManager(provider);

    const run = manager.executeTask({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
    });
    await provider.started;
    manager.cancel(seedRef.taskId);
    const outcome = await run;

    expect(outcome.status).toBe('cancelled');
    expect(outcome.reason).toBe('USER_REQUESTED');
    expect(provider.aborted).toBe(true);
    const task = await TaskModel.findById(seedRef.taskId).lean();
    expect(task?.status).toBe('cancelled');

    // A user cancellation never fabricates a completion.
    const checkpoint = await RuntimeCheckpointModel.findOne({ taskId: seedRef.taskId }).lean();
    expect(checkpoint?.status).not.toBe('completed');
  });
});
