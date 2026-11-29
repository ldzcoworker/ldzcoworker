// =============================================================================
// Organization Mongoose Model
// =============================================================================

import mongoose, { Schema, Document, Model } from 'mongoose';
import type { IOrganizationSettings } from '@ai-coworker/shared';

export interface IOrganizationDocument extends Document {
  name: string;
  slug: string;
  ownerId: mongoose.Types.ObjectId;
  settings: IOrganizationSettings;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const organizationSettingsSchema = new Schema<IOrganizationSettings>(
  {
    defaultLLMProvider: {
      type: String,
      enum: ['deepseek', 'qwen', 'openai', 'openai-compatible'],
      default: undefined,
    },
    defaultModel: {
      type: String,
      default: undefined,
    },
    maxEmployees: {
      type: Number,
      default: 10,
    },
    allowExternalIntegrations: {
      type: Boolean,
      default: false,
    },
    toolPolicy: {
      type: {
        disabledTools: { type: [String], default: undefined },
        enabledTools: { type: [String], default: undefined },
        maxRiskLevel: {
          type: String,
          enum: ['read', 'write_reversible', 'external_action', 'financial'],
          default: undefined,
        },
        requireApprovalForRisks: { type: [String], default: undefined },
        allowedDomains: { type: [String], default: undefined },
        workspaceRoot: { type: String, default: undefined },
        maxOutputBytes: { type: Number, default: undefined },
        maxDurationMs: { type: Number, default: undefined },
      },
      default: undefined,
      _id: false,
    },
  },
  { _id: false }
);

const organizationSchema = new Schema<IOrganizationDocument>(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 200,
    },
    slug: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      match: /^[a-z0-9-]+$/,
    },
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    settings: {
      type: organizationSettingsSchema,
      default: () => ({}),
    },
    isActive: {
      type: Boolean,
      default: true,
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

// Indexes
organizationSchema.index({ slug: 1 }, { unique: true });
organizationSchema.index({ ownerId: 1 });

export const OrganizationModel: Model<IOrganizationDocument> =
  mongoose.models.Organization ||
  mongoose.model<IOrganizationDocument>('Organization', organizationSchema);
