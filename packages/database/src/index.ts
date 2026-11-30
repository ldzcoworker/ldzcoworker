// =============================================================================
// @ai-coworker/database — Shared Mongoose Models
// =============================================================================
// Single source of truth for MongoDB schemas, shared by the API and Worker
// processes. Business logic lives in services/ports, never here.

export { UserModel, type IUserDocument } from './models/user.model.js';
export {
  RefreshSessionModel,
  type IRefreshSessionDocument,
} from './models/refresh-session.model.js';
export {
  AuditLogModel,
  AUDIT_ACTIONS,
  type AuditAction,
  type IAuditLogDocument,
} from './models/audit-log.model.js';
export {
  ExecutionBudgetModel,
  type IExecutionBudgetDocument,
  type BudgetDimensions,
  type BudgetLease,
} from './models/execution-budget.model.js';
export {
  RuntimeCheckpointModel,
  type IRuntimeCheckpointDocument,
} from './models/runtime-checkpoint.model.js';
export { OrganizationModel, type IOrganizationDocument } from './models/organization.model.js';
export {
  OrgMembershipModel,
  type IOrgMembershipDocument,
} from './models/org-membership.model.js';
export { EmployeeModel, type IEmployeeDocument } from './models/employee.model.js';
export { ModelProfileModel, type IModelProfileDocument } from './models/model-profile.model.js';
export {
  ProviderAttemptModel,
  type IProviderAttemptDocument,
  type ProviderAttemptDispatchState,
  type ProviderAttemptOutcome,
} from './models/provider-attempt.model.js';
export {
  deriveAttemptId,
  assertAttemptIndexes,
  prepareAttemptIndexes,
  ProviderAttemptIndexError,
  canTransition,
  beginAttempt,
  transitionAttempt,
  markDispatched,
  settleAttempt,
  markUncertainAttempt,
  decideUnresolvedAttempt,
  listUnresolvedAttempts,
  listAttemptsForTask,
  isRetentionEligible,
  ATTEMPT_RETENTION_MS,
  type AttemptIdentityInput,
  type AttemptTransitionResult,
  type AttemptTransitionReason,
  type AttemptTransitionInput,
  type UnresolvedAction,
} from './agents/provider-attempts.js';
export {
  listModelProfiles,
  getModelProfile,
  upsertModelProfile,
  seedModelProfiles,
  getRegistryRevision,
  type ModelProfileRecord,
  type RegistryProviderType,
  type RegistryModelStatus,
} from './agents/model-profiles.js';
export {
  EmployeeVersionModel,
  type IEmployeeVersionDocument,
} from './models/employee-version.model.js';
export {
  buildEmployeeSnapshot,
  snapshotEmployeeVersion,
  ensureEmployeeVersionSnapshot,
  listEmployeeVersions,
  getEmployeeVersion,
  loadActiveAgentVersion,
  repairAgentVersionGap,
  canonicalAgentConfig,
  fingerprintAgentConfig,
  fingerprintAgentConfigFor,
  normalizeProviderFallback,
  FINGERPRINT_SCHEMA_VERSION,
  type ProviderFallbackPolicy,
  type ProviderFallbackCandidate,
  fingerprintConfig,
  CONFIG_KEYS,
  backfillEmployeeVersions,
  type AgentSnapshotStatus,
  type AgentSnapshotSource,
  type EmployeeVersionSnapshot,
  type EmployeeVersionChangeType,
} from './agents/agent-versions.js';
export {
  LLMProviderConfigModel,
  isProviderConfigRevision,
  encryptApiKey,
  decryptApiKey,
  type ILLMProviderConfigDocument,
} from './models/llm-provider-config.model.js';
export { TaskModel, type ITaskDocument } from './models/task.model.js';
export { TaskEventModel, type ITaskEventDocument } from './models/task-event.model.js';
export {
  AgentSessionModel,
  type IAgentSessionDocument,
  type AgentSessionStatus,
} from './models/agent-session.model.js';
export {
  AgentMessageModel,
  type IAgentMessageDocument,
  type AgentMessageRole,
} from './models/agent-message.model.js';
export {
  AgentExecutionStepModel,
  type IAgentExecutionStepDocument,
  type AgentStepType,
  type AgentStepStatus,
} from './models/agent-execution-step.model.js';
export {
  ApprovalModel,
  type IApprovalDocument,
  type ApprovalStatus,
} from './models/approval.model.js';
export {
  ToolExecutionReceiptModel,
  type IToolExecutionReceiptDocument,
  type ReceiptStatus,
} from './models/tool-execution-receipt.model.js';
export {
  OrgToolConfigModel,
  type IOrgToolConfigDocument,
} from './models/org-tool-config.model.js';
export {
  WorkerHeartbeatModel,
  type IWorkerHeartbeatDocument,
  type WorkerStatus,
} from './models/worker-heartbeat.model.js';
export {
  RealtimeEventModel,
  EventSequenceModel,
  type IRealtimeEventDocument,
  type IEventSequenceDocument,
} from './models/realtime-event.model.js';
export {
  allocateSequence,
  appendEvent,
  markPublished,
  markPublishFailure,
  listUnpublished,
  listEventsAfter,
  getLatestSequence,
  prunePublishedEvents,
  type AppendEventInput,
  type StoredEvent,
} from './events/outbox.js';

// Execution fencing and approval grant lifecycle
export {
  claimTaskExecution,
  assertTaskOwnership,
  acquireSideEffectLease,
  releaseSideEffectLease,
  describeTaskOwnership,
  completeTaskExecution,
  failTaskExecution,
  markTaskWaitingForInput,
  cancelTaskByPolicy,
  ExecutionFenceLostError,
  type ExecutionFence,
} from './execution/fencing.js';
export {
  findApprovalGrant,
  claimApprovalGrant,
  consumeApprovalGrant,
  grantStillValid,
  type GrantBinding,
  type GrantClaimResult,
} from './execution/approval-grants.js';

// Authoritative runtime checkpoints (P29-3g.2)
export {
  commitCheckpoint,
  loadAuthoritativeCheckpoint,
  evaluateCheckpointResume,
  markCheckpointRestored,
  pruneOrphanCheckpointCandidates,
  type AuthoritativeCheckpoint,
  type CheckpointCommitInput,
  type CheckpointCommitResult,
  type CheckpointResumeReason,
  type CheckpointResumeState,
  type CheckpointStatus,
  type OrphanPruneResult,
} from './execution/checkpoints.js';

// Durable absolute execution deadlines (P29-3g.4)
export {
  readTaskDeadline,
  ensureTaskDeadline,
  extendTaskDeadline,
  isDeadlineExpired,
  type TaskDeadlineView,
} from './execution/deadlines.js';

// Budget lease inspection & conservative reconciliation (P29-3g.3)
export {
  BUDGET_LEASE_DIMENSIONS,
  exactSettlementReceipt,
  inspectBudget,
  readLeaseDimensions,
  reconcileExpiredBudgetLease,
  availableReceiptSlot,
  settlementReceipt,
  SETTLEMENT_RECEIPT_LIMIT,
  type BudgetInspection,
  type BudgetLeaseDimensions,
  type BudgetLeaseSnapshot,
  type LeaseReconciliationResult,
} from './execution/budget-leases.js';
export { readProviderFrontier } from './agents/provider-frontier.js';
