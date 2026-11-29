// =============================================================================
// Permission Engine — Centralized Authorization for Tool Execution
// =============================================================================
// Default deny. Every decision is made from runtime-verified configuration,
// never from tool arguments or LLM claims.

import type { IToolDefinition } from './types.js';
import type { ToolRiskLevel } from '../core/tool-executor.interface.js';

const RISK_ORDER: Record<ToolRiskLevel, number> = {
  read: 0,
  write_reversible: 1,
  external_action: 2,
  financial: 3,
};

/**
 * Organization-level tool policy (resolved from the database).
 * Undefined fields mean "use secure defaults".
 */
export interface ToolPolicy {
  /** Tools explicitly disabled. Winning over everything else. */
  disabledTools?: string[];
  /** When set, only these tools may run in the organization. */
  enabledTools?: string[];
  /** Highest risk level allowed at all. Defaults to 'financial' (no cap). */
  maxRiskLevel?: ToolRiskLevel;
  /** Risk levels that always need human approval. */
  requireApprovalForRisks?: ToolRiskLevel[];
  /** Domains HTTP tools may contact. */
  allowedDomains?: string[];
  /** Absolute root for filesystem tools. */
  workspaceRoot?: string;
  maxOutputBytes?: number;
  maxDurationMs?: number;
}

export type PermissionDecision =
  | {
      allowed: true;
      requiresApproval: boolean;
      approvalReason?: string;
      effectiveMaxOutputBytes: number;
      effectiveMaxDurationMs: number;
    }
  | { allowed: false; code: string; reason: string };

export interface PermissionRequest {
  tool: IToolDefinition;
  /** Employee allowlist (authoritative). */
  allowedTools: string[];
  /** Organization policy. */
  policy: ToolPolicy;
}

const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_MAX_DURATION_MS = 15_000;

export class PermissionEngine {
  evaluate(request: PermissionRequest): PermissionDecision {
    const { tool, allowedTools, policy } = request;
    const name = tool.name;

    // 1. Organization hard denylist
    if (policy.disabledTools?.includes(name)) {
      return { allowed: false, code: 'TOOL_DISABLED', reason: `Tool '${name}' is disabled for this organization` };
    }

    // 2. Organization allowlist (when present, default deny)
    if (policy.enabledTools && !policy.enabledTools.includes(name)) {
      return {
        allowed: false,
        code: 'TOOL_NOT_ENABLED',
        reason: `Tool '${name}' is not enabled for this organization`,
      };
    }

    // 3. Employee allowlist — the primary authorization boundary
    if (!allowedTools.includes(name)) {
      return {
        allowed: false,
        code: 'TOOL_NOT_ALLOWED_FOR_EMPLOYEE',
        reason: `Employee is not permitted to use '${name}'`,
      };
    }

    // 4. Risk ceiling
    const maxRisk = policy.maxRiskLevel ?? 'financial';
    if (RISK_ORDER[tool.permissions.riskLevel] > RISK_ORDER[maxRisk]) {
      return {
        allowed: false,
        code: 'RISK_EXCEEDED',
        reason: `Tool risk '${tool.permissions.riskLevel}' exceeds organization limit '${maxRisk}'`,
      };
    }

    // 5. Approval determination
    const approvalRisks = policy.requireApprovalForRisks ?? ['external_action', 'financial'];
    const riskNeedsApproval = approvalRisks.includes(tool.permissions.riskLevel);
    const requiresApproval = tool.permissions.requiresApproval || riskNeedsApproval;

    return {
      allowed: true,
      requiresApproval,
      ...(requiresApproval
        ? {
            approvalReason: tool.permissions.requiresApproval
              ? `Tool '${name}' requires human approval`
              : `Risk level '${tool.permissions.riskLevel}' requires human approval`,
          }
        : {}),
      effectiveMaxOutputBytes: Math.min(
        tool.permissions.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
        policy.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
      ),
      effectiveMaxDurationMs: Math.min(
        tool.permissions.maxDurationMs ?? DEFAULT_MAX_DURATION_MS,
        policy.maxDurationMs ?? DEFAULT_MAX_DURATION_MS
      ),
    };
  }

  /**
   * Check a filesystem path against the configured workspace root.
   * Path resolution itself is done by the sandboxed environment.
   */
  isFilesystemAllowed(policy: ToolPolicy): boolean {
    return Boolean(policy.workspaceRoot);
  }

  /**
   * Check a hostname against the organization's allowed domains.
   * Empty list means "no network access" (default deny).
   */
  isDomainAllowed(hostname: string, policy: ToolPolicy): boolean {
    const allowed = policy.allowedDomains ?? [];
    if (allowed.length === 0) return false;
    const host = hostname.toLowerCase();
    return allowed.some((entry) => {
      const domain = entry.toLowerCase().trim();
      return host === domain || host.endsWith(`.${domain}`);
    });
  }
}
