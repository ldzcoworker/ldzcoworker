// =============================================================================
// Worker Runtime Host — Builds the Native Agent Runtime
// =============================================================================

import {
  AgentRuntimeManager,
  RuntimeEventEmitter,
  ToolRegistry,
  ToolExecutor,
  PermissionEngine,
  BUILTIN_TOOLS,
  createProvider,
  createFileSystemSandbox,
  estimateCost,
  type RuntimeManagerDeps,
} from '@ai-coworker/agent-runtime';
import { getEnvConfig } from '@ai-coworker/config';
import { createLogger } from '../lib/logger.js';
import { patchLogContext } from '../observability/context.js';
import {
  agentTurns,
  providerDuration,
  toolExecutions,
  toolDuration,
  fencingEvents,
  tokensUsed,
  providerFailures,
  budgetEvents,
  deadlineExceeded,
  cancellations,
  retryAttempts,
  retryExhaustions,
  providerAborts,
  uncertainProviderOutcomes,
  checkpointCommits,
  toolUncertainOutcomes,
} from '../observability/metrics.js';
import { publishRuntimeEvent } from './publisher.js';
import { WorkerRegistry, makeWorkerLivenessCheck } from './worker-registry.js';
import { budgetPort } from './budget-port.js';
import { checkpointPort } from './checkpoint-port.js';
import {
  setWorkerIdentity,
  assertExecutionOwnership,
  acquireExecutionLease,
  releaseExecutionLease,
} from './ports.js';
import {
  taskLifecyclePort,
  employeePort,
  providerCredentialPort,
  sessionPort,
  messagePort,
  stepPort,
  approvalPort,
  receiptPort,
  toolPolicyPort,
} from './ports.js';

const logger = createLogger('agent-runtime');

let manager: AgentRuntimeManager | null = null;
let registry: ToolRegistry | null = null;
let workerRegistry: WorkerRegistry | null = null;

/** Worker identity + heartbeat registry for this process. */
export function getWorkerRegistry(concurrency = 1): WorkerRegistry {
  if (!workerRegistry) {
    workerRegistry = new WorkerRegistry({ concurrency });
    // Fencing identity must exist before the first job can be claimed; the
    // registry may be created by the runtime host or by the worker bootstrap.
    setWorkerIdentity(workerRegistry.workerId);
  }
  return workerRegistry;
}

/**
 * Code-level tool registry. Only built-in tools are registered.
 * Organizations may enable/disable them — they cannot add executable code.
 */
export function getToolRegistry(): ToolRegistry {
  if (registry) return registry;

  registry = new ToolRegistry();
  for (const tool of BUILTIN_TOOLS) {
    registry.register(tool);
  }

  logger.info({ tools: registry.listTools().map((t) => t.name) }, 'Tool registry initialized');
  return registry;
}

/**
 * Build the real tool executor:
 * registry → permissions → approvals → receipts → sandboxed handler.
 *
 * Filesystem tools run inside the configured sandbox. With
 * `TOOL_SANDBOX_MODE=docker` a broken engine/image fails closed: the executor
 * returns TOOL_SANDBOX_UNAVAILABLE instead of touching the host filesystem.
 */
export function createToolExecutor(): ToolExecutor {
  const env = getEnvConfig();
  const sandboxMode = env.TOOL_SANDBOX_MODE;
  const sandboxImage = env.TOOL_SANDBOX_IMAGE;
  const dockerPath = env.TOOL_SANDBOX_DOCKER_PATH;

  return new ToolExecutor({
    registry: getToolRegistry(),
    approvals: approvalPort,
    receipts: receiptPort,
    // Durable tool-call budget: the reservation is acquired before the
    // idempotency receipt is written, so a refusal reaches no handler.
    budget: budgetPort,
    policyFor: (organizationId) => toolPolicyPort.resolve(organizationId),
    // Fencing probe: the executor refuses to run a tool when this worker no
    // longer owns the current execution generation.
    assertOwnership: async (input) => {
      try {
        return await assertExecutionOwnership(input);
      } catch (error) {
        fencingEvents.inc({ kind: 'ownership_lost' });
        throw error;
      }
    },
    acquireSideEffectLease: (input) => acquireExecutionLease(input),
    releaseSideEffectLease: (input) => releaseExecutionLease(input),
    sandboxFor: (input) =>
      createFileSystemSandbox({
        mode: sandboxMode,
        workspaceRoot: input.workspaceRoot,
        image: sandboxImage,
        ...(dockerPath ? { dockerPath } : {}),
      }),
    permissions: new PermissionEngine(),
    logger: {
      info: (obj, msg) => logger.info(obj, msg),
      warn: (obj, msg) => logger.warn(obj, msg),
    },
  });
}

/**
 * Get the process-wide runtime manager (created once).
 */
export function getRuntimeManager(): AgentRuntimeManager {
  return manager ??= createWorkerRuntime();
}

/** The default host has no ledger capability. Controlled callers must also pin each task at creation. */
export function createWorkerRuntime(providerLedger?: RuntimeManagerDeps['providerLedger']): AgentRuntimeManager {
  const toolRegistry = getToolRegistry();

  const deps: RuntimeManagerDeps = {
    ...(providerLedger ? { providerLedger } : {}),
    ports: {
      tasks: taskLifecyclePort,
      employees: employeePort,
      providers: providerCredentialPort,
      sessions: sessionPort,
      messages: messagePort,
      steps: stepPort,
      approvals: approvalPort,
    },
    // The real durable budget adapter (MongoDB CAS + execution fencing).
    budget: budgetPort,
    // Authoritative checkpoint commit/adoption (P29-3g.2).
    checkpoints: checkpointPort,
    createProvider: (providerType, providerConfig, binding) => {
      // P29-3g.4: the Agent Loop owns the ONE retry layer for physical provider
      // attempts. Adapter-internal retries would each be billable while the
      // runtime only reserved one logical call, so they are disabled here.
      const provider = createProvider(providerType, { ...providerConfig, maxRetries: 0 });
      return {
        ...provider,
        binding,
        async chatCompletion(request) {
          try {
            return await provider.chatCompletion(request);
          } catch (error) {
            providerFailures.inc();
            throw error;
          }
        },
        async *chatCompletionStream(request) {
          try {
            yield* provider.chatCompletionStream(request);
          } catch (error) {
            providerFailures.inc();
            throw error;
          }
        },
      };
    },
    // Descriptors shown to the model; the runtime re-checks allowlists.
    tools: toolRegistry.getLlmDefinitions(
      toolRegistry.listTools({ enabledOnly: true }).map((t) => t.name)
    ),
    executor: createToolExecutor(),
    events: new RuntimeEventEmitter(),
    logger: {
      info: (obj, msg) => logger.info(obj, msg),
      error: (obj, msg) => logger.error(obj, msg),
      warn: (obj, msg) => logger.warn(obj, msg),
    },
    costEstimator: (providerType, model, inputTokens, outputTokens) =>
      estimateCost(providerType, model, inputTokens, outputTokens),
    ...(workerRegistry ? { workerId: workerRegistry.workerId } : {}),
    workerLiveness: { isAlive: makeWorkerLivenessCheck() },
    fence: { assertOwned: (input) => assertExecutionOwnership(input) },
  };

  if (workerRegistry) setWorkerIdentity(workerRegistry.workerId);

  const manager = new AgentRuntimeManager(deps);

  // Surface runtime events in worker logs and push them to the API gateway.
  manager.eventEmitter.on((event) => {
    // Runtime events are emitted inside the task's async context.
    patchLogContext({
      taskId: event.taskId,
      sessionId: event.sessionId,
      organizationId: event.organizationId,
    });

    const data = (event.data ?? {}) as Record<string, unknown>;
    const durationSeconds =
      typeof data.durationMs === 'number' ? data.durationMs / 1000 : undefined;

    try {
      switch (event.type) {
        case 'runtime.llm.completed': {
          agentTurns.inc();
          if (durationSeconds !== undefined) providerDuration.observe(durationSeconds);
          const usage = data.usage as
            | { inputTokens?: number; outputTokens?: number }
            | undefined;
          if (typeof usage?.inputTokens === 'number') {
            tokensUsed.inc({ kind: 'input' }, usage.inputTokens);
          }
          if (typeof usage?.outputTokens === 'number') {
            tokensUsed.inc({ kind: 'output' }, usage.outputTokens);
          }
          break;
        }
        case 'runtime.tool.requested': {
          logger.info(
            {
              event: 'tool.started',
              taskId: event.taskId,
              tool: typeof data.tool === 'string' ? data.tool : 'unknown',
              toolCallId: typeof data.toolCallId === 'string' ? data.toolCallId : undefined,
            },
            'tool.started'
          );
          break;
        }
        case 'runtime.tool.completed': {
          const tool = typeof data.tool === 'string' ? data.tool : 'unknown';
          logger.info(
            {
              event: 'tool.completed',
              taskId: event.taskId,
              tool,
              isError: data.isError === true,
              durationMs: typeof data.durationMs === 'number' ? data.durationMs : undefined,
            },
            'tool.completed'
          );
          const status = data.isError === true || data.approvalRequired === true ? 'error' : 'ok';
          toolExecutions.inc({ tool, status });
          if (durationSeconds !== undefined) toolDuration.observe({ tool }, durationSeconds);
          break;
        }
        case 'runtime.retry.scheduled': {
          retryAttempts.inc({ queue: 'agent-execution' });
          logger.warn(
            { event: 'retry.scheduled', taskId: event.taskId, attempt: data.attempt, delayMs: data.delayMs },
            'retry.scheduled'
          );
          break;
        }
        case 'runtime.retry.exhausted': {
          retryExhaustions.inc({ queue: 'agent-execution' });
          logger.warn(
            { event: 'retry.exhausted', taskId: event.taskId, attempts: data.attempts },
            'retry.exhausted'
          );
          break;
        }
        case 'runtime.provider.aborted': {
          providerAborts.inc();
          logger.warn(
            { event: 'provider.aborted', taskId: event.taskId, deadlineBinding: data.deadlineBinding },
            'provider.aborted'
          );
          break;
        }
        case 'runtime.checkpoint.committed': {
          checkpointCommits.inc({ result: 'ok' });
          break;
        }
        case 'runtime.checkpoint.conflict': {
          checkpointCommits.inc({ result: 'conflict' });
          logger.warn(
            { event: 'checkpoint.conflict', taskId: event.taskId, reason: data.reason },
            'checkpoint.conflict'
          );
          break;
        }
        case 'runtime.tool.uncertain': {
          toolUncertainOutcomes.inc();
          logger.warn(
            { event: 'tool.uncertain', taskId: event.taskId, tool: data.tool, reason: data.reason },
            'tool.uncertain'
          );
          break;
        }
        case 'runtime.budget.uncertain': {
          uncertainProviderOutcomes.inc();
          const reason =
            typeof data.reason === 'string' ? data.reason : 'PROVIDER_USAGE_UNAVAILABLE';
          budgetEvents.inc({ kind: 'uncertain', reason });
          logger.warn(
            { event: 'budget.uncertain', taskId: event.taskId, reason },
            'budget.uncertain'
          );
          break;
        }
        case 'runtime.budget.exhausted': {
          const reason = typeof data.reason === 'string' ? data.reason : 'UNKNOWN';
          budgetEvents.inc({ kind: 'exhausted', reason });
          logger.warn(
            { event: 'budget.exhausted', taskId: event.taskId, reason },
            'budget.exhausted'
          );
          break;
        }
        case 'runtime.started':
        case 'runtime.completed':
        case 'runtime.failed':
        case 'runtime.cancelled':
        case 'runtime.limit.reached':
        case 'runtime.approval.required': {
          // Deadline stops use the existing limit path; classify them for ops.
          if (
            event.type === 'runtime.limit.reached' &&
            data.limitType === 'EXECUTION_DEADLINE_EXCEEDED'
          ) {
            deadlineExceeded.inc({ source: 'runtime' });
          }
          if (event.type === 'runtime.cancelled') {
            const reason =
              typeof data.cancelReason === 'string' ? data.cancelReason : 'USER_REQUESTED';
            cancellations.inc({ reason });
          }
          const eventName =
            event.type === 'runtime.started'
              ? 'task.started'
              : event.type === 'runtime.completed'
                ? 'task.completed'
                : event.type === 'runtime.failed'
                  ? 'task.failed'
                  : event.type === 'runtime.cancelled'
                    ? 'task.cancelled'
                    : event.type === 'runtime.limit.reached'
                      ? 'task.limit_reached'
                      : 'approval.requested';
          logger.info(
            {
              event: eventName,
              taskId: event.taskId,
              sessionId: event.sessionId,
              step: event.stepNumber,
              ...(typeof data.tool === 'string' ? { tool: data.tool } : {}),
            },
            eventName
          );
          break;
        }
        default:
          break;
      }
    } catch {
      // Metrics/logging must never affect execution.
    }

    logger.debug(
      {
        event: event.type,
        taskId: event.taskId,
        sessionId: event.sessionId,
        step: event.stepNumber,
      },
      'runtime event'
    );

    void publishRuntimeEvent(event, event.organizationId);
  });

  return manager;
}
