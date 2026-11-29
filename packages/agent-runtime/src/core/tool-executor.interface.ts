// =============================================================================
// Tool Executor Interface — Execution Boundary
// =============================================================================
// The Agent Loop calls this interface. Implementations are responsible for
// registry lookup, validation, permissions, approvals, receipts and sandboxing.

import type { ToolCall } from '../interfaces/llm-message.interface.js';

/** Risk classification, ordered by impact. */
export type ToolRiskLevel = 'read' | 'write_reversible' | 'external_action' | 'financial';

/** Resource action performed by a tool. */
export type ToolAction = 'read' | 'write' | 'delete' | 'execute';

/**
 * Runtime-verified context. Every field is derived from the database by the
 * runtime — never from LLM output or client input.
 */
export interface ToolExecutionContext {
  taskId: string;
  sessionId: string;
  organizationId: string;
  employeeId: string;
  stepNumber: number;
  /** Tools the employee is configured to use. Authoritative for authorization. */
  allowedTools?: string[];
  /** Employee risk ceiling and limits. */
  employeeLimits?: {
    maxOutputBytes?: number;
    maxDurationMs?: number;
  };
  /** Set only when a human approval grant was claimed for this call. */
  approvalGrantId?: string;
  /** Fencing generation that must still own the task when the tool runs. */
  executionGeneration?: number;
  signal?: AbortSignal;
}

/**
 * Outcome of a tool execution attempt.
 */
export interface ToolExecutionResult {
  success: boolean;
  content: string;
  isError: boolean;
  /** Duration in milliseconds */
  durationMs: number;
  /**
   * `approval_required` suspends the agent loop without failing the task.
   * `budget_exhausted` is a terminal, non-retryable durable-budget refusal.
   */
  status?: 'ok' | 'error' | 'approval_required' | 'budget_exhausted';
  approvalId?: string;
  metadata?: Record<string, unknown>;
  /** Machine-readable failure code (fencing, idempotency, duplicates). */
  errorCode?: string;
}

/**
 * Tool executor interface — the boundary between Agent Loop and tool implementations
 */
export interface IToolExecutor {
  execute(toolCall: ToolCall, context: ToolExecutionContext): Promise<ToolExecutionResult>;

  /**
   * Check if a tool name is registered and available for the given employee.
   */
  isToolAvailable(toolName: string, allowedTools: string[]): boolean;
}

/**
 * Safe default executor that rejects all tools.
 * Used when no real executor is configured (e.g. in unit tests, or a
 * misconfigured worker) so a missing registry can never grant access.
 */
export class SafeToolExecutor implements IToolExecutor {
  execute(toolCall: ToolCall, _context: ToolExecutionContext): Promise<ToolExecutionResult> {
    return Promise.resolve({
      success: false,
      content: `Tool '${toolCall.name}' is not available in this runtime.`,
      isError: true,
      durationMs: 0,
      status: 'error',
    });
  }

  isToolAvailable(): boolean {
    return false;
  }
}
