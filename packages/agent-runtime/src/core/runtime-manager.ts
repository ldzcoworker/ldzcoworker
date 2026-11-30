import { AgentVersionUnavailableError } from './errors.js';
import { parseProviderExecution } from '@ai-coworker/shared';
// =============================================================================
// Runtime Manager — Execution Lifecycle Orchestration
// =============================================================================
// Owns: claim → session → context → loop → persist → terminal state.
// Depends only on ports, so it is fully testable without MongoDB or HTTP.

import type { LLMProviderType } from '@ai-coworker/shared';
import type { ILLMProvider, LLMProviderConfig } from '../interfaces/llm-provider.interface.js';
import type { ToolDefinition } from '../interfaces/llm-message.interface.js';
import { AgentLoop, validateLimits } from './agent-loop.js';
import type { ProviderLedgerProtocol } from './durable-provider-turn.js';
import { ContextBuilder } from './context-builder.js';
import { SafeToolExecutor, type IToolExecutor } from './tool-executor.interface.js';
import { RuntimeEventEmitter } from './runtime-events.js';
import type { ExecutionFencePort, RuntimeUsage } from './ports.js';
import { deriveBudgetLimits, type BudgetState, type RuntimeBudgetPort } from './budget.js';
import {
  isBlockingResumeReason,
  type CheckpointStatus,
  type RuntimeCheckpointPort,
} from './checkpoint-port.js';
import { ExecutionFenceLostError } from './errors.js';
import type {
  TaskLifecyclePort,
  EmployeePort,
  ProviderCredentialPort,
  SessionPort,
  MessagePort,
  StepPort,
  PersistedMessage,
} from './ports.js';
import type { ApprovalPort } from '../tools/approval.js';
import { getContextWindow } from '../services/model-metadata.service.js';

export interface RuntimePorts {
  tasks: TaskLifecyclePort;
  employees: EmployeePort;
  providers: ProviderCredentialPort;
  sessions: SessionPort;
  messages: MessagePort;
  steps: StepPort;
  /** Optional: enables approval suspend/resume. */
  approvals?: ApprovalPort;
}

export interface RuntimeManagerDeps {
  providerLedger?: ProviderLedgerProtocol;
  ports: RuntimePorts;
  /**
   * Durable execution budget (P29-3g.1). Required: the runtime must be able to
   * prove a reservation before any provider or tool call is dispatched.
   */
  budget: RuntimeBudgetPort;
  /**
   * Authoritative runtime checkpoints (P29-3g.2). When provided, committed
   * progress is persisted and a restarted attempt adopts the last
   * authoritative checkpoint instead of starting over. Checkpoint failures are
   * logged and never block execution.
   */
  checkpoints?: RuntimeCheckpointPort;
  /** Creates a provider adapter. Injected so tests can supply fakes. */
  createProvider: (providerType: LLMProviderType, config: LLMProviderConfig, binding?: import('@ai-coworker/shared').ProviderConfigBinding) => ILLMProvider;
  /** Registered tool definitions exposed to the model (empty in Phase 2.5). */
  tools?: ToolDefinition[];
  executor?: IToolExecutor;
  events?: RuntimeEventEmitter;
  logger?: {
    info: (obj: Record<string, unknown>, msg: string) => void;
    error: (obj: Record<string, unknown>, msg: string) => void;
    warn?: (obj: Record<string, unknown>, msg: string) => void;
  };
  /** Sessions inactive for longer than this are considered interrupted. */
  recoveryCutoffMs?: number;
  /** Cancellation poll interval while an execution is active. */
  cancelPollMs?: number;
  costEstimator?: (
    providerType: LLMProviderType,
    model: string,
    inputTokens: number,
    outputTokens: number
  ) => number | undefined;
  /** Identity of the process executing tasks (recorded on sessions). */
  workerId?: string;
  /**
   * Liveness probe. When provided, recovery never fails a session whose
   * owning worker is still alive, preventing false recovery of slow runs.
   */
  workerLiveness?: { isAlive(workerId: string): Promise<boolean> };
  /**
   * Ownership fence. When provided, every side-effecting step and every state
   * commit is re-validated against the database; a worker that lost its lease
   * stops immediately.
   */
  fence?: ExecutionFencePort;
}

export interface ExecuteTaskInput {
  taskId: string;
  organizationId: string;
  /** Optional external cancellation signal (e.g. from the job processor). */
  signal?: AbortSignal;
}

export type ExecutionStatus =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'limit_reached'
  | 'suspended'
  | 'skipped';

export interface ExecutionOutcome {
  taskId: string;
  sessionId?: string;
  status: ExecutionStatus;
  output?: string;
  error?: string;
  reason?: string;
  approvalId?: string;
  usage: RuntimeUsage;
  stepsUsed: number;
  durationMs: number;
  /** Machine-readable durable-budget stop, when the budget ended the execution. */
  budgetStopReason?: string;
  /** Provider usage could not be determined; the budget charged conservatively. */
  usageUnknown?: boolean;
}

interface ActiveExecution {
  controller: AbortController;
  taskId: string;
  organizationId: string;
  startedAt: number;
  pollTimer?: ReturnType<typeof setInterval> | undefined;
}

const EMPTY_USAGE: RuntimeUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

export class AgentRuntimeManager {
  private readonly deps: RuntimeManagerDeps;
  private readonly active = new Map<string, ActiveExecution>();
  private readonly events: RuntimeEventEmitter;
  private readonly executor: IToolExecutor;
  private shuttingDown = false;

  constructor(deps: RuntimeManagerDeps) {
    this.deps = deps;
    this.events = deps.events ?? new RuntimeEventEmitter();
    this.executor = deps.executor ?? new SafeToolExecutor();
  }

  /** Expose the event emitter so hosts can subscribe to runtime events. */
  get eventEmitter(): RuntimeEventEmitter {
    return this.events;
  }

  /** Number of executions currently owned by this manager (this process). */
  get activeCount(): number {
    return this.active.size;
  }

  isActive(taskId: string): boolean {
    return this.active.has(taskId);
  }

  /**
   * Execute a task end-to-end.
   * Safe to call concurrently: the task claim is atomic and duplicate
   * executions are rejected.
   */
  async executeTask(input: ExecuteTaskInput): Promise<ExecutionOutcome> {
    const { taskId, organizationId } = input;
    const startedAt = Date.now();

    if (this.shuttingDown) {
      return failedOutcome(taskId, 'Runtime is shutting down', startedAt);
    }

    // In-process duplicate guard
    if (this.active.has(taskId)) {
      return {
        taskId,
        status: 'skipped',
        reason: 'Execution already active in this process',
        usage: EMPTY_USAGE,
        stepsUsed: 0,
        durationMs: Date.now() - startedAt,
      };
    }

    const task = await this.deps.ports.tasks.loadTask(taskId, organizationId);
    if (!task) {
      return failedOutcome(taskId, 'Task not found', startedAt);
    }

    if (!task.assignedEmployeeId) {
      await this.deps.ports.tasks.markFailed(taskId, organizationId, 'Task has no assigned employee');
      return failedOutcome(taskId, 'Task has no assigned employee', startedAt);
    }

    // Cooperative pre-check: do not start work that was already cancelled.
    if (await this.deps.ports.tasks.isCancelRequested(taskId, organizationId)) {
      return {
        taskId,
        status: 'cancelled',
        reason: 'Cancellation requested before start',
        usage: EMPTY_USAGE,
        stepsUsed: 0,
        durationMs: Date.now() - startedAt,
      };
    }

    // Atomic claim — prevents duplicate execution across processes.
    const claimed = await this.deps.ports.tasks.claimForExecution(taskId, organizationId);
    if (!claimed) {
      return {
        taskId,
        status: 'skipped',
        reason: 'Task is not in a claimable state (already running or terminal)',
        usage: EMPTY_USAGE,
        stepsUsed: 0,
        durationMs: Date.now() - startedAt,
      };
    }

    // Fencing token for this attempt. Every commit below is bound to it.
    const generation = claimed.executionGeneration ?? 0;
    const sessionGeneration = claimed.providerLedgerSessionV1 ? generation : undefined;
    const executionRef = {
      generation,
      ...(this.deps.workerId ? { workerId: this.deps.workerId } : {}),
    };

    const controller = new AbortController();
    const externalAbort = () => controller.abort('SYSTEM');
    if (input.signal) {
      if (input.signal.aborted) controller.abort('SYSTEM');
      else input.signal.addEventListener('abort', externalAbort, { once: true });
    }

    const activeEntry: ActiveExecution = {
      controller,
      taskId,
      organizationId,
      startedAt,
    };
    this.active.set(taskId, activeEntry);

    let sessionId: string | undefined;

    try {
      if (task.providerLedgerSessionV1 !== claimed.providerLedgerSessionV1) throw new Error('LEDGER_MODE_CHANGED');
      const pin = claimed.providerLedgerSessionV1 === undefined ? undefined : parseProviderExecution(claimed.providerLedgerSessionV1);
      const pinnedSession = pin?.sessionId;
      const protocol = pinnedSession !== undefined ? this.deps.providerLedger : undefined;
      const fallback = pin?.version === 2 ? protocol?.fallback : undefined;
      if (pin?.version === 2 && (!fallback || pin.employeeId !== claimed.assignedEmployeeId)) throw new Error('FALLBACK_PROTOCOL_UNAVAILABLE');
      if (pinnedSession !== undefined && (!/^[a-f0-9]{24}$/.test(pinnedSession) || !protocol?.ledger.reconcileFromBudget ||
          !protocol.sideEffects || !this.deps.checkpoints || !this.deps.fence || !this.deps.workerId ||
          !this.deps.ports.sessions.openLedgerSession)) throw new Error('PINNED_LEDGER_PROTOCOL_UNAVAILABLE');
      // Duplicate session guard (cross-process safety net)
      const existingSession = await this.deps.ports.sessions.findActiveByTask(taskId, organizationId);
      if (existingSession) {
        await this.deps.ports.tasks.markFailed(
          taskId,
          organizationId,
          'Duplicate execution detected: an active session already exists',

          executionRef
        );
        return {
          taskId,
          sessionId: existingSession.id,
          status: 'skipped',
          reason: 'Duplicate execution detected',
          usage: EMPTY_USAGE,
          stepsUsed: 0,
          durationMs: Date.now() - startedAt,
        };
      }

      const employeeId = claimed.assignedEmployeeId ?? task.assignedEmployeeId;
      if (!employeeId) {
        await this.deps.ports.tasks.markFailed(
          taskId,
          organizationId,
          'Task has no assigned employee',

          executionRef
        );
        return failedOutcome(taskId, 'Task has no assigned employee', startedAt);
      }

      // P29-4.2: the configuration must come from an authoritative, immutable
      // agent version. A missing/mismatched revision is a permanent refusal — the
      // runtime must never fall back to the latest Employee document.
      let employee: import('./ports.js').EmployeeSnapshot | null;
      try {
        employee = pin?.version === 2 ? await this.deps.ports.employees.loadEmployee(employeeId, organizationId, pin.employeeVersion, pin.fingerprint)
          : await this.deps.ports.employees.loadEmployee(employeeId, organizationId);
      } catch (error) {
        if (error instanceof AgentVersionUnavailableError) {
          const reason = `AGENT_VERSION_UNAVAILABLE: ${error.reason}`;
          await this.deps.ports.tasks.markFailed(taskId, organizationId, reason, executionRef);
          await this.deps.ports.tasks.recordEvent(taskId, organizationId, 'task.failed', {
            recovered: false,
            reason: 'AGENT_VERSION_UNAVAILABLE',
            vendorReason: error.reason,
            ...(error.version !== undefined ? { agentVersion: error.version } : {}),
          });
          return failedOutcome(taskId, reason, startedAt);
        }
        throw error;
      }
      if (!employee) {
        await this.deps.ports.tasks.markFailed(
          taskId,
          organizationId,
          'Assigned employee not found in this organization',

          executionRef
        );
        return failedOutcome(taskId, 'Assigned employee not found', startedAt);
      }
      if (employee.status !== 'active') {
        await this.deps.ports.tasks.markFailed(
          taskId,
          organizationId,
          `Employee '${employee.name}' is not active`,

          executionRef
        );
        return failedOutcome(taskId, 'Employee is not active', startedAt);
      }

      const credentials = fallback ? null : await this.deps.ports.providers.resolve(
        organizationId,
        employee.providerType,
        employee.modelName
      );
      if (!fallback && !credentials) {
        await this.deps.ports.tasks.markFailed(
          taskId,
          organizationId,
          `No active '${employee.providerType}' provider configured for this organization`,

          executionRef
        );
        return failedOutcome(taskId, 'Provider not configured', startedAt);
      }

      // ---------------------------------------------------------------------
      // Authoritative checkpoint adoption (P29-3g.3).
      // A restarted attempt continues from the last durably committed progress
      // instead of losing it. Adoption is refused when it could skip an
      // unresolved side effect or a pending approval.
      // ---------------------------------------------------------------------
      let adoptedSessionId: string | undefined;
      let checkpointVersion = 0;
      let cursorStep = 0;
      let committedMessages = 0;
      let awaitingGrant = false;
      if (this.deps.checkpoints) {
        try {
          const resume = await this.deps.checkpoints.getResumeState({
            taskId,
            organizationId,
            executionGeneration: generation,
          });
          awaitingGrant = Boolean(protocol && resume.reason === 'AWAITING_APPROVAL' &&
            resume.checkpoint?.status === 'awaiting_approval');
          if ((resume.adoptable || awaitingGrant) && resume.checkpoint) {
            if (protocol && (resume.checkpoint.sessionId !== pinnedSession ||
                (!awaitingGrant && resume.checkpoint.status !== 'in_progress')))
              throw new Error('LEDGER_CHECKPOINT_SCOPE_MISMATCH');
            adoptedSessionId = resume.checkpoint.sessionId;
            committedMessages = resume.checkpoint.messageCursor;
            checkpointVersion = resume.checkpoint.version;
            cursorStep = resume.checkpoint.lastCommittedStep;
          } else if (protocol && (resume.checkpoint || resume.reason !== 'NONE')) {
            throw new Error('LEDGER_CHECKPOINT_UNAVAILABLE');
          } else if (isBlockingResumeReason(resume.reason)) {
            const reason = resume.reason ?? 'INCONSISTENT';
            const message =
              reason === 'UNRESOLVED_RECEIPT'
                ? 'RECOVERY_RECONCILIATION_REQUIRED: an unresolved tool execution blocks this attempt'
                : 'CHECKPOINT_INCONSISTENT: authoritative checkpoint does not match persisted progress';
            await this.deps.ports.tasks.markFailed(
              taskId,
              organizationId,
              message,
              executionRef
            );
            this.deps.logger?.warn?.(
              { taskId, organizationId, generation, reason },
              'Refusing to resume: checkpoint adoption is not safe'
            );
            return {
              taskId,
              status: 'failed' as const,
              error: message,
              reason,
              usage: EMPTY_USAGE,
              stepsUsed: 0,
              durationMs: Date.now() - startedAt,
            };
          }
        } catch (error) {
          if (protocol) throw error;
          // A checkpoint read failure must not silently drop committed progress
          // into a fresh run, but it also cannot block execution forever: the
          // attempt proceeds from the persisted task input and writes new
          // checkpoints under its own generation.
          this.deps.logger?.warn?.(
            { taskId, organizationId, generation, err: safeError(error) },
            'Checkpoint resume evaluation failed; starting without adoption'
          );
        }
      }

      // P29-4.2 session pinning: a resumed execution must use the agent version
      // its session was created with, not whatever is published now. Publishing
      // N+1 (or rolling back to N+2) must not silently change a running or
      // recovered session's configuration.
      if (adoptedSessionId && this.deps.ports.sessions.getById) {
        const adoptedSession = await this.deps.ports.sessions.getById(
          adoptedSessionId,
          organizationId
        );
        const pinnedVersion = adoptedSession?.employeeVersion;
        if (pin?.version === 2 && pinnedVersion !== pin.employeeVersion) throw new Error('FALLBACK_SESSION_REVISION_MISMATCH');
        if (pinnedVersion !== undefined && pinnedVersion !== employee.version) {
          try {
            const pinned = await this.deps.ports.employees.loadEmployee(
              employeeId,
              organizationId,
              pinnedVersion
            );
            if (!pinned) {
              const reason = `AGENT_VERSION_UNAVAILABLE: pinned version ${pinnedVersion} is not available`;
              await this.deps.ports.tasks.markFailed(taskId, organizationId, reason, executionRef);
              await this.deps.ports.tasks.recordEvent(taskId, organizationId, 'task.failed', {
                recovered: true,
                reason: 'AGENT_VERSION_UNAVAILABLE',
                agentVersion: pinnedVersion,
              });
              return failedOutcome(taskId, reason, startedAt);
            }
            employee = pinned;
            this.deps.logger?.info?.(
              { taskId, organizationId, pinnedVersion, generation },
              'Execution pinned to the session agent version'
            );
          } catch (error) {
            if (error instanceof AgentVersionUnavailableError) {
              const reason = `AGENT_VERSION_UNAVAILABLE: ${error.reason}`;
              await this.deps.ports.tasks.markFailed(taskId, organizationId, reason, executionRef);
              return failedOutcome(taskId, reason, startedAt);
            }
            throw error;
          }
        }
      }

      // Resume an approval-suspended session, or start a fresh one.
      const suspended = await this.deps.ports.sessions.findSuspendedByTask(taskId, organizationId);
      let session;
      let resumed = false;

      if (protocol && pinnedSession) {
        if (suspended && suspended.id !== pinnedSession) throw new Error('LEDGER_SESSION_MISMATCH');
        if (Boolean(suspended) !== awaitingGrant || (awaitingGrant && !this.deps.ports.approvals))
          throw new Error('LEDGER_APPROVAL_CHECKPOINT_MISMATCH');
        if (!(await this.ownsExecution(taskId, organizationId, generation))) throw new ExecutionFenceLostError();
        session = await this.deps.ports.sessions.openLedgerSession!({ sessionId: pinnedSession, taskId,
          organizationId, employeeId: employee.id, employeeVersion: employee.version,
          workerId: this.deps.workerId!, firstGeneration: generation === 1, generation });
        resumed = Boolean(suspended);
      } else if (suspended) {
        await this.deps.ports.sessions.reactivate(suspended.id);
        session = { ...suspended, status: 'active' as const };
        resumed = true;
      } else {
        session = await this.deps.ports.sessions.create({
          taskId,
          organizationId,
          employeeId: employee.id,
          employeeVersion: employee.version,
          ...(this.deps.workerId ? { metadata: { workerId: this.deps.workerId } } : {}),
        });
      }
      sessionId = session.id;

      const eventCtx = this.events.createContext(taskId, session.id, organizationId);
      eventCtx.emit('runtime.started', {
        employeeId: employee.id,
        employeeVersion: employee.version,
        providerType: employee.providerType,
        resumed,
        ...(adoptedSessionId ? { adoptedCheckpointVersion: checkpointVersion } : {}),
      });
      await this.deps.ports.tasks.recordEvent(taskId, organizationId, 'task.started', {
        sessionId: session.id,
        employeeId: employee.id,
        resumed,
        ...(adoptedSessionId ? { resumedFromCheckpoint: checkpointVersion } : {}),
      });

      // Poll for external cancellation requests while running.
      activeEntry.pollTimer = setInterval(() => {
        void this.checkCancel(taskId, organizationId, controller);
      }, this.deps.cancelPollMs ?? 2000);
      if (activeEntry.pollTimer.unref) activeEntry.pollTimer.unref();

      // Hard timeout: abort the provider call if the loop overruns.
      const limits = validateLimits({
        maxSteps: employee.maxSteps,
        timeoutSeconds: employee.timeoutSeconds,
        maxCostUsd: employee.maxCostUsd,
        maxToolCalls: employee.maxSteps * 3,
      });

      // Durable ABSOLUTE deadline (P29-3g.4). Established once, before any
      // provider or tool work, and never reset by a retry, takeover or restore.
      const deadlineAt = await this.resolveDeadline({
        taskId,
        organizationId,
        generation,
        claimed,
        timeoutSeconds: limits.timeoutSeconds,
        now: startedAt,
      });
      if (deadlineAt.getTime() <= Date.now()) {
        const message = 'Execution limit reached: EXECUTION_DEADLINE_EXCEEDED';
        await this.deps.ports.tasks.markFailed(taskId, organizationId, message, executionRef);
        await this.deps.ports.sessions.markTerminal(session.id, 'failed', {
          deadlineAt: deadlineAt.toISOString(),
          reason: 'EXECUTION_DEADLINE_EXCEEDED',
        }, sessionGeneration);
        this.deps.logger?.warn?.(
          { taskId, organizationId, generation, deadlineAt },
          'Refusing to start: durable execution deadline already elapsed'
        );
        return {
          taskId,
          sessionId: session.id,
          status: 'limit_reached' as const,
          error: message,
          reason: 'EXECUTION_DEADLINE_EXCEEDED',
          usage: EMPTY_USAGE,
          stepsUsed: 0,
          durationMs: Date.now() - startedAt,
        };
      }

      // Durable budget: create or tighten it before any provider or tool call.
      // Limits are derived from the employee and can only ever be tightened, so
      // a retry/restart cannot reset consumed budget or raise the ceiling.
      let budgetState: BudgetState;
      try {
        budgetState = await this.deps.budget.ensureBudget({
          taskId,
          organizationId,
          executionGeneration: generation,
          sessionId: session.id,
          limits: deriveBudgetLimits(employee),
        });
      } catch (error) {
        if (error instanceof ExecutionFenceLostError) {
          return this.fencedOutcome(taskId, session.id, startedAt);
        }
        throw error;
      }

      // Observability must never change a budget outcome.
      try {
        this.deps.logger?.info?.(
          {
            taskId,
            organizationId,
            generation,
            budgetVersion: budgetState.version,
            budgetUncertain: budgetState.uncertain,
            limits: budgetState.limits,
            consumed: budgetState.consumed,
          },
          'Durable execution budget active'
        );
      } catch {
        /* ignored by design */
      }

      // The attempt timer may only run until the DURABLE deadline: a new worker
      // never receives a fresh window (INV-01).
      const timeoutTimer = setTimeout(
        () => controller.abort('DEADLINE_EXCEEDED'),
        Math.max(1, deadlineAt.getTime() - Date.now())
      );
      if (timeoutTimer.unref) timeoutTimer.unref();

      try {
        // On resume, execute the human-approved tool call before continuing.
        if (resumed && this.deps.ports.approvals) {
          const grant = await this.deps.ports.approvals.findGrant(
            taskId,
            organizationId,
            session.id
          );
          if (protocol && awaitingGrant) {
            const messages = await this.deps.ports.messages.listBySession(session.id);
            if (!grant || session.metadata?.approvalId !== grant.approvalId || messages.length !== committedMessages ||
                session.currentStep !== cursorStep) throw new Error('LEDGER_APPROVAL_UNVERIFIED');
          }
          if (grant) {
            // Ownership must hold before an approved side effect is attempted.
            if (!(await this.ownsExecution(taskId, organizationId, generation))) {
              return this.fencedOutcome(taskId, session.id, startedAt);
            }

            const toolCallId = grant.toolCallId ?? `approved-${grant.approvalId}`;
            const binding = { sessionId: session.id, toolCallId, generation };

            // Claim BEFORE executing: a crash here leaves a claimed grant that a
            // newer generation may re-claim, and it can never authorize another
            // tool invocation.
            const claim = await this.deps.ports.approvals.claim(grant.approvalId, binding);

            if (!claim.ok) {
              const reason = claim.reason ?? 'UNAVAILABLE';
              await this.deps.ports.tasks.markFailed(
                taskId,
                organizationId,
                `Approved execution cannot resume: ${reason}`,
                executionRef
              );
              this.deps.logger?.warn?.(
                { taskId, organizationId, sessionId: session.id, approvalId: grant.approvalId, reason },
                'Approval grant could not be claimed'
              );
              return {
                taskId,
                sessionId: session.id,
                status: 'failed' as const,
                error: `Approved execution cannot resume: ${reason}`,
                usage: EMPTY_USAGE,
                stepsUsed: session.currentStep,
                durationMs: Date.now() - startedAt,
              };
            }

            const grantResult = await this.executor.execute(
              {
                id: toolCallId,
                name: grant.toolName,
                arguments: grant.arguments,
              },
              {
                taskId,
                sessionId: session.id,
                organizationId,
                employeeId: employee.id,
                stepNumber: session.currentStep,
                allowedTools: employee.allowedTools,
                approvalGrantId: grant.approvalId,
                executionGeneration: generation,
              }
            );

            // A stale worker must neither consume the grant nor continue: its
            // execution was fenced out before any state was committed.
            if (grantResult.errorCode === 'EXECUTION_FENCE_LOST') {
              this.deps.logger?.warn?.(
                {
                  taskId,
                  organizationId,
                  sessionId: session.id,
                  approvalId: grant.approvalId,
                  generation,
                },
                'Approved execution lost ownership; grant left unclaimed-by-result'
              );
              return this.fencedOutcome(taskId, session.id, startedAt);
            }

            // A durable-budget refusal happens *before* the approved tool runs.
            // The grant must not be consumed: nothing was executed, and a newer
            // generation may still re-claim it after an explicit retry.
            if (
              grantResult.status === 'budget_exhausted' ||
              (typeof grantResult.errorCode === 'string' &&
                grantResult.errorCode.startsWith('BUDGET_'))
            ) {
              const reason = grantResult.errorCode ?? 'MAX_TOOL_CALLS_EXCEEDED';
              const budgetMessage =
                grantResult.status === 'budget_exhausted'
                  ? `Execution limit reached: ${reason}`
                  : `Approved execution refused by the durable budget: ${reason}`;
              await this.deps.ports.tasks.markFailed(
                taskId,
                organizationId,
                budgetMessage,
                executionRef
              );
              this.deps.logger?.warn?.(
                {
                  taskId,
                  organizationId,
                  sessionId: session.id,
                  approvalId: grant.approvalId,
                  tool: grant.toolName,
                  reason,
                },
                'Approved execution blocked by the durable budget; grant not consumed'
              );
              return {
                taskId,
                sessionId: session.id,
                status: 'failed' as const,
                error: budgetMessage,
                budgetStopReason: reason,
                usage: EMPTY_USAGE,
                stepsUsed: session.currentStep,
                durationMs: Date.now() - startedAt,
              };
            }

            // Uncertain outcomes must never be retried automatically nor
            // consumed as if the tool succeeded.
            if (
              grantResult.errorCode === 'DUPLICATE_IN_FLIGHT' ||
              grantResult.errorCode === 'NON_IDEMPOTENT_RETRY_BLOCKED'
            ) {
              const message =
                'Approved tool execution has an uncertain outcome; reconciliation is required';
              await this.deps.ports.tasks.markFailed(
                taskId,
                organizationId,
                message,
                executionRef
              );
              this.deps.logger?.warn?.(
                {
                  taskId,
                  organizationId,
                  sessionId: session.id,
                  approvalId: grant.approvalId,
                  tool: grant.toolName,
                  reason: grantResult.errorCode,
                },
                'Approved execution left uncertain; refusing automatic retry'
              );
              return {
                taskId,
                sessionId: session.id,
                status: 'failed' as const,
                error: message,
                usage: EMPTY_USAGE,
                stepsUsed: session.currentStep,
                durationMs: Date.now() - startedAt,
              };
            }

            // Ownership must still hold when the outcome is committed.
            if (!(await this.ownsExecution(taskId, organizationId, generation))) {
              return this.fencedOutcome(taskId, session.id, startedAt);
            }

            // Consume only after a known outcome, bound to the claimed generation.
            const consumed = await this.deps.ports.approvals.consume(
              grant.approvalId,
              binding
            );

            if (!consumed) {
              this.deps.logger?.warn?.(
                { taskId, organizationId, approvalId: grant.approvalId, generation },
                'Grant consumption lost a race; execution result is not committed'
              );
              return this.fencedOutcome(taskId, session.id, startedAt);
            }

            if (!(await this.ownsExecution(taskId, organizationId, generation))) {
              return this.fencedOutcome(taskId, session.id, startedAt);
            }

            const toolMessage: PersistedMessage = {
              sessionId: session.id,
              taskId,
              organizationId,
              role: 'tool',
              content: grantResult.content,
              toolCallId,
              name: grant.toolName,
              step: session.currentStep,
            };
            await this.deps.ports.messages.append(toolMessage);
            if (protocol) committedMessages++;

            await this.deps.ports.steps.record({
              sessionId: session.id,
              taskId,
              organizationId,
              stepNumber: session.currentStep,
              stepType: 'tool',
              status: grantResult.isError ? 'failed' : 'completed',
              input: { tool: grant.toolName, approved: true },
              output: { resultLength: grantResult.content.length },
              ...(grantResult.isError ? { error: grantResult.content.slice(0, 500) } : {}),
              startedAt: new Date(),
              completedAt: new Date(),
            });

            eventCtx.emit('runtime.approval.resumed', {
              approvalId: grant.approvalId,
              tool: grant.toolName,
              isError: grantResult.isError,
            });
          }
        }

        // History comes from the adopted session when a checkpoint was
        // adopted, otherwise from the session this attempt created.
        const historySourceSessionId = adoptedSessionId ?? session.id;
        const history = await this.deps.ports.messages.listBySession(historySourceSessionId);
        if (protocol && (history.length !== committedMessages || session.currentStep > cursorStep))
          throw new Error('LEDGER_CHECKPOINT_CURSOR_MISMATCH');
        if (protocol && adoptedSessionId && history.at(-1)?.role === 'assistant')
          throw new Error('LEDGER_CHECKPOINT_REQUIRES_RECOVERY');

        if (adoptedSessionId && history.length < cursorStep && history.length === 0) {
          // Defense in depth: the adapter already refuses inconsistent
          // checkpoints. Never silently continue from an empty adopted history.
          const message =
            'CHECKPOINT_INCONSISTENT: adopted checkpoint has no persisted history';
          await this.deps.ports.tasks.markFailed(taskId, organizationId, message, executionRef);
          return {
            taskId,
            sessionId: session.id,
            status: 'failed' as const,
            error: message,
            reason: 'INCONSISTENT',
            usage: EMPTY_USAGE,
            stepsUsed: 0,
            durationMs: Date.now() - startedAt,
          };
        }

        // Everything already persisted for this session counts toward the
        // message cursor written into checkpoints.
        let persistedMessageCount = history.length;
        let lastCommittedStep = cursorStep;

        /**
         * Persist a checkpoint for durably committed progress. Never throws:
         * a checkpoint failure must not fail an execution, but a rejected
         * commit is never treated as progress either.
         */
        const commitCheckpoint = async (input: {
          lastCommittedStep: number;
          messageCursor: number;
          status: CheckpointStatus;
          pendingApprovalId?: string;
          budgetVersion?: number;
        }): Promise<void> => {
          const port = this.deps.checkpoints;
          if (!port) return;
          const attempt = async (version: number) =>
            port.commit({
              taskId,
              organizationId,
              executionGeneration: generation,
              sessionId: session.id,
              ...(version > 0 ? { version } : {}),
              lastCommittedStep: input.lastCommittedStep,
              messageCursor: input.messageCursor,
              status: input.status,
              ...(input.pendingApprovalId ? { pendingApprovalId: input.pendingApprovalId } : {}),
              ...(input.budgetVersion !== undefined ? { budgetVersion: input.budgetVersion } : {}),
            });
          try {
            let result = await attempt(checkpointVersion);
            if (!result.ok && result.reason === 'VERSION_CONFLICT' && result.currentVersion !== undefined) {
              // Another commit (e.g. a retried request after a crash before the
              // acknowledgement) advanced the version: adopt it and retry once.
              checkpointVersion = result.currentVersion;
              result = await attempt(checkpointVersion);
            }
            if (result.ok) {
              checkpointVersion = result.version;
              lastCommittedStep = Math.max(lastCommittedStep, input.lastCommittedStep);
              eventCtx.emit('runtime.checkpoint.committed', {
                version: result.version,
                status: input.status,
                lastCommittedStep: input.lastCommittedStep,
              });
              return;
            }
            eventCtx.emit('runtime.checkpoint.conflict', { reason: result.reason });
            if (protocol) throw new Error('LEDGER_CHECKPOINT_COMMIT_REJECTED');
            this.deps.logger?.warn?.(
              { taskId, organizationId, generation, reason: result.reason },
              'Checkpoint commit rejected'
            );
          } catch (error) {
            if (protocol) throw error;
            this.deps.logger?.warn?.(
              { taskId, organizationId, generation, err: safeError(error) },
              'Checkpoint commit failed'
            );
          }
        };

        const contextBuilder = new ContextBuilder({
          contextWindow: getContextWindow(employee.providerType, employee.modelName),
        });
        const messages = contextBuilder.buildMessages({
          employee: {
            name: employee.name,
            systemPrompt: employee.systemPrompt,
            ...(employee.instructions ? { instructions: employee.instructions } : {}),
          },
          task: {
            title: claimed.title,
            description: claimed.description,
            input: claimed.input,
          },
          history,
        });

        const provider = credentials && this.deps.createProvider(employee.providerType, {
          apiKey: credentials.apiKey,
          ...(credentials.baseUrl ? { baseUrl: credentials.baseUrl } : {}),
          defaultModel: employee.modelName,
        }, credentials.binding);

        const visibleTools = (this.deps.tools ?? []).filter((t) =>
          employee.allowedTools.includes(t.name)
        );

        let stepCounter = protocol ? cursorStep : history.length;
        const loop = new AgentLoop({
          ...(protocol ? {
            attemptLedger: protocol.ledger,
            verifyOwnership: () => this.ownsExecution(taskId, organizationId, generation),
            durableTurn: { providerType: employee.providerType, committedStep: cursorStep, sideEffects: protocol.sideEffects,
              ...(fallback && {fallback}),
              checkCancellation: async () => {
                try {
                  if (await this.deps.ports.tasks.isCancelRequested(taskId, organizationId)) controller.abort('USER_REQUESTED');
                } catch { throw new Error('LEDGER_CANCELLATION_UNVERIFIED'); }
              } }
          } : {}),
          ...(provider && {provider}),
          model: employee.modelName,
          temperature: employee.temperature,
          maxOutputTokens: Math.min(employee.maxTokens, 8192),
          tools: visibleTools,
          allowedTools: employee.allowedTools,
          limits,
          executor: this.executor,
          budget: this.deps.budget,
          deadlineAt: deadlineAt.getTime(),
          runtimeContext: {
            taskId,
            sessionId: session.id,
            organizationId,
            employeeId: employee.id,
            executionGeneration: generation,
          },
          ...(this.deps.costEstimator
            ? {
                estimateCost: (i: number, o: number) =>
                  this.deps.costEstimator!(employee.providerType, employee.modelName, i, o),
              }
            : {}),
          signal: controller.signal,
          events: { emitter: this.events, context: eventCtx },
          onStep: async (step) => {
            if (this.deps.fence && !(await this.ownsExecution(taskId, organizationId, generation))) {
              controller.abort('OWNERSHIP_LOST');
              throw new Error('EXECUTION_FENCE_LOST');
            }

            await this.deps.ports.steps.record({
              sessionId: session.id,
              taskId,
              organizationId,
              stepNumber: step.stepNumber,
              stepType: step.stepType,
              status: step.status,
              ...(step.input ? { input: step.input } : {}),
              ...(step.output ? { output: step.output } : {}),
              ...(step.error ? { error: step.error } : {}),
              startedAt: step.startedAt,
              completedAt: step.completedAt,
            });
            stepCounter = Math.max(stepCounter, step.stepNumber);
            await this.deps.ports.sessions.update(session.id, {
              currentStep: stepCounter,
              lastActivityAt: new Date(),
            }, sessionGeneration);

            // Confirmed progress: the step, its messages and the budget
            // settlement for this turn are all durable by now.
            await commitCheckpoint({
              lastCommittedStep: step.stepNumber,
              messageCursor: persistedMessageCount,
              status: 'in_progress',
            });
          },
          onMessage: async (msg) => {
            if (protocol && !(await this.ownsExecution(taskId, organizationId, generation))) throw new ExecutionFenceLostError();
            const persisted: PersistedMessage = {
              sessionId: session.id,
              taskId,
              organizationId,
              role: msg.role,
              content: msg.content,
              ...(msg.toolCalls ? { toolCalls: msg.toolCalls } : {}),
              ...(msg.toolCallId ? { toolCallId: msg.toolCallId } : {}),
              ...(msg.name ? { name: msg.name } : {}),
              step: stepCounter,
            };
            await this.deps.ports.messages.append(persisted);
            persistedMessageCount += 1;
          },
        });

        const result = await loop.run(messages);
        const durationMs = Date.now() - startedAt;

        if (result.status === 'completed') {
          // Never let a worker that lost ownership publish a completion.
          if (!(await this.ownsExecution(taskId, organizationId, generation))) {
            return this.fencedOutcome(taskId, session.id, startedAt);
          }

          await this.deps.ports.tasks.markCompleted(
            taskId,
            organizationId,
            {
              output: result.output ?? '',
              usage: {
                ...result.usage,
                ...(result.estimatedCostUsd !== undefined
                  ? { estimatedCostUsd: result.estimatedCostUsd }
                  : {}),
              },
              durationMs,
            },
            executionRef
          );
          await this.deps.ports.sessions.markTerminal(
            session.id,
            'completed',
            result.usageUnknown ? { usageUnknown: true } : undefined, sessionGeneration
          );
          await commitCheckpoint({
            lastCommittedStep: Math.max(lastCommittedStep, result.stepsUsed),
            messageCursor: persistedMessageCount,
            status: 'completed',
            ...(result.budgetVersion !== undefined ? { budgetVersion: result.budgetVersion } : {}),
          });
          eventCtx.emit('runtime.completed', { stepsUsed: result.stepsUsed, usage: result.usage });

          return {
            taskId,
            sessionId: session.id,
            status: 'completed',
            ...(result.output !== undefined ? { output: result.output } : {}),
            ...(result.usageUnknown ? { usageUnknown: true } : {}),
            usage: {
              ...result.usage,
              ...(result.estimatedCostUsd !== undefined
                ? { estimatedCostUsd: result.estimatedCostUsd }
                : {}),
            },
            stepsUsed: result.stepsUsed,
            durationMs,
          };
        }

        if (result.status === 'suspended') {
          if (!(await this.ownsExecution(taskId, organizationId, generation))) {
            return this.fencedOutcome(taskId, session.id, startedAt);
          }

          await this.deps.ports.sessions.markSuspended(session.id, {
            approvalId: result.approval?.approvalId,
            toolName: result.approval?.toolName,
          }, sessionGeneration);
          await this.deps.ports.tasks.markWaitingForInput(
            taskId,
            organizationId,
            `Awaiting human approval for tool '${result.approval?.toolName ?? 'unknown'}'`,
            executionRef
          );
          // The suspension itself is committed progress: recovery must see the
          // pending approval and never resume past it.
          await commitCheckpoint({
            lastCommittedStep: Math.max(lastCommittedStep, result.stepsUsed),
            messageCursor: persistedMessageCount,
            status: 'awaiting_approval',
            ...(result.approval?.approvalId
              ? { pendingApprovalId: result.approval.approvalId }
              : {}),
            ...(result.budgetVersion !== undefined ? { budgetVersion: result.budgetVersion } : {}),
          });
          eventCtx.emit('runtime.approval.required', {
            approvalId: result.approval?.approvalId,
            tool: result.approval?.toolName,
          });

          return {
            taskId,
            sessionId: session.id,
            status: 'suspended',
            ...(result.approval?.approvalId ? { approvalId: result.approval.approvalId } : {}),
            reason: 'Waiting for human approval',
            usage: result.usage,
            stepsUsed: result.stepsUsed,
            durationMs: Date.now() - startedAt,
          };
        }

        if (result.status === 'cancelled') {
          const cancelReason = result.cancelReason ?? 'USER_REQUESTED';

          // A shutdown or an ownership loss is NOT a user cancellation: the task
          // must stay exactly as it is so recovery can reconcile and resume it.
          if (cancelReason === 'WORKER_SHUTDOWN' || cancelReason === 'OWNERSHIP_LOST') {
            eventCtx.emit('runtime.cancelled', {
              stepsUsed: result.stepsUsed,
              cancelReason,
              resumable: true,
            });
            return {
              taskId,
              sessionId: session.id,
              status: 'cancelled',
              reason: cancelReason,
              usage: result.usage,
              stepsUsed: result.stepsUsed,
              durationMs: Date.now() - startedAt,
            };
          }

          // A user cancellation still requires ownership: a stale worker must not
          // cancel a task that a newer generation now owns (INV-06).
          if (!(await this.ownsExecution(taskId, organizationId, generation))) {
            return this.fencedOutcome(taskId, session.id, startedAt);
          }

          await this.deps.ports.tasks.markCancelled(taskId, organizationId, 'Cancelled by user', executionRef);
          await this.deps.ports.sessions.markTerminal(session.id, 'cancelled', undefined, sessionGeneration);
          eventCtx.emit('runtime.cancelled', { stepsUsed: result.stepsUsed, cancelReason });
          return {
            taskId,
            sessionId: session.id,
            status: 'cancelled',
            reason: cancelReason,
            usage: result.usage,
            stepsUsed: result.stepsUsed,
            durationMs,
          };
        }

        // A fenced-out attempt commits nothing: the current owner is responsible
        // for the task from here, including any budget reservation it left.
        if (result.fenceLost) {
          return this.fencedOutcome(taskId, session.id, startedAt);
        }

        // limit_reached + failed both terminate the task as failed, with reason.
        // Durable budget exhaustion keeps the machine-readable reason on the task
        // so it is never mistaken for (or retried as) a transient provider error.
        const errorMessage =
          result.status === 'limit_reached'
            ? `Execution limit reached: ${result.limitReached?.type ?? 'unknown'}`
            : result.error ?? 'Execution failed';

        if (!(await this.ownsExecution(taskId, organizationId, generation))) {
          return this.fencedOutcome(taskId, session.id, startedAt);
        }

        await this.deps.ports.tasks.markFailed(
          taskId,
          organizationId,
          errorMessage,
          executionRef
        );
        await this.deps.ports.sessions.markTerminal(session.id, 'failed', {
          ...(result.limitReached ? { limitReached: result.limitReached } : {}),
          ...(result.budgetStop ? { budgetStop: result.budgetStop } : {}),
          ...(result.usageUnknown ? { usageUnknown: true } : {}),
        }, sessionGeneration);

        if (result.status === 'limit_reached') {
          eventCtx.emit('runtime.limit.reached', {
            limitType: result.limitReached?.type,
            value: result.limitReached?.value,
          });
        }
        if (result.budgetStop?.classification === 'exhausted') {
          eventCtx.emit('runtime.budget.exhausted', { ...result.budgetStop });
        }
        eventCtx.emit('runtime.failed', { error: errorMessage });

        return {
          taskId,
          sessionId: session.id,
          status: result.status,
          error: errorMessage,
          ...(result.budgetStop ? { budgetStopReason: result.budgetStop.reason } : {}),
          ...(result.usageUnknown ? { usageUnknown: true } : {}),
          usage: result.usage,
          stepsUsed: result.stepsUsed,
          durationMs,
        };
      } finally {
        clearTimeout(timeoutTimer);
      }
    } catch (error) {
      const message = safeError(error);

      if (error instanceof ExecutionFenceLostError || message.includes('EXECUTION_FENCE_LOST') ||
          (claimed.providerLedgerSessionV1 && !(await this.ownsExecution(taskId, organizationId, generation)))) {
        return this.fencedOutcome(taskId, sessionId ?? taskId, startedAt);
      }

      if (sessionId) {
        await this.deps.ports.sessions.markTerminal(sessionId, 'failed', { error: message }, sessionGeneration).catch(() => {});
      }
      await this.deps.ports.tasks
        .markFailed(taskId, organizationId, message, executionRef)
        .catch(() => {});
      this.deps.logger?.error({ taskId, organizationId, err: message }, 'Runtime execution failed');
      return failedOutcome(taskId, message, startedAt, sessionId);
    } finally {
      if (activeEntry.pollTimer) clearInterval(activeEntry.pollTimer);
      if (input.signal) input.signal.removeEventListener('abort', externalAbort);
      this.active.delete(taskId);
    }
  }

  /**
   * Resolve the authoritative durable deadline for this attempt.
   *
   * The task's stored deadline wins. If none exists yet, one is established from
   * the employee timeout and persisted with a CAS that only matches when absent —
   * so a retry, a takeover or a crash can never reset or extend it.
   */
  private async resolveDeadline(input: {
    taskId: string;
    organizationId: string;
    generation: number;
    claimed: { deadlineAt?: Date | undefined; providerLedgerSessionV1?: string };
    timeoutSeconds: number;
    now: number;
  }): Promise<Date> {
    if (input.claimed.deadlineAt) return new Date(input.claimed.deadlineAt);

    const proposed = new Date(input.now + input.timeoutSeconds * 1000);
    if (this.deps.ports.tasks.ensureDeadline) {
      try {
        const authoritative = await this.deps.ports.tasks.ensureDeadline({
          taskId: input.taskId,
          organizationId: input.organizationId,
          executionGeneration: input.generation,
          deadlineAt: proposed,
        });
        if (authoritative) return new Date(authoritative);
      } catch (error) {
        this.deps.logger?.warn?.(
          {
            taskId: input.taskId,
            organizationId: input.organizationId,
            err: safeError(error),
          },
          'Could not persist the durable deadline'
        );
      }
    }
    if (input.claimed.providerLedgerSessionV1) throw new Error('LEDGER_DURABLE_DEADLINE_UNVERIFIED');
    return proposed;
  }

  /**
   * Request cancellation for a task running in this process.
   * Returns false when no active execution exists here.
   */
  cancel(taskId: string, _reason = 'Cancelled by user'): boolean {
    const entry = this.active.get(taskId);
    if (!entry) return false;
    entry.controller.abort('USER_REQUESTED');
    return true;
  }

  /**
   * Recover sessions that were left active after an unexpected worker exit.
   *
   * A session whose task holds an adoptable authoritative checkpoint is NOT
   * failed: only the stale session is closed, so the recovery sweeper can
   * resume the task through the production execution path (P29-3g.3). Without
   * such a checkpoint the previous conservative behaviour applies — interrupted
   * executions are failed, never silently restarted.
   */
  async recoverInterrupted(): Promise<{ recovered: number; deferredForResume: number }> {
    const cutoff = new Date(Date.now() - (this.deps.recoveryCutoffMs ?? 120_000));
    const stale = await this.deps.ports.sessions.listStale(cutoff);

    let recovered = 0;
    let deferredForResume = 0;
    for (const session of stale) {
      if (this.active.has(session.taskId)) continue; // skip executions we own

      // Never recover a session owned by a worker that is still heartbeating:
      // a slow-but-live execution must not be failed by another process.
      const ownerWorkerId =
        typeof session.metadata?.workerId === 'string' ? session.metadata.workerId : undefined;
      if (ownerWorkerId && this.deps.workerLiveness) {
        try {
          if (await this.deps.workerLiveness.isAlive(ownerWorkerId)) {
            continue;
          }
        } catch {
          // Liveness lookup failed: treat as dead so recovery is not blocked.
        }
      }

      try {
        const task = await this.deps.ports.tasks.loadTask(session.taskId, session.organizationId);
        // The API recovery sweep fences pinned tasks before touching their shared session.
        if (task?.providerLedgerSessionV1) continue;
        if (this.deps.checkpoints) {
          if (task) {
            const resume = await this.deps.checkpoints.getResumeState({
              taskId: session.taskId,
              organizationId: session.organizationId,
              executionGeneration: task.executionGeneration ?? 0,
            });
            if (resume.adoptable) {
              // Only the stale session is closed; the task stays resumable.
              await this.deps.ports.sessions.markTerminal(session.id, 'failed', {
                recoveredAt: new Date().toISOString(),
                reason: 'Worker terminated; resumable checkpoint retained',
                resumeDeferred: true,
              });
              // Observability must never abort a recovery decision.
              try {
                await this.deps.ports.tasks.recordEvent(
                  session.taskId,
                  session.organizationId,
                  'task.updated',
                  {
                    recovery: 'RESUME_FROM_CHECKPOINT',
                    sessionId: session.id,
                    checkpointVersion: resume.checkpoint?.version,
                  }
                );
              } catch {
                /* ignored by design */
              }
              deferredForResume += 1;
              continue;
            }
          }
        }

        // Mark the session terminal first: this is the duplicate-recovery guard.
        await this.deps.ports.sessions.markTerminal(session.id, 'failed', {
          recoveredAt: new Date().toISOString(),
          reason: 'Worker terminated during execution',
        });
        await this.deps.ports.tasks.markFailed(
          session.taskId,
          session.organizationId,
          'Execution interrupted (worker restart). Retry the task to run it again.'
        );
        await this.deps.ports.tasks.recordEvent(
          session.taskId,
          session.organizationId,
          'task.failed',
          { recovered: true, sessionId: session.id }
        );
        recovered += 1;
      } catch (error) {
        this.deps.logger?.error(
          { sessionId: session.id, taskId: session.taskId, err: safeError(error) },
          'Failed to recover interrupted session'
        );
      }
    }

    return { recovered, deferredForResume };
  }

  /** Abort all active executions (graceful worker shutdown). */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const [, entry] of this.active) {
      // A graceful shutdown is NOT a user cancellation: the task stays resumable.
      entry.controller.abort('WORKER_SHUTDOWN');
      if (entry.pollTimer) clearInterval(entry.pollTimer);
    }
    // Give loops a moment to observe the abort and persist terminal state.
    await new Promise((resolve) => setTimeout(resolve, 250));
    this.active.clear();
  }

  /**
   * Ownership predicate. Absent a fence port (tests, embedded use) the runtime
   * behaves as before; the worker host always supplies one.
   */
  private async ownsExecution(
    taskId: string,
    organizationId: string,
    generation: number
  ): Promise<boolean> {
    if (!this.deps.fence) return true;
    try {
      return await this.deps.fence.assertOwned({ taskId, organizationId, generation });
    } catch (error) {
      this.deps.logger?.warn?.(
        { taskId, organizationId, generation, err: safeError(error) },
        'Execution ownership check failed'
      );
      return false;
    }
  }

  /**
   * The worker lost its lease (or a newer generation took over). Nothing is
   * written: the current owner is responsible for the task from here.
   */
  private fencedOutcome(
    taskId: string,
    sessionId: string,
    startedAt: number
  ): ExecutionOutcome {
    this.deps.logger?.warn?.(
      { taskId, sessionId },
      'Execution fenced out: ownership lost, no state committed'
    );
    return {
      taskId,
      sessionId,
      status: 'failed',
      error: 'EXECUTION_FENCE_LOST: this worker no longer owns the task execution',
      usage: EMPTY_USAGE,
      stepsUsed: 0,
      durationMs: Date.now() - startedAt,
    };
  }

  private async checkCancel(
    taskId: string,
    organizationId: string,
    controller: AbortController
  ): Promise<void> {
    try {
      const requested = await this.deps.ports.tasks.isCancelRequested(taskId, organizationId);
      if (requested && !controller.signal.aborted) controller.abort('USER_REQUESTED');
    } catch {
      // Cancellation polling must never crash an execution.
    }
  }
}

function failedOutcome(
  taskId: string,
  error: string,
  startedAt: number,
  sessionId?: string
): ExecutionOutcome {
  return {
    taskId,
    ...(sessionId ? { sessionId } : {}),
    status: 'failed',
    error,
    usage: EMPTY_USAGE,
    stepsUsed: 0,
    durationMs: Date.now() - startedAt,
  };
}

function safeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.slice(0, 2000) || 'Unknown error';
  }
  return 'Unknown runtime error';
}
