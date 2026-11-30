// =============================================================================
// LLM Provider Configuration Model — Encrypted Credentials
// =============================================================================
// Organization-level provider configs. API keys are encrypted at rest
// using AES-256-GCM with the ENCRYPTION_KEY from environment.

import mongoose, { Schema, Document, Model } from 'mongoose';
import crypto from 'node:crypto';
import { getAuthConfig } from '@ai-coworker/config';
import type { LLMProviderType } from '@ai-coworker/shared';

export interface ILLMProviderConfigDocument extends Document {
  organizationId: mongoose.Types.ObjectId;
  providerType: LLMProviderType;
  displayName: string;
  configRevision?: string;
  apiKeyEncrypted: string; // AES-256-GCM encrypted: iv:authTag:ciphertext (hex)
  baseUrl?: string;
  defaultModel?: string;
  isActive: boolean;
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

export function isProviderConfigRevision(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

const llmProviderConfigSchema = new Schema<ILLMProviderConfigDocument>(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    providerType: {
      type: String,
      enum: ['deepseek', 'qwen', 'openai', 'openai-compatible'],
      required: true,
    },
    displayName: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 200,
    },
    configRevision: {
      type: String,
      select: false,
      validate: { validator: isProviderConfigRevision, message: 'Invalid configuration revision' },
    },
    apiKeyEncrypted: {
      type: String,
      required: true,
      select: false, // Never return encrypted key by default
    },
    baseUrl: {
      type: String,
      default: undefined,
    },
    defaultModel: {
      type: String,
      default: undefined,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc: any, ret: any) => {
        // NEVER expose encrypted key in JSON responses
        delete ret.apiKeyEncrypted;
        delete ret.configRevision;
        if (ret.__v !== undefined) delete ret.__v;
        return ret;
      },
    },
  }
);

// Compound index: one active config per provider type per org
llmProviderConfigSchema.index({ organizationId: 1, providerType: 1 });
llmProviderConfigSchema.index({ organizationId: 1, isActive: 1 });

export const LLMProviderConfigModel: Model<ILLMProviderConfigDocument> =
  mongoose.models.LLMProviderConfig ||
  mongoose.model<ILLMProviderConfigDocument>('LLMProviderConfig', llmProviderConfigSchema);

// =============================================================================
// Encryption Utilities for API Keys
// =============================================================================

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const AUTH_TAG_LENGTH = 16;
const KEY_LENGTH = 32; // 256 bits
const KDF_ITERATIONS = 100_000;
const KDF_SALT = 'ai-coworker-api-key-encryption'; // Static salt is acceptable here since
// the master key is already high-entropy from env. The KDF ensures correct key length
// and domain separation even if the master key is not exactly 32 bytes.

/**
 * Derive a 256-bit encryption key from the master ENCRYPTION_KEY using PBKDF2.
 * This ensures correct key length regardless of master key format and provides
 * domain separation from other uses of the master key.
 */
function deriveEncryptionKey(): Buffer {
  const { encryptionKey } = getAuthConfig();
  return crypto.pbkdf2Sync(encryptionKey, KDF_SALT, KDF_ITERATIONS, KEY_LENGTH, 'sha256');
}

/**
 * Encrypt an API key using AES-256-GCM with PBKDF2-derived key
 * Returns format: iv:authTag:ciphertext (all hex-encoded)
 */
export function encryptApiKey(plaintext: string): string {
  const key = deriveEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });

  let encrypted = cipher.update(plaintext, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag();

  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
}

/**
 * Decrypt an API key encrypted with encryptApiKey
 */
export function decryptApiKey(encryptedData: string): string {
  const key = deriveEncryptionKey();

  const parts = encryptedData.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted data format');
  }

  const iv = Buffer.from(parts[0]!, 'hex');
  const authTag = Buffer.from(parts[1]!, 'hex');
  const ciphertext = parts[2]!;

  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
  decipher.setAuthTag(authTag);

  let decrypted = decipher.update(ciphertext, 'hex', 'utf8');
  decrypted += decipher.final('utf8');

  return decrypted;
}
