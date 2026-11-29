// =============================================================================
// Tool Executor — The Only Path from Agent Loop to Tool Code
// =============================================================================
// Order is fixed and non-negotiable:
//   registry lookup → argument validation → permission decision →
//   approval gate → idempotency receipt → sandboxed execution → receipt close.
// Everything the LLM sends is treated as untrusted input.

import type { ToolCall } from '../interfaces/llm-message.interface.js';
import type {
  IToolExecutor,
  ToolExecutionContext,
  ToolExecutionResult,
} from '../core/tool-executor.interface.js';
import type { ToolRegistry } from './registry.js';
import { PermissionEngine, type ToolPolicy } from './permissions.js';
import type { ApprovalPort } from './approval.js';
import type { ReceiptPort } from './receipts.js';
import { buildIdempotencyKey, computeArgumentsHash } from './receipts.js';
import type { ToolEnvironment } from './types.js';
import {
  newLeaseId,
  ZERO_BUDGET_DIMENSIONS,
  type BudgetDimensions,
  type BudgetReservation,
  type RuntimeBudgetPort,
} from '../core/budget.js';
import {
  LocalFileSystemSandbox,
  SandboxUnavailableError,
  type IFileSystemSandbox,
} from './sandbox.js';

export interface ToolExecutorDeps {
  registry: ToolRegistry;
  approvals: ApprovalPort;
  receipts: ReceiptPort;
  /**
   * Durable budget. A tool invocation is reserved *before* the execution
   * receipt is written, so a refused reservation cannot reach a handler and
   * cannot leave an idempotency receipt behind.
   */
  budget: RuntimeBudgetPort;
  /** Resolve organization policy (workspace root, domains, risk ceiling…). */
  policyFor: (organizationId: string) => Promise<ToolPolicy>;
  /**
   * Resolve the filesystem sandbox. When omitted, the local in-process sandbox
   * is used (development only). A configured Docker sandbox that cannot start
   * must throw — the executor then fails closed for filesystem tools.
   */
  sandboxFor?: (input: {
    organizationId: string;
    workspaceRoot: string;
  }) => Promise<IFileSystemSandbox>;
  permissions?: PermissionEngine;
  /**
   * Execution-fencing probe. When provided, ownership is verified before a
   * receipt is written and again immediately before the handler runs.
   */
  assertOwnership?: (input: {
    taskId: string;
    organizationId: string;
    generation: number;
  }) => Promise<boolean>;
  /**
   * Short lease that recovery must respect while a side effect is in flight.
   * Reduces — never eliminates — the reclaim-during-side-effect window.
   */
  acquireSideEffectLease?: (input: {
    taskId: string;
    organizationId: string;
    generation: number;
    ttlMs: number;
  }) => Promise<boolean>;
  releaseSideEffectLease?: (input: {
    taskId: string;
    organizationId: string;
    generation: number;
  }) => Promise<void>;
  /** Approval validity window. */
  approvalTtlMs?: number;
  now?: () => Date;
  logger?: {
    info?: (obj: Record<string, unknown>, msg: string) => void;
    warn?: (obj: Record<string, unknown>, msg: string) => void;
  };
}

const DEFAULT_APPROVAL_TTL_MS = 60 * 60 * 1000; // 1 hour

export class ToolExecutor implements IToolExecutor {
  private readonly registry: ToolRegistry;
  private readonly permissions: PermissionEngine;
  private readonly deps: ToolExecutorDeps;

  constructor(deps: ToolExecutorDeps) {
    this.deps = deps;
    this.registry = deps.registry;
    this.permissions = deps.permissions ?? new PermissionEngine();
  }

  isToolAvailable(toolName: string, allowedTools: string[]): boolean {
    return this.registry.isEnabled(toolName) && allowedTools.includes(toolName);
  }

  async execute(toolCall: ToolCall, context: ToolExecutionContext): Promise<ToolExecutionResult> {
    const startedAt = Date.now();
    const errorResult = (code: string, message: string): ToolExecutionResult => ({
      success: false,
      content: JSON.stringify({ code, message }),
      isError: true,
      durationMs: Date.now() - startedAt,
      status: 'error',
      errorCode: code,
    });

    // 1. Registry lookup — the model cannot invent tools.
    const tool = this.registry.getTool(toolCall.name);
    if (!tool || !this.registry.isEnabled(toolCall.name)) {
      return errorResult('UNKNOWN_TOOL', `Tool '${toolCall.name}' is not registered`);
    }

    // 2. Organization policy (runtime-resolved, not client-supplied).
    let policy: ToolPolicy;
    try {
      policy = await this.deps.policyFor(context.organizationId);
    } catch {
      policy = {};
    }

    // 3. Permission decision — default deny.
    const allowedTools = context.allowedTools ?? [];
    const decision = this.permissions.evaluate({ tool, allowedTools, policy });
    if (!decision.allowed) {
      this.deps.logger?.warn?.(
        {
          tool: tool.name,
          organizationId: context.organizationId,
          employeeId: context.employeeId,
          code: decision.code,
        },
        'Tool permission denied'
      );
      return errorResult(decision.code, decision.reason);
    }

    // 4. Argument validation.
    const validation = this.registry.validateToolArguments(tool.name, toolCall.arguments, tool.version);
    if (!validation.ok) {
      return errorResult(
        'INVALID_ARGUMENTS',
        `${validation.error}: ${(validation.issues ?? [])
          .map((i) => `${i.path} ${i.message}`)
          .join('; ')}`
      );
    }
    const args = validation.value as Record<string, unknown>;

    // 5. Approval gate — suspends instead of failing.
    if (decision.requiresApproval && !context.approvalGrantId) {
      const expiresAt = new Date(
        (this.deps.now?.() ?? new Date()).getTime() + (this.deps.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS)
      );
      const { approvalId } = await this.deps.approvals.createOrGetPending({
        organizationId: context.organizationId,
        taskId: context.taskId,
        sessionId: context.sessionId,
        employeeId: context.employeeId,
        stepNumber: context.stepNumber,
        toolName: tool.name,
        toolVersion: tool.version,
        toolCallId: toolCall.id,
        arguments: args,
        riskLevel: tool.permissions.riskLevel,
        reason: decision.approvalReason ?? 'Human approval required',
        expiresAt,
      });

      return {
        success: false,
        isError: false,
        status: 'approval_required',
        approvalId,
        content: JSON.stringify({
          code: 'APPROVAL_REQUIRED',
          message: 'This action requires human approval. Execution is paused until a user approves or rejects it.',
          approvalId,
          tool: tool.name,
        }),
        durationMs: Date.now() - startedAt,
      };
    }

    // 5b. Execution fencing — a worker that lost its lease must not write a
    // receipt or touch the tool at all.
    if (this.deps.assertOwnership && context.executionGeneration !== undefined) {
      const owned = await this.deps.assertOwnership({
        taskId: context.taskId,
        organizationId: context.organizationId,
        generation: context.executionGeneration,
      });
      if (!owned) {
        return errorResult(
          'EXECUTION_FENCE_LOST',
          'This worker no longer owns the task execution; the tool was not run'
        );
      }
    }

    // 5c. Durable tool-call budget. The logical invocation identity is the same
    // idempotency key the receipt uses, so a physical retry of one logical
    // invocation is accounted once (replays release their reservation below).
    // The approval gate above has already returned for un-approved calls, so a
    // suspended invocation consumes no budget.
    const argumentsHash = computeArgumentsHash(args);
    const idempotencyKey = buildIdempotencyKey({
      organizationId: context.organizationId,
      taskId: context.taskId,
      sessionId: context.sessionId,
      toolName: tool.name,
      toolVersion: tool.version,
      argumentsHash,
    });

    const budgetScope = {
      taskId: context.taskId,
      organizationId: context.organizationId,
      executionGeneration: context.executionGeneration ?? 0,
      sessionId: context.sessionId,
    };

    /** Release is safe only where the invocation provably never started. */
    const releaseReservation = async (reservation: BudgetReservation): Promise<void> => {
      try {
        await this.deps.budget.release({ ...budgetScope, leaseId: reservation.leaseId });
      } catch {
        // A failed release leaves the lease accounted (conservative), never lost.
      }
    };

    /** Returns null on success, otherwise the failure code. */
    const settleReservation = async (
      reservation: BudgetReservation,
      actual?: Partial<BudgetDimensions>
    ): Promise<string | null> => {
      try {
        const settled = await this.deps.budget.settle({
          ...budgetScope,
          leaseId: reservation.leaseId,
          ...(actual ? { actual } : { uncertain: true }),
        });
        return settled.ok ? null : settled.code;
      } catch {
        return 'BUDGET_SETTLEMENT_FAILED';
      }
    };

    // 5d. Cancellation before dispatch. Nothing has been reserved or received a
    // receipt yet, so this is a *proven* not-executed outcome.
    if (context.signal?.aborted) {
      return errorResult(
        'TOOL_CANCELLED',
        'Execution was cancelled before the tool was dispatched; nothing was executed'
      );
    }

    const reserved = await this.deps.budget.reserve({
      ...budgetScope,
      leaseId: newLeaseId('tool', idempotencyKey),
      estimate: { toolCalls: 1 },
    });
    if (!reserved.ok) {
      if (reserved.code === 'BUDGET_EXHAUSTED') {
        return this.budgetErrorResult(
          reserved.exhaustion ?? 'MAX_TOOL_CALLS_EXCEEDED',
          'budget_exhausted'
        );
      }
      if (
        reserved.code === 'BUDGET_NOT_CURRENT_GENERATION' ||
        reserved.code === 'BUDGET_LEASE_LOST'
      ) {
        return errorResult(
          'EXECUTION_FENCE_LOST',
          'This worker no longer owns the task execution; the tool was not run'
        );
      }
      return this.budgetErrorResult(reserved.code, 'error');
    }
    const reservation = reserved.reservation;

    // 6. Idempotency receipt — deterministic per (session, tool, args).
    let receiptId: string;
    try {
      const begin = await this.deps.receipts.begin({
        organizationId: context.organizationId,
        taskId: context.taskId,
        sessionId: context.sessionId,
        employeeId: context.employeeId,
        toolName: tool.name,
        toolVersion: tool.version,
        argumentsHash,
        idempotencyKey,
        ...(context.executionGeneration !== undefined
          ? { executionGeneration: context.executionGeneration }
          : {}),
      });
      receiptId = begin.receiptId;

      if (begin.duplicate) {
        if (begin.duplicate.status === 'completed' && begin.duplicate.content !== undefined) {
          // Replay: the invocation already executed (and was already charged).
          await releaseReservation(reservation);
          return {
            success: true,
            content: begin.duplicate.content,
            isError: false,
            durationMs: Date.now() - startedAt,
            status: 'ok',
            metadata: { replayed: true },
          };
        }
        if (begin.duplicate.status === 'in_flight') {
          await releaseReservation(reservation);
          return errorResult('DUPLICATE_IN_FLIGHT', 'An identical tool call is already executing');
        }
        // failed | interrupted
        if (!tool.permissions.idempotent) {
          await releaseReservation(reservation);
          return errorResult(
            'NON_IDEMPOTENT_RETRY_BLOCKED',
            'A previous attempt of this non-idempotent tool did not complete; it will not be retried automatically'
          );
        }
      }
    } catch {
      await releaseReservation(reservation);
      return errorResult('RECEIPT_FAILED', 'Could not record an execution receipt');
    }

    // 7. Sandboxed execution with timeout + output cap.
    let environment: ToolEnvironment = {
      ...(policy.workspaceRoot ? { workspaceRoot: policy.workspaceRoot } : {}),
      ...(policy.allowedDomains ? { allowedDomains: policy.allowedDomains } : {}),
      maxOutputBytes: decision.effectiveMaxOutputBytes,
    };

    if (policy.workspaceRoot) {
      try {
        const filesystem = this.deps.sandboxFor
          ? await this.deps.sandboxFor({
              organizationId: context.organizationId,
              workspaceRoot: policy.workspaceRoot,
            })
          : new LocalFileSystemSandbox({ root: policy.workspaceRoot });

        environment = { ...environment, filesystem };
      } catch (error) {
        // FAIL CLOSED: a filesystem tool must never run against the host when
        // its isolation boundary cannot be established.
        if (tool.permissions.filesystem) {
          const detail =
            error instanceof SandboxUnavailableError
              ? error.message
              : `Sandbox unavailable: ${(error as Error).message}`;
          this.deps.logger?.warn?.(
            { tool: tool.name, organizationId: context.organizationId },
            'Filesystem sandbox unavailable; refusing execution'
          );
          await releaseReservation(reservation);
          return errorResult('TOOL_SANDBOX_UNAVAILABLE', detail);
        }
      }
    }

    // Ownership is re-validated right before the side effect.
    if (this.deps.assertOwnership && context.executionGeneration !== undefined) {
      const stillOwned = await this.deps.assertOwnership({
        taskId: context.taskId,
        organizationId: context.organizationId,
        generation: context.executionGeneration,
      });
      if (!stillOwned) {
        // Provably not executed: the reservation is released, not settled.
        await releaseReservation(reservation);
        await this.deps.receipts
          .complete(receiptId, { status: 'failed', errorCode: 'EXECUTION_FENCE_LOST' })
          .catch(() => {});
        return errorResult(
          'EXECUTION_FENCE_LOST',
          'Execution ownership was lost before the tool ran; nothing was executed'
        );
      }
    }

    // Hold a short lease for the side effect so recovery does not reclaim the
    // task while the tool is running.
    let leaseHeld = false;
    if (this.deps.acquireSideEffectLease && context.executionGeneration !== undefined) {
      leaseHeld = await this.deps.acquireSideEffectLease({
        taskId: context.taskId,
        organizationId: context.organizationId,
        generation: context.executionGeneration,
        ttlMs: decision.effectiveMaxDurationMs + 5_000,
      });
      if (!leaseHeld) {
        await releaseReservation(reservation);
        await this.deps.receipts
          .complete(receiptId, { status: 'failed', errorCode: 'EXECUTION_FENCE_LOST' })
          .catch(() => {});
        return errorResult(
          'EXECUTION_FENCE_LOST',
          'Could not acquire the execution lease; the tool was not run'
        );
      }
    }

    // A per-call controller lets a timeout/deadline actually abort the handler
    // (handlers that support cancellation should honour it) while the outer
    // execution signal stays authoritative.
    const toolAbort = new AbortController();
    const forwardAbort = () => {
      if (!toolAbort.signal.aborted) toolAbort.abort('CANCELLED');
    };
    if (context.signal) {
      if (context.signal.aborted) forwardAbort();
      else context.signal.addEventListener('abort', forwardAbort, { once: true });
    }

    let handlerStarted = false;
    // A non-cooperative handler can keep running after our promise settled. The
    // side-effect lease must then outlive our knowledge of the outcome: releasing
    // it early would let another worker start a conflicting operation.
    let keepLeaseForUncertainHandler = false;
    try {
      const result = await this.runWithTimeout(
        () => {
          handlerStarted = true;
          return tool.handler(args, {
            organizationId: context.organizationId,
            taskId: context.taskId,
            sessionId: context.sessionId,
            employeeId: context.employeeId,
            stepNumber: context.stepNumber,
            environment,
            signal: toolAbort.signal,
          });
        },
        decision.effectiveMaxDurationMs,
        context.signal,
        () => {
          if (!toolAbort.signal.aborted) toolAbort.abort('TOOL_TIMEOUT');
        }
      );

      const content = this.truncate(result.content, decision.effectiveMaxOutputBytes);

      // Ownership may have been revoked while the handler ran. The side effect
      // (if any) already happened, so this cannot be undone — but the outcome
      // must not be committed as a success, and the running receipt is left for
      // recovery to mark uncertain. The budget reservation is intentionally left
      // unsettled: releasing it could hide a non-idempotent side effect.
      if (this.deps.assertOwnership && context.executionGeneration !== undefined) {
        const ownedAfter = await this.deps.assertOwnership({
          taskId: context.taskId,
          organizationId: context.organizationId,
          generation: context.executionGeneration,
        });
        if (!ownedAfter) {
          this.deps.logger?.warn?.(
            {
              taskId: context.taskId,
              organizationId: context.organizationId,
              generation: context.executionGeneration,
              tool: tool.name,
            },
            'Ownership lost during tool execution; result not committed (side effect may have occurred)'
          );
          return errorResult(
            'EXECUTION_FENCE_LOST',
            'Ownership was lost during tool execution; the outcome is not committed and may require reconciliation'
          );
        }
      }

      // Settle the tool-call budget before the outcome is published.
      const settleCode = await settleReservation(reservation, {
        ...ZERO_BUDGET_DIMENSIONS,
        toolCalls: 1,
      });
      if (settleCode !== null) {
        // The tool ran but the budget could not be committed. The receipt stays
        // `running` so the stale sweep marks it interrupted/uncertain.
        this.deps.logger?.warn?.(
          {
            taskId: context.taskId,
            organizationId: context.organizationId,
            tool: tool.name,
            code: settleCode,
          },
          'Tool executed but its budget settlement was rejected; outcome not committed'
        );
        if (
          settleCode === 'BUDGET_NOT_CURRENT_GENERATION' ||
          settleCode === 'BUDGET_LEASE_LOST'
        ) {
          return errorResult(
            'EXECUTION_FENCE_LOST',
            'Ownership was lost before the tool budget could be settled; the outcome is not committed'
          );
        }
        return errorResult(
          'BUDGET_SETTLEMENT_FAILED',
          'The tool ran but its budget settlement could not be committed'
        );
      }

      await this.deps.receipts.complete(receiptId, {
        status: result.isError ? 'failed' : 'completed',
        output: content.slice(0, 2_000),
        ...(result.isError ? { errorCode: 'TOOL_RETURNED_ERROR' } : {}),
      });

      return {
        success: !result.isError,
        content,
        isError: Boolean(result.isError),
        durationMs: Date.now() - startedAt,
        status: result.isError ? 'error' : 'ok',
        ...(result.metadata ? { metadata: result.metadata } : {}),
      };
    } catch (error) {
      const isTimeout = (error as Error).message === 'TOOL_TIMEOUT';
      const isCancelled = (error as Error).message === 'TOOL_CANCELLED';

      // An abort proves only that *we* stopped waiting. Once the handler started,
      // an external side effect may already exist: never report a clean outcome,
      // never let the receipt look retryable, and never release the reservation.
      const outcomeUncertain = handlerStarted;
      keepLeaseForUncertainHandler = outcomeUncertain;
      // Existing codes stay stable (TOOL_TIMEOUT / TOOL_CANCELLED); a cancellation
      // after dispatch is reported as an uncertain outcome instead, so it can
      // never be mistaken for a cleanly aborted call.
      const code =
        isCancelled && handlerStarted
          ? 'TOOL_OUTCOME_UNCERTAIN'
          : isTimeout
            ? 'TOOL_TIMEOUT'
            : isCancelled
              ? 'TOOL_CANCELLED'
              : 'TOOL_ERROR';
      const baseMessage = isTimeout
        ? `Tool exceeded the ${decision.effectiveMaxDurationMs}ms time limit`
        : isCancelled
          ? 'Tool execution was cancelled before the handler ran'
          : `Tool execution failed: ${(error as Error).message.slice(0, 500)}`;
      const message = outcomeUncertain
        ? `${baseMessage}; the external outcome is uncertain and requires reconciliation`
        : baseMessage;

      // A timed-out/cancelled/thrown handler may still have produced a partial
      // side effect: charge the reservation and flag the budget uncertain.
      await settleReservation(reservation);

      await this.deps.receipts
        .complete(receiptId, {
          status: 'failed',
          errorCode: code,
          ...(outcomeUncertain ? { uncertain: true } : {}),
        })
        .catch(() => {});

      return {
        ...errorResult(code, message),
        ...(outcomeUncertain ? { metadata: { outcomeUncertain: true } } : {}),
      };
    } finally {
      if (context.signal) context.signal.removeEventListener('abort', forwardAbort);
      if (
        leaseHeld &&
        !keepLeaseForUncertainHandler &&
        this.deps.releaseSideEffectLease &&
        context.executionGeneration !== undefined
      ) {
        await this.deps
          .releaseSideEffectLease({
            taskId: context.taskId,
            organizationId: context.organizationId,
            generation: context.executionGeneration,
          })
          .catch(() => {});
      }
    }
  }

  /**
   * Budget refusal result. `budget_exhausted` is a terminal, non-retryable
   * classification the Agent Loop converts into a durable limit stop.
   */
  private budgetErrorResult(code: string, status: 'budget_exhausted' | 'error'): ToolExecutionResult {
    return {
      success: false,
      content: JSON.stringify({ code, message: `Tool execution refused by the durable budget: ${code}` }),
      isError: true,
      durationMs: 0,
      status,
      errorCode: code,
    };
  }

  private runWithTimeout<T>(
    fn: () => Promise<T>,
    timeoutMs: number,
    signal?: AbortSignal,
    onTimeout?: () => void
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (cb: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        cb();
      };

      const timer = setTimeout(
        () =>
          finish(() => {
            onTimeout?.();
            reject(new Error('TOOL_TIMEOUT'));
          }),
        timeoutMs
      );
      if (timer.unref) timer.unref();

      const onAbort = () => finish(() => reject(new Error('TOOL_CANCELLED')));
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      fn().then(
        (value) => finish(() => resolve(value)),
        (error) => finish(() => reject(error))
      );
    });
  }

  private truncate(content: string, maxBytes: number): string {
    const buf = Buffer.from(content, 'utf8');
    if (buf.byteLength <= maxBytes) return content;
    const sliced = buf.subarray(0, maxBytes).toString('utf8');
    return `${sliced}\n…[output truncated at ${maxBytes} bytes]`;
  }
}
