// =============================================================================
// LLM Provider Configuration Service — Encrypted Credentials
// =============================================================================

import mongoose from 'mongoose';
import type {
  SafeLLMProviderConfig,
  CreateLLMProviderConfigInput,
  UpdateLLMProviderConfigInput,
} from '@ai-coworker/shared';
import { ERROR_CODES } from '@ai-coworker/shared';
import { AppError } from '../middleware/error-handler.js';
import {
  LLMProviderConfigModel,
  encryptApiKey,
  decryptApiKey,
  OrgMembershipModel,
  type ILLMProviderConfigDocument,
} from '@ai-coworker/database';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('llm-provider-service');

/**
 * Convert provider config document to safe representation (NO secrets)
 */
export function toSafeProviderConfig(doc: ILLMProviderConfigDocument): SafeLLMProviderConfig {
  return {
    id: doc._id.toString(),
    organizationId: doc.organizationId.toString(),
    providerType: doc.providerType,
    displayName: doc.displayName,
    baseUrl: doc.baseUrl,
    defaultModel: doc.defaultModel,
    isActive: doc.isActive,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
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
 * Create a new LLM provider configuration
 */
export async function createProviderConfig(
  orgId: string,
  userId: string,
  input: CreateLLMProviderConfigInput
): Promise<SafeLLMProviderConfig> {
  await verifyOrgAccess(userId, orgId);

  // Check if provider type already exists for this org
  const existing = await LLMProviderConfigModel.findOne({
    organizationId: orgId,
    providerType: input.providerType,
  });

  if (existing) {
    throw new AppError(
      ERROR_CODES.ALREADY_EXISTS,
      `Provider '${input.providerType}' is already configured for this organization. Update it instead.`
    );
  }

  // Encrypt the API key
  const apiKeyEncrypted = encryptApiKey(input.apiKey);

  const config = await LLMProviderConfigModel.create({
    organizationId: orgId,
    providerType: input.providerType,
    displayName: input.displayName.trim(),
    apiKeyEncrypted,
    baseUrl: input.baseUrl,
    defaultModel: input.defaultModel,
    isActive: true,
    createdBy: userId,
  });

  logger.info({ configId: config._id, orgId, providerType: input.providerType }, 'LLM provider config created');

  return toSafeProviderConfig(config);
}

/**
 * List provider configurations for an organization (no secrets)
 */
export async function listProviderConfigs(
  orgId: string,
  userId: string
): Promise<SafeLLMProviderConfig[]> {
  await verifyOrgAccess(userId, orgId);

  const configs = await LLMProviderConfigModel.find({ organizationId: orgId }).sort({
    createdAt: 1,
  });

  return configs.map(toSafeProviderConfig);
}

/**
 * Get a single provider configuration (no secrets)
 */
export async function getProviderConfig(
  configId: string,
  orgId: string,
  userId: string
): Promise<SafeLLMProviderConfig> {
  await verifyOrgAccess(userId, orgId);

  if (!mongoose.Types.ObjectId.isValid(configId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid provider config ID');
  }

  const config = await LLMProviderConfigModel.findOne({
    _id: configId,
    organizationId: orgId,
  });

  if (!config) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'Provider configuration not found');
  }

  return toSafeProviderConfig(config);
}

/**
 * Update a provider configuration
 */
export async function updateProviderConfig(
  configId: string,
  orgId: string,
  userId: string,
  input: UpdateLLMProviderConfigInput
): Promise<SafeLLMProviderConfig> {
  await verifyOrgAccess(userId, orgId);

  if (!mongoose.Types.ObjectId.isValid(configId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid provider config ID');
  }

  const config = await LLMProviderConfigModel.findOne({
    _id: configId,
    organizationId: orgId,
  });

  if (!config) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'Provider configuration not found');
  }

  if (input.displayName !== undefined) config.displayName = input.displayName.trim();
  if (input.baseUrl !== undefined) config.baseUrl = input.baseUrl ?? undefined;
  if (input.defaultModel !== undefined) config.defaultModel = input.defaultModel ?? undefined;
  if (input.isActive !== undefined) config.isActive = input.isActive;

  // Re-encrypt if new API key provided
  if (input.apiKey !== undefined) {
    config.apiKeyEncrypted = encryptApiKey(input.apiKey);
    logger.info({ configId, orgId }, 'API key re-encrypted');
  }

  await config.save();

  logger.info({ configId, orgId, userId }, 'LLM provider config updated');

  return toSafeProviderConfig(config);
}

/**
 * Delete a provider configuration
 */
export async function deleteProviderConfig(
  configId: string,
  orgId: string,
  userId: string
): Promise<void> {
  await verifyOrgAccess(userId, orgId);

  if (!mongoose.Types.ObjectId.isValid(configId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid provider config ID');
  }

  const result = await LLMProviderConfigModel.findOneAndDelete({
    _id: configId,
    organizationId: orgId,
  });

  if (!result) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'Provider configuration not found');
  }

  logger.info({ configId, orgId, userId }, 'LLM provider config deleted');
}

/**
 * Get decrypted API key for runtime use (INTERNAL ONLY — never expose to frontend)
 */
export async function getDecryptedApiKey(
  configId: string,
  orgId: string
): Promise<string> {
  const config = await LLMProviderConfigModel.findOne({
    _id: configId,
    organizationId: orgId,
  }).select('+apiKeyEncrypted');

  if (!config) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'Provider configuration not found');
  }

  if (!config.isActive) {
    throw new AppError(ERROR_CODES.FORBIDDEN, 'Provider configuration is inactive');
  }

  return decryptApiKey(config.apiKeyEncrypted);
}
