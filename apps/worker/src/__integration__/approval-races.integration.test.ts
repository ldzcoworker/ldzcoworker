// =============================================================================
// INTEGRATION — Fence/approval/receipt races with the real worker ports
// =============================================================================
// Interleavings are produced by performing the competing action *inside* the
// tool handler or between explicit await points — never by sleeping.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import {
  OrganizationModel,
  UserModel,
  EmployeeModel,
  TaskModel,
  ApprovalModel,
  ToolExecutionReceiptModel,
  AgentSessionModel,
  claimTaskExecution,
  claimApprovalGrant,
  consumeApprovalGrant,
  findApprovalGrant,
} from '@ai-coworker/database';
import {
  ToolExecutor,
  ToolRegistry,
  PermissionEngine,
  computeArgumentsHash,
  buildIdempotencyKey,
  type IToolDefinition,
  type ApprovalPort,
} from '@ai-coworker/agent-runtime';
import {
  setWorkerIdentity,
  assertExecutionOwnership,
  receiptPort,
  taskLifecyclePort,
  acquireExecutionLease,
  releaseExecutionLease,
} from '../runtime/ports.js';
import { createPermissiveBudget } from '../test-utils/budget.js';

const DB_NAME = 'ai_coworker_worker_integration';
const USAGE = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const TOOL = 'external.effect';

interface Seed {
  organizationId: string;
  employeeId: string;
  userId: string;
  taskId: string;
  sessionId: string;
}

async function seedTask(status = 'queued'): Promise<Seed> {
  const user = await UserModel.create({
    email: `race-${Date.now()}-${Math.random()}@test.local`,
    passwordHash: 'x'.repeat(40),
    name: 'Race Test',
  });
  const org = await OrganizationModel.create({
    name: 'Race Org',
    slug: `race-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    ownerId: user._id,
  });
  const employee = await EmployeeModel.create({
    organizationId: org._id,
    createdBy: user._id,
    name: 'Race Employee',
    systemPrompt: 'test',
    providerType: 'deepseek',
    modelName: 'deepseek-chat',
    temperature: 0,
    maxTokens: 128,
    maxSteps: 3,
    timeoutSeconds: 60,
    allowedTools: [TOOL],
    status: 'active',
  });
  const task = await TaskModel.create({
    organizationId: org._id,
    createdBy: user._id,
    title: 'Race task',
    description: 'race',
    status,
    priority: 'normal',
    executionMode: 'manual',
    assignedEmployeeId: employee._id,
  });
  const session = await AgentSessionModel.create({
    organizationId: org._id,
    taskId: task._id,
    employeeId: employee._id,
    status: 'suspended',
    startedAt: new Date(),
    lastActivityAt: new Date(),
    currentStep: 1,
    metadata: {},
  });

  return {
    organizationId: org._id.toString(),
    employeeId: employee._id.toString(),
    userId: user._id.toString(),
    taskId: task._id.toString(),
    sessionId: session._id.toString(),
  };
}

function makeTool(handler: (args: Record<string, unknown>) => Promise<{ content: string }>) {
  const inputSchema = {
    safeParse: (value: unknown) => ({ success: true as const, data: value }),
  };

  const tool = {
    name: TOOL,
    version: '1.0.0',
    description: 'external side effect',
    parameters: {
      type: 'object',
      properties: { target: { type: 'string' } },
      required: ['target'],
    },
    inputSchema,
    permissions: {
      actions: ['write'],
      requiresApproval: false,
      riskLevel: 'write_reversible',
      filesystem: false,
      idempotent: false,
      maxOutputBytes: 1024,
      maxDurationMs: 5_000,
    },
    enabledByDefault: true,
    handler: async (args: unknown) => handler(args as Record<string, unknown>),
  };

  return tool as unknown as IToolDefinition;
}

function buildExecutor(
  handler: (args: Record<string, unknown>) => Promise<{ content: string }>,
  onClaimConsume?: (approvalId: string, binding: {
    sessionId: string;
    toolCallId: string;
    generation: number;
  }) => Promise<boolean>
) {
  const registry = new ToolRegistry();
  registry.register(makeTool(handler));

  const approvals: ApprovalPort = {
    async createOrGetPending() {
      throw new Error('not used');
    },
    findGrant: (taskId, organizationId, sessionId) =>
      findApprovalGrant(taskId, organizationId, sessionId),
    async claim(approvalId, binding) {
      const result = await claimApprovalGrant(approvalId, binding);
      return result.ok ? { ok: true } : { ok: false, ...(result.reason ? { reason: result.reason } : {}) };
    },
    async consume(approvalId, binding) {
      if (onClaimConsume) {
        return onClaimConsume(approvalId, {
          sessionId: binding.sessionId,
          toolCallId: binding.toolCallId ?? '',
          generation: binding.generation,
        });
      }
      return consumeApprovalGrant(approvalId, {
        sessionId: binding.sessionId,
        toolCallId: binding.toolCallId ?? '',
        generation: binding.generation,
      });
    },
  };

  return new ToolExecutor({
    registry,
    approvals,
    receipts: receiptPort,
    budget: createPermissiveBudget(),
    policyFor: async () => ({}),
    permissions: new PermissionEngine(),
    assertOwnership: (input) => assertExecutionOwnership(input),
    acquireSideEffectLease: (input) => acquireExecutionLease(input),
    releaseSideEffectLease: (input) => releaseExecutionLease(input),
  });
}

function idempotencyKeyFor(seed: Seed, args: Record<string, unknown>) {
  return buildIdempotencyKey({
    organizationId: seed.organizationId,
    taskId: seed.taskId,
    sessionId: seed.sessionId,
    toolName: TOOL,
    toolVersion: '1.0.0',
    argumentsHash: computeArgumentsHash(args),
  });
}

async function makeGrant(seed: Seed, toolCallId = 'call_race', claimedGeneration?: number) {
  return ApprovalModel.create({
    organizationId: seed.organizationId,
    taskId: seed.taskId,
    sessionId: seed.sessionId,
    employeeId: seed.employeeId,
    toolName: TOOL,
    toolVersion: '1.0.0',
    toolCallId,
    arguments: { target: 'x' },
    riskLevel: 'write_reversible',
    reason: 'race',
    status: 'approved',
    requestedAt: new Date(),
    decidedAt: new Date(),
    expiresAt: new Date(Date.now() + 60_000),
    ...(claimedGeneration !== undefined
      ? {
          claimedAt: new Date(),
          claimedGeneration,
          claimedSessionId: seed.sessionId,
          claimedToolCallId: toolCallId,
        }
      : {}),
  });
}

describe('INTEGRATION: execution/approval/receipt races', () => {
  beforeAll(async () => {
    const uri = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
    await mongoose.connect(uri, { dbName: DB_NAME });
    await mongoose.connection.dropDatabase();
    await TaskModel.syncIndexes();
    await ApprovalModel.syncIndexes();
    await ToolExecutionReceiptModel.syncIndexes();
    await AgentSessionModel.syncIndexes();
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    await TaskModel.deleteMany({});
    await ApprovalModel.deleteMany({});
    await ToolExecutionReceiptModel.deleteMany({});
    await AgentSessionModel.deleteMany({});
  });

  // ---------------------------------------------------------------------------
  // Scenario A — fence lost between the final assertion and the side effect
  // ---------------------------------------------------------------------------

  it('reclaim during the handler: side effect runs once, result is not committed', async () => {
    const seed = await seedTask();
    setWorkerIdentity('worker-A');
    const claim = await claimTaskExecution(seed.taskId, seed.organizationId, 'worker-A');
    expect(claim?.generation).toBe(1);

    let handlerCalls = 0;

    const executor = buildExecutor(async () => {
      handlerCalls += 1;

      // Worker B recovers and reclaims *while* A is inside the handler:
      // the fence assertions A already passed cannot prevent this.
      await TaskModel.updateOne(
        { _id: seed.taskId },
        { $set: { status: 'queued', startedAt: undefined, error: undefined } }
      );
      await claimTaskExecution(seed.taskId, seed.organizationId, 'worker-B');

      return { content: 'side effect done' };
    });

    const result = await executor.execute(
      { id: 'call_race', name: TOOL, arguments: { target: 'x' } },
      {
        taskId: seed.taskId,
        sessionId: seed.sessionId,
        organizationId: seed.organizationId,
        employeeId: seed.employeeId,
        stepNumber: 1,
        allowedTools: [TOOL],
        executionGeneration: 1,
      }
    );

    // The side effect happened exactly once — this window is unavoidable.
    expect(handlerCalls).toBe(1);
    // ...but the stale worker cannot commit the outcome.
    expect(result.errorCode).toBe('EXECUTION_FENCE_LOST');

    const receipts = await ToolExecutionReceiptModel.find({ taskId: seed.taskId }).lean();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.status).toBe('running');
    expect(receipts[0]!.executionGeneration).toBe(1);

    const task = await TaskModel.findById(seed.taskId).lean();
    expect(task?.executionOwner).toBe('worker-B');
    expect(task?.executionGeneration).toBe(2);
    expect(task?.status).toBe('running');

    // A cannot complete the task B owns.
    await taskLifecyclePort.markCompleted(
      seed.taskId,
      seed.organizationId,
      { output: 'stale', usage: USAGE, durationMs: 1 },
      { generation: 1 }
    );
    expect((await TaskModel.findById(seed.taskId).lean())?.status).toBe('running');
  });

  it('holds the side-effect lease during the handler and releases it afterwards', async () => {
    const seed = await seedTask();
    setWorkerIdentity('worker-A');
    await claimTaskExecution(seed.taskId, seed.organizationId, 'worker-A');

    let leaseSeen: number | undefined;
    const executor = buildExecutor(async () => {
      const task = await TaskModel.findById(seed.taskId).select('executionLockedUntil').lean();
      leaseSeen = task?.executionLockedUntil?.getTime();
      return { content: 'done' };
    });

    const result = await executor.execute(
      { id: 'call_race', name: TOOL, arguments: { target: 'x' } },
      {
        taskId: seed.taskId,
        sessionId: seed.sessionId,
        organizationId: seed.organizationId,
        employeeId: seed.employeeId,
        stepNumber: 1,
        allowedTools: [TOOL],
        executionGeneration: 1,
      }
    );

    expect(result.success).toBe(true);
    expect(leaseSeen).toBeGreaterThan(Date.now() - 60_000);

    const after = await TaskModel.findById(seed.taskId).select('executionLockedUntil').lean();
    expect(after?.executionLockedUntil).toBeUndefined();
  });

  it('no duplicate execution after a stale receipt blocks the retry', async () => {
    const seed = await seedTask('running');
    await TaskModel.updateOne(
      { _id: seed.taskId },
      { $set: { executionGeneration: 2, executionOwner: 'worker-B' } }
    );

    const args = { target: 'x' };
    const key = idempotencyKeyFor(seed, args);

    // A stale generation managed to insert a receipt before being fenced out.
    await ToolExecutionReceiptModel.create({
      organizationId: seed.organizationId,
      taskId: seed.taskId,
      sessionId: seed.sessionId,
      employeeId: seed.employeeId,
      toolName: TOOL,
      toolVersion: '1.0.0',
      argumentsHash: computeArgumentsHash(args),
      idempotencyKey: key,
      status: 'running',
      startedAt: new Date(),
      retryCount: 0,
      executionGeneration: 1,
    });

    setWorkerIdentity('worker-B');
    let handlerCalls = 0;
    const executor = buildExecutor(async () => {
      handlerCalls += 1;
      return { content: 'should not run' };
    });

    const blocked = await executor.execute(
      { id: 'call_race', name: TOOL, arguments: args },
      {
        taskId: seed.taskId,
        sessionId: seed.sessionId,
        organizationId: seed.organizationId,
        employeeId: seed.employeeId,
        stepNumber: 1,
        allowedTools: [TOOL],
        executionGeneration: 2,
      }
    );

    expect(handlerCalls).toBe(0);
    expect(blocked.errorCode).toBe('DUPLICATE_IN_FLIGHT');

    // Once the stale receipt is old enough it becomes uncertain, and a
    // non-idempotent tool is still never retried.
    await ToolExecutionReceiptModel.updateOne(
      { taskId: seed.taskId },
      { $set: { startedAt: new Date(Date.now() - 10 * 60_000) } }
    );

    const uncertain = await executor.execute(
      { id: 'call_race', name: TOOL, arguments: args },
      {
        taskId: seed.taskId,
        sessionId: seed.sessionId,
        organizationId: seed.organizationId,
        employeeId: seed.employeeId,
        stepNumber: 1,
        allowedTools: [TOOL],
        executionGeneration: 2,
      }
    );

    expect(handlerCalls).toBe(0);
    expect(uncertain.errorCode).toBe('NON_IDEMPOTENT_RETRY_BLOCKED');
    const receipt = await ToolExecutionReceiptModel.findOne({ taskId: seed.taskId }).lean();
    expect(receipt?.status).toBe('interrupted');
    expect(receipt?.uncertain).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // Scenario B — completed receipt, unconsumed grant
  // ---------------------------------------------------------------------------

  it('completed receipt + unconsumed grant: cached result, no re-execution, consumed once', async () => {
    const seed = await seedTask();
    setWorkerIdentity('worker-A');
    await claimTaskExecution(seed.taskId, seed.organizationId, 'worker-A');

    const args = { target: 'x' };
    const grant = await makeGrant(seed, 'call_race', 1);

    // The tool already ran and its receipt completed before the crash.
    await ToolExecutionReceiptModel.create({
      organizationId: seed.organizationId,
      taskId: seed.taskId,
      sessionId: seed.sessionId,
      employeeId: seed.employeeId,
      toolName: TOOL,
      toolVersion: '1.0.0',
      argumentsHash: computeArgumentsHash(args),
      idempotencyKey: idempotencyKeyFor(seed, args),
      status: 'completed',
      outputPreview: 'original result',
      startedAt: new Date(Date.now() - 60_000),
      completedAt: new Date(Date.now() - 59_000),
      retryCount: 0,
      executionGeneration: 1,
    });

    let handlerCalls = 0;
    const executor = buildExecutor(async () => {
      handlerCalls += 1;
      return { content: 're-executed' };
    });

    const result = await executor.execute(
      { id: 'call_race', name: TOOL, arguments: args },
      {
        taskId: seed.taskId,
        sessionId: seed.sessionId,
        organizationId: seed.organizationId,
        employeeId: seed.employeeId,
        stepNumber: 1,
        allowedTools: [TOOL],
        executionGeneration: 1,
        approvalGrantId: grant._id.toString(),
      }
    );

    expect(handlerCalls).toBe(0);
    expect(result.success).toBe(true);
    expect(result.content).toBe('original result');

    const consumed = await consumeApprovalGrant(grant._id.toString(), {
      sessionId: seed.sessionId,
      toolCallId: 'call_race',
      generation: 1,
    });
    expect(consumed).toBe(true);
    // Exactly once, and never by a stale generation.
    expect(
      await consumeApprovalGrant(grant._id.toString(), {
        sessionId: seed.sessionId,
        toolCallId: 'call_race',
        generation: 1,
      })
    ).toBe(false);
    expect(
      await consumeApprovalGrant(grant._id.toString(), {
        sessionId: seed.sessionId,
        toolCallId: 'call_race',
        generation: 2,
      })
    ).toBe(false);
  });

  it('a stale generation cannot claim or consume a grant bound to a newer one', async () => {
    const seed = await seedTask();
    setWorkerIdentity('worker-A');
    const grant = await makeGrant(seed, 'call_race', 2);

    const staleClaim = await claimApprovalGrant(grant._id.toString(), {
      sessionId: seed.sessionId,
      toolCallId: 'call_race',
      generation: 1,
    });
    expect(staleClaim.ok).toBe(false);
    expect(staleClaim).toMatchObject({ reason: 'CLAIMED_BY_NEWER_GENERATION' });

    expect(
      await consumeApprovalGrant(grant._id.toString(), {
        sessionId: seed.sessionId,
        toolCallId: 'call_race',
        generation: 1,
      })
    ).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // Scenario D — cancellation and expiry racing the grant lifecycle
  // ---------------------------------------------------------------------------

  it('a cancelled approval cannot be claimed nor consumed', async () => {
    const seed = await seedTask();
    const grant = await makeGrant(seed);

    await ApprovalModel.updateOne(
      { _id: grant._id, status: 'pending' },
      { $set: { status: 'pending' } }
    );
    // The approval is pending then cancelled (user cancelled the task).
    await ApprovalModel.updateOne(
      { _id: grant._id },
      { $set: { status: 'cancelled', decidedAt: new Date() } }
    );

    const claim = await claimApprovalGrant(grant._id.toString(), {
      sessionId: seed.sessionId,
      toolCallId: 'call_race',
      generation: 1,
    });
    expect(claim.ok).toBe(false);
    expect(claim).toMatchObject({ reason: 'NOT_APPROVED' });

    expect(
      await consumeApprovalGrant(grant._id.toString(), {
        sessionId: seed.sessionId,
        toolCallId: 'call_race',
        generation: 1,
      })
    ).toBe(false);
  });

  it('an expired grant cannot be claimed even if no sweeper ran', async () => {
    const seed = await seedTask();
    const grant = await makeGrant(seed);
    await ApprovalModel.updateOne(
      { _id: grant._id },
      { $set: { expiresAt: new Date(Date.now() - 1_000) } }
    );

    const claim = await claimApprovalGrant(grant._id.toString(), {
      sessionId: seed.sessionId,
      toolCallId: 'call_race',
      generation: 1,
    });
    expect(claim.ok).toBe(false);
    expect(claim).toMatchObject({ reason: 'EXPIRED' });

    expect(await findApprovalGrant(seed.taskId, seed.organizationId, seed.sessionId)).toBeNull();
  });

  it('cancel racing claim yields exactly one consistent outcome', async () => {
    const seed = await seedTask();
    const grant = await makeGrant(seed);

    const [claim, cancel] = await Promise.all([
      claimApprovalGrant(grant._id.toString(), {
        sessionId: seed.sessionId,
        toolCallId: 'call_race',
        generation: 1,
      }),
      ApprovalModel.findOneAndUpdate(
        { _id: grant._id, status: 'pending' },
        { $set: { status: 'cancelled', decidedAt: new Date() } },
        { new: true }
      ),
    ]);

    const final = await ApprovalModel.findById(grant._id).lean();
    if (claim.ok) {
      // Cancel targeted `pending`; the grant was already approved+claimed.
      expect(final?.status).toBe('approved');
      expect(final?.claimedGeneration).toBe(1);
    } else {
      expect(cancel).not.toBeNull();
      expect(final?.status).toBe('cancelled');
    }

    // Whatever the interleaving, the grant authorizes at most one execution.
    const consumed = await consumeApprovalGrant(grant._id.toString(), {
      sessionId: seed.sessionId,
      toolCallId: 'call_race',
      generation: 1,
    });
    expect(consumed).toBe(claim.ok);
  });
});
