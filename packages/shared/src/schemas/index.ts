// =============================================================================
// Zod Schemas for Runtime Validation
// =============================================================================

import { z } from 'zod';

/**
 * User role schema
 */
export const UserRoleSchema = z.enum(['owner', 'admin', 'member']);

/**
 * Organization role schema
 */
export const OrgRoleSchema = z.enum(['owner', 'admin', 'member']);

/**
 * Task status schema
 */
export const TaskStatusSchema = z.enum([
  'draft',
  'pending',
  'queued',
  'running',
  'waiting_for_input',
  'completed',
  'failed',
  'cancelled',
]);

/**
 * Task priority schema
 */
export const TaskPrioritySchema = z.enum(['low', 'normal', 'high', 'urgent']);

/**
 * Task execution mode schema
 */
export const TaskExecutionModeSchema = z.enum(['immediate', 'scheduled', 'manual']);

/**
 * Task event type schema
 */
export const TaskEventTypeSchema = z.enum([
  'task.created',
  'task.updated',
  'task.assigned',
  'task.queued',
  'task.started',
  'task.progress',
  'task.waiting_for_input',
  'task.completed',
  'task.failed',
  'task.cancelled',
  'task.retried',
]);

/**
 * Employee status schema
 */
export const EmployeeStatusSchema = z.enum(['draft', 'active', 'paused', 'archived']);

/**
 * LLM provider type schema — Native Agent Runtime supported providers
 */
export const LLMProviderTypeSchema = z.enum(['deepseek', 'qwen', 'openai', 'openai-compatible']);

/**
 * Memory scope schema
 */
export const MemoryScopeSchema = z.enum(['employee', 'organization', 'task', 'session']);

/**
 * Execution status schema
 */
export const ExecutionStatusSchema = z.enum([
  'pending',
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
  'timeout',
]);

/**
 * Tool risk level schema
 */
export const ToolRiskLevelSchema = z.enum([
  'read',
  'write_reversible',
  'external_action',
  'financial',
]);

/**
 * Approval policy schema
 */
export const ApprovalPolicySchema = z.object({
  externalAction: z.enum(['required', 'optional', 'disabled']),
  financial: z.enum(['required', 'optional', 'disabled']),
});

/**
 * Execution limits schema
 */
export const ExecutionLimitsSchema = z.object({
  maxSteps: z.number().int().min(1).max(100),
  timeoutSeconds: z.number().int().min(10).max(3600),
  maxTokens: z.number().int().min(100).max(1000000),
  maxCostUsd: z.number().min(0.01).max(100),
});

/**
 * Create task input schema
 */
export const CreateTaskInputSchema = z.object({
  title: z.string().min(1, 'Title is required').max(500),
  description: z.string().min(1, 'Description is required').max(10000),
  assignedEmployeeId: z.string().optional(),
  priority: TaskPrioritySchema.default('normal'),
  executionMode: TaskExecutionModeSchema.default('immediate'),
  scheduledAt: z.string().datetime().optional(),
  input: z.record(z.unknown()).default({}),
  metadata: z.record(z.unknown()).optional(),
  idempotencyKey: z.string().max(200).optional(),
});

/**
 * Update task input schema — only user-editable fields
 */
export const UpdateTaskInputSchema = z.object({
  title: z.string().min(1).max(500).optional(),
  description: z.string().min(1).max(10000).optional(),
  priority: TaskPrioritySchema.optional(),
  metadata: z.record(z.unknown()).optional(),
});

/**
 * Assign employee to task schema
 */
export const AssignEmployeeInputSchema = z.object({
  employeeId: z.string().min(1, 'Employee ID is required'),
});


/**
 * Agent profile schemas (P29-4, AGT-01).
 *
 * Structured profile fields are ADDITIVE. Legacy flat fields (providerType,
 * modelName, maxSteps, timeoutSeconds, maxCostUsd, allowedTools) remain valid and
 * are resolved into the structured shape by `resolveAgentProfile`, so every
 * existing document and every existing run keeps working.
 */
export const AgentTypeSchema = z.enum(['assistant', 'researcher', 'operator', 'support', 'custom']);
export const AgentRoleSchema = z.enum(['worker', 'supervisor', 'specialist']);
export const AgentCapabilitySchema = z.enum([
  'research',
  'browser',
  'data_processing',
  'content_generation',
  'customer_support',
  'ecommerce',
  'delegation',
]);

export const DelegationPolicySchema = z.object({
  enabled: z.boolean().default(false),
  maxDepth: z.number().int().min(0).max(3).default(0),
  maxChildren: z.number().int().min(0).max(10).default(0),
  allowedAgentTypes: z.array(AgentTypeSchema).default([]),
});

export const ToolPolicySchema = z.object({
  allowedTools: z.array(z.string().min(1).max(100)).optional(),
  deniedTools: z.array(z.string().min(1).max(100)).default([]),
  maxRiskLevel: ToolRiskLevelSchema.default('external_action'),
  requireApprovalForRisks: z.array(ToolRiskLevelSchema).default(['external_action', 'financial']),
});

export const AgentBudgetsSchema = z.object({
  maxCostUsd: z.number().min(0.01).max(100).optional(),
  maxTokens: z.number().int().min(100).max(1000000).optional(),
  maxSteps: z.number().int().min(1).max(100).optional(),
  maxDurationSeconds: z.number().int().min(10).max(86400).optional(),
});

export const AgentDefaultModelSchema = z.object({
  providerType: LLMProviderTypeSchema.optional(),
  modelName: z.string().min(1).max(200).optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(100).max(1000000).optional(),
});

export const AgentProfileSchema = z.object({
  agentType: AgentTypeSchema.default('assistant'),
  role: AgentRoleSchema.default('worker'),
  capabilities: z.array(AgentCapabilitySchema).default([]),
  delegationPolicy: DelegationPolicySchema.default({}),
  toolPolicy: ToolPolicySchema.default({}),
  budgets: AgentBudgetsSchema.default({}),
  defaultModel: AgentDefaultModelSchema.default({}),
});

export type AgentProfileInput = z.input<typeof AgentProfileSchema>;
export type ResolvedAgentProfile = {
  agentType: z.infer<typeof AgentTypeSchema>;
  role: z.infer<typeof AgentRoleSchema>;
  capabilities: Array<z.infer<typeof AgentCapabilitySchema>>;
  delegationPolicy: z.infer<typeof DelegationPolicySchema>;
  toolPolicy: z.infer<typeof ToolPolicySchema>;
  budgets: {
    maxCostUsd: number;
    maxTokens: number;
    maxSteps: number;
    maxDurationSeconds: number;
  };
  defaultModel: {
    providerType: string;
    modelName: string;
    temperature: number;
    maxTokens: number;
  };
};

export interface AgentProfileSource {
  agentType?: string;
  role?: string;
  capabilities?: string[];
  delegationPolicy?: Partial<z.input<typeof DelegationPolicySchema>>;
  toolPolicy?: Partial<z.input<typeof ToolPolicySchema>>;
  budgets?: Partial<z.input<typeof AgentBudgetsSchema>>;
  defaultModel?: Partial<z.input<typeof AgentDefaultModelSchema>>;
  providerType?: string;
  modelName?: string;
  temperature?: number;
  maxTokens?: number;
  maxSteps?: number;
  timeoutSeconds?: number;
  maxCostUsd?: number;
  allowedTools?: string[];
}

/**
 * Resolve the effective agent profile: structured fields win, legacy flat fields
 * are the fallback (`budgets ?? flat`). Deterministic and side-effect free, so it
 * can be used by validation, snapshots and execution alike.
 */
export function resolveAgentProfile(source: AgentProfileSource): ResolvedAgentProfile {
  // Canonical snapshots store absent values as `null`; the schema expects
  // `undefined`, so normalize before parsing (P29-4.2).
  const absent = <T>(value: T | null | undefined): T | undefined =>
    value === null ? undefined : value;

  const parsed = AgentProfileSchema.parse({
    agentType: absent(source.agentType),
    role: absent(source.role),
    capabilities: absent(source.capabilities),
    delegationPolicy: absent(source.delegationPolicy) ?? {},
    toolPolicy: absent(source.toolPolicy) ?? {},
    budgets: absent(source.budgets) ?? {},
    defaultModel: absent(source.defaultModel) ?? {},
  });

  return {
    agentType: parsed.agentType,
    role: parsed.role,
    capabilities: parsed.capabilities,
    delegationPolicy: parsed.delegationPolicy,
    toolPolicy: {
      ...parsed.toolPolicy,
      // The legacy `allowedTools` list is the fallback tool allowlist.
      allowedTools: parsed.toolPolicy.allowedTools ?? source.allowedTools ?? [],
    },
    budgets: {
      maxCostUsd: parsed.budgets.maxCostUsd ?? source.maxCostUsd ?? 1,
      maxTokens: parsed.budgets.maxTokens ?? source.maxTokens ?? 4096,
      maxSteps: parsed.budgets.maxSteps ?? source.maxSteps ?? 20,
      maxDurationSeconds: parsed.budgets.maxDurationSeconds ?? source.timeoutSeconds ?? 300,
    },
    defaultModel: {
      providerType: parsed.defaultModel.providerType ?? source.providerType ?? 'deepseek',
      modelName: parsed.defaultModel.modelName ?? source.modelName ?? 'deepseek-chat',
      temperature: parsed.defaultModel.temperature ?? source.temperature ?? 0.7,
      maxTokens: parsed.defaultModel.maxTokens ?? source.maxTokens ?? 4096,
    },
  };
}
/**
 * Task filter/query schema
 */
export const TaskFilterSchema = z.object({
  status: TaskStatusSchema.optional(),
  priority: TaskPrioritySchema.optional(),
  assignedEmployeeId: z.string().optional(),
  search: z.string().max(200).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  sortBy: z.enum(['createdAt', 'updatedAt', 'priority', 'status']).default('createdAt'),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
});

/**
 * Provider fallback policy (P29-5.2A).
 *
 * Validated and versioned with the agent configuration, but NOT consumed by the
 * runtime yet: fallback dispatch is P29-5.2B. `strict()` rejects unknown fields so
 * a typo cannot silently change execution semantics.
 */
export const ProviderFallbackCandidateSchema = z
  .object({
    providerType: LLMProviderTypeSchema,
    modelId: z.string().trim().min(1, 'modelId is required').max(200),
  })
  .strict();

export const ProviderFallbackPolicySchema = z
  .object({
    enabled: z.boolean().default(false),
    candidates: z.array(ProviderFallbackCandidateSchema).max(3, 'At most three fallback candidates').default([]),
  })
  .strict()
  .superRefine((policy, ctx) => {
    const seen = new Set<string>();
    for (const [index, candidate] of policy.candidates.entries()) {
      const identity = `${candidate.providerType}:${candidate.modelId}`;
      if (seen.has(identity)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['candidates', index],
          message: `Duplicate fallback candidate ${identity}`,
        });
      }
      seen.add(identity);
    }
    if (!policy.enabled && policy.candidates.length > 0) {
      // Allowed: candidates are kept for later enabling, but they never execute
      // while `enabled` is false.
    }
  });

export type ProviderFallbackPolicyInput = z.input<typeof ProviderFallbackPolicySchema>;
/**
 * Create AI Employee input schema
 */
export const CreateEmployeeInputSchema = z.object({
  name: z.string().min(1, 'Name is required').max(200),
  avatarUrl: z.string().url('Invalid URL').optional(),
  description: z.string().max(5000).optional(),
  systemPrompt: z.string().min(1, 'System prompt is required').max(50000),
  instructions: z.string().max(50000).optional(),
  providerType: LLMProviderTypeSchema,
  modelName: z.string().min(1, 'Model name is required').max(200),
  temperature: z.number().min(0).max(2).default(0.7),
  maxTokens: z.number().int().min(100).max(1000000).default(4096),
  allowedTools: z.array(z.string().min(1).max(100)).default([]),
  memoryScopes: z.array(MemoryScopeSchema).default(['employee', 'task']),
  maxSteps: z.number().int().min(1).max(100).default(20),
  timeoutSeconds: z.number().int().min(10).max(3600).default(300),
  maxCostUsd: z.number().min(0.01).max(100).default(1.0),
  status: EmployeeStatusSchema.default('draft'),
  agentType: AgentTypeSchema.optional(),
  role: AgentRoleSchema.optional(),
  capabilities: z.array(AgentCapabilitySchema).optional(),
  delegationPolicy: DelegationPolicySchema.optional(),
  toolPolicy: ToolPolicySchema.optional(),
  budgets: AgentBudgetsSchema.optional(),
  defaultModel: AgentDefaultModelSchema.optional(),
  /** Optimistic concurrency: the revision the caller read (P29-4.2). */
  expectedVersion: z.number().int().min(1).optional(),
  providerFallback: ProviderFallbackPolicySchema.optional(),
});

/**
 * Update AI Employee input schema (all fields optional)
 */
export const UpdateEmployeeInputSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  avatarUrl: z.string().url().optional().nullable(),
  description: z.string().max(5000).optional().nullable(),
  systemPrompt: z.string().min(1).max(50000).optional(),
  instructions: z.string().max(50000).optional().nullable(),
  providerType: LLMProviderTypeSchema.optional(),
  modelName: z.string().min(1).max(200).optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(100).max(1000000).optional(),
  allowedTools: z.array(z.string().min(1).max(100)).optional(),
  memoryScopes: z.array(MemoryScopeSchema).optional(),
  maxSteps: z.number().int().min(1).max(100).optional(),
  timeoutSeconds: z.number().int().min(10).max(3600).optional(),
  maxCostUsd: z.number().min(0.01).max(100).optional(),
  status: EmployeeStatusSchema.optional(),
  agentType: AgentTypeSchema.optional(),
  role: AgentRoleSchema.optional(),
  capabilities: z.array(AgentCapabilitySchema).optional(),
  delegationPolicy: DelegationPolicySchema.optional(),
  toolPolicy: ToolPolicySchema.optional(),
  budgets: AgentBudgetsSchema.optional(),
  defaultModel: AgentDefaultModelSchema.optional(),
  /** Optimistic concurrency: the revision the caller read (P29-4.2). */
  expectedVersion: z.number().int().min(1).optional(),
  providerFallback: ProviderFallbackPolicySchema.optional(),
});

/**
 * Create LLM Provider Config input schema
 */
export const CreateLLMProviderConfigInputSchema = z.object({
  providerType: LLMProviderTypeSchema,
  displayName: z.string().min(1).max(200),
  apiKey: z.string().min(1, 'API key is required'),
  baseUrl: z.string().url().optional(),
  defaultModel: z.string().max(200).optional(),
});

/**
 * Update LLM Provider Config input schema
 */
export const UpdateLLMProviderConfigInputSchema = z.object({
  displayName: z.string().min(1).max(200).optional(),
  apiKey: z.string().min(1).optional(), // If provided, re-encrypts
  baseUrl: z.string().url().optional().nullable(),
  defaultModel: z.string().max(200).optional().nullable(),
  isActive: z.boolean().optional(),
});

/**
 * Login input schema
 */
export const LoginInputSchema = z.object({
  email: z.string().email('Invalid email address'),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
});

/**
 * Register input schema
 */
export const RegisterInputSchema = z.object({
  email: z.string().email('Invalid email address'),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
  name: z.string().min(1, 'Name is required').max(200),
  organizationName: z.string().min(1, 'Organization name is required').max(200),
});

/**
 * Update profile input schema
 */
export const UpdateProfileInputSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  avatarUrl: z.string().url().optional(),
});

/**
 * Create organization input schema
 */
export const CreateOrganizationInputSchema = z.object({
  name: z.string().min(1).max(200),
});

/**
 * Invite member input schema
 */
export const InviteMemberInputSchema = z.object({
  email: z.string().email(),
  role: OrgRoleSchema.default('member'),
});

/**
 * Pagination query schema
 */
export const PaginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  sortBy: z.string().optional(),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
});

// Export types inferred from schemas
export type CreateTaskInput = z.infer<typeof CreateTaskInputSchema>;
export type UpdateTaskInput = z.infer<typeof UpdateTaskInputSchema>;
export type AssignEmployeeInput = z.infer<typeof AssignEmployeeInputSchema>;
export type TaskFilter = z.infer<typeof TaskFilterSchema>;
export type CreateEmployeeInput = z.infer<typeof CreateEmployeeInputSchema>;
export type UpdateEmployeeInput = z.infer<typeof UpdateEmployeeInputSchema>;
export type CreateLLMProviderConfigInput = z.infer<typeof CreateLLMProviderConfigInputSchema>;
export type UpdateLLMProviderConfigInput = z.infer<typeof UpdateLLMProviderConfigInputSchema>;
export type LoginInput = z.infer<typeof LoginInputSchema>;
export type RegisterInput = z.infer<typeof RegisterInputSchema>;
export type UpdateProfileInput = z.infer<typeof UpdateProfileInputSchema>;
export type CreateOrganizationInput = z.infer<typeof CreateOrganizationInputSchema>;
export type InviteMemberInput = z.infer<typeof InviteMemberInputSchema>;
export type PaginationQuery = z.infer<typeof PaginationQuerySchema>;
/** Publish an agent revision (P29-4.2 Gate B). `expectedVersion` is mandatory. */
export const PublishAgentInputSchema = z.object({
  expectedVersion: z.number().int().min(1, 'expectedVersion is required'),
});

/** Roll back to an existing revision, creating a new one. */
export const RollbackAgentVersionInputSchema = z.object({
  expectedVersion: z.number().int().min(1, 'expectedVersion is required'),
});