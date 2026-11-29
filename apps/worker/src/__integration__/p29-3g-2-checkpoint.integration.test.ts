// =============================================================================
// INTEGRATION — P29-3g.2 authoritative checkpoint commit protocol (real MongoDB)
// =============================================================================
// Covers: commit + activation, per-step commits through the real runtime,
// tool-receipt ordering, speculative-progress rejection, stale-generation and
// takeover races, concurrent CAS, crash-after-persist-before-ack, tenant
// isolation, sensitive-payload exclusion, and resume blockers.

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
  commitCheckpoint,
  loadAuthoritativeCheckpoint,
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
    email: `p293g2-${Date.now()}-${Math.random().toString(16).slice(2)}@test.local`,
    name: 'P293g2',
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
    name: 'Checkpoint Employee',
    systemPrompt: 'Do work.',
    providerType: 'deepseek',
    modelName: 'deepseek-chat',
    temperature: 0.2,
    maxTokens: 256,
    maxSteps: 5,
    timeoutSeconds: 60,
    maxCostUsd: 1,
    allowedTools: options.allowedTools ?? [],
    status: 'active',
  });
  const task = await TaskModel.create({
    organizationId: org._id,
    createdBy: user._id,
    title: 'Checkpoint integration task',
    description: 'checkpoint',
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

function toolCall(content = 'thinking'): ChatCompletionResponse {
  return {
    id: 'r',
    content,
    toolCalls: [{ id: 'call-1', name: 'test.write', arguments: { value: 'secret-argument' } }],
    finishReason: 'tool_calls',
    usage: USAGE,
    model: 'deepseek-chat',
  };
}

function scriptedProvider(script: Array<ChatCompletionResponse | (() => ChatCompletionResponse)>) {
  const provider = {
    providerId: 'fake',
    calls: 0,
    messages: [] as Array<Array<{ role: string; content: string | null }>>,
    async chatCompletion(request: { messages: Array<{ role: string; content: string | null }> }) {
      provider.messages.push(request.messages);
      const step = script[Math.min(provider.calls, script.length - 1)];
      provider.calls += 1;
      if (typeof step === 'function') return step();
      return step ?? finalAnswer();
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

function buildManager(provider: unknown, executor?: ToolExecutor) {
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
  });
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
// Commit + activation protocol
// -----------------------------------------------------------------------------

describe('INTEGRATION: checkpoint commit & activation', () => {
  it('makes a committed checkpoint authoritative through the task pointer', async () => {
    const seedRef = await seed();
    const generation = await claim(seedRef);

    const commit = await commitCheckpoint({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      workerId: 'worker-A',
      lastCommittedStep: 2,
      messageCursor: 3,
      status: 'in_progress',
    });

    expect(commit.ok).toBe(true);
    const authoritative = await loadAuthoritativeCheckpoint({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
    });
    expect(authoritative.ok).toBe(true);
    if (authoritative.ok) {
      expect(authoritative.checkpoint.lastCommittedStep).toBe(2);
      expect(authoritative.checkpoint.messageCursor).toBe(3);
      expect(authoritative.checkpoint.generation).toBe(generation);
    }

    const task = await TaskModel.findById(seedRef.taskId).lean();
    expect(task?.activeCheckpoint?.generation).toBe(generation);
    expect(task?.activeCheckpoint?.version).toBe(1);
  });

  it('rejects a commit from a worker that no longer owns the task', async () => {
    const seedRef = await seed();
    const generation = await claim(seedRef, 'worker-A');

    // A different worker identity is not the recorded owner.
    const commit = await commitCheckpoint({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      workerId: 'worker-B',
      lastCommittedStep: 1,
      messageCursor: 1,
    });

    expect(commit).toMatchObject({ ok: false, reason: 'NOT_ACTIVATED' });
    const task = await TaskModel.findById(seedRef.taskId).lean();
    expect(task?.activeCheckpoint).toBeUndefined();
  });

  it('never advances the pointer backwards or with a stale generation', async () => {
    const seedRef = await seed();
    const generation = await claim(seedRef, 'worker-A');

    await commitCheckpoint({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      workerId: 'worker-A',
      lastCommittedStep: 1,
      messageCursor: 1,
    });

    // Worker B takes over with a newer generation.
    await TaskModel.updateOne(
      { _id: seedRef.taskId },
      { $set: { status: 'queued', executionOwner: undefined } }
    );
    const generationB = await claim(seedRef, 'worker-B');
    expect(generationB).toBe(generation + 1);

    // The stale owner tries to commit again: rejected, nothing activated.
    setWorkerIdentity('worker-A');
    const stale = await commitCheckpoint({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      workerId: 'worker-A',
      lastCommittedStep: 9,
      messageCursor: 9,
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(['STALE_GENERATION', 'VERSION_CONFLICT', 'NOT_ACTIVATED']).toContain(stale.reason);
    }

    const pointerBefore = (await TaskModel.findById(seedRef.taskId).lean())?.activeCheckpoint;
    expect(pointerBefore?.generation).toBe(generation);
    expect(pointerBefore?.lastCommittedStep).toBe(1);

    // The new owner advances the pointer; the adoption path can see it.
    const commitB = await commitCheckpoint({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generationB,
      workerId: 'worker-B',
      lastCommittedStep: 2,
      messageCursor: 2,
    });
    expect(commitB.ok).toBe(true);

    const pointerAfter = (await TaskModel.findById(seedRef.taskId).lean())?.activeCheckpoint;
    expect(pointerAfter?.generation).toBe(generationB);
    // Versions are monotonic across generations (no reset ambiguities).
    expect(pointerAfter?.version).toBe(2);
  });

  it('lets exactly one of two concurrent commits win the CAS', async () => {
    const seedRef = await seed();
    const generation = await claim(seedRef);

    const first = await commitCheckpoint({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      workerId: 'worker-A',
      lastCommittedStep: 1,
      messageCursor: 1,
    });
    expect(first.ok).toBe(true);

    // Both writers observed version 1.
    const [a, b] = await Promise.all([
      commitCheckpoint({
        taskId: seedRef.taskId,
        organizationId: seedRef.organizationId,
        executionGeneration: generation,
        workerId: 'worker-A',
        version: 1,
        lastCommittedStep: 2,
        messageCursor: 2,
      }),
      commitCheckpoint({
        taskId: seedRef.taskId,
        organizationId: seedRef.organizationId,
        executionGeneration: generation,
        workerId: 'worker-A',
        version: 1,
        lastCommittedStep: 3,
        messageCursor: 3,
      }),
    ]);

    expect([a, b].filter((r) => r.ok)).toHaveLength(1);
    const winner = [a, b].find((r) => r.ok)!;
    const loser = [a, b].find((r) => !r.ok)!;
    expect(winner.ok && winner.version).toBe(2);
    expect(loser).toMatchObject({ ok: false, reason: 'VERSION_CONFLICT', currentVersion: 2 });

    const authoritative = await loadAuthoritativeCheckpoint({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
    });
    expect(authoritative.ok && authoritative.checkpoint.version).toBe(2);
  });

  it('handles a repeated commit after a crash before the acknowledgement', async () => {
    const seedRef = await seed();
    const generation = await claim(seedRef);

    const first = await commitCheckpoint({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      workerId: 'worker-A',
      lastCommittedStep: 1,
      messageCursor: 1,
    });
    expect(first.ok).toBe(true);

    // The worker crashed before learning about the first commit and retries with
    // its stale expectation: the conflict reports the current version instead of
    // silently overwriting.
    const repeated = await commitCheckpoint({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      workerId: 'worker-A',
      version: 0,
      lastCommittedStep: 1,
      messageCursor: 1,
    });
    expect(repeated).toMatchObject({ ok: false, reason: 'VERSION_CONFLICT', currentVersion: 1 });

    // Adopting the reported version makes the retry idempotent.
    const adopted = await commitCheckpoint({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      workerId: 'worker-A',
      version: 1,
      lastCommittedStep: 1,
      messageCursor: 1,
    });
    expect(adopted.ok && adopted.version).toBe(2);
  });

  it('is organization-scoped for reads and writes', async () => {
    const orgA = await seed();
    const orgB = await seed();
    const generation = await claim(orgA);

    const commit = await commitCheckpoint({
      taskId: orgA.taskId,
      organizationId: orgA.organizationId,
      executionGeneration: generation,
      workerId: 'worker-A',
      lastCommittedStep: 2,
      messageCursor: 2,
    });
    expect(commit.ok).toBe(true);

    // B cannot read A's authoritative checkpoint.
    const foreignRead = await loadAuthoritativeCheckpoint({
      taskId: orgA.taskId,
      organizationId: orgB.organizationId,
    });
    expect(foreignRead).toMatchObject({ ok: false, reason: 'NONE' });

    // B cannot write one either.
    const foreignWrite = await commitCheckpoint({
      taskId: orgA.taskId,
      organizationId: orgB.organizationId,
      executionGeneration: generation,
      workerId: 'worker-A',
      lastCommittedStep: 9,
      messageCursor: 9,
    });
    expect(foreignWrite.ok).toBe(false);

    const checkpointA = await RuntimeCheckpointModel.findOne({ taskId: orgA.taskId }).lean();
    expect(checkpointA?.lastCommittedStep).toBe(2);
    expect(await RuntimeCheckpointModel.countDocuments({ taskId: orgB.taskId })).toBe(0);
  });
});

// -----------------------------------------------------------------------------
// Runtime integration
// -----------------------------------------------------------------------------

describe('INTEGRATION: runtime checkpoint writes', () => {
  it('commits checkpoints after the confirmed provider step and completes the checkpoint', async () => {
    const seedRef = await seed();
    const provider = scriptedProvider([finalAnswer('finished')]);

    const outcome = await buildManager(provider).executeTask({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
    });

    expect(outcome.status).toBe('completed');

    const authoritative = await loadAuthoritativeCheckpoint({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
    });
    expect(authoritative.ok).toBe(true);
    if (authoritative.ok) {
      expect(authoritative.checkpoint.status).toBe('completed');
      expect(authoritative.checkpoint.version).toBeGreaterThanOrEqual(2);
      expect(authoritative.checkpoint.messageCursor).toBeGreaterThan(0);
      expect(authoritative.checkpoint.sessionId).toBe(outcome.sessionId);
    }
  });

  it('commits a tool step only after the receipt is durably completed', async () => {
    const seedRef = await seed({ allowedTools: ['test.write'] });
    const provider = scriptedProvider([toolCall(), finalAnswer('done after tool')]);

    const registry = new ToolRegistry();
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
      handler: async () => ({ content: 'written' }),
    });
    const executor = buildToolExecutor(registry);

    const outcome = await buildManager(provider, executor).executeTask({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
    });
    expect(outcome.status).toBe('completed');

    const receipts = await ToolExecutionReceiptModel.find({ taskId: seedRef.taskId }).lean();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.status).toBe('completed');

    const checkpoint = await RuntimeCheckpointModel.findOne({ taskId: seedRef.taskId }).lean();
    expect(checkpoint?.status).toBe('completed');
    // LLM step + tool step + completion.
    expect(checkpoint?.version).toBeGreaterThanOrEqual(3);
    expect(checkpoint?.messageCursor).toBeGreaterThanOrEqual(3);
  });

  it('writes no checkpoint for an attempt that never commits progress', async () => {
    const seedRef = await seed();
    // No provider configuration → the attempt fails before any step.
    await LLMProviderConfigModel.deleteMany({ organizationId: seedRef.organizationId });

    const provider = scriptedProvider([finalAnswer()]);
    const outcome = await buildManager(provider).executeTask({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
    });

    expect(outcome.status).toBe('failed');
    expect(provider.calls).toBe(0);
    expect(await RuntimeCheckpointModel.countDocuments({ taskId: seedRef.taskId })).toBe(0);
    const task = await TaskModel.findById(seedRef.taskId).lean();
    expect(task?.activeCheckpoint).toBeUndefined();
  });

  it('stores no prompts, tool arguments or credentials in the checkpoint', async () => {
    const seedRef = await seed({ allowedTools: ['test.write'] });
    const provider = scriptedProvider([toolCall('super-secret-prompt-text'), finalAnswer('ok')]);

    const registry = new ToolRegistry();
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
      handler: async () => ({ content: 'written' }),
    });

    await buildManager(provider, buildToolExecutor(registry)).executeTask({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
    });

    const raw = await RuntimeCheckpointModel.collection.findOne({
      taskId: new mongoose.Types.ObjectId(seedRef.taskId),
    });
    expect(raw).not.toBeNull();
    const serialized = JSON.stringify(raw);
    expect(serialized).not.toContain('super-secret-prompt-text');
    expect(serialized).not.toContain('secret-argument');
    expect(serialized).not.toContain('sk-test-not-a-real-key');
    expect(serialized).not.toContain('Do work.');

    // Only cursor/reference fields are persisted.
    const allowed = new Set([
      '_id',
      'taskId',
      'organizationId',
      'executionGeneration',
      'version',
      'sessionId',
      'lastCommittedStep',
      'messageCursor',
      'lastReceiptId',
      'pendingApprovalId',
      'budgetVersion',
      'status',
      'restoredAt',
      'createdAt',
      'updatedAt',
      '__v',
    ]);
    for (const key of Object.keys(raw as Record<string, unknown>)) {
      expect(allowed.has(key)).toBe(true);
    }
  });
});

// -----------------------------------------------------------------------------
// Resume blockers (safety)
// -----------------------------------------------------------------------------

describe('INTEGRATION: checkpoint resume safety', () => {
  async function committedSession(seedRef: Seed, generation: number) {
    const sessionId = new mongoose.Types.ObjectId();
    await AgentSessionModel.create({
      _id: sessionId,
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      employeeId: seedRef.employeeId,
      employeeVersion: 1,
      status: 'failed',
      currentStep: 2,
      startedAt: new Date(Date.now() - 60_000),
      lastActivityAt: new Date(Date.now() - 30_000),
    });
    const result = await commitCheckpoint({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      workerId: 'worker-A',
      sessionId: sessionId.toString(),
      lastCommittedStep: 2,
      messageCursor: 1,
      status: 'in_progress',
    });
    if (!result.ok) throw new Error('commit failed');
    await AgentMessageModel.create({
      sessionId,
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      role: 'assistant',
      content: 'progress',
      step: 1,
    });
    return { sessionId: sessionId.toString(), version: result.version };
  }

  it('refuses adoption while an interrupted receipt exists', async () => {
    const seedRef = await seed();
    const generation = await claim(seedRef);
    await committedSession(seedRef, generation);

    await ToolExecutionReceiptModel.create({
      organizationId: seedRef.organizationId,
      taskId: seedRef.taskId,
      sessionId: new mongoose.Types.ObjectId(),
      employeeId: seedRef.employeeId,
      toolName: 'test.write',
      toolVersion: '1.0.0',
      argumentsHash: 'hash',
      idempotencyKey: `key-${Date.now()}`,
      status: 'running',
      startedAt: new Date(),
      retryCount: 0,
    });

    const state = await evaluateCheckpointResume({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
    });
    expect(state.adoptable).toBe(false);
    expect(state.reason).toBe('UNRESOLVED_RECEIPT');
  });

  it('refuses adoption while an approval is pending', async () => {
    const seedRef = await seed();
    const generation = await claim(seedRef);
    await committedSession(seedRef, generation);

    await ApprovalModel.create({
      organizationId: seedRef.organizationId,
      taskId: seedRef.taskId,
      sessionId: new mongoose.Types.ObjectId(),
      employeeId: seedRef.employeeId,
      toolName: 'test.write',
      toolVersion: '1.0.0',
      toolCallId: 'call-1',
      arguments: { value: 'x' },
      riskLevel: 'write_reversible',
      reason: 'test',
      status: 'pending',
      requestedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    });

    const state = await evaluateCheckpointResume({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
    });
    expect(state.adoptable).toBe(false);
    expect(state.reason).toBe('AWAITING_APPROVAL');
  });

  it('refuses adoption when the checkpoint is awaiting approval', async () => {
    const seedRef = await seed();
    const generation = await claim(seedRef);
    await commitCheckpoint({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      workerId: 'worker-A',
      sessionId: new mongoose.Types.ObjectId().toString(),
      lastCommittedStep: 1,
      messageCursor: 0,
      status: 'awaiting_approval',
      pendingApprovalId: 'approval-1',
    });

    const state = await evaluateCheckpointResume({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
    });
    expect(state.adoptable).toBe(false);
    expect(state.reason).toBe('AWAITING_APPROVAL');
  });

  it('refuses adoption when a checkpoint doc is not the authoritative one', async () => {
    const seedRef = await seed();
    const generation = await claim(seedRef);

    // A write from a non-owner persists a candidate but cannot activate it.
    await commitCheckpoint({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
      workerId: 'worker-B',
      sessionId: new mongoose.Types.ObjectId().toString(),
      lastCommittedStep: 5,
      messageCursor: 1,
    });

    const state = await evaluateCheckpointResume({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
    });
    expect(state.adoptable).toBe(false);
    // No pointer was ever activated.
    expect(state.reason).toBe('NONE');
    expect(await loadAuthoritativeCheckpoint({ taskId: seedRef.taskId, organizationId: seedRef.organizationId })).toMatchObject({ ok: false, reason: 'NONE' });
  });

  it('adopts a clean, authoritative, in-progress checkpoint', async () => {
    const seedRef = await seed();
    const generation = await claim(seedRef);
    const { version } = await committedSession(seedRef, generation);

    const state = await evaluateCheckpointResume({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      executionGeneration: generation,
    });
    expect(state.adoptable).toBe(true);
    expect(state.checkpoint?.version).toBe(version);
    expect(state.checkpoint?.lastCommittedStep).toBe(2);
    expect(state.checkpoint?.messageCursor).toBe(1);
  });
});
