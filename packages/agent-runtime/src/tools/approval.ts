// =============================================================================
// Approval Ports — Human Authorization Boundary
// =============================================================================
// The runtime can only *request* approval. It can never grant it.

import type { ToolRiskLevel } from '../core/tool-executor.interface.js';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled';

export interface ApprovalRequestInput {
  organizationId: string;
  taskId: string;
  sessionId: string;
  employeeId: string;
  stepNumber: number;
  toolName: string;
  toolVersion: string;
  toolCallId: string;
  arguments: Record<string, unknown>;
  riskLevel: ToolRiskLevel;
  reason: string;
  expiresAt: Date;
}

export interface ApprovalGrant {
  approvalId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  toolCallId?: string;
  /** Generation that already claimed this grant, if any. */
  claimedGeneration?: number;
}

/**
 * Persistence boundary for approvals. Implemented by the host (MongoDB).
 */
export interface ApprovalPort {
  /** Return the existing pending approval for this task, or create one. */
  createOrGetPending(input: ApprovalRequestInput): Promise<{ approvalId: string; created: boolean }>;

  /**
   * Fetch an approved-but-unconsumed grant for a task, if any.
   * When `sessionId` is supplied the grant must belong to that exact session.
   */
  findGrant(
    taskId: string,
    organizationId: string,
    sessionId?: string
  ): Promise<ApprovalGrant | null>;

  /**
   * Atomically claim the grant for one execution attempt. Claiming binds the
   * grant to session + tool call + execution generation. A newer generation may
   * re-claim after a crash; a concurrent same-generation attempt loses.
   */
  claim(
    approvalId: string,
    binding: { sessionId: string; toolCallId: string; generation: number }
  ): Promise<{ ok: boolean; reason?: string }>;

  /**
   * Mark a grant as consumed after a known execution outcome. Conditional on
   * the claimed generation, session and tool call, so it can never be reused.
   */
  consume(
    approvalId: string,
    binding: { sessionId: string; toolCallId?: string; generation: number }
  ): Promise<boolean>;
}
