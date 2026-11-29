// =============================================================================
// Tool Management Service — Organization Tool Availability
// =============================================================================
// Organizations can only enable/disable tools that exist in the code registry.
// There is no API path that registers executable code.

import mongoose from 'mongoose';
import { ERROR_CODES } from '@ai-coworker/shared';
import { ToolRegistry, BUILTIN_TOOLS } from '@ai-coworker/agent-runtime';
import { OrgToolConfigModel, OrgMembershipModel } from '@ai-coworker/database';
import { AppError } from '../middleware/error-handler.js';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('tool-service');

/** Code-level registry (read-only for the API). */
const registry = new ToolRegistry();
for (const tool of BUILTIN_TOOLS) registry.register(tool);

export interface ToolView {
  name: string;
  version: string;
  description: string;
  category: string;
  riskLevel: string;
  requiresApproval: boolean;
  idempotent: boolean;
  enabled: boolean;
  overrides?: { requiresApproval?: boolean; maxDurationMs?: number; maxOutputBytes?: number };
  hasOrgConfig: boolean;
}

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
 * List every registered tool with this organization's effective state.
 */
export async function listTools(orgId: string, userId: string): Promise<ToolView[]> {
  await verifyOrgAccess(userId, orgId);

  const configs = await OrgToolConfigModel.find({ organizationId: orgId }).lean();
  const byName = new Map(configs.map((c) => [c.toolName, c]));

  return registry.listTools().map((tool) => {
    const config = byName.get(tool.name);
    const overrides = (config?.overrides ?? undefined) as
      | { requiresApproval?: boolean; maxDurationMs?: number; maxOutputBytes?: number }
      | undefined;

    return {
      name: tool.name,
      version: tool.version,
      description: tool.description,
      category: tool.category,
      riskLevel: tool.permissions.riskLevel,
      requiresApproval: overrides?.requiresApproval ?? tool.permissions.requiresApproval,
      idempotent: tool.permissions.idempotent,
      enabled: config ? config.enabled : tool.enabledByDefault,
      ...(overrides ? { overrides } : {}),
      hasOrgConfig: Boolean(config),
    };
  });
}

export async function getTool(orgId: string, userId: string, name: string): Promise<ToolView> {
  const tools = await listTools(orgId, userId);
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new AppError(ERROR_CODES.NOT_FOUND, 'Tool not found');
  return tool;
}

/**
 * Enable a tool (or update its overrides) for the organization.
 * The tool name must already exist in the code registry.
 */
export async function upsertToolConfig(
  orgId: string,
  userId: string,
  name: string,
  input: {
    enabled?: boolean;
    overrides?: { requiresApproval?: boolean; maxDurationMs?: number; maxOutputBytes?: number };
  }
): Promise<ToolView> {
  await verifyOrgAccess(userId, orgId);

  if (!registry.getTool(name)) {
    throw new AppError(ERROR_CODES.NOT_FOUND, `Tool '${name}' is not registered in this platform`);
  }

  await OrgToolConfigModel.findOneAndUpdate(
    { organizationId: orgId, toolName: name },
    {
      $set: {
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.overrides !== undefined ? { overrides: input.overrides } : {}),
        updatedBy: userId,
      },
      $setOnInsert: { organizationId: orgId, toolName: name },
    },
    { upsert: true, new: true }
  );

  logger.info({ orgId, userId, tool: name, enabled: input.enabled }, 'Tool configuration updated');

  return getTool(orgId, userId, name);
}

/**
 * Remove the organization override (revert to registry defaults).
 */
export async function removeToolConfig(
  orgId: string,
  userId: string,
  name: string
): Promise<void> {
  await verifyOrgAccess(userId, orgId);

  await OrgToolConfigModel.deleteOne({ organizationId: orgId, toolName: name });
  logger.info({ orgId, userId, tool: name }, 'Tool configuration removed');
}
