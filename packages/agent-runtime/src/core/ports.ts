// =============================================================================
// Runtime Ports — Persistence & Host Boundaries
// =============================================================================
// The runtime core depends on these interfaces only. Concrete implementations
// live in the API/Worker host so the core stays testable and framework-free.

import type { LLMMessage } from '../interfaces/llm-message.interface.js';
import type { LLMProviderType } from '@ai-coworker/shared';

/** Minimal task projection required by the runtime. */
export interface TaskSnapshot {
  id: string;
  organizationId: string;
  assignedEmployeeId?: string | undefined;
  title: string;
  description: string;
  input: Record<string, unknown>;
  status: string;
  priority: string;
  /** Version/updatedAt used to detect concurrent modification. */
  updatedAt?: Date | undefined;
  /** Monotonic fencing token assigned by the successful claim. */
  executionGeneration?: number | undefined;
  providerLedgerSessionV1?: string;
  /** Worker that owns this execution generation. */
  executionOwner?: string | undefined;
  /** Durable absolute execution deadline (P29-3g.4). */
  deadlineAt?: Date | undefined;
}

/** Minimal employee projection required by the runtime. */
export interface EmployeeSnapshot {
  fingerprint?: string;
  fingerprintSchemaVersion?: number;
  providerFallback?: unknown;
  id: string;
  organizationId: string;
  name: string;
  systemPrompt: string;
  instructions?: string | undefined;
  providerType: LLMProviderType;
  modelName: string;
  temperature: number;
  maxTokens: number;
  allowedTools: string[];
  maxSteps: number;
  timeoutSeconds: number;
  maxCostUsd: number;
  version: number;
  status: string;
}

/** Decrypted provider credentials — never persisted or logged. */
export interface ProviderCredentials {
  binding?: import('@ai-coworker/shared').ProviderConfigBinding;
  apiKey: string;
  baseUrl?: string | undefined;
  defaultModel?: string | undefined;
}

/** Execution identity that must be proven before committing state. */
export interface ExecutionRef {
  generation: number;
  workerId?: string;
}

/**
 * Ownership checks for execution fencing. Implemented by the host with atomic
 * database predicates; the runtime never assumes ownership.
 */
export interface ExecutionFencePort {
  assertOwned(input: {
    taskId: string;
    organizationId: string;
    generation: number;
  }): Promise<boolean>;
}

export interface TaskLifecyclePort {
  loadTask(taskId: string, organizationId: string): Promise<TaskSnapshot | null>;
  /**
   * Atomically claim a task for execution.
   * Returns the task only if it was in a claimable state and is now running.
   * Returns null when another executor already claimed it (duplicate prevention).
   */
  claimForExecution(taskId: string, organizationId: string): Promise<TaskSnapshot | null>;
  markCompleted(
    taskId: string,
    organizationId: string,
    result: { output: string; usage: RuntimeUsage; durationMs: number },
    execution?: ExecutionRef
  ): Promise<void>;
  markFailed(
    taskId: string,
    organizationId: string,
    error: string,
    execution?: ExecutionRef
  ): Promise<void>;
  markCancelled(taskId: string, organizationId: string, reason: string, execution?: ExecutionRef): Promise<void>;
  markWaitingForInput(
    taskId: string,
    organizationId: string,
    prompt: string,
    execution?: ExecutionRef
  ): Promise<void>;
  /** True when a cancellation was requested for a running task. */
  isCancelRequested(taskId: string, organizationId: string): Promise<boolean>;
  /**
   * Establish the task's durable absolute deadline if it has none and return the
   * authoritative value. Never extends an existing deadline (P29-3g.4).
   */
  ensureDeadline?(input: {
    taskId: string;
    organizationId: string;
    executionGeneration: number;
    deadlineAt: Date;
  }): Promise<Date | null>;
  recordEvent(
    taskId: string,
    organizationId: string,
    eventType: string,
    payload?: Record<string, unknown>
  ): Promise<void>;
}

export interface EmployeePort {
  /**
   * Load the EXECUTION configuration for a specific agent version (P29-4.2).
   *
   * `version` pins the authoritative snapshot (used when resuming a session);
   * when omitted the employee's current version is used. Implementations MUST
   * load the snapshot and MUST NOT fall back to the latest Employee document.
   * Throws AgentVersionUnavailableError when the revision cannot be verified.
   */
  loadEmployee(
    employeeId: string,
    organizationId: string,
    version?: number,
    expectedFingerprint?: string
  ): Promise<EmployeeSnapshot | null>;
}

export interface ProviderCredentialPort {
  resolve(organizationId: string, providerType: LLMProviderType, modelId?: string): Promise<ProviderCredentials | null>;
}

export interface RuntimeUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd?: number | undefined;
}

/** Persistent agent session */
export interface SessionRecord {
  id: string;
  taskId: string;
  organizationId: string;
  employeeId: string;
  employeeVersion: number;
  status: 'active' | 'suspended' | 'completed' | 'failed' | 'cancelled';
  currentStep: number;
  startedAt: Date;
  lastActivityAt: Date;
  completedAt?: Date | undefined;
  metadata?: Record<string, unknown> | undefined;
}

export interface SessionPort {
  openLedgerSession?(input: {
    sessionId: string; taskId: string; organizationId: string; employeeId: string;
    employeeVersion: number; workerId: string; firstGeneration: boolean; generation: number;
  }): Promise<SessionRecord>;
  findActiveByTask(taskId: string, organizationId: string): Promise<SessionRecord | null>;
  /** A session paused waiting for human approval. */
  findSuspendedByTask(taskId: string, organizationId: string): Promise<SessionRecord | null>;
  /** Read one session by id (used to pin a resumed execution's agent version). */
  getById?(sessionId: string, organizationId: string): Promise<SessionRecord | null>;
  create(input: {
    taskId: string;
    organizationId: string;
    employeeId: string;
    employeeVersion: number;
    /** Runtime metadata, e.g. the owning workerId for crash recovery. */
    metadata?: Record<string, unknown>;
  }): Promise<SessionRecord>;
  /** Reopen a suspended session so an approved run can continue. */
  reactivate(sessionId: string): Promise<void>;
  update(
    sessionId: string,
    patch: { currentStep?: number; lastActivityAt?: Date; metadata?: Record<string, unknown> }, generation?: number
  ): Promise<void>;
  markSuspended(sessionId: string, metadata?: Record<string, unknown>, generation?: number): Promise<void>;
  markTerminal(
    sessionId: string,
    status: 'completed' | 'failed' | 'cancelled',
    metadata?: Record<string, unknown>, generation?: number
  ): Promise<void>;
  /** Sessions still marked active but inactive since `cutoff` (crash recovery). */
  listStale(cutoff: Date): Promise<SessionRecord[]>;
}

export interface PersistedMessage {
  sessionId: string;
  taskId: string;
  organizationId: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  toolCalls?: { id: string; name: string; arguments: Record<string, unknown> }[] | undefined;
  toolCallId?: string | undefined;
  name?: string | undefined;
  step: number;
  tokenUsage?: RuntimeUsage | undefined;
}

export interface MessagePort {
  append(message: PersistedMessage): Promise<void>;
  listBySession(sessionId: string): Promise<LLMMessage[]>;
}

export interface PersistedStep {
  sessionId: string;
  taskId: string;
  organizationId: string;
  stepNumber: number;
  stepType: 'llm' | 'tool';
  status: 'completed' | 'failed';
  input?: Record<string, unknown> | undefined;
  output?: Record<string, unknown> | undefined;
  error?: string | undefined;
  startedAt: Date;
  completedAt: Date;
}

export interface StepPort {
  record(step: PersistedStep): Promise<void>;
}

/**
 * Organization tool policy, resolved at execution time.
 * Mirrors ToolPolicy but lives in the core ports layer so the runtime
 * manager can pass it into tool execution without importing tool internals.
 */
export interface OrganizationToolPolicy {
  disabledTools?: string[];
  enabledTools?: string[];
  maxRiskLevel?: 'read' | 'write_reversible' | 'external_action' | 'financial';
  requireApprovalForRisks?: ('read' | 'write_reversible' | 'external_action' | 'financial')[];
  allowedDomains?: string[];
  workspaceRoot?: string;
  maxOutputBytes?: number;
  maxDurationMs?: number;
}

export interface ToolPolicyPort {
  resolve(organizationId: string): Promise<OrganizationToolPolicy>;
}
