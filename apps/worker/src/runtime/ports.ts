// =============================================================================
// Mongo-Backed Runtime Ports
// =============================================================================
// Concrete implementations of the Agent Runtime port interfaces.
// All queries are organization-scoped by construction.

import type {
  TaskLifecyclePort,
  EmployeePort,
  ProviderCredentialPort,
  SessionPort,
  MessagePort,
  StepPort,
  TaskSnapshot,
  EmployeeSnapshot,
  ProviderCredentials,
  SessionRecord,
  PersistedMessage,
  PersistedStep,
  RuntimeUsage,
  ApprovalPort,
  ReceiptPort,
  ToolPolicyPort,
} from '@ai-coworker/agent-runtime';
import { bindProviderSnapshot } from './provider-config-binding.js';
import { allowedSourceStates, readProviderPolicy } from '@ai-coworker/shared';
import {
  claimTaskExecution,
  completeTaskExecution,
  failTaskExecution,
  markTaskWaitingForInput,
  assertTaskOwnership,
  ensureTaskDeadline,
  acquireSideEffectLease,
  releaseSideEffectLease,
  claimApprovalGrant,
  consumeApprovalGrant,
  findApprovalGrant,
  type ExecutionFence,
} from '@ai-coworker/database';
import { AgentVersionUnavailableError } from '@ai-coworker/agent-runtime';
import type { LLMProviderType } from '@ai-coworker/shared';
import { createLogger } from '../lib/logger.js';
import {
  TaskModel,
  TaskEventModel,
  EmployeeModel,
  LLMProviderConfigModel,
  AgentSessionModel,
  AgentMessageModel,
  AgentExecutionStepModel,
  ApprovalModel,
  ToolExecutionReceiptModel,
  OrgToolConfigModel,
  OrganizationModel,
  decryptApiKey,
  EmployeeVersionModel,
  loadActiveAgentVersion,
  ensureEmployeeVersionSnapshot,
} from '@ai-coworker/database';
import { publishEvent } from './publisher.js';

// -----------------------------------------------------------------------------
// Tasks
// -----------------------------------------------------------------------------

function toTaskSnapshot(doc: any): TaskSnapshot {
  return {
    id: doc._id.toString(),
    organizationId: doc.organizationId.toString(),
    assignedEmployeeId: doc.assignedEmployeeId?.toString(),
    title: doc.title,
    description: doc.description,
    input: doc.input ?? {},
    status: doc.status,
    priority: doc.priority,
    updatedAt: doc.updatedAt,
    // Fencing identity, required by the runtime to guard every commit.
    ...(typeof doc.executionGeneration === 'number'
      ? { executionGeneration: doc.executionGeneration }
      : {}),
    ...(doc.executionOwner ? { executionOwner: doc.executionOwner } : {}),
    ...(doc.deadlineAt ? { deadlineAt: doc.deadlineAt } : {}),
    ...(doc.providerLedgerSessionV1 !== undefined
      ? { providerLedgerSessionV1: String(doc.providerLedgerSessionV1) } : {}),
  };
}

export const taskLifecyclePort: TaskLifecyclePort = {
  async loadTask(taskId, organizationId) {
    if (!/^[0-9a-fA-F]{24}$/.test(taskId)) return null;
    const doc = await TaskModel.findOne({ _id: taskId, organizationId }).lean();
    return doc ? toTaskSnapshot(doc) : null;
  },

  async claimForExecution(taskId, organizationId) {
    if (!workerIdentity) {
      throw new Error('Worker identity is not configured; refusing to claim execution');
    }

    // Atomic: queued -> running + generation increment + owner record.
    const claim = await claimTaskExecution(taskId, organizationId, workerIdentity);
    if (!claim) return null;

    const doc = await TaskModel.findOne({ _id: taskId, organizationId, status: 'running',
      executionGeneration: claim.generation, executionOwner: workerIdentity }).lean();
    if (doc) {
      await publishEvent('task.started', organizationId, {
        taskId,
        ...(doc.assignedEmployeeId ? { employeeId: doc.assignedEmployeeId.toString() } : {}),
        data: { title: doc.title },
      });
    }

    return doc ? toTaskSnapshot(doc) : null;
  },

  async markCompleted(taskId, organizationId, result, execution) {
    const fence = fenceFor(taskId, organizationId, execution);
    const updated = fence
      ? await completeTaskExecution(fence, {
          output: result.output,
          usage: result.usage,
          durationMs: result.durationMs,
        })
      : Boolean(
          await TaskModel.findOneAndUpdate(
            { _id: taskId, organizationId, status: { $in: allowedSourceStates('completed') } },
            {
              $set: {
                status: 'completed',
                completedAt: new Date(),
                progress: 100,
                result: {
                  output: result.output,
                  usage: result.usage,
                  durationMs: result.durationMs,
                },
                error: undefined,
              },
            }
          )
        );

    if (!updated) {
      // A racing cancel/failure already moved the task; do not emit a
      // completion event for a task we did not transition.
      logRejectedTransition(taskId, organizationId, 'completed');
      return;
    }

    await TaskEventModel.create({
      taskId,
      organizationId,
      eventType: 'task.completed',
      timestamp: new Date(),
      actorType: 'system',
      payload: { stepsUsed: result.usage, durationMs: result.durationMs },
    });

    await publishEvent('task.completed', organizationId, {
      taskId,
      data: {
        durationMs: result.durationMs,
        totalTokens: result.usage.totalTokens,
        ...(result.usage.estimatedCostUsd !== undefined
          ? { estimatedCostUsd: result.usage.estimatedCostUsd }
          : {}),
      },
    });
  },

  async markFailed(taskId, organizationId, error, execution) {
    // A stale worker must not fail a task that a newer generation owns.
    const fence = fenceFor(taskId, organizationId, execution);
    const updated = fence
      ? await failTaskExecution(fence, error)
      : Boolean(
          await TaskModel.findOneAndUpdate(
            { _id: taskId, organizationId, status: { $in: allowedSourceStates('failed') } },
            { $set: { status: 'failed', failedAt: new Date(), error: error.slice(0, 5000) } },
            { new: true }
          )
        );
    if (updated) {
      await TaskEventModel.create({
        taskId,
        organizationId,
        eventType: 'task.failed',
        timestamp: new Date(),
        actorType: 'system',
        payload: { error: error.slice(0, 500) },
      });

      await publishEvent('task.failed', organizationId, {
        taskId,
        data: { error: error.slice(0, 300) },
      });
    }
  },

  async markCancelled(taskId, organizationId, reason, execution) {
    const fence = fenceFor(taskId, organizationId, execution);
    // Idempotent: the API may have already set the task to cancelled.
    const updated = await TaskModel.findOneAndUpdate(
      { _id: taskId, organizationId, status: { $in: allowedSourceStates('cancelled') },
        ...(fence && { status: 'running', executionGeneration: fence.generation, executionOwner: fence.workerId }) },
      { $set: { status: 'cancelled', cancelledAt: new Date(), error: undefined } },
      { new: true }
    );
    if (updated) {
      await TaskEventModel.create({
        taskId,
        organizationId,
        eventType: 'task.cancelled',
        timestamp: new Date(),
        actorType: 'system',
        payload: { reason },
      });

      await publishEvent('task.cancelled', organizationId, { taskId, data: { reason } });
    }
  },

  async markWaitingForInput(taskId, organizationId, prompt, execution) {
    const fence = fenceFor(taskId, organizationId, execution);
    if (fence) {
      await markTaskWaitingForInput(fence, prompt);
    } else {
      await TaskModel.findOneAndUpdate(
        { _id: taskId, organizationId, status: { $in: allowedSourceStates('waiting_for_input') } },
        { $set: { status: 'waiting_for_input', error: undefined, progress: undefined } }
      );
    }
    await TaskEventModel.create({
      taskId,
      organizationId,
      eventType: 'task.waiting_for_input',
      timestamp: new Date(),
      actorType: 'system',
      payload: { prompt: prompt.slice(0, 500) },
    });

    await publishEvent('task.waiting_for_input', organizationId, {
      taskId,
      data: { prompt: prompt.slice(0, 200) },
    });
  },

  async isCancelRequested(taskId, organizationId) {
    if (!/^[0-9a-fA-F]{24}$/.test(taskId)) return false;
    const doc = await TaskModel.findOne({ _id: taskId, organizationId }).select('status').lean();
    return doc?.status === 'cancelled';
  },

  async ensureDeadline(input) {
    const deadline = await ensureTaskDeadline({
      taskId: input.taskId,
      organizationId: input.organizationId,
      executionGeneration: input.executionGeneration,
      deadlineAt: input.deadlineAt,
    });
    return deadline;
  },

  async recordEvent(taskId, organizationId, eventType, payload) {
    await TaskEventModel.create({
      taskId,
      organizationId,
      eventType,
      timestamp: new Date(),
      actorType: 'system',
      payload,
    });
  },
};

// -----------------------------------------------------------------------------
// Employees
// -----------------------------------------------------------------------------

export const employeePort: EmployeePort = {
  async loadEmployee(employeeId, organizationId, version, expectedFingerprint) {
    if (!/^[0-9a-fA-F]{24}$/.test(employeeId)) return null;
    const doc = await EmployeeModel.findOne({
      _id: employeeId,
      organizationId,
    }).lean();
    if (!doc) return null;

    // -------------------------------------------------------------------------
    // P29-4.2 hard gate: the execution configuration comes from the AUTHORITATIVE
    // SNAPSHOT of the intended revision — never from the latest Employee document.
    // A missing/unavailable/mismatched revision is a permanent refusal, not a
    // reason to fall back (INV-01, INV-08).
    // -------------------------------------------------------------------------
    const intendedVersion = version ?? doc.version;

    let active: Awaited<ReturnType<typeof loadActiveAgentVersion>>;
    try {
      active = await loadActiveAgentVersion({ employeeId, organizationId, version: intendedVersion });
    } catch (error) {
      // Storage failure is transient, not an invalid configuration.
      throw new AgentVersionUnavailableError({
        employeeId,
        organizationId,
        version: intendedVersion,
        reason: 'storage_error',
      });
    }

    if (!active && !expectedFingerprint) {
      // Legacy bootstrap: an employee created before versioned snapshots exists
      // (or a crashed write left a gap). Repair once, then re-read. Repair never
      // falls back to a DIFFERENT revision: a pinned version that no longer
      // matches the employee is recorded unavailable and refused below.
      await ensureEmployeeVersionSnapshot({ employeeId, organizationId }).catch(() => null);
      active = await loadActiveAgentVersion({
        employeeId,
        organizationId,
        version: intendedVersion,
      });
    }

    if (!active) {
      const record = await EmployeeVersionModel.findOne({
        organizationId,
        employeeId,
        version: intendedVersion,
      })
        .select('snapshotStatus')
        .lean();
      throw new AgentVersionUnavailableError({
        employeeId,
        organizationId,
        version: intendedVersion,
        reason: !record
          ? 'not_found'
          : record.snapshotStatus === 'unavailable'
            ? 'unavailable'
            : 'fingerprint_mismatch',
      });
    }

    const config = active.snapshot as Record<string, unknown>;
    if (expectedFingerprint !== undefined) {
      if (active.fingerprint !== expectedFingerprint) throw new Error('FALLBACK_SNAPSHOT_UNVERIFIED');
      readProviderPolicy(config,active.fingerprintSchemaVersion);
    }
    const str = (key: string): string => String(config[key] ?? '');
    const num = (key: string, fallback: number): number => {
      const value = config[key];
      return typeof value === 'number' ? value : fallback;
    };

    const snapshot: EmployeeSnapshot = {
      fingerprint: active.fingerprint,
      fingerprintSchemaVersion: active.fingerprintSchemaVersion,
      ...(config.providerFallback !== undefined ? { providerFallback: config.providerFallback } : {}),
      id: doc._id.toString(),
      organizationId: doc.organizationId.toString(),
      name: str('name'),
      systemPrompt: str('systemPrompt'),
      instructions: typeof config.instructions === 'string' ? config.instructions : undefined,
      providerType: str('providerType') as EmployeeSnapshot['providerType'],
      modelName: str('modelName'),
      temperature: num('temperature', 0.7),
      maxTokens: num('maxTokens', 4096),
      allowedTools: Array.isArray(config.allowedTools) ? (config.allowedTools as string[]) : [],
      maxSteps: num('maxSteps', 20),
      timeoutSeconds: num('timeoutSeconds', 300),
      maxCostUsd: num('maxCostUsd', 1),
      // The version is the SNAPSHOT's version: label and executed config agree.
      version: active.version,
      // Lifecycle is not part of the snapshot; read it from the employee document.
      status: doc.status,
    };
    return snapshot;
  },
};

// -----------------------------------------------------------------------------
// Provider credentials
// -----------------------------------------------------------------------------

export const providerCredentialPort: ProviderCredentialPort = {
  async resolve(organizationId, providerType: LLMProviderType, modelId?: string): Promise<ProviderCredentials | null> {
    const doc = await LLMProviderConfigModel.findOne({
      organizationId,
      providerType,
      isActive: true,
    })
      .select('+apiKeyEncrypted +configRevision')
      .lean();

    if (!doc?.apiKeyEncrypted) return null;

    // Decryption happens here only — never persisted, never logged.
    return {
      binding: bindProviderSnapshot(doc, modelId),
      apiKey: decryptApiKey(doc.apiKeyEncrypted),
      ...(doc.baseUrl ? { baseUrl: doc.baseUrl } : {}),
      ...(doc.defaultModel ? { defaultModel: doc.defaultModel } : {}),
    };
  },
};

// -----------------------------------------------------------------------------
// Sessions
// -----------------------------------------------------------------------------

function toSessionRecord(doc: any): SessionRecord {
  return {
    id: doc._id.toString(),
    taskId: doc.taskId.toString(),
    organizationId: doc.organizationId.toString(),
    employeeId: doc.employeeId.toString(),
    employeeVersion: doc.employeeVersion,
    status: doc.status,
    currentStep: doc.currentStep ?? 0,
    startedAt: doc.startedAt,
    lastActivityAt: doc.lastActivityAt,
    completedAt: doc.completedAt,
    metadata: doc.metadata,
  };
}

function sessionFence(generation: number | undefined) {
  return generation === undefined ? {} : { 'metadata.providerLedgerGeneration': generation };
}

export const sessionPort: SessionPort = {
  async openLedgerSession(input) {
    if (!(await assertExecutionOwnership(input))) throw new Error('EXECUTION_FENCE_LOST');
    const identity = { _id: input.sessionId, taskId: input.taskId, organizationId: input.organizationId,
      employeeId: input.employeeId, employeeVersion: input.employeeVersion, attemptHistoryFromStart: true };
    const metadata = { workerId: input.workerId, providerLedgerGeneration: input.generation };
    if (input.firstGeneration) {
      const doc = await AgentSessionModel.create({ ...identity, metadata, status: 'active', currentStep: 0 });
      return toSessionRecord(doc);
    }
    const doc = await AgentSessionModel.findOneAndUpdate(
      { ...identity, status: { $in: ['failed', 'suspended'] } },
      { $set: { status: 'active', 'metadata.workerId': input.workerId,
        'metadata.providerLedgerGeneration': input.generation, lastActivityAt: new Date() },
        $unset: { completedAt: 1 } }, { new: true }
    ).lean();
    if (!doc) throw new Error('LEDGER_SESSION_UNVERIFIED');
    return toSessionRecord(doc);
  },
  async findActiveByTask(taskId, organizationId) {
    const doc = await AgentSessionModel.findOne({
      taskId,
      organizationId,
      status: 'active',
    }).lean();
    return doc ? toSessionRecord(doc) : null;
  },

  async findSuspendedByTask(taskId, organizationId) {
    const doc = await AgentSessionModel.findOne({
      taskId,
      organizationId,
      status: 'suspended',
    }).lean();
    return doc ? toSessionRecord(doc) : null;
  },

  async getById(sessionId, organizationId) {
    if (!/^[0-9a-fA-F]{24}$/.test(sessionId)) return null;
    const doc = await AgentSessionModel.findOne({
      _id: sessionId,
      organizationId,
    }).lean();
    return doc ? toSessionRecord(doc) : null;
  },

  async create(input) {
    const doc = await AgentSessionModel.create({
      taskId: input.taskId,
      organizationId: input.organizationId,
      employeeId: input.employeeId,
      employeeVersion: input.employeeVersion,
      status: 'active',
      currentStep: 0,
      startedAt: new Date(),
      lastActivityAt: new Date(),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    });
    return toSessionRecord(doc);
  },

  async reactivate(sessionId) {
    await AgentSessionModel.updateOne(
      { _id: sessionId, status: 'suspended' },
      { $set: { status: 'active', lastActivityAt: new Date() }, $unset: { completedAt: 1 } }
    );
  },

  async update(sessionId, patch, generation) {
    const update: Record<string, unknown> = { lastActivityAt: patch.lastActivityAt ?? new Date() };
    if (patch.currentStep !== undefined) update.currentStep = patch.currentStep;
    if (patch.metadata !== undefined) update.metadata = {
      ...patch.metadata, ...(generation !== undefined && { providerLedgerGeneration: generation }) };
    await AgentSessionModel.updateOne({ _id: sessionId, ...sessionFence(generation),
      ...(generation !== undefined && { status: 'active' }) }, { $set: update });
  },

  async markSuspended(sessionId, metadata, generation) {
    await AgentSessionModel.updateOne(
      { _id: sessionId, status: 'active', ...sessionFence(generation) },
      { $set: { status: 'suspended', lastActivityAt: new Date(),
        ...(metadata ? { metadata: { ...metadata, ...(generation !== undefined && { providerLedgerGeneration: generation }) } } : {}) } }
    );
  },

  async markTerminal(sessionId, status, metadata, generation) {
    await AgentSessionModel.updateOne(
      { _id: sessionId, status: { $in: ['active', 'suspended'] }, ...sessionFence(generation) },
      {
        $set: {
          status,
          completedAt: new Date(),
          lastActivityAt: new Date(),
          ...(metadata ? { metadata: { ...metadata, ...(generation !== undefined && { providerLedgerGeneration: generation }) } } : {}),
        },
      }
    );
  },

  async listStale(cutoff: Date) {
    const docs = await AgentSessionModel.find({
      status: 'active',
      lastActivityAt: { $lt: cutoff },
    })
      .limit(100)
      .lean();
    return docs.map(toSessionRecord);
  },
};

// -----------------------------------------------------------------------------
// Messages
// -----------------------------------------------------------------------------

export const messagePort: MessagePort = {
  async append(message: PersistedMessage) {
    await AgentMessageModel.create({
      sessionId: message.sessionId,
      taskId: message.taskId,
      organizationId: message.organizationId,
      role: message.role,
      content: message.content,
      ...(message.toolCalls ? { toolCalls: message.toolCalls } : {}),
      ...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
      ...(message.name ? { name: message.name } : {}),
      step: message.step,
      timestamp: new Date(),
    });
  },

  async listBySession(sessionId) {
    const docs = await AgentMessageModel.find({ sessionId }).sort({ timestamp: 1 }).lean();
    return docs.map((doc) => ({
      role: doc.role as 'system' | 'user' | 'assistant' | 'tool',
      content: doc.content,
      ...(doc.toolCalls ? { toolCalls: doc.toolCalls } : {}),
      ...(doc.toolCallId ? { toolCallId: doc.toolCallId } : {}),
      ...(doc.name ? { name: doc.name } : {}),
    }));
  },
};

// -----------------------------------------------------------------------------
// Steps
// -----------------------------------------------------------------------------

export const stepPort: StepPort = {
  async record(step: PersistedStep) {
    await AgentExecutionStepModel.create({
      sessionId: step.sessionId,
      taskId: step.taskId,
      organizationId: step.organizationId,
      stepNumber: step.stepNumber,
      stepType: step.stepType,
      status: step.status,
      ...(step.input ? { input: step.input } : {}),
      ...(step.output ? { output: step.output } : {}),
      ...(step.error ? { error: step.error } : {}),
      startedAt: step.startedAt,
      completedAt: step.completedAt,
    });
  },
};

// -----------------------------------------------------------------------------
// Approvals
// -----------------------------------------------------------------------------

export const approvalPort: ApprovalPort = {
  async createOrGetPending(input) {
    // Reuse an existing pending approval for the same task to avoid spam.
    const existing = await ApprovalModel.findOne({
      taskId: input.taskId,
      organizationId: input.organizationId,
      status: 'pending',
    });

    if (existing) return { approvalId: existing._id.toString(), created: false };

    const doc = await ApprovalModel.create({
      organizationId: input.organizationId,
      taskId: input.taskId,
      sessionId: input.sessionId,
      employeeId: input.employeeId,
      toolName: input.toolName,
      toolVersion: input.toolVersion,
      toolCallId: input.toolCallId,
      arguments: input.arguments,
      riskLevel: input.riskLevel,
      reason: input.reason,
      status: 'pending',
      requestedAt: new Date(),
      expiresAt: input.expiresAt,
    });

    return { approvalId: doc._id.toString(), created: true };
  },

  async findGrant(taskId, organizationId, sessionId) {
    return findApprovalGrant(taskId, organizationId, sessionId);
  },

  async claim(approvalId, binding) {
    const result = await claimApprovalGrant(approvalId, binding);
    return result.ok ? { ok: true } : { ok: false, ...(result.reason ? { reason: result.reason } : {}) };
  },

  async consume(approvalId, binding) {
    return consumeApprovalGrant(approvalId, {
      sessionId: binding.sessionId,
      toolCallId: binding.toolCallId ?? '',
      generation: binding.generation,
    });
  },
};

// -----------------------------------------------------------------------------
// Execution receipts (idempotency)
// -----------------------------------------------------------------------------

const IN_FLIGHT_STALE_MS = 5 * 60 * 1000;

const portLogger = createLogger('runtime-ports');

/**
 * Identity of this worker process, used for execution fencing.
 * Set by the host before any task is claimed.
 */
let workerIdentity: string | undefined;

export function setWorkerIdentity(workerId: string): void {
  workerIdentity = workerId;
}

export function getWorkerIdentity(): string | undefined {
  return workerIdentity;
}

/**
 * Ownership probe injected into the tool executor. Returns false when this
 * worker no longer owns the current execution generation.
 */
export async function assertExecutionOwnership(input: {
  taskId: string;
  organizationId: string;
  generation: number;
}): Promise<boolean> {
  if (!workerIdentity) return false;
  return assertTaskOwnership({
    taskId: input.taskId,
    organizationId: input.organizationId,
    generation: input.generation,
    workerId: workerIdentity,
  });
}

export async function acquireExecutionLease(input: {
  taskId: string;
  organizationId: string;
  generation: number;
  ttlMs: number;
}): Promise<boolean> {
  if (!workerIdentity) return false;
  return acquireSideEffectLease(
    {
      taskId: input.taskId,
      organizationId: input.organizationId,
      generation: input.generation,
      workerId: workerIdentity,
    },
    input.ttlMs
  );
}

export async function releaseExecutionLease(input: {
  taskId: string;
  organizationId: string;
  generation: number;
}): Promise<void> {
  if (!workerIdentity) return;
  await releaseSideEffectLease({
    taskId: input.taskId,
    organizationId: input.organizationId,
    generation: input.generation,
    workerId: workerIdentity,
  });
}

function fenceFor(taskId: string, organizationId: string, execution?: { generation: number }): ExecutionFence | null {
  if (!workerIdentity || execution?.generation === undefined) return null;
  return { taskId, organizationId, generation: execution.generation, workerId: workerIdentity };
}

/** Observability for CAS-rejected lifecycle writes. */
function logRejectedTransition(
  taskId: string,
  organizationId: string,
  target: string
): void {
  portLogger.warn(
    { taskId, organizationId, target },
    'State transition rejected: task is no longer in an allowed source state'
  );
}

export const receiptPort: ReceiptPort = {
  async begin(input) {
    // A worker that lost ownership must not even record an execution attempt.
    if (input.executionGeneration !== undefined) {
      const owned = await assertExecutionOwnership({
        taskId: input.taskId,
        organizationId: input.organizationId,
        generation: input.executionGeneration,
      });
      if (!owned) {
        portLogger.warn(
          { taskId: input.taskId, organizationId: input.organizationId, tool: input.toolName },
          'Receipt rejected: execution ownership lost'
        );
        throw new Error('EXECUTION_FENCE_LOST');
      }
    }

    // A receipt that started but never reported an outcome may already have
    // produced its side effect. Mark it explicitly uncertain so it is never
    // auto-retried for a non-idempotent tool.
    const stale = await ToolExecutionReceiptModel.updateMany(
      { status: 'running', startedAt: { $lt: new Date(Date.now() - IN_FLIGHT_STALE_MS) } },
      { $set: { status: 'interrupted', errorCode: 'INTERRUPTED', uncertain: true } }
    );

    if ((stale.modifiedCount ?? 0) > 0) {
      portLogger.warn(
        { count: stale.modifiedCount, reason: 'stale in-flight receipt' },
        'Marked interrupted tool executions as uncertain'
      );
    }

    try {
      const doc = await ToolExecutionReceiptModel.create({
        organizationId: input.organizationId,
        taskId: input.taskId,
        sessionId: input.sessionId,
        employeeId: input.employeeId,
        toolName: input.toolName,
        toolVersion: input.toolVersion,
        argumentsHash: input.argumentsHash,
        idempotencyKey: input.idempotencyKey,
        status: 'running',
        startedAt: new Date(),
        retryCount: 0,
        ...(input.executionGeneration !== undefined
          ? { executionGeneration: input.executionGeneration }
          : {}),
      });
      return { receiptId: doc._id.toString() };
    } catch (error: any) {
      if (error?.code !== 11000) throw error;

      // Duplicate key: a receipt already exists for this idempotency key.
      const existing = await ToolExecutionReceiptModel.findOne({
        idempotencyKey: input.idempotencyKey,
      }).lean();

      if (!existing) throw error;

      const receiptId = existing._id.toString();
      if (existing.status === 'running') return { receiptId, duplicate: { status: 'in_flight' } };
      if (existing.status === 'completed') {
        return {
          receiptId,
          duplicate: {
            status: 'completed',
            ...(existing.outputPreview !== undefined ? { content: existing.outputPreview } : {}),
          },
        };
      }
      return {
        receiptId,
        duplicate: {
          status: existing.status === 'failed' ? 'failed' : 'interrupted',
          ...(existing.errorCode ? { errorCode: existing.errorCode } : {}),
        },
      };
    }
  },

  async complete(receiptId, completion) {
    const receipt = await ToolExecutionReceiptModel.findById(receiptId)
      .select('taskId organizationId executionGeneration')
      .lean();

    if (receipt?.executionGeneration !== undefined && workerIdentity) {
      const owned = await assertTaskOwnership({
        taskId: receipt.taskId.toString(),
        organizationId: receipt.organizationId.toString(),
        generation: receipt.executionGeneration,
        workerId: workerIdentity,
      });
      if (!owned) {
        portLogger.warn(
          { receiptId, taskId: receipt.taskId, generation: receipt.executionGeneration },
          'Receipt completion rejected: execution ownership lost'
        );
        return;
      }
    }

    await ToolExecutionReceiptModel.updateOne(
      { _id: receiptId, status: 'running' },
      {
        $set: {
          status: completion.status,
          completedAt: new Date(),
          ...(completion.output !== undefined ? { outputPreview: completion.output.slice(0, 4000) } : {}),
          ...(completion.errorCode ? { errorCode: completion.errorCode } : {}),
          ...(completion.uncertain ? { uncertain: true } : {}),
        },
      }
    );
  },
};

// -----------------------------------------------------------------------------
// Organization tool policy
// -----------------------------------------------------------------------------

export const toolPolicyPort: ToolPolicyPort = {
  async resolve(organizationId) {
    const [org, configs] = await Promise.all([
      OrganizationModel.findById(organizationId).select('settings').lean(),
      OrgToolConfigModel.find({ organizationId }).lean(),
    ]);

    const settings = (org?.settings ?? {}) as Record<string, unknown>;
    const base = (settings.toolPolicy ?? {}) as Record<string, unknown>;

    // Per-tool config rows: enabled=false acts as an explicit denylist.
    const disabled = new Set<string>((base.disabledTools as string[] | undefined) ?? []);
    for (const cfg of configs) {
      if (!cfg.enabled) disabled.add(cfg.toolName);
    }

    // Workspace root comes from env (operator-controlled), not from users.
    const workspaceRoot = process.env.TOOL_WORKSPACE_ROOT;

    return {
      ...(disabled.size > 0 ? { disabledTools: [...disabled] } : {}),
      ...(Array.isArray(base.enabledTools) ? { enabledTools: base.enabledTools as string[] } : {}),
      ...(typeof base.maxRiskLevel === 'string'
        ? { maxRiskLevel: base.maxRiskLevel as any }
        : {}),
      ...(Array.isArray(base.requireApprovalForRisks)
        ? { requireApprovalForRisks: base.requireApprovalForRisks as any }
        : {}),
      ...(Array.isArray(base.allowedDomains) ? { allowedDomains: base.allowedDomains as string[] } : {}),
      ...(workspaceRoot ? { workspaceRoot } : {}),
      ...(typeof base.maxOutputBytes === 'number' ? { maxOutputBytes: base.maxOutputBytes } : {}),
      ...(typeof base.maxDurationMs === 'number' ? { maxDurationMs: base.maxDurationMs } : {}),
    };
  },
};

export type { RuntimeUsage };
