// =============================================================================
// AI Employee Mongoose Model — Native Agent Runtime Compatible
// =============================================================================
// An Employee is a CONFIGURATION, not a running process.
// The Native Agent Runtime instantiates execution sessions from this config.

import mongoose, { Schema, Document, Model } from 'mongoose';
import type { EmployeeStatus, LLMProviderType, MemoryScope } from '@ai-coworker/shared';

export interface IEmployeeDocument extends Document {
  organizationId: mongoose.Types.ObjectId;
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
  createdBy: mongoose.Types.ObjectId;
  version: number;
  /** Fingerprint of the configuration stored in THIS document revision.
   *  Written atomically with the configuration so a repair can prove revision
   *  identity (P29-4.2). */
  configFingerprint?: string;
  /** Revision explicitly published by an owner/admin (lifecycle, not config). */
  /** Validated provider fallback policy (not executed until P29-5.2B). */
  providerFallback?: { enabled: boolean; candidates: Array<{ providerType: string; modelId: string }> };
  publishedVersion?: number;
  publishedAt?: Date;
  // Structured agent profile (P29-4, AGT-01). Optional and additive: legacy flat
  // fields remain authoritative when these are absent (udgets ?? flat).
  agentType?: string;
  role?: string;
  capabilities?: string[];
  delegationPolicy?: Record<string, unknown>;
  toolPolicy?: Record<string, unknown>;
  budgets?: Record<string, unknown>;
  defaultModel?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

const employeeSchema = new Schema<IEmployeeDocument>(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 200,
    },
    avatarUrl: {
      type: String,
      default: undefined,
    },
    description: {
      type: String,
      default: undefined,
      maxlength: 5000,
    },
    systemPrompt: {
      type: String,
      required: true,
      minlength: 1,
      maxlength: 50000,
    },
    instructions: {
      type: String,
      default: undefined,
      maxlength: 50000,
    },
    providerType: {
      type: String,
      enum: ['deepseek', 'qwen', 'openai', 'openai-compatible'],
      required: true,
    },
    modelName: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 200,
    },
    temperature: {
      type: Number,
      default: 0.7,
      min: 0,
      max: 2,
    },
    maxTokens: {
      type: Number,
      default: 4096,
      min: 100,
      max: 1000000,
    },
    allowedTools: {
      type: [String],
      default: [],
    },
    memoryScopes: {
      type: [String],
      enum: ['employee', 'organization', 'task', 'session'],
      default: ['employee', 'task'],
    },
    maxSteps: {
      type: Number,
      default: 20,
      min: 1,
      max: 100,
    },
    timeoutSeconds: {
      type: Number,
      default: 300,
      min: 10,
      max: 3600,
    },
    maxCostUsd: {
      type: Number,
      default: 1.0,
      min: 0.01,
      max: 100,
    },
    status: {
      type: String,
      enum: ['draft', 'active', 'paused', 'archived'],
      default: 'draft',
      index: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    agentType: {
      type: String,
      enum: ['assistant', 'researcher', 'operator', 'support', 'custom'],
      default: undefined,
    },
    role: {
      type: String,
      enum: ['worker', 'supervisor', 'specialist'],
      default: undefined,
    },
    capabilities: { type: [String], default: undefined },
    delegationPolicy: { type: Schema.Types.Mixed, default: undefined },
    toolPolicy: { type: Schema.Types.Mixed, default: undefined },
    budgets: { type: Schema.Types.Mixed, default: undefined },
    defaultModel: { type: Schema.Types.Mixed, default: undefined },
    configFingerprint: { type: String },
    providerFallback: { type: Schema.Types.Mixed, default: undefined },
    publishedVersion: { type: Number },
    publishedAt: { type: Date },
    version: {
      type: Number,
      default: 1,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc: any, ret: any) => {
        if (ret.__v !== undefined) delete ret.__v;
        return ret;
      },
    },
  }
);

// Indexes for efficient queries
employeeSchema.index({ organizationId: 1, status: 1 });
employeeSchema.index({ organizationId: 1, name: 1 });
employeeSchema.index({ createdBy: 1 });

export const EmployeeModel: Model<IEmployeeDocument> =
  mongoose.models.Employee || mongoose.model<IEmployeeDocument>('Employee', employeeSchema);
