// =============================================================================
// Organization Tool Configuration — Availability & Overrides
// =============================================================================
// Organizations cannot register executable code. They can only enable or
// disable tools that exist in the code-level registry and adjust safe limits.

import mongoose, { Schema, Document, Model } from 'mongoose';

export interface IOrgToolConfigDocument extends Document {
  organizationId: mongoose.Types.ObjectId;
  toolName: string;
  enabled: boolean;
  overrides?: {
    requiresApproval?: boolean;
    maxDurationMs?: number;
    maxOutputBytes?: number;
  };
  updatedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const orgToolConfigSchema = new Schema<IOrgToolConfigDocument>(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    toolName: { type: String, required: true, maxlength: 200 },
    enabled: { type: Boolean, default: true },
    overrides: {
      type: {
        requiresApproval: { type: Boolean },
        maxDurationMs: { type: Number, min: 100, max: 120_000 },
        maxOutputBytes: { type: Number, min: 256, max: 1_048_576 },
      },
      default: undefined,
      _id: false,
    },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: undefined },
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

orgToolConfigSchema.index({ organizationId: 1, toolName: 1 }, { unique: true });

export const OrgToolConfigModel: Model<IOrgToolConfigDocument> =
  mongoose.models.OrgToolConfig ||
  mongoose.model<IOrgToolConfigDocument>('OrgToolConfig', orgToolConfigSchema);
