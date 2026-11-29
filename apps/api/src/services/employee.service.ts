// =============================================================================
// AI Employee Service — CRUD + Status Management
// =============================================================================

import mongoose from 'mongoose';
import type {
  SafeEmployee,
  CreateEmployeeInput,
  UpdateEmployeeInput,
  EmployeeStatus,
} from '@ai-coworker/shared';
import { ERROR_CODES, ProviderFallbackPolicySchema } from '@ai-coworker/shared';
import type { ProviderFallbackPolicyInput } from '@ai-coworker/shared';
import { AppError } from '../middleware/error-handler.js';
import {
  EmployeeModel,
  snapshotEmployeeVersion,
  loadActiveAgentVersion,
  fingerprintAgentConfig,
  canonicalAgentConfig,
  AuditLogModel,
  listEmployeeVersions,
  getEmployeeVersion,
  type EmployeeVersionSnapshot,
  OrgMembershipModel,
  LLMProviderConfigModel,
  type IEmployeeDocument,
} from '@ai-coworker/database';
import { createLogger } from '../lib/logger.js';
import { agentVersionEvents } from '../observability/metrics.js';

const logger = createLogger('employee-service');



/**
 * Validate a fallback policy at the service boundary too (not only at the HTTP
 * route): the schema enforces ≤3 candidates, uniqueness, provider enum, non-empty
 * model ids and rejects unknown fields (P29-5.2A).
 */
function validateFallbackPolicy(input: ProviderFallbackPolicyInput): {
  enabled: boolean;
  candidates: Array<{ providerType: string; modelId: string }>;
} {
  const parsed = ProviderFallbackPolicySchema.safeParse(input);
  if (!parsed.success) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      parsed.error.issues.map((issue) => issue.message).join('; ') || 'Invalid provider fallback policy'
    );
  }
  return parsed.data;
}
/** Safe audit record for agent lifecycle changes (no configuration payloads). */
async function recordAgentAudit(input: {
  organizationId: string;
  userId: string;
  employeeId: string;
  action: string;
  metadata: Record<string, unknown>;
}): Promise<void> {
  try {
    await AuditLogModel.create({
      organizationId: input.organizationId,
      userId: input.userId,
      action: input.action,
      targetType: 'employee',
      targetId: input.employeeId,
      metadata: input.metadata,
    });
  } catch (error) {
    // Audit must not turn a committed lifecycle change into a failure, but it is
    // never silent: the error is logged and counted.
    logger.error(
      { employeeId: input.employeeId, action: input.action, err: error },
      'Agent audit write failed'
    );
  }
}
/** Machine-readable optimistic-concurrency conflict (HTTP 409). */
function versionConflict(currentVersion: number, expectedVersion: number | undefined): AppError {
  return new AppError(
    ERROR_CODES.CONFLICT,
    `VERSION_CONFLICT: agent is at version ${currentVersion}, expected ${
      expectedVersion ?? 'the read revision'
    }; re-read and retry if appropriate`
  );
}

/**
 * Convert employee document to safe representation
 */
export function toSafeEmployee(doc: IEmployeeDocument): SafeEmployee {
  return {
    id: doc._id.toString(),
    organizationId: doc.organizationId.toString(),
    name: doc.name,
    avatarUrl: doc.avatarUrl,
    description: doc.description,
    systemPrompt: doc.systemPrompt,
    instructions: doc.instructions,
    providerType: doc.providerType,
    modelName: doc.modelName,
    temperature: doc.temperature,
    maxTokens: doc.maxTokens,
    allowedTools: doc.allowedTools,
    memoryScopes: doc.memoryScopes,
    maxSteps: doc.maxSteps,
    timeoutSeconds: doc.timeoutSeconds,
    maxCostUsd: doc.maxCostUsd,
    status: doc.status,
    createdBy: doc.createdBy.toString(),
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
    version: doc.version,
  };
}

/**
 * Verify user has access to an organization
 */
async function verifyOrgAccess(userId: string, orgId: string): Promise<void> {
  if (!mongoose.Types.ObjectId.isValid(orgId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID');
  }

  const membership = await OrgMembershipModel.findOne({ userId, organizationId: orgId });
  if (!membership) {
    throw new AppError(ERROR_CODES.FORBIDDEN, 'Not a member of this organization');
  }
}

/**
 * Verify that the organization has an active provider config for the given provider type.
 * This prevents creating employees that reference non-existent providers.
 */
async function verifyProviderExists(orgId: string, providerType: string): Promise<void> {
  const provider = await LLMProviderConfigModel.findOne({
    organizationId: orgId,
    providerType,
    isActive: true,
  });

  if (!provider) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      `No active '${providerType}' provider configured for this organization. Add one in provider settings first.`
    );
  }
}

/**
 * Create a new AI Employee
 */
export async function createEmployee(
  orgId: string,
  userId: string,
  input: CreateEmployeeInput
): Promise<SafeEmployee> {
  await verifyOrgAccess(userId, orgId);
  await verifyProviderExists(orgId, input.providerType);

  const draft = {
    organizationId: orgId,
    name: input.name.trim(),
    avatarUrl: input.avatarUrl,
    description: input.description?.trim() || undefined,
    systemPrompt: input.systemPrompt,
    instructions: input.instructions?.trim() || undefined,
    providerType: input.providerType,
    modelName: input.modelName.trim(),
    temperature: input.temperature,
    maxTokens: input.maxTokens,
    allowedTools: input.allowedTools,
    memoryScopes: input.memoryScopes,
    maxSteps: input.maxSteps,
    timeoutSeconds: input.timeoutSeconds,
    maxCostUsd: input.maxCostUsd,
    status: input.status,
    agentType: input.agentType,
    role: input.role,
    capabilities: input.capabilities,
    delegationPolicy: input.delegationPolicy,
    toolPolicy: input.toolPolicy,
    budgets: input.budgets,
    defaultModel: input.defaultModel,
    ...(input.providerFallback !== undefined
      ? { providerFallback: validateFallbackPolicy(input.providerFallback) }
      : {}),
    createdBy: userId,
    version: 1,
  };

  const employee = await EmployeeModel.create({
    ...draft,
    // Revision identity is written ATOMICALLY with the configuration, so a later
    // repair can prove that the config belongs to this version (P29-4.2).
    configFingerprint: fingerprintAgentConfig(draft as Record<string, unknown>),
  });

  // Every configuration change is versioned (P29-4, AGT-02): v1 is recorded
  // immediately so no agent can exist without a durable snapshot.
  await snapshotEmployeeVersion({ employee, changeType: 'create', createdBy: userId });
  // A create is not successful unless the revision is authoritative.
  const authoritative = await loadActiveAgentVersion({
    employeeId: employee._id.toString(),
    organizationId: orgId,
    version: employee.version,
  });
  if (!authoritative) {
    throw new AppError(
      ERROR_CODES.INTERNAL_ERROR,
      'AGENT_VERSION_SNAPSHOT_FAILED: agent created but its configuration revision could not be verified'
    );
  }

  logger.info({ employeeId: employee._id, orgId, userId, version: employee.version }, 'Employee created');

  return toSafeEmployee(employee);
}

/**
 * Get an employee by ID with organization isolation
 */
export async function getEmployee(
  employeeId: string,
  orgId: string,
  userId: string
): Promise<SafeEmployee> {
  await verifyOrgAccess(userId, orgId);

  if (!mongoose.Types.ObjectId.isValid(employeeId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid employee ID');
  }

  const employee = await EmployeeModel.findOne({
    _id: employeeId,
    organizationId: orgId,
  });

  if (!employee) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'Employee not found');
  }

  return toSafeEmployee(employee);
}

/**
 * List employees for an organization with optional filters
 */
export async function listEmployees(
  orgId: string,
  userId: string,
  options: {
    status?: EmployeeStatus;
    page?: number;
    limit?: number;
    search?: string;
  } = {}
): Promise<{ employees: SafeEmployee[]; total: number }> {
  await verifyOrgAccess(userId, orgId);

  const { status, page = 1, limit = 20, search } = options;

  const filter: Record<string, unknown> = { organizationId: orgId };
  if (status) filter.status = status;
  if (search) {
    filter.$or = [
      { name: { $regex: search, $options: 'i' } },
      { description: { $regex: search, $options: 'i' } },
    ];
  }

  const skip = (page - 1) * limit;

  const [employees, total] = await Promise.all([
    EmployeeModel.find(filter).sort({ updatedAt: -1 }).skip(skip).limit(limit),
    EmployeeModel.countDocuments(filter),
  ]);

  return {
    employees: employees.map(toSafeEmployee),
    total,
  };
}

/**
 * Update an employee
 */
export async function updateEmployee(
  employeeId: string,
  orgId: string,
  userId: string,
  input: UpdateEmployeeInput
): Promise<SafeEmployee> {
  await verifyOrgAccess(userId, orgId);

  if (!mongoose.Types.ObjectId.isValid(employeeId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid employee ID');
  }

  const employee = await EmployeeModel.findOne({
    _id: employeeId,
    organizationId: orgId,
  });

  if (!employee) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'Employee not found');
  }

  // If changing provider type, verify the new provider exists
  if (input.providerType !== undefined && input.providerType !== employee.providerType) {
    await verifyProviderExists(orgId, input.providerType);
  }

  // P29-4.2 optimistic concurrency. An explicit expectedVersion is authoritative;
  // without one we still CAS on the revision we just read, so two concurrent
  // administrators can never silently overwrite each other (the stale one gets a
  // machine-readable 409 instead of a lost update).
  if (input.expectedVersion !== undefined && input.expectedVersion !== employee.version) {
    throw versionConflict(employee.version, input.expectedVersion);
  }

  const updates: Record<string, unknown> = {};
  if (input.name !== undefined) updates.name = input.name.trim();
  if (input.avatarUrl !== undefined) updates.avatarUrl = input.avatarUrl ?? undefined;
  if (input.description !== undefined) updates.description = input.description?.trim() || undefined;
  if (input.systemPrompt !== undefined) updates.systemPrompt = input.systemPrompt;
  if (input.instructions !== undefined) updates.instructions = input.instructions?.trim() || undefined;
  if (input.providerType !== undefined) updates.providerType = input.providerType;
  if (input.modelName !== undefined) updates.modelName = input.modelName.trim();
  if (input.temperature !== undefined) updates.temperature = input.temperature;
  if (input.maxTokens !== undefined) updates.maxTokens = input.maxTokens;
  if (input.allowedTools !== undefined) updates.allowedTools = input.allowedTools;
  if (input.memoryScopes !== undefined) updates.memoryScopes = input.memoryScopes;
  if (input.maxSteps !== undefined) updates.maxSteps = input.maxSteps;
  if (input.timeoutSeconds !== undefined) updates.timeoutSeconds = input.timeoutSeconds;
  if (input.maxCostUsd !== undefined) updates.maxCostUsd = input.maxCostUsd;
  if (input.status !== undefined) updates.status = input.status;
  if (input.agentType !== undefined) updates.agentType = input.agentType;
  if (input.role !== undefined) updates.role = input.role;
  if (input.capabilities !== undefined) updates.capabilities = input.capabilities;
  if (input.delegationPolicy !== undefined) updates.delegationPolicy = input.delegationPolicy;
  if (input.toolPolicy !== undefined) updates.toolPolicy = input.toolPolicy;
  if (input.budgets !== undefined) updates.budgets = input.budgets;
  if (input.defaultModel !== undefined) updates.defaultModel = input.defaultModel;
  if (input.providerFallback !== undefined) {
    updates.providerFallback = validateFallbackPolicy(input.providerFallback);
  }

  // The fingerprint of the RESULTING revision is written in the same atomic
  // update, so revision identity can later be proven (never inferred).
  const mergedConfig = {
    ...(employee.toObject() as unknown as Record<string, unknown>),
    ...updates,
  };
  // A fallback candidate identical to the primary target is meaningless and would
  // dispatch the same provider twice; reject it at write time (P29-5.2A).
  if (input.providerFallback !== undefined) {
    const primaryProvider = String(mergedConfig.providerType ?? '');
    const primaryModel = String(mergedConfig.modelName ?? '');
    const duplicate = validateFallbackPolicy(input.providerFallback).candidates.find(
      (candidate) => candidate.providerType === primaryProvider && candidate.modelId === primaryModel
    );
    if (duplicate) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        `Fallback candidate ${duplicate.providerType}:${duplicate.modelId} is identical to the primary target`
      );
    }
  }

  const fingerprint = fingerprintAgentConfig(mergedConfig);

  const updated = await EmployeeModel.findOneAndUpdate(
    { _id: employeeId, organizationId: orgId, version: employee.version },
    {
      $set: {
        ...updates,
        configFingerprint: fingerprint,
        // An active agent's current revision is executable; keep the published
        // pointer in step so it can never go stale (P29-4.2 Gate B).
        ...(employee.status === 'active'
          ? { publishedVersion: employee.version + 1, publishedAt: new Date() }
          : {}),
      },
      $inc: { version: 1 },
    },
    { new: true }
  );

  if (!updated) {
    // Someone else committed between our read and this CAS: do NOT retry with the
    // newer revision (that would overwrite their change).
    throw versionConflict(employee.version, input.expectedVersion);
  }

  await snapshotEmployeeVersion({ employee: updated, changeType: 'update', createdBy: userId });

  // INV-08: a failed snapshot write is never reported as success.
  const authoritative = await loadActiveAgentVersion({
    employeeId,
    organizationId: orgId,
    version: updated.version,
  });
  if (!authoritative) {
    throw new AppError(
      ERROR_CODES.INTERNAL_ERROR,
      `AGENT_VERSION_SNAPSHOT_FAILED: version ${updated.version} was committed but could not be verified; retry the request after reading GET /employees/${employeeId}/versions`
    );
  }

  logger.info({ employeeId, orgId, userId, newVersion: updated.version }, 'Employee updated');

  return toSafeEmployee(updated);
}

/**
 * Change employee status (activate, pause, archive)
 */
export async function changeEmployeeStatus(
  employeeId: string,
  orgId: string,
  userId: string,
  newStatus: EmployeeStatus
): Promise<SafeEmployee> {
  await verifyOrgAccess(userId, orgId);

  if (!mongoose.Types.ObjectId.isValid(employeeId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid employee ID');
  }

  const employee = await EmployeeModel.findOne({
    _id: employeeId,
    organizationId: orgId,
  });

  if (!employee) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'Employee not found');
  }

  // Validate state transitions
  const validTransitions: Record<EmployeeStatus, EmployeeStatus[]> = {
    draft: ['active', 'archived'],
    active: ['paused', 'archived'],
    paused: ['active', 'archived'],
    archived: ['draft'], // Can restore from archived back to draft
  };

  if (!validTransitions[employee.status]?.includes(newStatus)) {
    throw new AppError(
      ERROR_CODES.INVALID_STATE_TRANSITION,
      `Cannot transition from '${employee.status}' to '${newStatus}'`
    );
  }

  // Status is lifecycle, not execution configuration: it does not enter the
  // configuration fingerprint, but the revision still advances (existing domain
  // semantics) and therefore needs its own snapshot.
  const updated = await EmployeeModel.findOneAndUpdate(
    { _id: employeeId, organizationId: orgId, version: employee.version },
    {
      $set: {
        status: newStatus,
        configFingerprint: fingerprintAgentConfig(employee.toObject() as unknown as Record<string, unknown>),
      },
      $inc: { version: 1 },
    },
    { new: true }
  );
  if (!updated) throw versionConflict(employee.version, undefined);

  await snapshotEmployeeVersion({ employee: updated, changeType: 'status', createdBy: userId });
  const authoritative = await loadActiveAgentVersion({
    employeeId,
    organizationId: orgId,
    version: updated.version,
  });
  if (!authoritative) {
    throw new AppError(
      ERROR_CODES.INTERNAL_ERROR,
      'AGENT_VERSION_SNAPSHOT_FAILED: status changed but the revision could not be verified'
    );
  }

  logger.info({ employeeId, orgId, userId, oldStatus: employee.status, newStatus }, 'Employee status changed');

  return toSafeEmployee(employee);
}

/**
 * Delete (archive) an employee
 */
export async function deleteEmployee(
  employeeId: string,
  orgId: string,
  userId: string
): Promise<void> {
  await verifyOrgAccess(userId, orgId);

  if (!mongoose.Types.ObjectId.isValid(employeeId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid employee ID');
  }

  const result = await EmployeeModel.findOneAndDelete({
    _id: employeeId,
    organizationId: orgId,
  });

  if (!result) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'Employee not found');
  }

  logger.info({ employeeId, orgId, userId }, 'Employee deleted');
}

/**
 * Get employee count for an organization
 */
export async function getEmployeeCount(orgId: string, userId: string): Promise<number> {
  await verifyOrgAccess(userId, orgId);
  return EmployeeModel.countDocuments({ organizationId: orgId, status: { $ne: 'archived' } });
}

/**
 * List an agent's version history (P29-4, AGT-02). Newest first; organization
 * scoped, so a caller in another tenant can never read it.
 */
export async function listEmployeeVersionsService(
  employeeId: string,
  orgId: string,
  userId: string
): Promise<EmployeeVersionSnapshot[]> {
  await verifyOrgAccess(userId, orgId);
  if (!mongoose.Types.ObjectId.isValid(employeeId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid employee ID');
  }
  const employee = await EmployeeModel.findOne({ _id: employeeId, organizationId: orgId })
    .select('_id')
    .lean();
  if (!employee) throw new AppError(ERROR_CODES.NOT_FOUND, 'Employee not found');
  return listEmployeeVersions({ employeeId, organizationId: orgId });
}

/** Read one historical configuration snapshot of an agent. */
export async function getEmployeeVersionService(
  employeeId: string,
  orgId: string,
  userId: string,
  version: number
): Promise<EmployeeVersionSnapshot> {
  await verifyOrgAccess(userId, orgId);
  if (!mongoose.Types.ObjectId.isValid(employeeId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid employee ID');
  }
  if (!Number.isInteger(version) || version < 1) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid version');
  }
  const snapshot = await getEmployeeVersion({ employeeId, organizationId: orgId, version });
  if (!snapshot) throw new AppError(ERROR_CODES.NOT_FOUND, 'Employee version not found');
  return snapshot;
}
// -----------------------------------------------------------------------------
// Publish lifecycle & rollback (P29-4.2 Gate B)
// -----------------------------------------------------------------------------

/**
 * Publish the agent's CURRENT revision.
 *
 * * owner/admin only (enforced by the route) and `expectedVersion` is mandatory;
 * * allowed from `draft` or `paused`; an already-published current revision is
 *   idempotent; `archived` is never silently reactivated;
 * * a purely operational transition does NOT create a new configuration revision;
 * * the authoritative snapshot must exist and verify (fingerprint) before publish;
 * * running/recovered sessions are untouched (they stay pinned to their version).
 */
export async function publishAgent(
  employeeId: string,
  orgId: string,
  userId: string,
  input: { expectedVersion: number }
): Promise<SafeEmployee> {
  await verifyOrgAccess(userId, orgId);
  if (!mongoose.Types.ObjectId.isValid(employeeId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid employee ID');
  }

  const employee = await EmployeeModel.findOne({ _id: employeeId, organizationId: orgId });
  if (!employee) throw new AppError(ERROR_CODES.NOT_FOUND, 'Employee not found');

  if (employee.version !== input.expectedVersion) {
    agentVersionEvents.inc({ event: 'conflict' });
    throw versionConflict(employee.version, input.expectedVersion);
  }

  if (employee.status === 'archived') {
    throw new AppError(
      ERROR_CODES.INVALID_STATE_TRANSITION,
      'An archived agent cannot be published; restore it to draft first'
    );
  }

  // The revision must be authoritative before it can be published.
  const authoritative = await loadActiveAgentVersion({
    employeeId,
    organizationId: orgId,
    version: employee.version,
  });
  if (!authoritative) {
    throw new AppError(
      ERROR_CODES.CONFLICT,
      `AGENT_VERSION_UNAVAILABLE: revision ${employee.version} has no authoritative snapshot and cannot be published`
    );
  }

  // Idempotent: the current revision is already the published one.
  if (employee.status === 'active' && employee.publishedVersion === employee.version) {
    return toSafeEmployee(employee);
  }

  const published = await EmployeeModel.findOneAndUpdate(
    { _id: employeeId, organizationId: orgId, version: input.expectedVersion },
    { $set: { status: 'active', publishedVersion: employee.version, publishedAt: new Date() } },
    { new: true }
  );
  if (!published) {
    agentVersionEvents.inc({ event: 'conflict' });
    throw versionConflict(employee.version, input.expectedVersion);
  }

  await recordAgentAudit({
    organizationId: orgId,
    userId,
    employeeId,
    action: 'agent.publish',
    metadata: { version: published.version, previousStatus: employee.status },
  });
  agentVersionEvents.inc({ event: 'published' });
  logger.info(
    { employeeId, orgId, userId, version: published.version },
    'Agent revision published'
  );

  return toSafeEmployee(published);
}

/**
 * Roll back to an existing revision by creating a NEW revision that copies it.
 *
 * V1=A, V2=B, V3=C, rollback to V1 ⇒ V4=A. V1..V3 are never modified. The CAS is
 * guarded by `expectedVersion`, so a retried request cannot silently create a
 * second revision for the same intent (it gets a 409 and must re-read).
 */
export async function rollbackAgentVersion(
  employeeId: string,
  orgId: string,
  userId: string,
  sourceVersion: number,
  input: { expectedVersion: number }
): Promise<SafeEmployee> {
  await verifyOrgAccess(userId, orgId);
  if (!mongoose.Types.ObjectId.isValid(employeeId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid employee ID');
  }
  if (!Number.isInteger(sourceVersion) || sourceVersion < 1) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid source version');
  }

  const employee = await EmployeeModel.findOne({ _id: employeeId, organizationId: orgId });
  if (!employee) throw new AppError(ERROR_CODES.NOT_FOUND, 'Employee not found');

  if (employee.version !== input.expectedVersion) {
    agentVersionEvents.inc({ event: 'conflict' });
    throw versionConflict(employee.version, input.expectedVersion);
  }

  const source = await getEmployeeVersion({ employeeId, organizationId: orgId, version: sourceVersion });
  if (!source) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'Source version not found');
  }
  if (source.snapshotStatus !== 'active' || !source.snapshot) {
    throw new AppError(
      ERROR_CODES.CONFLICT,
      `AGENT_VERSION_UNAVAILABLE: source revision ${sourceVersion} is not authoritative`
    );
  }

  // Copy ONLY execution-relevant configuration from the historical snapshot.
  const canonical = canonicalAgentConfig(source.snapshot);
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(canonical)) {
    patch[key] = value === null ? undefined : value;
  }

  const fingerprint = fingerprintAgentConfig({
    ...(employee.toObject() as unknown as Record<string, unknown>),
    ...patch,
  });

  const updated = await EmployeeModel.findOneAndUpdate(
    { _id: employeeId, organizationId: orgId, version: input.expectedVersion },
    {
      $set: {
        ...patch,
        configFingerprint: fingerprint,
        ...(employee.status === 'active'
          ? { publishedVersion: input.expectedVersion + 1, publishedAt: new Date() }
          : {}),
      },
      $inc: { version: 1 },
    },
    { new: true }
  );
  if (!updated) {
    agentVersionEvents.inc({ event: 'conflict' });
    throw versionConflict(employee.version, input.expectedVersion);
  }

  try {
    await snapshotEmployeeVersion({
      employee: updated,
      changeType: 'rollback',
      source: 'rollback',
      sourceVersion,
      createdBy: userId,
    });
    const authoritative = await loadActiveAgentVersion({
      employeeId,
      organizationId: orgId,
      version: updated.version,
    });
    if (!authoritative) throw new Error('snapshot could not be verified');
  } catch (error) {
    // The CAS committed: the durable state stays repairable, but the rollback is
    // NOT reported as successful.
    logger.error(
      { employeeId, orgId, userId, sourceVersion, newVersion: updated.version, err: error },
      'Rollback committed but its snapshot could not be verified'
    );
    agentVersionEvents.inc({ event: 'snapshot_failed' });
    throw new AppError(
      ERROR_CODES.INTERNAL_ERROR,
      `AGENT_VERSION_SNAPSHOT_FAILED: revision ${updated.version} was committed but its snapshot could not be verified; read GET /employees/${employeeId}/versions before retrying`
    );
  }

  await recordAgentAudit({
    organizationId: orgId,
    userId,
    employeeId,
    action: 'agent.rollback',
    metadata: { sourceVersion, newVersion: updated.version },
  });
  agentVersionEvents.inc({ event: 'rollback' });
  logger.info(
    { employeeId, orgId, userId, sourceVersion, newVersion: updated.version },
    'Agent rolled back to a previous revision'
  );

  return toSafeEmployee(updated);
}