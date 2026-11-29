// =============================================================================
// Organization Membership Mongoose Model
// =============================================================================

import mongoose, { Schema, Document, Model } from 'mongoose';
import type { OrgRole } from '@ai-coworker/shared';

export interface IOrgMembershipDocument extends Document {
  organizationId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  role: OrgRole;
  joinedAt: Date;
  invitedBy?: mongoose.Types.ObjectId;
}

const orgMembershipSchema = new Schema<IOrgMembershipDocument>(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    role: {
      type: String,
      enum: ['owner', 'admin', 'member'] as OrgRole[],
      required: true,
      default: 'member',
    },
    joinedAt: {
      type: Date,
      default: Date.now,
    },
    invitedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: undefined,
    },
  },
  {
    timestamps: false,
    toJSON: {
      transform: (_doc: any, ret: any) => {
        if (ret.__v !== undefined) delete ret.__v;
        return ret;
      },
    },
  }
);

// Compound index to ensure unique membership
orgMembershipSchema.index({ organizationId: 1, userId: 1 }, { unique: true });
orgMembershipSchema.index({ userId: 1 });
orgMembershipSchema.index({ organizationId: 1 });

export const OrgMembershipModel: Model<IOrgMembershipDocument> =
  mongoose.models.OrgMembership ||
  mongoose.model<IOrgMembershipDocument>('OrgMembership', orgMembershipSchema);
