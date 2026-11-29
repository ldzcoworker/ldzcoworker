// =============================================================================
// INTEGRATION — P29-3g.6 lease-expiry safety + budget CAS benchmarks
// =============================================================================
// Proves that a non-cooperative handler cannot cause a duplicate side effect
// after its side-effect lease expires, and records bounded latency samples for
// the budget reservation/settlement CAS.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import { performance } from 'node:perf_hooks';
import {
  OrganizationModel,
  UserModel,
  EmployeeModel,
  TaskModel,
  AgentSessionModel,
  ToolExecutionReceiptModel,
  ApprovalModel,
  ExecutionBudgetModel,
  RuntimeCheckpointModel,
  TaskEventModel,
  claimTaskExecution,
} from '@ai-coworker/database';
import {
  ToolExecutor,
  ToolRegistry,
  PermissionEngine,
  type IToolDefinition,
} from '@ai-coworker/agent-runtime';
import {
  setWorkerIdentity,
  assertExecutionOwnership,
  approvalPort,
  receiptPort,
  toolPolicyPort,
  acquireExecutionLease,
  releaseExecutionLease,
} from '../runtime/ports.js';
import {
  acquireBudgetLease,
  getBudget,
  releaseBudgetLease,
  settleBudgetLease,
  ensureBudget,
} from '../runtime/execution-budget.js';
import { budgetPort } from '../runtime/budget-port.js';

const DB_NAME = process.env.MONGODB_DB_NAME ?? 'ai_coworker_worker_integration';

interface Seed {
  organizationId: string;
  employeeId: string;
  taskId: string;
}

async function seed(): Promise<Seed> {
  const user = await UserModel.create({
    email: `g6-${Date.now()}-${Math.random().toString(16).slice(2)}@test.local`,
    name: 'G6',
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
    name: 'G6 Employee',
    systemPrompt: 'Do work.',
    providerType: 'deepseek',
    modelName: 'deepseek-chat',
    temperature: 0.2,
    maxTokens: 128,
    maxSteps: 3,
    timeoutSeconds: 60,
    maxCostUsd: 1,
    allowedTools: ['test.external'],
    status: 'active',
  });
  const task = await TaskModel.create({
    organizationId: org._id,
    createdBy: user._id,
    title: 'G6 task',
    description: 'g6',
    status: 'queued',
    priority: 'normal',
    executionMode: 'manual',
    assignedEmployeeId: employee._id,
  });
  return {
    organizationId: org._id.toString(),
    employeeId: employee._id.toString(),
    taskId: task._id.toString(),
  };
}

function registerNonCooperativeTool(registry: ToolRegistry, onSideEffect: () => void): void {
  const tool: IToolDefinition = {
    name: 'test.external',
    version: '1.0.0',
    description: 'non-cooperative external tool',
    category: 'utility',
    parameters: { type: 'object', properties: { value: { type: 'string' } } },
    inputSchema: {
      safeParse: (value: unknown) => ({ success: true as const, data: value }),
    } as unknown as IToolDefinition['inputSchema'],
    permissions: {
      actions: ['write'],
      riskLevel: 'write_reversible',
      requiresApproval: false,
      idempotent: false,
      maxOutputBytes: 256,
      maxDurationMs: 50,
    },
    enabledByDefault: true,
    handler: async () => {
      onSideEffect();
      // Deliberately ignores the AbortSignal and completes late.
      await new Promise((resolve) => setTimeout(resolve, 400));
      return { content: 'late-completion' };
    },
  };
  registry.register(tool);
}

function ctx(seedRef: Seed, sessionId: string) {
  return {
    taskId: seedRef.taskId,
    sessionId,
    organizationId: seedRef.organizationId,
    employeeId: seedRef.employeeId,
    stepNumber: 1,
    allowedTools: ['test.external'],
    executionGeneration: 1,
  };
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
    TaskEventModel,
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
    TaskEventModel.deleteMany({}),
    OrganizationModel.deleteMany({}),
    UserModel.deleteMany({}),
    EmployeeModel.deleteMany({}),
  ]);
  setWorkerIdentity('worker-A');
});

describe('INTEGRATION: lease expiry vs non-cooperative handler', () => {
  it('blocks a conflicting execution after the side-effect lease expired and never overwrites state', async () => {
    const seedRef = await seed();
    setWorkerIdentity('worker-A');
    await claimTaskExecution(seedRef.taskId, seedRef.organizationId, 'worker-A');
    await ensureBudget({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      limits: { turns: 5, providerCalls: 5, toolCalls: 5 },
    });

    let sideEffects = 0;
    const registry = new ToolRegistry();
    registerNonCooperativeTool(registry, () => {
      sideEffects += 1;
    });

    const executor = new ToolExecutor({
      registry,
      approvals: approvalPort,
      receipts: receiptPort,
      budget: budgetPort,
      policyFor: () => toolPolicyPort.resolve(seedRef.organizationId),
      permissions: new PermissionEngine(),
      assertOwnership: (input) => assertExecutionOwnership(input),
      acquireSideEffectLease: (input) => acquireExecutionLease(input),
      releaseSideEffectLease: (input) => releaseExecutionLease(input),
    });

    // The logical invocation identity is scoped to the session: a replay of the
    // SAME invocation must use the same session (a new attempt gets a new one).
    const sessionId = new mongoose.Types.ObjectId().toString();
    const first = await executor.execute(
      { id: 'call-1', name: 'test.external', arguments: { value: 'one' } },
      ctx(seedRef, sessionId)
    );

    // Timed out while the handler kept running: the outcome is uncertain.
    expect(first.errorCode).toBe('TOOL_TIMEOUT');
    expect(first.metadata?.outcomeUncertain).toBe(true);
    expect(sideEffects).toBe(1);

    const receipt = await ToolExecutionReceiptModel.findOne({ taskId: seedRef.taskId }).lean();
    expect(receipt?.status).toBe('failed');
    expect(receipt?.uncertain).toBe(true);

    // The budget reservation was settled conservatively, never released.
    let budget = await getBudget(seedRef.taskId, seedRef.organizationId);
    expect(budget?.consumed.toolCalls).toBe(1);
    expect(budget?.uncertain).toBe(true);
    expect(budget?.activeLease).toBeNull();

    // Age the side-effect lease past its TTL (the dead-handler window).
    await TaskModel.updateOne(
      { _id: seedRef.taskId },
      { $set: { executionLockedUntil: new Date(Date.now() - 1_000) } }
    );

    // A conflicting execution of the SAME logical invocation is refused by the
    // receipt state machine even though the lease is gone.
    const second = await executor.execute(
      { id: 'call-2', name: 'test.external', arguments: { value: 'one' } },
      ctx(seedRef, sessionId)
    );
    expect(second.errorCode).toBe('NON_IDEMPOTENT_RETRY_BLOCKED');
    expect(sideEffects).toBe(1);

    // The late handler completion cannot overwrite the authoritative receipt or
    // the budget: wait for it to finish and re-read.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const afterLate = await ToolExecutionReceiptModel.findOne({ taskId: seedRef.taskId }).lean();
    expect(afterLate?.status).toBe('failed');
    expect(afterLate?.uncertain).toBe(true);
    budget = await getBudget(seedRef.taskId, seedRef.organizationId);
    expect(budget?.consumed.toolCalls).toBe(1);
    expect(budget?.activeLease).toBeNull();
    expect(sideEffects).toBe(1);
  }, 30_000);
});

describe('BOUNDED BENCHMARK: budget CAS (worker side)', () => {
  function stats(samples: number[]): { n: number; p50: number; p95: number; p99: number; mean: number } {
    const sorted = [...samples].sort((a, b) => a - b);
    const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
    return {
      n: sorted.length,
      p50: Number(at(0.5).toFixed(3)),
      p95: Number(at(0.95).toFixed(3)),
      p99: Number(at(0.99).toFixed(3)),
      mean: Number((sorted.reduce((a, b) => a + b, 0) / Math.max(1, sorted.length)).toFixed(3)),
    };
  }

  it('records reservation and settlement latency (low contention)', async () => {
    const seedRef = await seed();
    setWorkerIdentity('worker-A');
    await claimTaskExecution(seedRef.taskId, seedRef.organizationId, 'worker-A');
    await ensureBudget({
      taskId: seedRef.taskId,
      organizationId: seedRef.organizationId,
      limits: { turns: 10_000, providerCalls: 10_000, toolCalls: 10_000 },
    });

    // warmup
    for (let i = 0; i < 10; i += 1) {
      await acquireBudgetLease({
        taskId: seedRef.taskId,
        organizationId: seedRef.organizationId,
        executionGeneration: 1,
        leaseId: `warm-${i}`,
        estimated: { providerCalls: 1 },
      });
      await releaseBudgetLease({
        taskId: seedRef.taskId,
        organizationId: seedRef.organizationId,
        executionGeneration: 1,
        leaseId: `warm-${i}`,
      });
    }

    const acquire: number[] = [];
    const settle: number[] = [];
    for (let i = 0; i < 100; i += 1) {
      const started = performance.now();
      const lease = await acquireBudgetLease({
        taskId: seedRef.taskId,
        organizationId: seedRef.organizationId,
        executionGeneration: 1,
        leaseId: `bench-${i}`,
        estimated: { providerCalls: 1, turns: 1 },
      });
      acquire.push(performance.now() - started);
      if (!lease.ok) throw new Error(`unexpected lease failure: ${lease.reason}`);

      const settleStarted = performance.now();
      await settleBudgetLease({
        taskId: seedRef.taskId,
        organizationId: seedRef.organizationId,
        executionGeneration: 1,
        leaseId: `bench-${i}`,
        actual: { providerCalls: 1, turns: 1 },
      });
      settle.push(performance.now() - settleStarted);
    }

    // eslint-disable-next-line no-console
    console.log('BENCH budget acquire', JSON.stringify(stats(acquire)));
    // eslint-disable-next-line no-console
    console.log('BENCH budget settle ', JSON.stringify(stats(settle)));
    expect(acquire).toHaveLength(100);
    expect(settle).toHaveLength(100);
  }, 60_000);
});
