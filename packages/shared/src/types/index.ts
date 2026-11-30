// =============================================================================
// Core Types for AI Coworker Platform
// =============================================================================

/**
 * User roles in the system
 */
export type UserRole = 'owner' | 'admin' | 'member';

/**
 * Organization member roles
 */
export type OrgRole = 'owner' | 'admin' | 'member';

/**
 * Task status lifecycle — validated state machine in TaskService
 */
export type TaskStatus =
  | 'draft'
  | 'pending'
  | 'queued'
  | 'running'
  | 'waiting_for_input'
  | 'completed'
  | 'failed'
  | 'cancelled';

/**
 * Task priority levels
 */
export type TaskPriority = 'low' | 'normal' | 'high' | 'urgent';

/**
 * Task execution modes
 */
export type TaskExecutionMode = 'immediate' | 'scheduled' | 'manual';

/**
 * Task event types for audit/history trail
 */
export type TaskEventType =
  | 'task.created'
  | 'task.updated'
  | 'task.assigned'
  | 'task.queued'
  | 'task.started'
  | 'task.progress'
  | 'task.waiting_for_input'
  | 'task.completed'
  | 'task.failed'
  | 'task.cancelled'
  | 'task.retried';

/**
 * Actor type for task events
 */
export type TaskEventActorType = 'user' | 'system' | 'employee';

/**
 * AI Employee status lifecycle
 */
export type EmployeeStatus = 'draft' | 'active' | 'paused' | 'archived';

/**
 * Supported LLM provider types for the Native Agent Runtime
 */
export type LLMProviderType = 'deepseek' | 'qwen' | 'openai' | 'openai-compatible';

/**
 * Tool risk levels — determines approval requirements
 */
export type ToolRiskLevel = 'read' | 'write_reversible' | 'external_action' | 'financial';

/**
 * Execution status lifecycle
 */
export type ExecutionStatus =
  | 'pending'
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'timeout';

/**
 * Memory scope types for agent context
 */
export type MemoryScope = 'employee' | 'organization' | 'task' | 'session';

/**
 * Approval policy settings
 */
export interface ApprovalPolicy {
  externalAction: 'required' | 'optional' | 'disabled';
  financial: 'required' | 'optional' | 'disabled';
}

/**
 * Execution limits for agents
 */
export interface ExecutionLimits {
  maxSteps: number;
  timeoutSeconds: number;
  maxTokens: number;
  maxCostUsd: number;
}

/**
 * Token usage tracking
 */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd?: number;
}

/**
 * Base entity with common fields
 */
export interface BaseEntity {
  _id: string;
  workspaceId: string;
  createdAt: Date;
  updatedAt: Date;
  version: number;
}

/**
 * API response wrapper
 */
export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: {
    code: string;
    message: string;
    details?: unknown;
  };
  meta?: {
    requestId: string;
    timestamp: string;
  };
}

/**
 * Paginated response
 */
export interface PaginatedResponse<T> extends ApiResponse<T[]> {
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    hasNext: boolean;
    hasPrev: boolean;
  };
}

/**
 * Health check status
 */
export interface HealthStatus {
  status: 'healthy' | 'degraded' | 'unhealthy';
  timestamp: string;
  uptime: number;
  version: string;
  dependencies: {
    mongodb: DependencyHealth;
    redis: DependencyHealth;
    s3: DependencyHealth;
  };
}

export interface DependencyHealth {
  status: 'connected' | 'disconnected' | 'error';
  latencyMs?: number;
  error?: string;
}

// =============================================================================
// User and Organization Types
// =============================================================================

/**
 * User document interface
 */
export interface IUser {
  _id: string;
  email: string;
  name: string;
  passwordHash: string;
  avatarUrl?: string;
  isActive: boolean;
  lastLoginAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Organization document interface
 */
export interface IOrganization {
  _id: string;
  name: string;
  slug: string;
  ownerId: string;
  settings: IOrganizationSettings;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Organization settings
 */
export interface IOrganizationSettings {
  defaultLLMProvider?: LLMProviderType;
  defaultModel?: string;
  maxEmployees?: number;
  allowExternalIntegrations?: boolean;
  /** Tool execution policy enforced by the permission engine. */
  toolPolicy?: {
    disabledTools?: string[];
    enabledTools?: string[];
    maxRiskLevel?: ToolRiskLevel;
    requireApprovalForRisks?: ToolRiskLevel[];
    allowedDomains?: string[];
    workspaceRoot?: string;
    maxOutputBytes?: number;
    maxDurationMs?: number;
  };
}

/**
 * Organization membership
 */
export interface IOrgMembership {
  _id: string;
  organizationId: string;
  userId: string;
  role: OrgRole;
  joinedAt: Date;
  invitedBy?: string;
}

/**
 * JWT token payload
 */
export interface JwtPayload {
  sub: string; // user ID
  email: string;
  orgId?: string; // current organization ID
  role?: OrgRole; // role in current org
  gen: number; // token generation counter for session invalidation
  /** Session family id (P29-1a). Present on tokens minted after the upgrade. */
  sid?: string;
  /** Refresh rotation generation (refresh tokens only). */
  rgen?: number;
  /** Unique token id for audit correlation (never a secret). */
  jti?: string;
  type: 'access' | 'refresh';
  iat: number;
  exp: number;
}

/**
 * Auth tokens response
 */
export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

/**
 * Login response
 */
export interface LoginResponse {
  user: SafeUser;
  tokens: AuthTokens;
  organizations: SafeOrganization[];
}

/**
 * Safe user (no password hash)
 */
export interface SafeUser {
  id: string;
  email: string;
  name: string;
  avatarUrl?: string;
  isActive: boolean;
  createdAt: string;
}

/**
 * Safe organization
 */
export interface SafeOrganization {
  id: string;
  name: string;
  slug: string;
  role: OrgRole;
}

// =============================================================================
// AI Employee Types (Native Agent Runtime Compatible)
// =============================================================================

/**
 * AI Employee configuration — this is a profile/config, NOT a running process.
 * The Native Agent Runtime instantiates an execution session from this config.
 */
export interface IEmployee {
  _id: string;
  organizationId: string;
  name: string;
  avatarUrl?: string;
  description?: string;
  systemPrompt: string;
  instructions?: string;

  // Model configuration — resolved at execution time
  providerType: LLMProviderType;
  modelName: string;
  temperature: number;
  maxTokens: number;

  // Tool permissions — only these tools are available to the employee
  allowedTools: string[];

  // Memory scopes this employee can access
  memoryScopes: MemoryScope[];

  // Execution limits enforced by the Native Agent Runtime
  maxSteps: number;
  timeoutSeconds: number;
  maxCostUsd: number;

  status: EmployeeStatus;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  version: number;
}

/**
 * Safe employee representation (no internal fields)
 */
export interface SafeEmployee {
  id: string;
  organizationId: string;
  name: string;
  avatarUrl?: string;
  description?: string;
  systemPrompt: string;
  instructions?: string;
  providerType: LLMProviderType;
  modelName: string;
  temperature: number;
  maxTokens: number;
  allowedTools: string[];
  memoryScopes: MemoryScope[];
  maxSteps: number;
  timeoutSeconds: number;
  maxCostUsd: number;
  status: EmployeeStatus;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  version: number;
}

/**
 * LLM Provider configuration at organization level.
 * Credentials are encrypted at rest; never returned to frontend.
 */
export interface ILLMProviderConfig {
  _id: string;
  organizationId: string;
  providerType: LLMProviderType;
  displayName: string;
  apiKeyEncrypted: string; // Encrypted with ENCRYPTION_KEY
  baseUrl?: string; // For openai-compatible custom endpoints
  defaultModel?: string;
  isActive: boolean;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

/** Internal provenance for an exact resolved adapter image. */
export type ProviderConfigBinding =
  | { readonly status: 'unavailable'; readonly reason: 'missing_revision' | 'invalid_revision' | 'unspecified_model' }
  | { readonly status: 'verified'; readonly organizationId: string; readonly providerType: LLMProviderType;
      readonly providerConfigId: string; readonly configRevision: string; readonly modelId: string };

/**
 * Safe provider config (no secrets)
 */
export interface SafeLLMProviderConfig {
  id: string;
  organizationId: string;
  providerType: LLMProviderType;
  displayName: string;
  baseUrl?: string;
  defaultModel?: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * Agent execution record — tracks one run of an employee on a task
 */
export interface IExecution {
  _id: string;
  organizationId: string;
  employeeId: string;
  taskId?: string;
  sessionId: string;
  status: ExecutionStatus;
  input: Record<string, unknown>;
  output?: Record<string, unknown>;
  error?: string;
  tokenUsage: TokenUsage;
  stepsUsed: number;
  durationMs: number;
  startedAt?: Date;
  completedAt?: Date;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Safe execution representation
 */
export interface SafeExecution {
  id: string;
  organizationId: string;
  employeeId: string;
  taskId?: string;
  sessionId: string;
  status: ExecutionStatus;
  tokenUsage: TokenUsage;
  stepsUsed: number;
  durationMs: number;
  startedAt?: string;
  completedAt?: string;
  createdAt: string;
}

// =============================================================================
// Task Types
// =============================================================================

/**
 * Task document interface
 */
export interface ITask {
  _id: string;
  organizationId: string;
  createdBy: string;
  assignedEmployeeId?: string;
  title: string;
  description: string;
  input: Record<string, unknown>;
  status: TaskStatus;
  priority: TaskPriority;
  executionMode: TaskExecutionMode;
  scheduledAt?: Date;
  startedAt?: Date;
  completedAt?: Date;
  cancelledAt?: Date;
  failedAt?: Date;
  result?: Record<string, unknown>;
  error?: string;
  progress?: number;
  metadata?: Record<string, unknown>;
  idempotencyKey?: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Safe task representation for API responses
 */
export interface SafeTask {
  id: string;
  organizationId: string;
  createdBy: string;
  assignedEmployeeId?: string;
  assignedEmployeeName?: string;
  title: string;
  description: string;
  input: Record<string, unknown>;
  status: TaskStatus;
  priority: TaskPriority;
  executionMode: TaskExecutionMode;
  scheduledAt?: string;
  startedAt?: string;
  completedAt?: string;
  cancelledAt?: string;
  failedAt?: string;
  result?: Record<string, unknown>;
  error?: string;
  progress?: number;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

/**
 * Task event document
 */
export interface ITaskEvent {
  _id: string;
  taskId: string;
  organizationId: string;
  eventType: TaskEventType;
  timestamp: Date;
  actorType: TaskEventActorType;
  actorId?: string;
  payload?: Record<string, unknown>;
}

/**
 * Safe task event for API responses
 */
export interface SafeTaskEvent {
  id: string;
  taskId: string;
  eventType: TaskEventType;
  timestamp: string;
  actorType: TaskEventActorType;
  actorId?: string;
  payload?: Record<string, unknown>;
}

/**
 * Task statistics
 */
export interface TaskStatistics {
  total: number;
  byStatus: Record<TaskStatus, number>;
  byPriority: Record<TaskPriority, number>;
  recentCompleted: number;
  recentFailed: number;
}

/**
 * BullMQ job payload for agent execution.
 * IDs only — never large documents or credentials.
 */
export interface TaskExecutionJobData {
  taskId: string;
  organizationId: string;
  requestedAt: string;
  correlationId?: string;
  requestId?: string;
}

// =============================================================================
// Realtime Event Contract (Phase 2.7)
// =============================================================================

/**
 * Events pushed to organization members over WebSocket.
 * Payloads must never contain prompts, tool arguments at large, or secrets.
 */
export type RealtimeEventType =
  | 'task.created'
  | 'task.started'
  | 'task.progress'
  | 'task.waiting_for_input'
  | 'task.completed'
  | 'task.failed'
  | 'task.cancelled'
  | 'tool.started'
  | 'tool.completed'
  | 'approval.required';

export interface RealtimeEvent {
  /** Stable identifier used for client-side deduplication. */
  id: string;
  type: RealtimeEventType;
  organizationId: string;
  /** Monotonic per-organization sequence; used as the replay cursor. */
  sequence?: number;
  taskId?: string;
  sessionId?: string;
  employeeId?: string;
  /** ISO-8601 timestamp. */
  timestamp: string;
  data?: Record<string, unknown>;
}

/** Messages the browser sends to the realtime gateway. */
export type WsClientMessage =
  | { type: 'auth'; token: string }
  | { type: 'subscribe'; organizationId: string; after?: number }
  | { type: 'unsubscribe'; organizationId: string }
  | { type: 'ping' };

/** Messages the gateway sends to the browser. */
export type WsServerMessage =
  | { type: 'ready'; organizationIds: string[] }
  | { type: 'subscribed'; organizationId: string }
  | { type: 'unsubscribed'; organizationId: string }
  | { type: 'event'; event: RealtimeEvent }
  | { type: 'error'; code: string; message: string }
  | { type: 'pong' };

// Note: RegisterInput and LoginInput are exported from schemas/index.ts
/** Accounting only. Ownership is inherited from the enclosing task budget. */
export interface LeaseSettlementReceipt<Dimensions> {
  schemaVersion: 1;
  leaseId: string;
  /** Null only for a drained legacy lease whose acquiring generation was not persisted. */
  executionGeneration: number | null;
  sessionId?: string;
  disposition: 'actual' | 'conservative' | 'released_unused';
  charged: Dimensions;
  settledAt: Date;
}
// to avoid duplication with Zod-inferred types
