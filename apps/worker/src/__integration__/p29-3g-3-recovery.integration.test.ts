// =============================================================================
// INTEGRATION — P29-3g.3 recovery: lease reconciliation & checkpoint adoption
// =============================================================================
// Real MongoDB, real worker adapters, deterministic state construction instead
// of sleeps (a "crash" is the persisted state a crash would leave behind).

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
  claimTaskExecution,
  reconcileExpiredBudgetLease,
  commitCheckpoint,
  evaluateCheckpointResume,
  encryptApiKey,
} from '@ai-coworker/database';
import {
  AgentRuntimeManager,
  ToolExecutor,
  ToolRegistry,
  PermissionEngine,
  type ChatCompletionResponse,
  type IToolDefinition,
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
import { acquireBudgetLease, ensureBudget, getBudget } from '../runtime/execution-budget.js';
import { checkpointPort } from '../runtime/checkpoint-port.js';

const DB_NAME = 'ai_coworker_worker_integration';
const USAGE = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

interface Seed {
  organizationId: string;
  employeeId: string;
  taskId: string;
}

async function seed(options: { allowedTools?: string[] } = {}): Promise<Seed> {
  const user = await UserModel.create({
    email: `p293g3-${Date.now()}-${Math.random().toString(16).slice(2)}@test.local`,
    name: 'P293g3',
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
    name: 'Recovery Employee',
    systemPrompt: 'Do work.',
    providerType: 'deepseek',
    modelName: 'deepseek-chat',
    temperature: 0.2,
    maxTokens: 256,
    maxSteps: 6,
    timeoutSeconds: 60,
    maxCostUsd: 1,
    allowedTools: options.allowedTools ?? [],
    status: 'active',
  });
  const task = await TaskModel.create({
    organizationId: org._id,
    createdBy: user._id,
    title: 'Recovery integration task',
    description: 'recovery',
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

function toolCallAnswer(): ChatCompletionResponse {
  return {
    id: 'r',
    content: null,
    toolCalls: [{ id: 'call-1', name: 'test.write', arguments: { value: 'x' } }],
    finishReason: 'tool_calls',
    usage: USAGE,
    model: 'deepseek-chat',
  };
}

function providerWith(script: Array<() => Promise<ChatCompletionResponse>>) {
  const provider = {
    providerId: 'fake',
    calls: 0,
    messages: [] as Array<Array<{ role: string; content: string | null }>>,
    async chatCompletion(request: { messages: Array<{ role: string; content: string | null }> }) {
      provider.messages.push(request.messages);
      const step = script[Math.min(provider.calls, script.length - 1)]!;
      provider.calls += 1;
      return step();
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

function buildManager(provider: unknown, executor?: ToolExecutor, options: { recoveryCutoffMs?: number } = {}) {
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
    tools: [
      {
        name: 'test.write',
        description: 'test tool',
        parameters: { type: 'object', properties: { value: { type: 'string' } } },
      },
    ],
    ...(executor ? { executor } : {}),
    fence: { assertOwned: (input) => assertExecutionOwnership(input) },
    workerId: 'worker-A',
    costEstimator: () => 0.0001,
    ...(options.recoveryCutoffMs !== undefined
      ? { recoveryCutoffMs: options.recoveryCutoffMs }
      : {}),
  });
}

/** Acquire a reservation that is expired relative to `clock`. */
async function expiredReservation(
  seedRef: Seed,
  generation: number,
  options: { leaseId?: string; estimate?: Record<string, number> } = {}
) {
  const lease = await acquireBudgetLease({
    taskId: seedRef.taskId,
    organizationId: seedRef.organizationId,
    executionGeneration: generation,
    leaseId: options.leaseId ?? 'lease-crashed',
    estimated: options.estimate ?? { providerCalls: 1, turns: 1, totalTokens: 40 },
    ttlMs: 1_000,
  });
  if (!lease.ok) throw new Error(`lease acquisition failed: ${lease.reason}`);
  // A crashed owner never settles; recovery runs after the TTL.
  return { leaseId: options.leaseId ?? 'lease-crashed', afterTtl: new Date(Date.now() + 5_000) };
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
    LLMProviderConfigModel.deleteMany({}),
    OrganizationModel.deleteMany({}),
    UserModel.deleteMany({}),
    EmployeeModel.deleteMany({}),
  ]);
  setWorkerIdentity('worker-A');
});

// -----------------------------------------------------------------------------
// Crash A / H — expired budget lease reconciliation
// -----------------------------------------------------------------------------

describe('INTEGRATION: expired budget lease reconciliation', () => {
  it('charges the reservation conservatively and clears the lease', async () => {
    const seedRef = await seed();
    const generation = await claim(seedRef);
    await ensureBudget({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      limits: { providerCalls: 5, turns: 5, toolCalls: 5 },
    });
    const { leaseId, afterTtl } = await expiredReservation(seedRef, generation);

    const reconciled = await reconcileExpiredBudgetLease({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      now: afterTtl,
      reason: 'RECOVERY_EXPIRED_LEASE',
    });

    expect(reconciled.ok).toBe(true);
    if (reconciled.ok) {
      expect(reconciled.leaseId).toBe(leaseId);
      expect(reconciled.outcome).toBe('UNKNOWN_USAGE');
      expect(reconciled.charged.providerCalls).toBe(1);
      expect(reconciled.consumed.providerCalls).toBe(1);
    }

    const budget = await getBudget(seedRef.taskId, seedRef.organizationId);
    expect(budget?.activeLease).toBeNull();
    expect(budget?.uncertain).toBe(true);
    expect(budget?.consumed.providerCalls).toBe(1);
    expect(budget?.consumed.totalTokens).toBe(40);
    expect(budget?.lastReconciled?.leaseId).toBe(leaseId);
    expect(budget?.lastReconciled?.outcome).toBe('UNKNOWN_USAGE');

    // A new attempt can acquire budget again, and the charge is preserved.
    const next = await acquireBudgetLease({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      leaseId: 'lease-after-recovery',
      estimated: { providerCalls: 1 },
    });
    expect(next.ok).toBe(true);
    const after = await getBudget(seedRef.taskId, seedRef.organizationId);
    expect(after?.consumed.providerCalls).toBe(1);
  });

  it('never touches a lease that has not expired', async () => {
    const seedRef = await seed();
    const generation = await claim(seedRef);
    await ensureBudget({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      limits: { providerCalls: 5, turns: 5, toolCalls: 5 },
    });
    await acquireBudgetLease({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      leaseId: 'lease-live',
      estimated: { providerCalls: 1 },
      ttlMs: 60_000,
    });

    const reconciled = await reconcileExpiredBudgetLease({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
    });

    expect(reconciled).toMatchObject({ ok: false, reason: 'LEASE_ACTIVE' });
    const budget = await getBudget(seedRef.taskId, seedRef.organizationId);
    expect(budget?.activeLease?.leaseId).toBe('lease-live');
    expect(budget?.consumed.providerCalls).toBe(0);
  });

  it('lets exactly one of two concurrent reconcilers charge the lease', async () => {
    const seedRef = await seed();
    const generation = await claim(seedRef);
    await ensureBudget({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      limits: { providerCalls: 5, turns: 5, toolCalls: 5 },
    });
    const { afterTtl } = await expiredReservation(seedRef, generation);

    const [a, b] = await Promise.all([
      reconcileExpiredBudgetLease({
        taskId: seedRef.taskId,
        organizationId: seedRef.organizationId,
        executionGeneration: generation,
        now: afterTtl,
      }),
      reconcileExpiredBudgetLease({
        taskId: seedRef.taskId,
        organizationId: seedRef.organizationId,
        executionGeneration: generation,
        now: afterTtl,
      }),
    ]);

    expect([a, b].filter((r) => r.ok)).toHaveLength(1);
    const budget = await getBudget(seedRef.taskId, seedRef.organizationId);
    // Charged exactly once.
    expect(budget?.consumed.providerCalls).toBe(1);
  });

  it('refuses to reconcile for a generation that no longer owns the budget', async () => {
    const seedRef = await seed();
    const generation = await claim(seedRef);
    await ensureBudget({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      limits: { providerCalls: 5, turns: 5, toolCalls: 5 },
    });
    const { afterTtl } = await expiredReservation(seedRef, generation);

    // A takeover advanced the budget generation.
    await TaskModel.updateOne({ _id: seedRef.taskId }, { $inc: { executionGeneration: 1 } });
    await ExecutionBudgetModel.updateOne(
      { taskId: seedRef.taskId },
      { $set: { executionGeneration: generation + 1 } }
    );

    const reconciled = await reconcileExpiredBudgetLease({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      now: afterTtl,
    });

    expect(reconciled).toMatchObject({ ok: false, reason: 'NOT_CURRENT_GENERATION' });
    const budget = await getBudget(seedRef.taskId, seedRef.organizationId);
    expect(budget?.activeLease).not.toBeNull();
    expect(budget?.consumed.providerCalls).toBe(0);
  });

  it('is organization-scoped', async () => {
    const orgA = await seed();
    const orgB = await seed();
    const generation = await claim(orgA);
    await ensureBudget({
      taskId: orgA.taskId,
      organizationId: orgA.organizationId,
      limits: { providerCalls: 5, turns: 5, toolCalls: 5 },
    });
    const { afterTtl } = await expiredReservation(orgA, generation);

    const foreign = await reconcileExpiredBudgetLease({
      taskId: orgA.taskId,
      organizationId: orgB.organizationId,
      executionGeneration: generation,
      now: afterTtl,
    });
    expect(foreign).toMatchObject({ ok: false, reason: 'NOT_FOUND' });

    const budget = await getBudget(orgA.taskId, orgA.organizationId);
    expect(budget?.activeLease?.leaseId).toBe('lease-crashed');
  });
});

// -----------------------------------------------------------------------------
// Crash B / E / F — resume from committed progress
// -----------------------------------------------------------------------------

describe('INTEGRATION: resume adopts committed progress', () => {
  function writeTool() {
    const registry = new ToolRegistry();
    let executions = 0;
    registry.register({
      name: 'test.write',
      version: '1.0.0',
      description: 'test tool',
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
        return { content: 'persisted-side-effect' };
      },
    });
    return { registry, executions: () => executions };
  }

  it('continues a restarted attempt from the checkpoint history without repeating the tool', async () => {
    const seedRef = await seed({ allowedTools: ['test.write'] });
    const tool = writeTool();

    // Attempt 1: one tool turn commits progress, then the provider fails.
    const failing = providerWith([
      async () => toolCallAnswer(),
      async () => {
        throw new Error('upstream 502');
      },
    ]);
    const first = await buildManager(failing, buildToolExecutor(tool.registry)).executeTask({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
    });
    expect(first.status).toBe('failed');
    expect(tool.executions()).toBe(1);

    const checkpointAfterFirst = await RuntimeCheckpointModel.findOne({
      taskId: seedRef.taskId,
    }).lean();
    expect(checkpointAfterFirst?.status).toBe('in_progress');
    expect(checkpointAfterFirst?.version).toBeGreaterThanOrEqual(2);

    const receiptsAfterFirst = await ToolExecutionReceiptModel.countDocuments({
      taskId: seedRef.taskId,
    });
    expect(receiptsAfterFirst).toBe(1);

    // Explicit retry: the task is re-queued and claimed on a new generation.
    await TaskModel.updateOne(
      { _id: seedRef.taskId },
      { $set: { status: 'queued', error: undefined, executionOwner: undefined } }
    );
    setWorkerIdentity('worker-A');

    const recoveryCheck = await evaluateCheckpointResume({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: 1,
    });
    expect(recoveryCheck.adoptable).toBe(true);

    const secondProvider = providerWith([async () => finalAnswer('completed after resume')]);
    const second = await buildManager(secondProvider, buildToolExecutor(tool.registry)).executeTask({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
    });

    expect(second.status).toBe('completed');
    expect(second.output).toBe('completed after resume');

    // The previous committed tool result was replayed into the context…
    const sent = secondProvider.messages[0] ?? [];
    expect(sent.some((m) => m.role === 'tool' && m.content === 'persisted-side-effect')).toBe(true);
    // …and the non-durable work was not repeated.
    expect(tool.executions()).toBe(1);
    expect(await ToolExecutionReceiptModel.countDocuments({ taskId: seedRef.taskId })).toBe(1);

    // Budget consumption survived the attempt boundary.
    const budget = await getBudget(seedRef.taskId, seedRef.organizationId);
    expect(budget?.consumed.providerCalls).toBeGreaterThanOrEqual(2);
    expect(budget?.executionGeneration).toBe(2);
  });

  it('refuses resume while a receipt is still in flight', async () => {
    const seedRef = await seed({ allowedTools: ['test.write'] });
    const tool = writeTool();
    const failing = providerWith([
      async () => toolCallAnswer(),
      async () => {
        throw new Error('upstream 502');
      },
    ]);
    await buildManager(failing, buildToolExecutor(tool.registry)).executeTask({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
    });

    // Simulate a crash between receipt creation and completion.
    await ToolExecutionReceiptModel.updateOne(
      { taskId: seedRef.taskId },
      { $set: { status: 'running', completedAt: undefined } }
    );

    await TaskModel.updateOne(
      { _id: seedRef.taskId },
      { $set: { status: 'queued', error: undefined, executionOwner: undefined } }
    );
    const secondProvider = providerWith([async () => finalAnswer('must not run')]);
    const outcome = await buildManager(secondProvider, buildToolExecutor(tool.registry)).executeTask({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
    });

    expect(outcome.status).toBe('failed');
    expect(outcome.error).toContain('RECOVERY_RECONCILIATION_REQUIRED');
    expect(secondProvider.calls).toBe(0);
    expect(tool.executions()).toBe(1);
  });
});

// -----------------------------------------------------------------------------
// Worker startup recovery — deferral instead of destructive failure
// -----------------------------------------------------------------------------

describe('INTEGRATION: startup recovery defers resumable tasks', () => {
  it('closes the stale session but keeps an adoptable checkpoint resumable', async () => {
    const seedRef = await seed();
    const generation = await claim(seedRef);

    const session = await AgentSessionModel.create({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      employeeId: seedRef.employeeId,
      employeeVersion: 1,
      status: 'active',
      currentStep: 1,
      startedAt: new Date(Date.now() - 3_600_000),
      lastActivityAt: new Date(Date.now() - 3_600_000),
      metadata: { workerId: 'worker-dead' },
    });
    await AgentMessageModel.create({
      sessionId: session._id,
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      role: 'assistant',
      content: 'committed progress',
      step: 1,
    });
    const commit = await commitCheckpoint({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      workerId: 'worker-A',
      sessionId: session._id.toString(),
      lastCommittedStep: 1,
      messageCursor: 1,
      status: 'in_progress',
    });
    expect(commit.ok).toBe(true);

    const manager = buildManager(providerWith([async () => finalAnswer()]), undefined, {
      recoveryCutoffMs: 1_000,
    });
    const result = await manager.recoverInterrupted();

    expect(result.deferredForResume).toBe(1);
    expect(result.recovered).toBe(0);

    const storedSession = await AgentSessionModel.findById(session._id).lean();
    expect(storedSession?.status).toBe('failed');
    expect(storedSession?.metadata?.resumeDeferred).toBe(true);

    const task = await TaskModel.findById(seedRef.taskId).lean();
    // The task is not failed: the recovery sweeper resumes it.
    expect(task?.status).toBe('running');
  });

  it('still fails an interrupted task that has no committed progress', async () => {
    const seedRef = await seed();
    await claim(seedRef);
    await AgentSessionModel.create({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      employeeId: seedRef.employeeId,
      employeeVersion: 1,
      status: 'active',
      currentStep: 1,
      startedAt: new Date(Date.now() - 3_600_000),
      lastActivityAt: new Date(Date.now() - 3_600_000),
      metadata: { workerId: 'worker-dead' },
    });

    const manager = buildManager(providerWith([async () => finalAnswer()]), undefined, {
      recoveryCutoffMs: 1_000,
    });
    const result = await manager.recoverInterrupted();

    expect(result.recovered).toBe(1);
    expect(result.deferredForResume).toBe(0);
    const task = await TaskModel.findById(seedRef.taskId).lean();
    expect(task?.status).toBe('failed');
  });
});
