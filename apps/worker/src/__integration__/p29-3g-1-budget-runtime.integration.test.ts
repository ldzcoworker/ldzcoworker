// =============================================================================
// INTEGRATION — P29-3g.1 durable budget wired into real agent execution
// =============================================================================
// Everything here runs against a real MongoDB and the real worker adapters
// (`budgetPort`, `receiptPort`, `approvalPort`, task/session/message/step ports).
// Providers and tool handlers are deterministic fakes: no network, no paid API.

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
  claimTaskExecution,
  encryptApiKey,
} from '@ai-coworker/database';
import {
  AgentLoop,
  AgentRuntimeManager,
  ToolExecutor,
  ToolRegistry,
  PermissionEngine,
  type IToolExecutor,
  type IToolDefinition,
  type ChatCompletionResponse,
  type LLMMessage,
  type RuntimeBudgetPort,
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
  receiptPort,
  toolPolicyPort,
  acquireExecutionLease,
  releaseExecutionLease,
} from '../runtime/ports.js';
import { budgetPort } from '../runtime/budget-port.js';
import { createToolExecutor, getToolRegistry } from '../runtime/host.js';
import {
  blockingDimension,
  classifyExhaustion,
  getBudget,
  readDimensions,
} from '../runtime/execution-budget.js';

const DB_NAME = 'ai_coworker_worker_integration';
const USAGE = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

interface Seed {
  userId: string;
  organizationId: string;
  employeeId: string;
  taskId: string;
}

async function seed(options: {
  maxSteps?: number;
  maxTokens?: number;
  allowedTools?: string[];
  withProviderConfig?: boolean;
} = {}): Promise<Seed> {
  const user = await UserModel.create({
    email: `p293g1-${Date.now()}-${Math.random().toString(16).slice(2)}@test.local`,
    name: 'P293g1',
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
    name: 'Budget Employee',
    systemPrompt: 'Do work.',
    providerType: 'deepseek',
    modelName: 'deepseek-chat',
    temperature: 0.2,
    maxTokens: options.maxTokens ?? 256,
    maxSteps: options.maxSteps ?? 3,
    timeoutSeconds: 60,
    maxCostUsd: 1,
    allowedTools: options.allowedTools ?? [],
    status: 'active',
  });
  const task = await TaskModel.create({
    organizationId: org._id,
    createdBy: user._id,
    title: 'Budget integration task',
    description: 'budget',
    status: 'queued',
    priority: 'normal',
    executionMode: 'manual',
    assignedEmployeeId: employee._id,
  });

  if (options.withProviderConfig) {
    await LLMProviderConfigModel.create({
      organizationId: org._id,
      providerType: 'deepseek',
      displayName: 'Test provider',
      apiKeyEncrypted: encryptApiKey('sk-test-not-a-real-key'),
      createdBy: user._id,
      isActive: true,
    });
  }

  return {
    userId: user._id.toString(),
    organizationId: org._id.toString(),
    employeeId: employee._id.toString(),
    taskId: task._id.toString(),
  };
}

/** Claim the seeded task as worker-A and return the fencing generation. */
async function claim(seedRef: Seed, workerId = 'worker-A'): Promise<number> {
  setWorkerIdentity(workerId);
  const result = await claimTaskExecution(seedRef.taskId, seedRef.organizationId, workerId);
  if (!result) throw new Error('claim failed');
  return result.generation;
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

function toolCallAnswer(name = 'test.write'): ChatCompletionResponse {
  return {
    id: 'r',
    content: null,
    toolCalls: [{ id: `call-${Math.random().toString(16).slice(2)}`, name, arguments: { value: 'x' } }],
    finishReason: 'tool_calls',
    usage: USAGE,
    model: 'deepseek-chat',
  };
}

function fakeProvider(
  handler: () => Promise<ChatCompletionResponse>
): {
  providerId: string;
  calls: number;
  chatCompletion: () => Promise<ChatCompletionResponse>;
  chatCompletionStream: () => AsyncIterable<never>;
  testConnection: () => Promise<{ success: boolean; latencyMs: number }>;
  listModels: () => Promise<string[]>;
} {
  const provider = {
    providerId: 'fake',
    calls: 0,
    async chatCompletion() {
      provider.calls += 1;
      return handler();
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

function noopExecutor(): IToolExecutor {
  return {
    async execute() {
      return { success: true, content: 'ok', isError: false, durationMs: 1, status: 'ok' };
    },
    isToolAvailable: () => true,
  };
}

const messages: LLMMessage[] = [{ role: 'user', content: 'Do the task' }];

function buildLoop(options: {
  seed: Seed;
  generation: number;
  provider: ReturnType<typeof fakeProvider>;
  budget?: RuntimeBudgetPort;
  limits?: { maxSteps: number; maxToolCalls: number; timeoutSeconds: number };
  costEstimator?: () => number;
  executor?: IToolExecutor;
}): AgentLoop {
  return new AgentLoop({
    provider: options.provider as never,
    model: 'deepseek-chat',
    maxOutputTokens: 256,
    allowedTools: ['test.write'],
    limits: options.limits ?? { maxSteps: 5, maxToolCalls: 10, timeoutSeconds: 60 },
    executor: options.executor ?? noopExecutor(),
    budget: options.budget ?? budgetPort,
    runtimeContext: {
      taskId: options.seed.taskId,
      sessionId: 'session-integration',
      organizationId: options.seed.organizationId,
      employeeId: options.seed.employeeId,
      executionGeneration: options.generation,
    },
    ...(options.costEstimator ? { estimateCost: options.costEstimator } : {}),
  });
}

beforeAll(async () => {
  const uri = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
  await mongoose.connect(uri, { dbName: DB_NAME });
  await mongoose.connection.dropDatabase();
  for (const model of [
    TaskModel,
    ExecutionBudgetModel,
    ToolExecutionReceiptModel,
    ApprovalModel,
    AgentSessionModel,
    AgentMessageModel,
    AgentExecutionStepModel,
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
  setWorkerIdentity('worker-A');
});

// -----------------------------------------------------------------------------
// Test A — real AgentLoop budget enforcement
// -----------------------------------------------------------------------------

describe('INTEGRATION: AgentLoop enforces the durable provider-call budget', () => {
  it('never calls the provider beyond the durable limit and fails the task with a machine code', async () => {
    const seedRef = await seed({ maxSteps: 5 });
    const generation = await claim(seedRef);

    await budgetPort.ensureBudget({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      limits: { turns: 5, providerCalls: 2, toolCalls: 10 },
    });

    const provider = fakeProvider(async () => toolCallAnswer());
    const loop = buildLoop({ seed: seedRef, generation, provider });
    const result = await loop.run(messages);

    expect(provider.calls).toBe(2);
    expect(result.status).toBe('limit_reached');
    expect(result.limitReached?.type).toBe('MAX_PROVIDER_CALLS_EXCEEDED');
    expect(result.budgetStop?.classification).toBe('exhausted');

    const budget = await getBudget(seedRef.taskId, seedRef.organizationId);
    expect(budget?.consumed.providerCalls).toBe(2);
    expect(budget?.consumed.turns).toBe(2);
    expect(budget?.activeLease).toBeNull();
    expect(budget?.exhaustedReason).toBe('MAX_PROVIDER_CALLS_EXCEEDED');
    expect(budget?.status).toBe('exhausted');
  });

  it('through the runtime manager: durable provider limit wins over maxSteps', async () => {
    const seedRef = await seed({ maxSteps: 5, withProviderConfig: true });
    // A pre-existing durable limit that is tighter than the employee maxSteps.
    await ExecutionBudgetModel.create({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: 1,
      limits: {
        turns: 5,
        providerCalls: 1,
        inputTokens: 200_000,
        outputTokens: 50_000,
        totalTokens: 250_000,
        costMicros: 1_000_000,
        toolCalls: 10,
      },
      consumed: {
        turns: 0,
        providerCalls: 1,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costMicros: 0,
        toolCalls: 0,
      },
      activeLease: null,
      status: 'active',
    });

    const provider = fakeProvider(async () => toolCallAnswer());
    const manager = new AgentRuntimeManager({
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
      createProvider: () => provider as never,
      tools: [],
      executor: noopExecutor(),
      fence: { assertOwned: (input) => assertExecutionOwnership(input) },
    });

    const outcome = await manager.executeTask({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
    });

    expect(provider.calls).toBe(0);
    expect(outcome.status).toBe('limit_reached');
    expect(outcome.error).toContain('MAX_PROVIDER_CALLS_EXCEEDED');
    expect(outcome.budgetStopReason).toBe('MAX_PROVIDER_CALLS_EXCEEDED');

    const task = await TaskModel.findById(seedRef.taskId).lean();
    expect(task?.status).toBe('failed');
    expect(task?.error).toContain('MAX_PROVIDER_CALLS_EXCEEDED');

    const session = await AgentSessionModel.findOne({ taskId: seedRef.taskId }).lean();
    expect(session?.status).toBe('failed');
  });
});

// -----------------------------------------------------------------------------
// Test B — durable consumption across attempts
// -----------------------------------------------------------------------------

describe('INTEGRATION: consumed budget survives a new runtime attempt', () => {
  it('a retry cannot reset consumed turns/provider calls', async () => {
    const seedRef = await seed({ maxSteps: 3, withProviderConfig: true });

    const buildManager = (provider: ReturnType<typeof fakeProvider>) =>
      new AgentRuntimeManager({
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
        createProvider: () => provider as never,
        tools: [],
        executor: noopExecutor(),
        fence: { assertOwned: (input) => assertExecutionOwnership(input) },
        workerId: 'worker-A',
        costEstimator: () => 0.0001,
      });

    // Attempt 1 (generation 1): one successful turn, then the provider fails
    // after the request was dispatched → the turn is charged conservatively and
    // the task fails.
    let call = 0;
    const failingProvider = fakeProvider(async () => {
      call += 1;
      if (call === 1) return toolCallAnswer();
      throw new Error('upstream 502');
    });
    const first = await buildManager(failingProvider).executeTask({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
    });

    expect(first.status).toBe('failed');
    const afterFirst = await getBudget(seedRef.taskId, seedRef.organizationId);
    expect(afterFirst?.consumed.turns).toBe(2);
    expect(afterFirst?.consumed.providerCalls).toBe(2);

    // Explicit retry: failure → queued, then the manager claims generation 2.
    await TaskModel.updateOne(
      { _id: seedRef.taskId },
      { $set: { status: 'queued', error: undefined, executionOwner: undefined } }
    );

    // Attempt 2 has a fresh in-memory loop (maxSteps = 3) but only one durable
    // turn left, so it must stop after exactly one more provider call.
    const secondProvider = fakeProvider(async () => toolCallAnswer());
    const second = await buildManager(secondProvider).executeTask({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
    });

    expect(secondProvider.calls).toBe(1);
    expect(second.status).toBe('limit_reached');
    expect(second.error).toContain('MAX_TURNS_EXCEEDED');
    expect(second.budgetStopReason).toBe('MAX_TURNS_EXCEEDED');

    const afterSecond = await getBudget(seedRef.taskId, seedRef.organizationId);
    expect(afterSecond?.consumed.turns).toBe(3);
    expect(afterSecond?.consumed.providerCalls).toBe(3);
    // Adoption of the newer generation never reset the counters.
    expect(afterSecond?.executionGeneration).toBe(2);
    expect(afterSecond?.status).toBe('exhausted');
  });
});

// -----------------------------------------------------------------------------
// Test C — concurrent reservation
// -----------------------------------------------------------------------------

describe('INTEGRATION: concurrent attempts cannot overspend', () => {
  it('lets exactly one of two concurrent reservations win', async () => {
    const seedRef = await seed();
    const generation = await claim(seedRef);
    await budgetPort.ensureBudget({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      limits: { providerCalls: 1, turns: 5, toolCalls: 5 },
    });

    const [a, b] = await Promise.all([
      budgetPort.reserve({
        taskId: seedRef.taskId,
        organizationId: seedRef.organizationId,
        executionGeneration: generation,
        leaseId: 'lease-a',
        estimate: { providerCalls: 1, turns: 1 },
      }),
      budgetPort.reserve({
        taskId: seedRef.taskId,
        organizationId: seedRef.organizationId,
        executionGeneration: generation,
        leaseId: 'lease-b',
        estimate: { providerCalls: 1, turns: 1 },
      }),
    ]);

    const winners = [a, b].filter((result) => result.ok);
    expect(winners).toHaveLength(1);
    const loser = [a, b].find((result) => !result.ok);
    expect(loser && !loser.ok ? loser.code : null).toBe('BUDGET_LEASE_HELD');
  });

  it('a second loop attempt is refused while the first holds the lease', async () => {
    const seedRef = await seed();
    const generation = await claim(seedRef);
    await budgetPort.ensureBudget({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      limits: { providerCalls: 1, turns: 5, toolCalls: 5 },
    });

    let releaseProvider!: () => void;
    const providerGate = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    let providerStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      providerStarted = resolve;
    });

    const firstProvider = fakeProvider(async () => {
      providerStarted();
      await providerGate;
      return finalAnswer();
    });
    const firstLoop = buildLoop({ seed: seedRef, generation, provider: firstProvider });
    const firstRun = firstLoop.run(messages);
    await started; // the first attempt now holds the budget lease inside the provider call

    const secondProvider = fakeProvider(async () => finalAnswer());
    const secondLoop = buildLoop({ seed: seedRef, generation, provider: secondProvider });
    const secondResult = await secondLoop.run(messages);

    expect(secondProvider.calls).toBe(0);
    expect(secondResult.status).toBe('failed');
    expect(secondResult.budgetStop?.reason).toBe('BUDGET_LEASE_HELD');

    releaseProvider();
    const firstResult = await firstRun;
    expect(firstResult.status).toBe('completed');
    expect(firstProvider.calls).toBe(1);

    const budget = await getBudget(seedRef.taskId, seedRef.organizationId);
    expect(budget?.consumed.providerCalls).toBe(1);
  });
});

// -----------------------------------------------------------------------------
// Test D — lost execution ownership
// -----------------------------------------------------------------------------

describe('INTEGRATION: a worker that lost ownership cannot settle', () => {
  it('rejects stale settlement and keeps the reservation accounted for', async () => {
    const seedRef = await seed();
    const generation = await claim(seedRef, 'worker-A');
    await budgetPort.ensureBudget({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      limits: { providerCalls: 5, turns: 5, toolCalls: 5 },
    });

    let releaseProvider!: () => void;
    const providerGate = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    let providerStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      providerStarted = resolve;
    });

    const provider = fakeProvider(async () => {
      providerStarted();
      await providerGate;
      return finalAnswer('stale result');
    });

    const loop = buildLoop({ seed: seedRef, generation, provider });
    const run = loop.run(messages);
    await started;

    // Worker B takes over: recovery requeues the task, B claims a newer
    // generation, and B adopts the durable budget.
    await TaskModel.updateOne(
      { _id: seedRef.taskId },
      { $set: { status: 'queued', executionOwner: undefined } }
    );
    const generationB = await claim(seedRef, 'worker-B');
    expect(generationB).toBe(generation + 1);
    await budgetPort.ensureBudget({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generationB,
      limits: { providerCalls: 5, turns: 5, toolCalls: 5 },
    });

    // Worker A returns with a late provider response and tries to settle.
    setWorkerIdentity('worker-A');
    releaseProvider();
    const result = await run;

    expect(result.status).toBe('failed');
    expect(result.fenceLost).toBe(true);
    expect(result.output).toBeUndefined();

    const budget = await getBudget(seedRef.taskId, seedRef.organizationId);
    // A's settlement was rejected: nothing was committed by the stale worker.
    expect(budget?.consumed.providerCalls).toBe(0);
    expect(budget?.consumed.turns).toBe(0);
    expect(budget?.executionGeneration).toBe(generationB);
    // The reservation is still accounted for (never released silently).
    expect(budget?.activeLease).not.toBeNull();
    expect(budget?.activeLease?.leaseId).toContain('turn:');
  });
});

// -----------------------------------------------------------------------------
// Test E — unknown usage
// -----------------------------------------------------------------------------

describe('INTEGRATION: unknown provider usage is charged conservatively', () => {
  it('charges the reservation and marks the budget uncertain', async () => {
    const seedRef = await seed();
    const generation = await claim(seedRef);
    await budgetPort.ensureBudget({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      limits: { providerCalls: 5, turns: 5, toolCalls: 5 },
    });

    const response = finalAnswer();
    delete (response as { usage?: unknown }).usage;
    const provider = fakeProvider(async () => response);

    const result = await buildLoop({ seed: seedRef, generation, provider }).run(messages);

    expect(result.status).toBe('completed');
    expect(result.usageUnknown).toBe(true);

    const budget = await getBudget(seedRef.taskId, seedRef.organizationId);
    expect(budget?.uncertain).toBe(true);
    expect(budget?.consumed.providerCalls).toBe(1);
    // The reservation (not zero) was charged for the unmeasured tokens.
    expect(budget?.consumed.totalTokens).toBeGreaterThan(0);
    expect(budget?.consumed.inputTokens).toBeGreaterThan(0);
  });
});

// -----------------------------------------------------------------------------
// Test F — tool budget through the real ToolExecutor
// -----------------------------------------------------------------------------

function buildToolExecutor(registry: ToolRegistry) {
  return new ToolExecutor({
    registry,
    approvals: approvalPort,
    receipts: receiptPort,
    budget: budgetPort,
    policyFor: (organizationId) => toolPolicyPort.resolve(organizationId),
    permissions: new PermissionEngine(),
    assertOwnership: (input) => assertExecutionOwnership(input),
    acquireSideEffectLease: (input) => acquireExecutionLease(input),
    releaseSideEffectLease: (input) => releaseExecutionLease(input),
  });
}

function registerTool(
  registry: ToolRegistry,
  options: {
    handler: () => Promise<{ content: string }>;
    requiresApproval?: boolean;
    idempotent?: boolean;
    name?: string;
  }
) {
  const tool: IToolDefinition = {
    name: options.name ?? 'test.write',
    version: '1.0.0',
    description: 'test tool',
    category: 'utility',
    parameters: { type: 'object', properties: { value: { type: 'string' } } },
    inputSchema: {
      // Minimal validator stand-in; the executor only needs `safeParse`.
      safeParse: (value: unknown) => ({ success: true as const, data: value }),
    } as unknown as IToolDefinition['inputSchema'],
    permissions: {
      actions: ['write'],
      riskLevel: 'write_reversible',
      requiresApproval: options.requiresApproval ?? false,
      idempotent: options.idempotent ?? true,
      maxOutputBytes: 1_024,
      maxDurationMs: 5_000,
    },
    enabledByDefault: true,
    handler: async () => options.handler(),
  };
  registry.register(tool);
}

describe('INTEGRATION: tool calls require a durable reservation', () => {
  it('blocks the excess invocation before any receipt or side effect', async () => {
    const seedRef = await seed({ allowedTools: ['test.write'] });
    const generation = await claim(seedRef);
    await budgetPort.ensureBudget({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      limits: { providerCalls: 5, turns: 5, toolCalls: 1 },
    });

    let executions = 0;
    const registry = new ToolRegistry();
    registerTool(registry, {
      handler: async () => {
        executions += 1;
        return { content: 'written' };
      },
    });
    const executor = buildToolExecutor(registry);

    const context = {
      taskId: seedRef.taskId,
      sessionId: new mongoose.Types.ObjectId().toString(),
      organizationId: seedRef.organizationId,
      employeeId: seedRef.employeeId,
      stepNumber: 1,
      allowedTools: ['test.write'],
      executionGeneration: generation,
    };

    const first = await executor.execute(
      { id: 'call-1', name: 'test.write', arguments: { value: 'one' } },
      context
    );
    expect(first.status).toBe('ok');
    expect(executions).toBe(1);

    const second = await executor.execute(
      { id: 'call-2', name: 'test.write', arguments: { value: 'two' } },
      context
    );
    expect(second.status).toBe('budget_exhausted');
    expect(second.errorCode).toBe('MAX_TOOL_CALLS_EXCEEDED');
    // The handler never ran a second time and no second receipt was created.
    expect(executions).toBe(1);
    const receipts = await ToolExecutionReceiptModel.find({ taskId: seedRef.taskId }).lean();
    expect(receipts).toHaveLength(1);

    const budget = await getBudget(seedRef.taskId, seedRef.organizationId);
    expect(budget?.consumed.toolCalls).toBe(1);
    expect(budget?.activeLease).toBeNull();
  });

  it('does not consume a tool-call budget for an approval-suspended invocation', async () => {
    const seedRef = await seed({ allowedTools: ['test.write'] });
    const generation = await claim(seedRef);
    await budgetPort.ensureBudget({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      limits: { providerCalls: 5, turns: 5, toolCalls: 1 },
    });

    let executions = 0;
    const registry = new ToolRegistry();
    registerTool(registry, {
      requiresApproval: true,
      handler: async () => {
        executions += 1;
        return { content: 'written' };
      },
    });
    const executor = buildToolExecutor(registry);

    const context = {
      taskId: seedRef.taskId,
      sessionId: new mongoose.Types.ObjectId().toString(),
      organizationId: seedRef.organizationId,
      employeeId: seedRef.employeeId,
      stepNumber: 1,
      allowedTools: ['test.write'],
      executionGeneration: generation,
    };

    const suspended = await executor.execute(
      { id: 'call-1', name: 'test.write', arguments: { value: 'one' } },
      context
    );

    expect(suspended.status).toBe('approval_required');
    expect(executions).toBe(0);
    const budgetAfterSuspend = await getBudget(seedRef.taskId, seedRef.organizationId);
    expect(budgetAfterSuspend?.consumed.toolCalls).toBe(0);
    expect(budgetAfterSuspend?.activeLease).toBeNull();
    // The approval remains authoritative and pending.
    const approvals = await ApprovalModel.find({ taskId: seedRef.taskId }).lean();
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.status).toBe('pending');

    // The approved invocation consumes exactly one tool call.
    const approved = await executor.execute(
      { id: 'call-1', name: 'test.write', arguments: { value: 'one' } },
      { ...context, approvalGrantId: suspended.approvalId }
    );
    expect(approved.status).toBe('ok');
    expect(executions).toBe(1);
    const budgetAfterApproval = await getBudget(seedRef.taskId, seedRef.organizationId);
    expect(budgetAfterApproval?.consumed.toolCalls).toBe(1);
  });
});

// -----------------------------------------------------------------------------
// Test H — cross-tenant isolation
// -----------------------------------------------------------------------------

describe('INTEGRATION: budget isolation between organizations', () => {
  it('organization B can neither read nor modify organization A budget', async () => {
    const orgA = await seed();
    const orgB = await seed();
    const generation = await claim(orgA);

    await budgetPort.ensureBudget({
      taskId: orgA.taskId,
      organizationId: orgA.organizationId,
      executionGeneration: generation,
      limits: { providerCalls: 2, turns: 2, toolCalls: 2 },
    });
    await budgetPort.reserve({
      taskId: orgA.taskId,
      organizationId: orgA.organizationId,
      executionGeneration: generation,
      leaseId: 'org-a-lease',
      estimate: { providerCalls: 1 },
    });

    // Cross-tenant read: a task id is not a tenant capability.
    expect(await budgetPort.getState({ taskId: orgA.taskId, organizationId: orgB.organizationId })).toBeNull();

    // Cross-tenant reservation attempt.
    setWorkerIdentity('worker-B');
    const foreignReserve = await budgetPort.reserve({
      taskId: orgA.taskId,
      organizationId: orgB.organizationId,
      executionGeneration: generation,
      leaseId: 'org-b-lease',
      estimate: { providerCalls: 1 },
    });
    expect(foreignReserve.ok).toBe(false);

    // Cross-tenant ensure attempt is refused outright.
    await expect(
      budgetPort.ensureBudget({
        taskId: orgA.taskId,
        organizationId: orgB.organizationId,
        executionGeneration: generation,
        limits: { providerCalls: 99, turns: 99, toolCalls: 99 },
      })
    ).rejects.toThrow();

    // A's budget is untouched: the lease is still A's and no consumption moved.
    const budgetA = await getBudget(orgA.taskId, orgA.organizationId);
    expect(budgetA?.limits.providerCalls).toBe(2);
    expect(budgetA?.consumed.providerCalls).toBe(0);
    expect(budgetA?.activeLease?.leaseId).toBe('org-a-lease');
    // No budget document was created for B's (non-)attempt.
    expect(await ExecutionBudgetModel.countDocuments({ organizationId: orgB.organizationId })).toBe(0);
  });
});

// -----------------------------------------------------------------------------
// Exhaustion classification (dimension → machine-readable reason)
// -----------------------------------------------------------------------------

describe('INTEGRATION: exhaustion classification', () => {
  it('names the first blocking dimension and reads persisted dimensions correctly', async () => {
    const seedRef = await seed();
    const generation = await claim(seedRef);
    await budgetPort.ensureBudget({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      limits: { providerCalls: 1, turns: 4, toolCalls: 2, totalTokens: 1_000 },
    });

    const budget = await getBudget(seedRef.taskId, seedRef.organizationId);
    expect(budget).not.toBeNull();

    // Mongoose subdocuments are not spreadable: explicit reads must preserve
    // every persisted value.
    const limits = readDimensions(budget!.limits);
    expect(limits).toMatchObject({ turns: 4, providerCalls: 1, toolCalls: 2, totalTokens: 1_000 });

    expect(
      blockingDimension({
        consumed: { ...limits, turns: 0, providerCalls: 0, toolCalls: 0 },
        limits,
        estimated: { providerCalls: 2 },
      })
    ).toEqual({ dimension: 'providerCalls', reason: 'MAX_PROVIDER_CALLS_EXCEEDED' });

    expect(
      blockingDimension({
        consumed: { ...limits, turns: 4, providerCalls: 0, toolCalls: 0, totalTokens: 0 },
        limits,
        estimated: { turns: 1 },
      })
    ).toEqual({ dimension: 'turns', reason: 'MAX_TURNS_EXCEEDED' });

    expect(
      blockingDimension({
        consumed: limits,
        limits,
        estimated: { toolCalls: 1 },
      })
    ).toEqual({ dimension: 'toolCalls', reason: 'MAX_TOOL_CALLS_EXCEEDED' });

    expect(classifyExhaustion(budget!)).toMatchObject({ reason: expect.any(String) });
  });
});

// -----------------------------------------------------------------------------
// Test F (host wiring) — the executor the worker host builds enforces budgets
// -----------------------------------------------------------------------------

describe('INTEGRATION: the host-built tool executor enforces the durable budget', () => {
  it('refuses the excess invocation through createToolExecutor()', async () => {
    const seedRef = await seed({ allowedTools: ['test.host'] });
    const generation = await claim(seedRef);
    await budgetPort.ensureBudget({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      limits: { providerCalls: 5, turns: 5, toolCalls: 1 },
    });

    let executions = 0;
    getToolRegistry().register(
      {
        name: 'test.host',
        version: '1.0.0',
        description: 'host wiring probe',
        category: 'utility',
        parameters: { type: 'object', properties: { value: { type: 'string' } } },
        inputSchema: {
          safeParse: (value: unknown) => ({ success: true as const, data: value }),
        } as unknown as IToolDefinition['inputSchema'],
        permissions: {
          actions: ['write'],
          riskLevel: 'write_reversible',
          requiresApproval: false,
          idempotent: true,
          maxOutputBytes: 256,
          maxDurationMs: 5_000,
        },
        enabledByDefault: true,
        handler: async () => {
          executions += 1;
          return { content: 'host ok' };
        },
      },
      { replace: true }
    );

    // The real host composition: registry + approval/receipt ports + budgetPort.
    const executor = createToolExecutor();
    const context = {
      taskId: seedRef.taskId,
      sessionId: new mongoose.Types.ObjectId().toString(),
      organizationId: seedRef.organizationId,
      employeeId: seedRef.employeeId,
      stepNumber: 1,
      allowedTools: ['test.host'],
      executionGeneration: generation,
    };

    const first = await executor.execute(
      { id: 'host-1', name: 'test.host', arguments: { value: 'one' } },
      context
    );
    expect(first.status).toBe('ok');

    const second = await executor.execute(
      { id: 'host-2', name: 'test.host', arguments: { value: 'two' } },
      context
    );
    expect(second.status).toBe('budget_exhausted');
    expect(second.errorCode).toBe('MAX_TOOL_CALLS_EXCEEDED');
    expect(executions).toBe(1);
  });
});

// -----------------------------------------------------------------------------
// Test J — observability failure isolation
// -----------------------------------------------------------------------------

describe('INTEGRATION: observability failures do not change budget outcomes', () => {
  it('completes and settles correctly when the logger throws', async () => {
    const seedRef = await seed({ maxSteps: 2, withProviderConfig: true });
    const throwingLogger = () => {
      throw new Error('log pipeline down');
    };

    const provider = fakeProvider(async () => finalAnswer());
    const manager = new AgentRuntimeManager({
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
      createProvider: () => provider as never,
      tools: [],
      executor: noopExecutor(),
      fence: { assertOwned: (input) => assertExecutionOwnership(input) },
      logger: { info: throwingLogger, error: throwingLogger, warn: throwingLogger },
    });

    const outcome = await manager.executeTask({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
    });

    expect(outcome.status).toBe('completed');
    const budget = await getBudget(seedRef.taskId, seedRef.organizationId);
    expect(budget?.consumed.providerCalls).toBe(1);
    expect(budget?.consumed.turns).toBe(1);
    expect(budget?.activeLease).toBeNull();
  });
});
