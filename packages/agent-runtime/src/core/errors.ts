// =============================================================================
// Runtime Errors — Agent Execution Failures
// =============================================================================

import type { BudgetDimension, BudgetExhaustionReason } from './budget.js';

/**
 * Base runtime error
 */
export class RuntimeError extends Error {
  public readonly taskId?: string;
  public readonly sessionId?: string;

  constructor(message: string, options?: { taskId?: string; sessionId?: string; cause?: unknown }) {
    super(message, { cause: options?.cause });
    this.name = 'RuntimeError';
    this.taskId = options?.taskId;
    this.sessionId = options?.sessionId;
  }
}

/**
 * Every limit the runtime can stop on. The in-memory limits and the durable
 * budget exhaustion reasons share one vocabulary so a single machine-readable
 * `limitReached.type` reaches the task and its events.
 */
export type ExecutionLimitType =
  | 'maxSteps'
  | 'maxTokens'
  | 'maxCostUsd'
  | 'timeout'
  | 'maxToolCalls'
  | BudgetExhaustionReason;

/**
 * Execution limit reached (steps, tokens, cost, timeout)
 */
export class LimitReachedError extends RuntimeError {
  public readonly limitType: ExecutionLimitType;
  public readonly limitValue: number;
  public readonly currentValue: number;

  constructor(
    limitType: ExecutionLimitType,
    limitValue: number,
    currentValue: number,
    options?: { taskId?: string; sessionId?: string }
  ) {
    super(`${limitType} limit reached: ${currentValue}/${limitValue}`, options);
    this.name = 'LimitReachedError';
    this.limitType = limitType;
    this.limitValue = limitValue;
    this.currentValue = currentValue;
  }
}

/**
 * Durable budget exhaustion (P29-3g.1).
 *
 * `code` is one of the machine-readable exhaustion reasons (`MAX_TURNS_EXCEEDED`,
 * `MAX_PROVIDER_CALLS_EXCEEDED`, `TOKEN_BUDGET_EXCEEDED`, `COST_BUDGET_EXCEEDED`,
 * `MAX_TOOL_CALLS_EXCEEDED`) so it flows through the existing retry taxonomy as
 * `budget_exhausted` and is never retried or reported as a transient provider
 * failure.
 */
export class BudgetExhaustedError extends RuntimeError {
  /** Machine-readable exhaustion reason, also used as the retry classification code. */
  public readonly code: BudgetExhaustionReason;
  public readonly limitType: BudgetExhaustionReason;
  public readonly dimension?: BudgetDimension;
  public readonly limitValue: number;
  public readonly currentValue: number;
  public readonly retryable = false;

  constructor(
    reason: BudgetExhaustionReason,
    details: {
      dimension?: BudgetDimension;
      limit?: number;
      consumed?: number;
      taskId?: string;
      sessionId?: string;
    } = {}
  ) {
    super(`Budget exhausted: ${reason}`, {
      ...(details.taskId ? { taskId: details.taskId } : {}),
      ...(details.sessionId ? { sessionId: details.sessionId } : {}),
    });
    this.name = 'BudgetExhaustedError';
    this.code = reason;
    this.limitType = reason;
    this.dimension = details.dimension;
    this.limitValue = details.limit ?? 0;
    this.currentValue = details.consumed ?? 0;
  }
}

/**
 * Durable budget could not be used — lease conflict, unknown budget document, or
 * a settlement that could not be committed. Never retryable: the reservation
 * lifecycle is not in a state where repeating the operation is safe.
 */
export class BudgetRejectedError extends RuntimeError {
  public readonly code:
    | 'BUDGET_LEASE_HELD'
      | 'BUDGET_RECEIPT_UNAVAILABLE'
    | 'BUDGET_LEASE_UNCERTAIN'
    | 'BUDGET_LEASE_LOST'
    | 'BUDGET_NOT_FOUND'
    | 'BUDGET_SETTLEMENT_FAILED';
  public readonly retryable = false;

  constructor(
    code: BudgetRejectedError['code'],
    options?: { cause?: unknown }
  ) {
    super(`Budget operation rejected: ${code}`, options);
    this.name = 'BudgetRejectedError';
    this.code = code;
  }
}

/**
 * The worker no longer owns the execution generation. Nothing may be committed:
 * not a settlement, not a task terminal state, not a success result.
 */
export class ExecutionFenceLostError extends RuntimeError {
  public readonly code = 'EXECUTION_FENCE_LOST';
  public readonly retryable = false;

  constructor(message = 'Execution ownership lost', options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ExecutionFenceLostError';
  }
}

/**
 * Why an execution stopped. Distinct reasons must never collapse into a single
 * "cancelled" classification: a shutdown leaves the task resumable, a user
 * cancellation is terminal, and a deadline is a limit failure.
 */
export type CancellationReason =
  | 'USER_REQUESTED'
  | 'WORKER_SHUTDOWN'
  | 'DEADLINE_EXCEEDED'
  | 'OWNERSHIP_LOST'
  | 'PROVIDER_TIMEOUT'
  | 'TOOL_TIMEOUT'
  | 'SYSTEM';

/**
 * Execution was cancelled
 */
export class CancelledError extends RuntimeError {
  public readonly code = 'EXECUTION_CANCELLED';
  public readonly reason: CancellationReason;

  constructor(options?: {
    taskId?: string;
    sessionId?: string;
    reason?: CancellationReason;
  }) {
    super('Execution was cancelled', options);
    this.name = 'CancelledError';
    this.reason = options?.reason ?? 'USER_REQUESTED';
  }
}

/**
 * The durable absolute execution deadline elapsed.
 *
 * This is a limit, not a cancellation: no new provider/tool call may start, the
 * task ends with the machine-readable `EXECUTION_DEADLINE_EXCEEDED` reason, and
 * the deadline is never extended by a retry or a new worker.
 */
export class DeadlineExceededError extends RuntimeError {
  public readonly code = 'EXECUTION_DEADLINE_EXCEEDED';
  public readonly limitType = 'EXECUTION_DEADLINE_EXCEEDED' as const;
  public readonly limitValue: number;
  public readonly currentValue: number;
  public readonly retryable = false;

  constructor(deadlineAt: number, now = Date.now()) {
    super(`Execution deadline exceeded (deadline ${new Date(deadlineAt).toISOString()})`);
    this.name = 'DeadlineExceededError';
    this.limitValue = deadlineAt;
    this.currentValue = now;
  }
}

/**
 * Session conflict (duplicate execution attempt)
 */
export class SessionConflictError extends RuntimeError {
  constructor(taskId: string, existingSessionId: string) {
    super(`Task ${taskId} already has an active session: ${existingSessionId}`, { taskId, sessionId: existingSessionId });
    this.name = 'SessionConflictError';
  }
}

/**
 * The authoritative agent configuration version for an execution cannot be
 * loaded or verified (P29-4.2, INV-01/INV-08).
 *
 * Permanent: retrying cannot fix a missing/unavailable/mismatched revision, so
 * the runtime must refuse dispatch and fail the task, never fall back to the
 * latest Employee document.
 */
export class AgentVersionUnavailableError extends RuntimeError {
  public readonly code = 'AGENT_VERSION_UNAVAILABLE';
  public readonly retryable = false;
  public readonly version: number | undefined;
  public readonly reason: 'not_found' | 'unavailable' | 'fingerprint_mismatch' | 'storage_error';

  constructor(details: {
    employeeId: string;
    organizationId: string;
    version?: number;
    reason: 'not_found' | 'unavailable' | 'fingerprint_mismatch' | 'storage_error';
  }) {
    super(
      `Agent version unavailable (${details.reason}) for employee ${details.employeeId} version ${
        details.version ?? 'current'
      }`
    );
    this.name = 'AgentVersionUnavailableError';
    this.version = details.version;
    this.reason = details.reason;
  }
}
