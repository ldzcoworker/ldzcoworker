// =============================================================================
// AI Coworker Agent Runtime — Public API
// =============================================================================
// This package provides the Native Agent Runtime's LLM communication layer.
// It is independent of Express, Mongoose, and other app-specific dependencies.

// Interfaces
export type {
  MessageRole,
  ToolCall,
  ToolResult,
  LLMMessage,
  ToolDefinition,
  ChatCompletionRequest,
} from './interfaces/llm-message.interface.js';

export type {
  CompletionUsage,
  FinishReason,
  ChatCompletionResponse,
  StreamChunk,
  ConnectionTestResult,
} from './interfaces/llm-response.interface.js';

export type {
  ILLMProvider,
  LLMProviderConfig,
  LLMProviderFactory,
} from './interfaces/llm-provider.interface.js';

// Adapters
export { BaseHttpAdapter } from './adapters/base-http.adapter.js';
export { DeepSeekAdapter } from './adapters/deepseek.adapter.js';
export { QwenAdapter } from './adapters/qwen.adapter.js';
export { OpenAIAdapter } from './adapters/openai.adapter.js';
export { OpenAICompatibleAdapter } from './adapters/openai-compatible.adapter.js';

// Services
export { createProvider } from './services/provider-factory.service.js';
export { PassiveProviderRecorder, passiveAttempt, type PassiveSink, type PassiveDiscard } from './core/passive-provider-observer.js';
export {
  getOrCreateProvider,
  removeProvider,
  clearRegistry,
  getRegistrySize,
} from './services/provider-registry.service.js';
export {
  getModelMetadata,
  listModelsForProvider,
  estimateCost,
  supportsToolCalling,
  getContextWindow,
} from './services/model-metadata.service.js';
export type { ModelPricing, ModelMetadata } from './services/model-metadata.service.js';

// Errors
export {
  ProviderError,
  ProviderAuthError,
  ProviderRateLimitError,
  ProviderTimeoutError,
  ProviderModelError,
  ProviderContextLengthError,
} from './errors/provider.errors.js';

// -----------------------------------------------------------------------------
// Native Agent Runtime Core (Phase 2.5)
// -----------------------------------------------------------------------------

// Tool boundary
export type {
  ToolExecutionContext,
  ToolExecutionResult,
  IToolExecutor,
  ToolRiskLevel,
  ToolAction,
} from './core/tool-executor.interface.js';
export { SafeToolExecutor } from './core/tool-executor.interface.js';

// Runtime errors
export {
  RuntimeError,
  LimitReachedError,
  CancelledError,
  AgentVersionUnavailableError,
  SessionConflictError,
  BudgetExhaustedError,
  BudgetRejectedError,
  ExecutionFenceLostError,
} from './core/errors.js';
export type { ExecutionLimitType } from './core/errors.js';

// Authoritative runtime checkpoints (P29-3g.2)
export type {
  CheckpointCommitFailureReason,
  CheckpointCommitInput,
  CheckpointCommitResult,
  CheckpointResumeInput,
  CheckpointResumeReason,
  CheckpointResumeState,
  CheckpointSnapshot,
  CheckpointStatus,
  RuntimeCheckpointPort,
} from './core/checkpoint-port.js';
export { isBlockingResumeReason } from './core/checkpoint-port.js';

// Retry classification + deadline-aware retry (P29-3g.4)
export type {
  FailureClass,
  RetryPolicyOptions,
  RetryOutcome,
  RetryDeps,
  RetryDecision,
  RetryClassification,
  DeadlineRetryOptions,
} from './core/retry-policy.js';
export {
  DEFAULT_RETRY_POLICY,
  RetryExhaustedError,
  RetryDeadlineError,
  classifyFailure,
  classifyRetryDecision,
  computeBackoffDelay,
  withRetry,
  withRetryDeadline,
} from './core/retry-policy.js';

// Durable execution budget port (P29-3g.1)
export type {
  BudgetDimension,
  BudgetDimensions,
  BudgetExhaustionReason,
  BudgetFailureCode,
  BudgetLookupInput,
  BudgetReservation,
  BudgetScope,
  BudgetState,
  EnsureBudgetInput,
  ReleaseBudgetInput,
  ReserveBudgetInput,
  ReserveBudgetResult,
  SettleBudgetInput,
  SettleBudgetResult,
  RuntimeBudgetPort,
} from './core/budget.js';
export {
  BUDGET_DIMENSIONS,
  BUDGET_EXHAUSTION_REASONS,
  DIMENSION_EXHAUSTION_REASON,
  ZERO_BUDGET_DIMENSIONS,
  budgetFailureToError,
  deriveBudgetLimits,
  isBudgetExhaustionReason,
  microUsd,
  newLeaseId,
  settlementFailureToError,
} from './core/budget.js';

// Runtime events
export type {
  RuntimeEventType,
  RuntimeEvent,
  RuntimeEventListener,
} from './core/runtime-events.js';
export { RuntimeEventEmitter } from './core/runtime-events.js';

// Context construction
export type {
  ContextEmployee,
  ContextTask,
  ContextBuilderOptions,
} from './core/context-builder.js';
export {
  ContextBuilder,
  estimateTokens,
  estimateMessagesTokens,
} from './core/context-builder.js';

// Agent loop
export type {
  ExecutionLimits,
  AgentLoopConfig,
  AgentLoopResult,
  AgentLoopStepRecord,
  AgentLoopBudgetStop,
} from './core/agent-loop.js';
export { AgentLoop, validateLimits } from './core/agent-loop.js';

// Ports (persistence + host boundaries)
export type {
  TaskSnapshot,
  EmployeeSnapshot,
  ProviderCredentials,
  TaskLifecyclePort,
  EmployeePort,
  ProviderCredentialPort,
  RuntimeUsage,
  SessionRecord,
  SessionPort,
  PersistedMessage,
  MessagePort,
  PersistedStep,
  StepPort,
} from './core/ports.js';

// Runtime manager
export type {
  RuntimePorts,
  RuntimeManagerDeps,
  ExecuteTaskInput,
  ExecutionStatus,
  ExecutionOutcome,
} from './core/runtime-manager.js';
export { AgentRuntimeManager } from './core/runtime-manager.js';

// Organization tool policy port
export type { OrganizationToolPolicy, ToolPolicyPort } from './core/ports.js';

// -----------------------------------------------------------------------------
// Tool Infrastructure (Phase 2.6)
// -----------------------------------------------------------------------------
export type {
  IToolDefinition,
  ToolPermissionSpec,
  ToolEnvironment,
  ToolRuntimeContext,
  ToolHandlerResult,
  LlmToolDescriptor,
  ToolPolicy,
  PermissionDecision,
  PermissionRequest,
  ApprovalStatus,
  ApprovalRequestInput,
  ApprovalGrant,
  ApprovalPort,
  ReceiptStatus,
  ReceiptInput,
  ReceiptBeginResult,
  ReceiptCompletion,
  ReceiptPort,
  ToolExecutorDeps,
  WorkspaceOptions,
  UrlGuardOptions,
} from './tools/index.js';

export {
  ToolRegistry,
  ToolRegistryError,
  PermissionEngine,
  ToolExecutor,
  WorkspaceFilesystem,
  FilesystemSecurityError,
  assertSafeUrl,
  isPrivateAddress,
  assertSameOrAllowedHost,
  SsrfError,
  computeArgumentsHash,
  buildIdempotencyKey,
  stableStringify,
  BUILTIN_TOOLS,
  LocalFileSystemSandbox,
  DockerFileSystemSandbox,
  SandboxUnavailableError,
  createFileSystemSandbox,
  buildDockerRunArgs,
  assertSafeRelativePath,
  DEFAULT_SANDBOX_IMAGE,
} from './tools/index.js';

export {
  mergeCatalog,
  staticCatalog,
  normalizeRegistryModel,
  resolveModelSelection,
  type CatalogModel,
  type CatalogResult,
  type CatalogSource,
  type RegistryModelRecord,
  type ModelSelectionError,
} from './services/model-catalog.service.js';

export {
  decideDurableAttempt,
  deriveLogicalTurnId,
  nextOrdinalFromHistory,
  type DurableAttemptDecision,
  type DurableAttemptDecisionInput,
  type DurableAttemptRecord,
  type DurableAttemptState,
  type DurableAttemptOutcome,
  type AttemptLedgerPort,
  type AttemptLedgerScope,
  type AttemptLedgerHistoryEntry,
  type AttemptLedgerTransition,
  type BudgetReconciliation,
  type VerifiedAttemptAccounting,
  type BeginAttemptInput,
} from './core/durable-attempt-decision.js';
export type { ProviderLedgerProtocol } from './core/durable-provider-turn.js';
export { LEDGER_V1_ATTEMPTS } from './core/durable-provider-turn.js';
export { decideFallback, type FallbackDecisionInput } from './core/fallback-decision.js';

export { FallbackAdmissionError, inspectPinnedFrontier } from './core/provider-frontier.js';

export { ProviderAdmissionAttempt, admissionEvents, type AdmissionEvent } from './core/provider-admission.js';
export { CircuitBreaker } from './core/circuit-breaker.js';
