// =============================================================================
// Tool Types — Definitions, Runtime Context, Permission Specs
// =============================================================================

import type { z } from 'zod';
import type { ToolAction, ToolRiskLevel } from '../core/tool-executor.interface.js';
import type { IFileSystemSandbox } from './sandbox.js';

/**
 * Static permission metadata declared by a tool author.
 * Combined with organization policy and employee allowlists by the engine.
 */
export interface ToolPermissionSpec {
  actions: ToolAction[];
  riskLevel: ToolRiskLevel;
  /** Always require human approval for this tool. */
  requiresApproval: boolean;
  /** Safe to retry after an interrupted execution. */
  idempotent: boolean;
  /** Filesystem access must stay inside the configured workspace root. */
  filesystem?: boolean;
  /** Network access must stay inside the organization's allowed domains. */
  network?: boolean;
  maxDurationMs?: number;
  maxOutputBytes?: number;
}

/**
 * Resolved execution environment handed to a tool handler.
 * Built by the executor from runtime configuration — never from LLM input.
 */
export interface ToolEnvironment {
  /** Legacy workspace root (local sandbox). Prefer `filesystem`. */
  workspaceRoot?: string;
  /** Resolved filesystem sandbox (local in-process or Docker-isolated). */
  filesystem?: IFileSystemSandbox;
  /** Domains an HTTP tool may contact. */
  allowedDomains?: string[];
  /** Max bytes a handler may return. */
  maxOutputBytes?: number;
}

export interface ToolRuntimeContext {
  organizationId: string;
  taskId: string;
  sessionId: string;
  employeeId: string;
  stepNumber: number;
  environment: ToolEnvironment;
  signal?: AbortSignal;
}

export interface ToolHandlerResult {
  content: string;
  isError?: boolean;
  metadata?: Record<string, unknown>;
}

/**
 * A registered tool. `parameters` is the JSON Schema shown to the model;
 * `inputSchema` is the authoritative runtime validator.
 */
export interface IToolDefinition {
  name: string;
  version: string;
  description: string;
  category: string;
  parameters: Record<string, unknown>;
  inputSchema: z.ZodTypeAny;
  permissions: ToolPermissionSpec;
  handler: (args: unknown, ctx: ToolRuntimeContext) => Promise<ToolHandlerResult>;
  /** Whether organizations get this tool enabled without explicit opt-in. */
  enabledByDefault: boolean;
  metadata?: Record<string, unknown>;
}

/** Minimal tool descriptor exposed to the LLM. */
export interface LlmToolDescriptor {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
